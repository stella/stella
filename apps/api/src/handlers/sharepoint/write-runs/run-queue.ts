/**
 * Queue identity of background writes to SharePoint: the job, its handoff,
 * and the sweep over runs no job drives any more. The worker is `worker.ts`.
 *
 * A run is carried out at most once: one job attempt, and only a `queued` run
 * can be claimed. A write that was sent and never answered may have landed, so
 * nothing repeats it.
 */
import { Result } from "better-result";
import { and, asc, eq, inArray, isNotNull, sql } from "drizzle-orm";

import {
  SHAREPOINT_WRITE_RUN_LIMIT_MS,
  SHAREPOINT_WRITE_RUN_STATUS,
} from "@stll/api-contract/sharepoint";
import { DAY_IN_MS } from "@stll/time";

import { sharepointWriteRuns } from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";
import { createBullMqJobId } from "@/api/lib/bullmq-job-id";
import { createLazyBullMqQueue } from "@/api/lib/bullmq-queue";
import type { RequeueableQueue } from "@/api/lib/bullmq-requeue";
import { createTimestampIdCursorCodec } from "@/api/lib/db-pagination";
import { withAggregateTransaction } from "@/api/lib/db/aggregate-lock";
import { TRANSITIONS } from "@/api/lib/db/transition-specs";
import { transitionBatch } from "@/api/lib/db/transitions";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import {
  RECONCILE_SCAN_PAGE_SIZE,
  reconcileCursorTimestamp,
  reconcileQueuedRuns,
} from "@/api/lib/queue-reconcile-scan";
import type { ReconcileQueuedRunsResult } from "@/api/lib/queue-reconcile-scan";
import { brandPersistedSharepointWriteRunId } from "@/api/lib/safe-id-boundaries";
import type { SchedulerTaskContext } from "@/api/lib/scheduler/types";
import { withTimeout } from "@/api/lib/with-timeout";

export const SHAREPOINT_WRITE_RUN_QUEUE_NAME = "sharepoint-write-runs";
const JOB_NAME = "write-to-sharepoint";
const JOB_ATTEMPTS = 1;
const HANDOFF_TIMEOUT_MS = 2000;

/** The worker stops a run that takes longer. */
export const RUN_TIMEOUT_MS = SHAREPOINT_WRITE_RUN_LIMIT_MS.running;
/** How often a worker renews the heartbeat of the run it carries out. */
export const HEARTBEAT_INTERVAL_MS = 30_000;
/** A `running` run whose heartbeat is older than this has no worker left. */
const HEARTBEAT_STALE_MS = 3 * 60_000;
/** Nor has one still `running` after this, whatever its heartbeat says. */
const STUCK_RUNNING_MS = RUN_TIMEOUT_MS + 5 * 60_000;
/**
 * A run no worker took within this is refused, one still waiting for its
 * organization's turn included: nothing was sent.
 */
const STUCK_QUEUED_MS = SHAREPOINT_WRITE_RUN_LIMIT_MS.queued;
/** Runs one sweep closes for each reason; the next sweep takes the rest. */
const STUCK_BATCH = 100;
/** Ended runs are kept this long; the audit log keeps what they wrote. */
const RETENTION_MS = 30 * DAY_IN_MS;
/** Ended runs one sweep deletes. */
const RETENTION_BATCH = 500;

export type SharepointWriteRunJobData = {
  runId: string;
  workspaceId: string;
  organizationId: string;
  userId: string;
};

type EnqueueSharepointWriteRunArgs = {
  runId: SafeId<"sharepointWriteRun">;
  workspaceId: SafeId<"workspace">;
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
};

const getQueue = createLazyBullMqQueue<SharepointWriteRunJobData>({
  name: SHAREPOINT_WRITE_RUN_QUEUE_NAME,
  defaultJobOptions: {
    attempts: JOB_ATTEMPTS,
    removeOnComplete: 100,
    removeOnFail: 500,
  },
});

