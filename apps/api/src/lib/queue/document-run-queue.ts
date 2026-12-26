/**
 * The one owner of a document run queue: a one-shot BullMQ queue whose job is
 * a run row a member asked for over one document (a document review, a list
 * verification).
 *
 * The skeleton every such queue shares lives here and nowhere else:
 *
 * - One attempt. A run spends metered model calls, so a BullMQ retry would pay
 *   twice. Any failure lands the row `failed` with a closed error code, and a
 *   person retries by starting a new run.
 * - The job id is the run id, so a duplicate enqueue collapses onto the job in
 *   flight, and only a `queued` row is claimable, so a re-delivered job is a
 *   no-op rather than a second metered execution.
 * - Bounded time. A run's budget stays under the age at which a `running` row
 *   counts as stuck, and a `queued` row counts as stuck only once it is older
 *   than any backlog.
 * - Recovery. `reconcileQueued` hands a `queued` run no job owns back to the
 *   queue (the row commits before the job is added, so a crash in between, or
 *   a queue that lost its jobs, leaves a run nothing would pick up);
 *   `reconcileStuck` fails rows a dead worker or a lost job left behind (a
 *   `kill -9` emits no `failed` event, and the claim guard turns BullMQ's
 *   stalled re-delivery into a no-op). It also closes a `queued` run whose
 *   member is gone, which no job can carry.
 * - Heartbeat, for a feature whose row has one: the worker renews it while the
 *   run goes on, so a lost worker shows within minutes, and a run that was
 *   ended meanwhile is told to stop.
 * - Retention, for a feature that names one: the sweep deletes ended rows.
 *
 * `claim` is also where a feature reads the member's rights again: they may
 * have changed since the run was queued.
 *
 * A feature supplies only what is its own: its table's reads and transitions
 * (`claim`, `fail`, `heartbeat`, `readQueuedPage`, `admitQueued`, `failStuck`,
 * `retention`) and its `execute`. `scripts/queue-authority.ts` reads a feature's
 * `createDocumentRunQueue` call as that module's Worker, and the
 * `no-hand-built-document-run-queue` lint rule keeps a document run table from
 * getting a queue built by hand.
 */

import { panic, Result, TaggedError } from "better-result";

import { DAY_IN_MS } from "@stll/time";

import { detached } from "@/api/lib/analytics/capture";
import type { SafeId, SafeIdType } from "@/api/lib/branded-types";
import { createBullMqJobId } from "@/api/lib/bullmq-job-id";
import { BullMqWorker, createLazyBullMqQueue } from "@/api/lib/bullmq-queue";
import type { BullMqQueueName } from "@/api/lib/bullmq-queue";
import type { RequeueableQueue } from "@/api/lib/bullmq-requeue";
import { startNonOverlappingInterval } from "@/api/lib/non-overlapping-interval";
import { failureSink } from "@/api/lib/observability/failure";
import { logger } from "@/api/lib/observability/logger";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import { reconcileQueuedRuns } from "@/api/lib/queue-reconcile-scan";
import type { ReconcileQueuedRunsResult } from "@/api/lib/queue-reconcile-scan";
import type { ConcurrencyOnlyActionKind } from "@/api/lib/rate-limit/action-kinds";
import type { ModelDispatchAdmission } from "@/api/lib/rate-limit/model-dispatch-admission";
import { runBackgroundJob } from "@/api/lib/rate-limit/queued-action-admission";
import { createBullMqConnection } from "@/api/lib/redis-client";
import type { RootRunActor } from "@/api/lib/root-scoped-db";
import { withTimeout } from "@/api/lib/with-timeout";

const WORKER_CONCURRENCY = 2;
// One attempt: a retry would re-run metered model calls. Failures are
// persisted on the row instead.
const JOB_ATTEMPTS = 1;
/** How long a request waits for the queue to take a committed run. */
const HANDOFF_TIMEOUT_MS = 2000;
/** How often a worker renews the heartbeat of a run it carries out. */
const HEARTBEAT_INTERVAL_MS = 30_000;
/** Several renewals missed: the worker is gone. */
const HEARTBEAT_SILENT_MS = 3 * 60_000;

