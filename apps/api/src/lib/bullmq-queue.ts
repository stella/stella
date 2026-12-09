import { Result, TaggedError } from "better-result";
import {
  getDefaultBackendFactory,
  Job,
  Queue,
  UnrecoverableError,
  Worker,
} from "bullmq";
import type {
  BackendFactory,
  JobProgress,
  Processor,
  QueueOptions,
  RedisQueueBackend,
  WorkerListener,
  WorkerOptions,
} from "bullmq";

import { sleep } from "@stll/concurrency/sleep";
import { Temporal } from "@stll/time";

import { BULLMQ_QUEUE_HOSTS } from "@/api/bullmq-queue-hosts";
import type {
  BullMqQueueName,
  BullMqWorkerHost,
} from "@/api/bullmq-queue-hosts";
import type { rootDb } from "@/api/db/root";
import { captureError } from "@/api/lib/analytics/capture";
import { runWithStatementCeiling } from "@/api/lib/db/statement-ceiling";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import { withExceptionScope } from "@/api/lib/observability/exception-scope";
import { createQueueWorkerErrorLogger } from "@/api/lib/queue-worker-error-log";
import {
  createBullMqConnection,
  type RedisClientOverrides,
} from "@/api/lib/redis-client";
import { isRedisServerReplyError } from "@/api/lib/redis-error-classification";

export { BULLMQ_QUEUE_HOSTS };
export type { BullMqQueueName, BullMqWorkerHost };

const QUEUE_JOB_FAILED_MESSAGE = "Queue job failed";

class QueueJobFailedError extends TaggedError("QueueJobFailedError")<{
  message: string;
}> {
  constructor() {
    super({ message: QUEUE_JOB_FAILED_MESSAGE });
    this.stack = "";
  }
}

const storedQueueFailure = (error: unknown) => {
  // BullMQ treats this class/name as terminal, regardless of the retry budget.
  if (
    Result.try(
      () =>
        error instanceof UnrecoverableError ||
        (error instanceof Error && error.name === "UnrecoverableError"),
    ).unwrapOr(false)
  ) {
    const terminal = new UnrecoverableError(QUEUE_JOB_FAILED_MESSAGE);
    terminal.stack = "";
    return terminal;
  }
  return new QueueJobFailedError();
};

class QueueFailureJob<
  DataType = unknown,
  ResultType = unknown,
  NameType extends string = string,
  ProgressType extends JobProgress = JobProgress,
> extends Job<DataType, ResultType, NameType, ProgressType> {
  override async moveToFailed(
    error: Error,
    token: string,
    fetchNext?: boolean,
  ) {
    // Clear traces from earlier attempts before BullMQ serializes the job.
    this.stacktrace = [];
    return await super.moveToFailed(
      storedQueueFailure(error),
      token,
      fetchNext,
    );
  }
}

/**
 * How long a worker waits before its next poll after Valkey answered one of
 * its commands with an error reply: the first wait, doubled per consecutive
 * reply up to the cap. The cap bounds how long a worker stays idle after the
 * cause is fixed (a grant added, the dataset loaded).
 */
export const REDIS_REPLY_BACKOFF_INITIAL_MS = 1000;
export const REDIS_REPLY_BACKOFF_MAX_MS = 60 * 1000;

const nowMs = (): number => Temporal.Now.instant().epochMilliseconds;

const replyBackoffMs = (consecutiveReplies: number): number =>
  Math.min(
    REDIS_REPLY_BACKOFF_MAX_MS,
    REDIS_REPLY_BACKOFF_INITIAL_MS *
      2 ** Math.min(Math.max(consecutiveReplies - 1, 0), 30),
  );

/** How a worker's `error` events are logged. */
export type BullMqWorkerErrorLog = {
  /** The record every error is logged under, e.g. `flow.worker_error`. */
  readonly event: string;
  readonly fields?: Record<string, string>;
  /**
   * Errors the worker logs under an event of its own: returning true keeps
   * the error out of the shared logger.
   */
  readonly claim?: (error: Error) => boolean;
};

export type BullMqWorkerOptions = WorkerOptions & {
  readonly errorLog: BullMqWorkerErrorLog;
};

