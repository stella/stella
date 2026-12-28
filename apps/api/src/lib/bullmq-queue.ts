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
  JobJson,
  JobProgress,
  Processor,
  QueueOptions,
  RedisQueueBackend,
  WorkerListener,
  WorkerOptions,
} from "bullmq";

import { sleepUntilAborted } from "@stll/concurrency/sleep-until-aborted";
import { Temporal } from "@stll/time";

import { BULLMQ_QUEUE_HOSTS } from "@/api/bullmq-queue-hosts";
import type {
  BullMqQueueName,
  BullMqWorkerHost,
} from "@/api/bullmq-queue-hosts";
import type { rootDb } from "@/api/db/root";
import { captureError } from "@/api/lib/analytics/capture";
import { runWithStatementCeiling } from "@/api/lib/db/statement-ceiling";
import { requireCommittedWrites } from "@/api/lib/idempotency/committed-side-effect";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import { withExceptionScope } from "@/api/lib/observability/exception-scope";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import { createQueueWorkerErrorLogger } from "@/api/lib/queue-worker-error-log";
import {
  createBullMqConnection,
  type RedisClientOverrides,
} from "@/api/lib/redis-client";
import {
  isRedisServerReplyError,
  REDIS_REPLY_BACKOFF_MAX_MS,
  redisReplyBackoffMs,
} from "@/api/lib/redis-error-classification";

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

const nowMs = (): number => Temporal.Now.instant().epochMilliseconds;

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
 * missing ACL grant, LOADING while a host reads its dataset) it emits the
 * error and fetches again at once. This class paces those retries for every
 * worker: an error reply to a fetch or to the blocking wait for new jobs
 * defers the next fetch by an exponential backoff (`redisReplyBackoffMs`), and
 * a fetch that succeeds clears it. Only the fetch path counts and only
 * the fetch path waits: errors from lock renewal, the stalled check or job
 * completion never defer a fetch, and their own retries keep BullMQ's timing.
 *
 * A job handed over when another job completes or fails proves the fetch
 * path answers again, so it clears the backoff and ends a pending wait: the
 * fetch loop goes on to start that job instead of holding it while its lock
 * is not renewed. Pausing or closing also ends a pending wait, and the worker
 * then fetches nothing.
 *
 * These overrides follow BullMQ's internal fetch loop, which is why bullmq is
 * pinned exactly: `bullmq-queue.test.ts` drives the real loop and is the check
 * a version bump has to pass.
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
  // One controller per pending wait, so a handover, a pause or a close ends
  // every wait in flight and only those.
  readonly #waits = new Set<AbortController>();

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
    // BullMQ catches a failed wait for new jobs inside a private method and
    // only emits it, among errors from every other path, then waits again
    // after a fixed pause. The backend call is the one place that error is
    // still tied to the fetch path, and the one place to pace the next wait.
    const { backend } = this;
    const waitForJob = backend.waitForJob.bind(backend);
    backend.waitForJob = async (blockTimeout) => {
      await this.#waitOutBackoff();
      if (this.#stopping()) {
        // No marker: the fetch loop goes on to fetch, which a stopping worker
        // answers with no job.
        return null;
      }
      try {
        return await waitForJob(blockTimeout);
      } catch (error) {
        this.#noteFetchError(error);
        throw error;
      }
    };
  }

  #noteFetchError(error: unknown): void {
    if (!isRedisServerReplyError(error)) {
      return;
    }
    const nowAtMs = nowMs();
    // A reply that comes more than a cap after the previous window ended is
    // not part of the same run, so it starts the ladder over.
    if (nowAtMs - this.#nextFetchAtMs > REDIS_REPLY_BACKOFF_MAX_MS) {
      this.#consecutiveReplies = 0;
    }
    this.#consecutiveReplies += 1;
    this.#nextFetchAtMs =
      nowAtMs + redisReplyBackoffMs(this.#consecutiveReplies);
  }

  #clearBackoff(): void {
    this.#consecutiveReplies = 0;
    this.#nextFetchAtMs = 0;
  }

  #stopping(): boolean {
    return this.closing !== undefined || this.paused;
  }

  #endWaits(): void {
    for (const wait of this.#waits) {
      wait.abort();
    }
  }

  /** Wait out the pending backoff unless a handover, pause or close ends it. */
  async #waitOutBackoff(): Promise<void> {
    const remainingMs = this.#nextFetchAtMs - nowMs();
    if (remainingMs <= 0 || this.#stopping()) {
      return;
    }
    const wait = new AbortController();
    this.#waits.add(wait);
    await sleepUntilAborted(remainingMs, wait.signal);
    this.#waits.delete(wait);
  }

  // Both fetch paths end here: the non-blocking fetch directly, the blocking
  // one once its wait for new jobs returns.
  protected override async moveToActive(
    token: string,
    name?: string,
  ): Promise<Job<DataType, ResultType, NameType>> {
    await this.#waitOutBackoff();
    if (this.#stopping()) {
      // SAFETY: BullMQ types a fetch as always returning a job, but an empty
      // queue returns undefined too and its fetch loop reads that as "no job".
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- see SAFETY above
      return undefined as unknown as Job<DataType, ResultType, NameType>;
    }
    try {
      const job = await super.moveToActive(token, name);
      this.#clearBackoff();
      return job;
    } catch (error) {
      this.#noteFetchError(error);
      throw error;
    }
  }

  // Completing or failing a job fetches the next one in the same command and
  // hands it over here.
  protected override async nextJobFromJobData(
    jobData?: JobJson,
    jobId?: string,
    token?: string,
  ): Promise<Job<DataType, ResultType, NameType>> {
    if (jobData !== undefined) {
      this.#clearBackoff();
      this.#endWaits();
    }
    return super.nextJobFromJobData(jobData, jobId, token);
  }

  override async pause(doNotWaitActive?: boolean): Promise<void> {
    // `pause` marks the worker paused before its first await, so a wait ended
    // here already sees it and fetches nothing.
    const pausing = super.pause(doNotWaitActive);
    this.#endWaits();
    await pausing;
  }

  override async close(force?: boolean): Promise<void> {
    // Shutdown never waits out a window.
    const closing = super.close(force);
    this.#endWaits();
    await closing;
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
    queue ??= requireCommittedEnqueues(
      new Queue<DataType>(name, {
        ...options,
        connection,
      }),
      name,
    );
    return queue;
  };
};