const RUN_FAILED_SINK = failureSink({
  event: "document_run.failed",
  expected: [],
});
const MARK_FAILED_SINK = failureSink({
  event: "document_run.mark_failed_failed",
  expected: [],
});
const HANDOFF_FAILED_SINK = failureSink({
  event: "document_run.handoff_failed",
  expected: [],
});
const HEARTBEAT_FAILED_SINK = failureSink({
  event: "document_run.heartbeat_failed",
  expected: [],
});
const RECONCILE_FAILED_SINK = failureSink({
  event: "document_run.reconcile_failed",
  expected: [],
});

type DocumentRunLimits = {
  /**
   * Budget for the whole run, not for one model call: a long run is many
   * sequential calls that each carry their own timeout, and a budget sized for
   * one of them would abort the rest silently. Stays under `stuckRunningMs`,
   * which is what catches a worker that actually died.
   */
  readonly runTimeoutMs: number;
  /** A `running` row this long past its claim lost its worker. */
  readonly stuckRunningMs: number;
  /** A `queued` row this old lost its job; a younger one may be backlogged. */
  readonly stuckQueuedMs: number;
};

export const STANDARD_DOCUMENT_RUN_LIMITS = {
  runTimeoutMs: 15 * 60 * 1000,
  stuckRunningMs: 30 * 60 * 1000,
  stuckQueuedMs: DAY_IN_MS,
} as const satisfies DocumentRunLimits;

/**
 * The ages past which a sweep fails an active row. A feature compares its
 * rows against the clock it reads in the sweep itself, so each cutoff is
 * visibly a clock reading rather than a value passed in.
 */
export type StuckRunAges = {
  /** A `running` row claimed longer ago than this is stuck. */
  readonly runningMs: number;
  /** So is one whose heartbeat is older than this, if its row has one. */
  readonly silentMs: number;
  /** A `queued` row created longer ago than this is stuck. */
  readonly queuedMs: number;
};

/** What a job carries: the run and the member it acts for. */
export type DocumentRunJobData = {
  runId: string;
  workspaceId: string;
  organizationId: string;
  userId: string;
  /** Set on a queue whose job shape has been versioned; the worker refuses a
   *  job of any other version. */
  contractVersion?: number;
};

export type EnqueueDocumentRunArgs<Kind extends SafeIdType> = {
  runId: SafeId<Kind>;
  workspaceId: SafeId<"workspace">;
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
};

/** A `queued` row as the queued sweep reads it, in (created, id) order. */
type DocumentRunQueuedRow<Kind extends SafeIdType> = {
  id: SafeId<Kind>;
  organizationId: SafeId<"organization">;
  requestedBy: string | null;
  workspaceId: SafeId<"workspace">;
};

type Actor<Kind extends SafeIdType> = RootRunActor<Kind>;

type DocumentRunExecuteArgs<Kind extends SafeIdType, Claimed, Context> = {
  actor: Actor<Kind>;
  admission: ModelDispatchAdmission;
  run: Claimed;
  context: Context;
  /** Starts the run's time budget. Call it once, where the run's own work
   *  begins, and hand the signal to every model call. It also aborts when the
   *  job loses its background slot or the run was ended meanwhile. */
  deadline: () => AbortSignal;
};

/** Null on success, else the code the run failed with. */
export type DocumentRunExecute<
  Kind extends SafeIdType,
  Claimed,
  ErrorCode extends string,
  Context,
> = (
  args: DocumentRunExecuteArgs<Kind, Claimed, Context>,
) => Promise<ErrorCode | null>;

/** The code every queue fails a run with when nothing more specific is known:
 *  a thrown execution, a job BullMQ itself failed, a stuck row. */
const DOCUMENT_RUN_INTERNAL_ERROR = "internal";

type DocumentRunQueueSpec<
  Name extends BullMqQueueName,
  Kind extends SafeIdType,
  Claimed,
  ErrorCode extends string,
  Context,
  Db,
  Row extends DocumentRunQueuedRow<Kind>,