/**
 * Job failure records carry a fixed message and no stack. Worker events retain
 * the original error, so failure observation and finalization keep their evidence.
 *
 * BullMQ's fetch loop waits before retrying only when the connection failed.
 * When the server answers a fetch with an error reply instead (NOPERM for a
 * missing ACL grant, LOADING while a replaced host reads its dataset) it emits
 * the error and fetches again at once, so one refused grant becomes a tight
 * loop of commands and `error` events on every worker. This class owns the
 * wait for every worker: an error reply defers the next fetch by an
 * exponential backoff, and a fetch that succeeds clears it.
 *
 * It also attaches every worker's `error` logger, so no worker exists without
 * the per-interval tally of `createQueueWorkerErrorLogger`.
 */
export class BullMqWorker<
  DataType = unknown,
  ResultType = void,
  NameType extends string = string,
> extends Worker<DataType, ResultType, NameType> {
  #consecutiveReplies = 0;
  #nextFetchAtMs = 0;
  // Ends a backoff wait as soon as the worker starts closing, so shutdown
  // never waits out a window.
  readonly #closing = new AbortController();

  constructor(
    name: string,
    processor: Processor<DataType, ResultType, NameType>,
    { errorLog, ...options }: BullMqWorkerOptions,
    backendFactory: BackendFactory<RedisQueueBackend> = getDefaultBackendFactory<RedisQueueBackend>(),
  ) {
    super(name, processor, options, backendFactory);
    const logError = createQueueWorkerErrorLogger(
      errorLog.event,
      errorLog.fields,
    );
    const { claim } = errorLog;
    this.on("error", (error) => {
      if (claim?.(error) === true) {
        return;
      }
      logError(error);
    });
  }

  #noteError(error: unknown): void {
    if (!isRedisServerReplyError(error)) {
      return;
    }
    this.#consecutiveReplies += 1;
    this.#nextFetchAtMs = nowMs() + replyBackoffMs(this.#consecutiveReplies);
  }

  #backoffRemainingMs(): number {
    return this.#closing.signal.aborted
      ? 0
      : Math.max(this.#nextFetchAtMs - nowMs(), 0);
  }

  /** Wait out the pending backoff; closing ends the wait at once. */
  async #waitOutBackoff(remainingMs: number): Promise<void> {
    const { signal } = this.#closing;
    await sleep(remainingMs, { signal }).catch((error: unknown) => {
      if (!signal.aborted) {
        throw error;
      }
    });
  }

  // Both fetch paths end here: the non-blocking fetch directly, the blocking
  // one once its marker wait returns.
  protected override async moveToActive(
    token: string,
    name?: string,
  ): Promise<Job<DataType, ResultType, NameType>> {
    const remainingMs = this.#backoffRemainingMs();
    if (remainingMs > 0) {
      await this.#waitOutBackoff(remainingMs);
    }
    const job = await super.moveToActive(token, name);
    this.#consecutiveReplies = 0;
    this.#nextFetchAtMs = 0;
    return job;
  }

  // The blocking marker wait does not reach `moveToActive` when it fails: it
  // emits, reconnects and pauses here before waiting again. A pending backoff
  // stretches that pause, so a refused marker wait is held to the same window.
  override async delay(
    milliseconds?: number,
    abortController?: Parameters<Worker["delay"]>[1],
  ): Promise<void> {
    const remainingMs = this.#backoffRemainingMs();
    if (remainingMs <= (milliseconds ?? 0)) {
      await super.delay(milliseconds, abortController);
      return;
    }
    if (abortController === undefined) {
      await this.#waitOutBackoff(remainingMs);
      return;
    }
    await super.delay(remainingMs, abortController);
  }

  protected override async callProcessJob(
    job: Job<DataType, ResultType, NameType>,
    token: string,
    signal?: AbortSignal,
  ): Promise<ResultType> {
    return runWithStatementCeiling({
      kind: "worker",
      key: this.name,
      run: async () => super.callProcessJob(job, token, signal),
    });
  }

  protected override get Job() {
    return QueueFailureJob;
  }

  override async processJob(
    job: Job<DataType, ResultType, NameType>,
    token: string,
    fetchNextCallback?: () => boolean,
  ) {
    // The queue and job kind are stable definitions; delivery IDs are correlation only.
    return await withExceptionScope(
      { type: "job", jobId: this.name, task: job.name },
      async () => await super.processJob(job, token, fetchNextCallback),
    );
  }

  override emit<
    TEvent extends keyof WorkerListener<DataType, ResultType, NameType>,
  >(
    event: TEvent,
    ...args: Parameters<WorkerListener<DataType, ResultType, NameType>[TEvent]>
  ): boolean {
    // The base constructor may emit before this class's fields exist; the
    // backoff starts with the first event after them.
    if (#closing in this) {
      if (event === "error") {
        this.#noteError(args.at(0));
      } else if (event === "closing") {
        this.#closing.abort();
      }
    }
    return withExceptionScope(
      { type: "job", jobId: this.name, task: this.name },
      () => super.emit(event, ...args),
    );
  }
}