const RETIRED_QUEUE_SINK = failureSink({
  event: "queue.retired_clear_failed",
  expected: [],
});

/**
 * Delete what queues without a worker still hold: waiting, delayed and
 * interrupted jobs would otherwise stay in the store for good. A replica of an
 * earlier build may add to one until it stops; the next start clears that. A
 * queue that cannot be cleared is reported and left for the next start.
 */
export const clearRetiredBullMqQueues = async (
  names: readonly string[],
): Promise<void> => {
  const connection = createBullMqConnection({
    storeClass: "durable-coordination",
  });
  for (const name of names) {
    const queue = new Queue(name, { connection, skipMetasUpdate: true });
    const cleared = await Result.tryPromise(
      async () => await queue.obliterate({ force: true }),
    );
    if (Result.isError(cleared)) {
      observeFailure(cleared.error, {
        sink: RETIRED_QUEUE_SINK,
        ctx: { queue: name },
      });
    }
    await queue.close();
  }
  connection.disconnect();
};

/**
 * Make `queue` refuse a job requested while the caller's writes are
 * uncommitted: a worker can pick it up before they are visible, or after
 * they roll back. See `requireCommittedWrites`.
 */
export const requireCommittedEnqueues = <
  TQueue extends {
    add: (...args: never[]) => unknown;
    addBulk: (...args: never[]) => unknown;
  },
>(
  queue: TQueue,
  name: string,
): TQueue => {
  const add = queue.add.bind(queue);
  const addBulk = queue.addBulk.bind(queue);
  Object.defineProperties(queue, {
    add: {
      configurable: true,
      value: (...args: Parameters<typeof add>): unknown => {
        requireCommittedWrites(`bullmq.${name}.add`);
        return add(...args);
      },
    },
    addBulk: {
      configurable: true,
      value: (...args: Parameters<typeof addBulk>): unknown => {
        requireCommittedWrites(`bullmq.${name}.addBulk`);
        return addBulk(...args);
      },
    },
  });
  return queue;
};