> = {
  /** The queue's jobs, as `createDocumentRunJobs` describes them. */
  jobs: DocumentRunJobs<Name, Kind>;
  /** The background slot a job takes; its period action was drawn when the
   *  run was queued. */
  actionKind: ConcurrencyOnlyActionKind;
  limits: DocumentRunLimits;
  /** The context a worker runs with; a caller of `processRun` or a sweep may
   *  pass its own. */
  workerContext: Context;
  /** The member the job acts for, from the job's data. */
  actor: (data: DocumentRunJobData) => Actor<Kind>;
  /**
   * The conditional `queued -> running` transition, with whatever the feature
   * settles first. Null when this delivery has nothing to do: a re-delivered
   * job, a terminal or deleted run, or one the feature closed itself.
   */
  claim: (args: {
    actor: Actor<Kind>;
    context: Context;
  }) => Promise<Claimed | null>;
  execute: DocumentRunExecute<Kind, Claimed, ErrorCode, Context>;
  /** The terminal `failed` transition. */
  fail: (args: {
    actor: Actor<Kind>;
    errorCode: ErrorCode | typeof DOCUMENT_RUN_INTERNAL_ERROR;
    context: Context;
  }) => Promise<void>;
  /** For a row that records its worker's heartbeat. */
  heartbeat?: {
    /** Renews the `running` row's heartbeat; false once the run has ended. */
    renew: (actor: Actor<Kind>) => Promise<boolean>;
  };
  /** Deletes ended rows; without it they are kept with their document. */
  retention?: {
    endedMs: number;
    /** Deletes a bounded number of rows that ended longer ago than `endedMs`;
     *  returns how many. */
    deleteEnded: (args: { db: Db; endedMs: number }) => Promise<number>;
  };
  /** Runs one process carries out at once; 2 by default. */
  concurrency?: number;
  /** The code a thrown execution fails the run with; `internal` by default. */
  thrownErrorCode?: (
    error: unknown,
  ) => ErrorCode | typeof DOCUMENT_RUN_INTERNAL_ERROR;
  /** The next page of runs the queued sweep may hand back, after `cursor`. */
  readQueuedPage: (db: Db, cursor: Row | null) => Promise<readonly Row[]>;
  /** Whether a `queued` run may still be handed back; a run it refuses is
   *  closed by the feature. Absent, every attributed run is handed back. */
  admitQueued?: (args: {
    db: Db;
    run: Row;
    context: Context;
  }) => Promise<boolean>;
  /** Fail the feature's rows older than the stuck ages, and its `queued` rows
   *  without a member; returns how many. */
  failStuck: (args: {
    db: Db;
    stuck: StuckRunAges;
    context: Context;
  }) => Promise<number>;
};

class DocumentRunReconcileError extends TaggedError(
  "DocumentRunReconcileError",
)<{
  message: string;
  cause: unknown;
}> {}

type ProcessArgs<
  Kind extends SafeIdType,
  Claimed,
  ErrorCode extends string,
  Context,
> = {
  actor: Actor<Kind>;
  admission: ModelDispatchAdmission;
  context?: Context;
  /** Aborts when the job loses its background slot. */
  signal?: AbortSignal;
  /** Replaces the feature's execution, for a test that drives the skeleton. */
  execute?: DocumentRunExecute<Kind, Claimed, ErrorCode, Context>;
  heartbeatIntervalMs?: number;
};

type ExecuteClaimedArgs<
  Kind extends SafeIdType,
  Claimed,
  ErrorCode extends string,
  Context,
> = {
  actor: Actor<Kind>;
  admission: ModelDispatchAdmission;
  claimed: Claimed;
  context: Context;
  execute: DocumentRunExecute<Kind, Claimed, ErrorCode, Context>;
  signal: AbortSignal;
};

type ReconcileQueuedArgs<Db, Context> = {
  db: Db;
  queue?: RequeueableQueue<DocumentRunJobData>;
  context?: Context;
};

type ReconcileStuckArgs<Db, Context> = {
  db: Db;
  context?: Context;
};

/**
 * The enqueue side of a document run queue: its lazy BullMQ queue and the job
 * one run is enqueued as. A request that starts a run needs only this, so it
 * never holds the run's execution.
 */
export const createDocumentRunJobs = <
  Name extends BullMqQueueName,
  Kind extends SafeIdType,