/** The run's id is the job's identity, so a repeated handoff adds no job. */
const runJob = ({
  runId,
  workspaceId,
  organizationId,
  userId,
}: EnqueueSharepointWriteRunArgs) => ({
  name: JOB_NAME,
  data: { runId, workspaceId, organizationId, userId },
  opts: { jobId: createBullMqJobId(workspaceId, runId) },
});

export const enqueueSharepointWriteRun = async (
  args: EnqueueSharepointWriteRunArgs,
): Promise<void> => {
  const { data, name, opts } = runJob(args);
  await getQueue().add(name, data, opts);
};

const HANDOFF_FAILED_SINK = failureSink({
  event: "sharepoint_write_run.handoff_failed",
  expected: [],
});

/**
 * Queues a committed run at once. The reconcile sweep owns eventual delivery:
 * a run the queue did not take stays queued and is handed over again.
 */
export const handoffCommittedSharepointWriteRun = async (
  args: EnqueueSharepointWriteRunArgs,
): Promise<void> => {
  const handedOff = await Result.tryPromise({
    try: async () =>
      await withTimeout(async () => await enqueueSharepointWriteRun(args), {
        label: "sharepoint-write-run.handoff",
        timeoutMs: HANDOFF_TIMEOUT_MS,
      }),
    catch: (cause) => cause,
  });
  if (Result.isError(handedOff)) {
    observeFailure(handedOff.error, {
      sink: HANDOFF_FAILED_SINK,
      ctx: { runId: args.runId, workspaceId: args.workspaceId },
    });
  }
};

const runCursor = createTimestampIdCursorCodec({
  column: sharepointWriteRuns.createdAt,
  brandId: brandPersistedSharepointWriteRunId,
});

type QueuedRun = {
  createdCursor: string;
  id: SafeId<"sharepointWriteRun">;
  organizationId: SafeId<"organization">;
  requestedBy: string | null;
  workspaceId: SafeId<"workspace">;
};

type SweepDb = SchedulerTaskContext["db"];

/** Hands `queued` runs back to the queue when it holds no job for them. */
export const reconcileQueuedSharepointWriteRuns = async ({
  db,
  queue = getQueue(),
}: {
  db: Pick<SweepDb, "select">;
  queue?: RequeueableQueue<SharepointWriteRunJobData>;
}): Promise<ReconcileQueuedRunsResult> => {
  const readPage = async (after: QueuedRun | null) =>
    await db
      .select({
        createdCursor: runCursor.cursorValue,
        id: sharepointWriteRuns.id,
        organizationId: sharepointWriteRuns.organizationId,
        requestedBy: sharepointWriteRuns.requestedBy,
        workspaceId: sharepointWriteRuns.workspaceId,
      })
      .from(sharepointWriteRuns)
      .where(
        and(
          eq(sharepointWriteRuns.status, SHAREPOINT_WRITE_RUN_STATUS.queued),
          after === null
            ? undefined
            : runCursor.keysetAfter({
                cursor: {
                  timestamp: reconcileCursorTimestamp(after.createdCursor),
                  id: after.id,
                },
                idColumn: sharepointWriteRuns.id,
                direction: "ascending",
              }),
        ),
      )
      .orderBy(asc(sharepointWriteRuns.createdAt), asc(sharepointWriteRuns.id))
      .limit(RECONCILE_SCAN_PAGE_SIZE);
  return await reconcileQueuedRuns({ queue, readPage, runJob });
};

const MS_PER_SECOND = 1000;

/**
 * Ends queued runs that will not start as refused: those no worker took in
 * time, and those whose member is gone. They sent nothing.
 */