/** Queue names whose worker the given host must start. */
type BullMqQueueHostedBy<Host extends BullMqWorkerHost> = {
  [Name in BullMqQueueName]: (typeof BULLMQ_QUEUE_HOSTS)[Name] extends Host
    ? Name
    : never;
}[BullMqQueueName];

/**
 * What a host hands every worker it starts. The host owns the postgres-role
 * connection and passes it down, so no queue module imports it; tests inject
 * a structurally equivalent handle.
 */
export type BullMqWorkerContext = {
  db: typeof rootDb;
};

/**
 * Starts a worker, or a group sharing one lifecycle, and reports the queues
 * it consumes. `queues` must come from the same constant handed to the BullMQ
 * `Worker`, so the host check below binds each queue to the code that drains it.
 */
export type BullMqWorkerStarter = (context: BullMqWorkerContext) => {
  queues: readonly BullMqQueueName[];
  close: () => Promise<void>;
};

type QueuesOf<Starters extends readonly BullMqWorkerStarter[]> = ReturnType<
  Starters[number]
>["queues"][number];

/**
 * Resolves to `unknown` when the starters cover exactly the queues the host
 * owns; otherwise to an object the starter array cannot satisfy, whose key
 * names the mismatch and whose value names the queue.
 */
type BullMqHostCoverage<
  Host extends BullMqWorkerHost,
  Starters extends readonly BullMqWorkerStarter[],
> = ([Exclude<BullMqQueueHostedBy<Host>, QueuesOf<Starters>>] extends [never]
  ? unknown
  : {
      missingWorkerForQueue: Exclude<
        BullMqQueueHostedBy<Host>,
        QueuesOf<Starters>
      >;
    }) &
  ([Exclude<QueuesOf<Starters>, BullMqQueueHostedBy<Host>>] extends [never]
    ? unknown
    : {
        queueHostedElsewhere: Exclude<
          QueuesOf<Starters>,
          BullMqQueueHostedBy<Host>
        >;
      });

/**
 * The one switch for background writers. `disabled` starts no worker at all,
 * for any host and any queue, so a worker added later is off in a seeded stack
 * without anyone remembering to list it.
 */
export type BullMqWorkerHostMode = "enabled" | "disabled";

type BullMqWorkerHostHandle = {
  /** Drains every worker. A failed close is captured, never thrown. */
  close: () => Promise<void>;
};

export const createBullMqWorkerHost = <
  Host extends BullMqWorkerHost,
  const Starters extends readonly BullMqWorkerStarter[],
>(
  host: Host,
  context: BullMqWorkerContext,
  mode: BullMqWorkerHostMode,
  starters: Starters & BullMqHostCoverage<Host, Starters>,
): BullMqWorkerHostHandle => {
  if (mode === "disabled") {
    return { close: async () => await Promise.resolve() };
  }
  const running = starters.map((start) => start(context));
  return {
    close: async () => {
      await Promise.all(
        running.map(
          async ({ queues, close }) =>
            await withExceptionScope(
              { type: "job", jobId: queues.join(","), task: "queue.close" },
              async () => {
                const closed = await Result.tryPromise({
                  try: async () => await close(),
                  catch: (cause) => cause,
                });
                if (Result.isError(closed)) {
                  captureError(
                    closed.error,
                    handlerErrorContext(
                      "lib.createBullMqWorkerHost.closed_error",
                      { host, queues: queues.join(",") },
                    ),
                  );
                }
              },
            ),
        ),
      );
    },
  };
};

type LazyBullMqQueueOptions = Omit<QueueOptions, "connection"> & {
  connectionOptions?: RedisClientOverrides;
  name: BullMqQueueName;
};

export const createLazyBullMqQueue = <DataType>({
  connectionOptions,
  name,
  ...options
}: LazyBullMqQueueOptions) => {
  let connection: ReturnType<typeof createBullMqConnection> | null = null;
  let queue: Queue<DataType> | null = null;

  return () => {
    connection ??= createBullMqConnection({
      storeClass: "durable-coordination",
      overrides: connectionOptions,
    });
    queue ??= new Queue<DataType>(name, {
      ...options,
      connection,
    });
    return queue;
  };
};