>({
  name,
  jobName,
  contractVersion,
}: {
  name: Name;
  jobName: string;
  /** Set on a queue whose job shape has been versioned. */
  contractVersion?: number;
}) => {
  const getQueue = createLazyBullMqQueue<DocumentRunJobData>({
    name,
    defaultJobOptions: {
      attempts: JOB_ATTEMPTS,
      removeOnComplete: 100,
      removeOnFail: 500,
    },
  });

  /** One job, described exactly as the queue takes it. The run id is the job
   *  identity, so a duplicate enqueue collapses onto the job in flight. */
  const runJob = ({
    runId,
    workspaceId,
    organizationId,
    userId,
  }: EnqueueDocumentRunArgs<Kind>) => ({
    name: jobName,
    data: {
      ...(contractVersion === undefined ? {} : { contractVersion }),
      runId,
      workspaceId,
      organizationId,
      userId,
    } satisfies DocumentRunJobData,
    opts: { jobId: createBullMqJobId(workspaceId, runId) },
  });

  const enqueue = async (args: EnqueueDocumentRunArgs<Kind>): Promise<void> => {
    const job = runJob(args);
    await getQueue().add(job.name, job.data, job.opts);
  };

  return {
    name,
    contractVersion,
    getQueue,
    runJob,
    enqueue,
    /** Queues a run whose row has committed, without failing the request that
     *  started it: a run the queue did not take stays `queued`, and the
     *  reconcile sweep hands it over again. */
    handoffCommitted: async (
      args: EnqueueDocumentRunArgs<Kind>,
      enqueueRun: typeof enqueue = enqueue,
    ): Promise<void> => {
      const handedOff = await Result.tryPromise({
        try: async () =>
          await withTimeout(async () => await enqueueRun(args), {
            label: "document-run.handoff",
            timeoutMs: HANDOFF_TIMEOUT_MS,
          }),
        catch: (cause) => cause,
      });
      if (Result.isError(handedOff)) {
        observeFailure(handedOff.error, {
          sink: HANDOFF_FAILED_SINK,
          ctx: {
            queue: name,
            runId: args.runId,
            workspaceId: args.workspaceId,
          },
        });
      }
    },
    /** Many runs in one round trip: the same jobs, under the same ids. */
    enqueueMany: async (
      runs: readonly EnqueueDocumentRunArgs<Kind>[],
    ): Promise<void> => {
      if (runs.length === 0) {
        return;
      }
      await getQueue().addBulk(runs.map(runJob));
    },
  };
};

type DocumentRunJobs<
  Name extends BullMqQueueName,
  Kind extends SafeIdType,
> = ReturnType<typeof createDocumentRunJobs<Name, Kind>>;

type BackgroundJobArgs = Parameters<typeof runBackgroundJob>[0];

type DocumentRunWorkerArgs<
  Name extends BullMqQueueName,
  Kind extends SafeIdType,
> = {
  name: Name;
  contractVersion: number | undefined;
  actionKind: ConcurrencyOnlyActionKind;
  actor: (data: DocumentRunJobData) => Actor<Kind>;
  processRun: (args: {
    actor: Actor<Kind>;
    admission: ModelDispatchAdmission;
    signal: AbortSignal;
  }) => Promise<void>;
  /** The last-resort `failed` write for a job BullMQ itself failed. */
  markFailed: (actor: Actor<Kind>) => Promise<void>;
  concurrency: number;
};

type ProcessDocumentRunJobArgs<
  Name extends BullMqQueueName,
  Kind extends SafeIdType,
> = Omit<DocumentRunWorkerArgs<Name, Kind>, "concurrency" | "markFailed"> & {
  job: BackgroundJobArgs["job"] & { data: DocumentRunJobData };
  /** Replaces the slot admission, for a test. */
  slot?: BackgroundJobArgs["admission"];
};

/** One delivery: the run in one of its organization's background slots. While
 *  none is free the job waits and its run stays `queued`. */
const processDocumentRunJob = async <
  Name extends BullMqQueueName,
  Kind extends SafeIdType,
>({
  name,
  contractVersion,
  actionKind,
  actor: actorFor,
  processRun,
  job,
  slot,
}: ProcessDocumentRunJobArgs<Name, Kind>): Promise<void> => {
  if (job.data.contractVersion !== contractVersion) {
    panic(`${name} received a job of another contract version`);
  }
  const actor = actorFor(job.data);
  // The run's period action was drawn when it was queued; the job takes
  // a background slot. The run bounds its own time.
  await runBackgroundJob({
    actionKind,
    organizationId: actor.organizationId,
    userId: actor.userId,
    organizationStateDb: actor.writeDb,
    job,
    signal: new AbortController().signal,
    run: async (signal, admission) =>
      await processRun({ actor, admission, signal }),
    ...(slot === undefined ? {} : { admission: slot }),
  });
};

