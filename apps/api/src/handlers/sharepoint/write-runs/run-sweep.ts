/**
 * What the reconcile sweep reads and closes among background writes to
 * SharePoint: runs that will not start, runs that lost their worker, and
 * ended runs past their retention. The queue is `run-queue.ts`.
 */
import { and, asc, eq, isNotNull, sql } from "drizzle-orm";

import { SHAREPOINT_WRITE_RUN_STATUS } from "@stll/api-contract/sharepoint";

import { sharepointWriteRuns } from "@/api/db/schema";
import {
  changeRunRows,
  runStatusIsItsOwnRecord,
} from "@/api/handlers/sharepoint/write-runs/run-record";
import type { SafeId } from "@/api/lib/branded-types";
import { createTimestampIdCursorCodec } from "@/api/lib/db-pagination";
import { withAggregateTransaction } from "@/api/lib/db/aggregate-lock";
import { readLeading } from "@/api/lib/db/read-bounded";
import { TRANSITIONS } from "@/api/lib/db/transition-specs";
import { transitionBatch } from "@/api/lib/db/transitions";
import {
  RECONCILE_SCAN_PAGE_SIZE,
  reconcileCursorTimestamp,
} from "@/api/lib/queue-reconcile-scan";
import type { StuckRunAges } from "@/api/lib/queue/document-run-queue";
import { brandPersistedSharepointWriteRunId } from "@/api/lib/safe-id-boundaries";
import type { SchedulerDb } from "@/api/lib/scheduler/types";

/** Runs one sweep closes for each reason; the next sweep takes the rest. */
const STUCK_BATCH = 100;
/** Ended runs one sweep deletes. */
const RETENTION_BATCH = 500;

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

/** The next page of runs still waiting for a worker, oldest first. */
export const readQueuedSharepointWriteRuns = async (
  db: SchedulerDb,
  after: QueuedRun | null,
): Promise<QueuedRun[]> =>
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

const MS_PER_SECOND = 1000;

/**
 * Ends queued runs that will not start as refused: those no worker took in
 * time, and those whose member is gone. They sent nothing.
 */
const refuseUnstarted = async (
  db: SchedulerDb,
  { queuedMs }: StuckRunAges,
): Promise<number> => {
  const { queued, refused } = SHAREPOINT_WRITE_RUN_STATUS;
  const waiting = await readLeading(
    db
      .select({ id: sharepointWriteRuns.id })
      .from(sharepointWriteRuns)
      .where(
        and(
          eq(sharepointWriteRuns.status, queued),
          sql`(${sharepointWriteRuns.requestedBy} IS NULL OR ${sharepointWriteRuns.createdAt} < now() - make_interval(secs => ${queuedMs / MS_PER_SECOND}))`,
        ),
      )
      .orderBy(asc(sharepointWriteRuns.createdAt), asc(sharepointWriteRuns.id)),
    STUCK_BATCH,
  );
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
        recordTransitionAuditEvent: runStatusIsItsOwnRecord,
      }),
  );
  return closed.length;
};

/**
 * Ends runs that outlived their worker as `unknown`: the file may hold the
 * version. They are never handed to a worker again.
 */
const closeAbandoned = async (
  db: SchedulerDb,
  { runningMs, silentMs }: StuckRunAges,
): Promise<number> => {
  const { running, unknown } = SHAREPOINT_WRITE_RUN_STATUS;
  const abandoned = await readLeading(
    db
      .select({ id: sharepointWriteRuns.id })
      .from(sharepointWriteRuns)
      .where(
        and(
          eq(sharepointWriteRuns.status, running),
          sql`(${sharepointWriteRuns.heartbeatAt} < now() - make_interval(secs => ${silentMs / MS_PER_SECOND}) OR ${sharepointWriteRuns.startedAt} < now() - make_interval(secs => ${runningMs / MS_PER_SECOND}))`,
        ),
      )
      .orderBy(
        asc(sharepointWriteRuns.heartbeatAt),
        asc(sharepointWriteRuns.id),
      ),
    STUCK_BATCH,
  );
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
        recordTransitionAuditEvent: runStatusIsItsOwnRecord,
      }),
  );
  return closed.length;
};

/** Closes both kinds of run no worker carries out any more; how many. */
export const failStuckSharepointWriteRuns = async ({
  db,
  stuck,
}: {
  db: SchedulerDb;
  stuck: StuckRunAges;
}): Promise<number> =>
  (await closeAbandoned(db, stuck)) + (await refuseUnstarted(db, stuck));

/** Deletes runs that ended longer ago than they are kept. */
export const deleteEndedSharepointWriteRuns = async ({
  db,
  endedMs,
}: {
  db: SchedulerDb;
  endedMs: number;
}): Promise<number> => {
  const expired = await readLeading(
    db
      .select({ id: sharepointWriteRuns.id })
      .from(sharepointWriteRuns)
      .where(
        and(
          isNotNull(sharepointWriteRuns.finishedAt),
          sql`${sharepointWriteRuns.finishedAt} < now() - make_interval(secs => ${endedMs / MS_PER_SECOND})`,
        ),
      )
      .orderBy(
        asc(sharepointWriteRuns.finishedAt),
        asc(sharepointWriteRuns.id),
      ),
    RETENTION_BATCH,
  );
  if (expired.length === 0) {
    return 0;
  }
  return await withAggregateTransaction(
    db,
    async (tx) =>
      await changeRunRows(tx, {
        type: "delete",
        runIds: expired.map(({ id }) => id),
      }),
  );
};