export const refuseUnstartedSharepointWriteRuns = async (
  db: SweepDb,
): Promise<number> => {
  const { queued, refused } = SHAREPOINT_WRITE_RUN_STATUS;
  const waiting = await db
    .select({ id: sharepointWriteRuns.id })
    .from(sharepointWriteRuns)
    .where(
      and(
        eq(sharepointWriteRuns.status, queued),
        sql`(${sharepointWriteRuns.requestedBy} IS NULL OR ${sharepointWriteRuns.createdAt} < now() - make_interval(secs => ${STUCK_QUEUED_MS / MS_PER_SECOND}))`,
      ),
    )
    .orderBy(asc(sharepointWriteRuns.createdAt), asc(sharepointWriteRuns.id))
    .limit(STUCK_BATCH);
  if (waiting.length === 0) {
    return 0;
  }
  const closed = await withAggregateTransaction(
    db,
    async (tx) =>
      await transitionBatch({
        tx,
        spec: TRANSITIONS.sharepointWriteRuns,
        ids: waiting.map(({ id }) => id),
        options: {
          from: [queued],
          to: refused,
          set: {
            finishedAt: new Date(),
            errorHttpCode: 503,
            errorMessage:
              "The write did not start; nothing was sent to SharePoint",
            errorHint: "Start it again.",
          },
        },
        // audit: skip - the run sent nothing and changed no document
        recordTransitionAuditEvent: () => undefined,
      }),
  );
  return closed.length;
};

/**
 * Ends runs that outlived their worker as `unknown`: the file may hold the
 * version. They are never handed to a worker again.
 */
export const closeAbandonedSharepointWriteRuns = async (
  db: SweepDb,
): Promise<number> => {
  const { running, unknown } = SHAREPOINT_WRITE_RUN_STATUS;
  const abandoned = await db
    .select({ id: sharepointWriteRuns.id })
    .from(sharepointWriteRuns)
    .where(
      and(
        eq(sharepointWriteRuns.status, running),
        sql`(${sharepointWriteRuns.heartbeatAt} < now() - make_interval(secs => ${HEARTBEAT_STALE_MS / MS_PER_SECOND}) OR ${sharepointWriteRuns.startedAt} < now() - make_interval(secs => ${STUCK_RUNNING_MS / MS_PER_SECOND}))`,
      ),
    )
    .orderBy(asc(sharepointWriteRuns.heartbeatAt), asc(sharepointWriteRuns.id))
    .limit(STUCK_BATCH);
  if (abandoned.length === 0) {
    return 0;
  }
  const closed = await withAggregateTransaction(
    db,
    async (tx) =>
      await transitionBatch({
        tx,
        spec: TRANSITIONS.sharepointWriteRuns,
        ids: abandoned.map(({ id }) => id),
        options: {
          from: [running],
          to: unknown,
          set: { finishedAt: new Date() },
        },
        // audit: skip - bookkeeping on the run; the document is unchanged by it
        recordTransitionAuditEvent: () => undefined,
      }),
  );
  return closed.length;
};

/** Deletes runs that ended longer ago than they are kept. */
export const deleteExpiredSharepointWriteRuns = async (
  db: SweepDb,
): Promise<number> => {
  const expired = await db
    .select({ id: sharepointWriteRuns.id })
    .from(sharepointWriteRuns)
    .where(
      and(
        isNotNull(sharepointWriteRuns.finishedAt),
        sql`${sharepointWriteRuns.finishedAt} < now() - make_interval(secs => ${RETENTION_MS / MS_PER_SECOND})`,
      ),
    )
    .orderBy(asc(sharepointWriteRuns.finishedAt), asc(sharepointWriteRuns.id))
    .limit(RETENTION_BATCH);
  if (expired.length === 0) {
    return 0;
  }
  const deleted = await withAggregateTransaction(
    db,
    async (tx) =>
      // audit: skip - expiry of the run's own bookkeeping; the write is audited on the document
      await tx
        .delete(sharepointWriteRuns)
        .where(
          inArray(
            sharepointWriteRuns.id,
            expired.map(({ id }) => id),
          ),
        )
        .returning({ id: sharepointWriteRuns.id }),
  );
  return deleted.length;
};