/** Starts the queue's worker: a background slot per job, and a last-resort
 *  failure write when the job fails outside the run. */
const startDocumentRunWorker = <
  Name extends BullMqQueueName,
  Kind extends SafeIdType,
>({
  name,
  contractVersion,
  actionKind,
  actor: actorFor,
  processRun,
  markFailed,
  concurrency,
}: DocumentRunWorkerArgs<Name, Kind>) => {
  const worker = new BullMqWorker<DocumentRunJobData>(
    name,
    async (job) => {
      await processDocumentRunJob({
        name,
        contractVersion,
        actionKind,
        actor: actorFor,
        processRun,
        job,
      });
    },
    {
      errorLog: { event: "document_run.worker_error", fields: { queue: name } },
      connection: createBullMqConnection({
        storeClass: "durable-coordination",
      }),
      concurrency,
    },
  );

  worker.on("failed", (job, error) => {
    // The job body already persists failures onto the row; this is the last
    // resort when the process threw before it could.
    if (job) {
      detached(
        async () =>
          await markFailed(actorFor(job.data)).catch((markError: unknown) => {
            observeFailure(markError, {
              sink: MARK_FAILED_SINK,
              ctx: {
                queue: name,
                runId: job.data.runId,
                workspaceId: job.data.workspaceId,
              },
            });
          }),
        "document-run.mark-run-failed",
      );
    }
    observeFailure(error, {
      sink: RUN_FAILED_SINK,
      ctx: {
        queue: name,
        ...(job
          ? { runId: job.data.runId, workspaceId: job.data.workspaceId }
          : {}),
      },
    });
  });

  logger.info("document_run.worker_started", {
    queue: name,
    concurrency: String(concurrency),
  });

  return {
    queues: [name] as const,
    close: async () => {
      await worker.close();
    },
  };
};

type WithHeartbeatArgs = {
  /** False once the run has ended. */
  renew: () => Promise<boolean>;
  intervalMs: number;
  signal: AbortSignal;
  ctx: { queue: string; runId: string; workspaceId: string };
  /** Its signal also aborts once the run has ended. */
  work: (signal: AbortSignal) => Promise<void>;
};

const withHeartbeat = async ({
  renew,
  intervalMs,
  signal,
  ctx,
  work,
}: WithHeartbeatArgs): Promise<void> => {
  const ended = new AbortController();
  const stop = startNonOverlappingInterval({
    initialDelayMs: intervalMs,
    intervalMs,
    run: async () => {
      if (!(await renew())) {
        ended.abort();
      }
    },
    // The next renewal may still land before the row counts as silent.
    onError: (error) =>
      observeFailure(error, { sink: HEARTBEAT_FAILED_SINK, ctx }),
  });
  try {
    await work(AbortSignal.any([signal, ended.signal]));
  } finally {
    await stop();
  }
};

export const createDocumentRunQueue = <
  Name extends BullMqQueueName,
  Kind extends SafeIdType,
  Claimed,
  ErrorCode extends string,
  Context,
  Db,
  Row extends DocumentRunQueuedRow<Kind>,
>(
  spec: DocumentRunQueueSpec<Name, Kind, Claimed, ErrorCode, Context, Db, Row>,
) => {
  const { jobs, limits, workerContext } = spec;
  const { name, contractVersion, getQueue, runJob } = jobs;
  if (limits.runTimeoutMs >= limits.stuckRunningMs) {
    panic(
      `${name}: a run's time budget must end before its row counts as stuck`,
    );
  }

  const thrownErrorCode =
    spec.thrownErrorCode ?? (() => DOCUMENT_RUN_INTERNAL_ERROR);

  /** Execute a claimed run and own its failure write. */
  const executeClaimed = async ({
    actor,
    admission,
    claimed,
    context,
    execute,
    signal,
  }: ExecuteClaimedArgs<Kind, Claimed, ErrorCode, Context>): Promise<void> => {
    const outcome = await Result.tryPromise({
      try: async () =>
        await execute({
          actor,
          admission,
          run: claimed,
          context,
          deadline: () =>
            AbortSignal.any([signal, AbortSignal.timeout(limits.runTimeoutMs)]),
        }),
      catch: (cause) => cause,
    });
    if (Result.isError(outcome)) {
      observeFailure(outcome.error, {
        sink: RUN_FAILED_SINK,
        ctx: {
          queue: name,
          runId: actor.runId,
          workspaceId: actor.workspaceId,
        },
      });
      await spec.fail({
        actor,
        errorCode: thrownErrorCode(outcome.error),
        context,
      });
      return;
    }
    if (outcome.value !== null) {
      await spec.fail({ actor, errorCode: outcome.value, context });
    }
  };

  /**
   * Claim the run, execute it, and own its failure write, so the failure path
   * is the same whether the execution returned a code or threw. A success is
   * the execution's own terminal write.
   */
  const processRun = async ({
    actor,
    admission,
    context = workerContext,
    execute = spec.execute,
    signal = new AbortController().signal,
    heartbeatIntervalMs = HEARTBEAT_INTERVAL_MS,
  }: ProcessArgs<Kind, Claimed, ErrorCode, Context>): Promise<void> => {
    const claimed = await spec.claim({ actor, context });
    if (claimed === null) {
      return;
    }
    const run = { actor, admission, claimed, context, execute };
    const { heartbeat } = spec;
    if (heartbeat === undefined) {
      await executeClaimed({ ...run, signal });
      return;
    }
    await withHeartbeat({
      renew: async () => await heartbeat.renew(actor),
      intervalMs: heartbeatIntervalMs,
      signal,
      ctx: { queue: name, runId: actor.runId, workspaceId: actor.workspaceId },
      work: async (runSignal) =>
        await executeClaimed({ ...run, signal: runSignal }),
    });
  };

  const reconcileQueued = async ({
    db,
    queue = getQueue(),
    context = workerContext,
  }: ReconcileQueuedArgs<Db, Context>): Promise<
    Result<ReconcileQueuedRunsResult, DocumentRunReconcileError>
  > => {
    const { admitQueued } = spec;
    return await Result.tryPromise({
      try: async () =>
        await reconcileQueuedRuns({
          queue,
          readPage: async (cursor: Row | null) =>
            await spec.readQueuedPage(db, cursor),
          runJob,
          ...(admitQueued === undefined
            ? {}
            : {
                admit: async (run: Row) =>
                  await admitQueued({ db, run, context }),
              }),
        }),
      catch: (cause) => {
        observeFailure(cause, {
          sink: RECONCILE_FAILED_SINK,
          ctx: { queue: name },
        });
        return new DocumentRunReconcileError({
          message: `${name} reconciliation failed`,
          cause,
        });
      },
    });
  };

  const reconcileStuck = async ({
    db,
    context = workerContext,
  }: ReconcileStuckArgs<Db, Context>): Promise<number> =>
    await spec.failStuck({
      db,
      context,
      stuck: {
        runningMs: limits.stuckRunningMs,
        silentMs: HEARTBEAT_SILENT_MS,
        queuedMs: limits.stuckQueuedMs,
      },
    });

  const { retention } = spec;
  /** Deletes the rows past the feature's retention; null when it has none. */
  const deleteEnded =
    retention === undefined
      ? null
      : async ({ db }: { db: Db }): Promise<number> =>
          await retention.deleteEnded({ db, endedMs: retention.endedMs });

  const delivery = {
    name,
    contractVersion,
    actionKind: spec.actionKind,
    actor: spec.actor,
    processRun,
  };

  const initWorker = () =>
    startDocumentRunWorker({
      ...delivery,
      concurrency: spec.concurrency ?? WORKER_CONCURRENCY,
      markFailed: async (actor) => {
        // BullMQ also fails a job whose lock lapsed while its worker goes on.
        // A heartbeat tells that apart from a lost worker, so the sweep
        // closes such a run.
        if (spec.heartbeat !== undefined) {
          return;
        }
        await spec.fail({
          actor,
          errorCode: DOCUMENT_RUN_INTERNAL_ERROR,
          context: workerContext,
        });
      },
    });

  return {
    name,
    limits,
    processRun,
    /** One delivery as the worker takes it, for a test that drives it. */
    processJob: async (
      args: Pick<ProcessDocumentRunJobArgs<Name, Kind>, "job" | "slot">,
    ): Promise<void> => await processDocumentRunJob({ ...delivery, ...args }),
    reconcileQueued,
    reconcileStuck,
    deleteEnded,
    initWorker,
  };
};
