import { panic, Result, TaggedError } from "better-result";
import { and, eq, inArray, isNull, lte, notExists, or, sql } from "drizzle-orm";

import type { rootDb } from "@/api/db/root";
import {
  extractionRuns,
  fields,
  waitingExtractionStarts,
} from "@/api/db/schema";
import type { ExtractionRunScope } from "@/api/db/schema";
import { setSharedLockTimeout } from "@/api/db/shared-pool-timeouts";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  lockWorkspaceLifecycle,
  withAggregateLock,
  withAggregateTransaction,
} from "@/api/lib/db/aggregate-lock";
import { readExtractionRunPhase } from "@/api/lib/extraction-runs/phase";
import type { ExtractionRunPhase } from "@/api/lib/extraction-runs/phase";
import { createWaitingStartStore } from "@/api/lib/extraction-runs/waiting-starts";

const ACTIVE_EXTRACTION_RUN_STATUSES = [
  "planning",
  "running",
  "finalizing",
] as const;

/** Past it the start fails and lets go of the matter; nothing is recorded. */
const RECORD_RUN_LOCK_WAIT_MS = 5000;

export type ExtractionRunDb = typeof rootDb;

export type ExtractionRunKey = {
  id: SafeId<"extractionRun">;
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
};

type CreateExtractionRunOptions = ExtractionRunKey & {
  requestedBy: SafeId<"user">;
  scope: ExtractionRunScope;
};

type StartExtractionRunOptions = ExtractionRunKey & {
  total: number;
};

type SyncExtractionRunProgressOptions = ExtractionRunKey & {
  completed: number;
  total: number;
};

type FinishExtractionRunOptions = ExtractionRunKey & {
  errorCode?: string;
};

export type FailExtractionRunOptions = FinishExtractionRunOptions & {
  /** The transaction it belongs to, when it is one step of a larger write. */
  tx?: Pick<ExtractionRunDb, "update">;
};

type EndAbandonedExtractionRunsOptions = {
  /** Only a run nothing was written to since then. */
  before: Date;
  /** Whether the run still holds its matter; failing to tell ends nothing. */
  holdsMatter: (run: ExtractionRunKey) => Promise<boolean>;
  /** The run has ended, for whoever still watches it. */
  announce: (workspaceId: SafeId<"workspace">) => void;
  limit: number;
};

/** A run is recorded before its first job, so its workers always find it. */
class ExtractionRunUnseenError extends TaggedError("ExtractionRunUnseenError")<{
  message: string;
}> {}

/**
 * Whether the run still goes on, for a worker about to claim cells in `tx`.
 * Until `tx` ends nobody ends the run from outside, and its claims then speak
 * for it. A run that `tx` cannot see is a fault, not an ended run.
 */
export const joinActiveRun = async (
  tx: Pick<Transaction, "execute" | "select">,
  id: SafeId<"extractionRun">,
): Promise<Result<boolean, ExtractionRunUnseenError>> => {
  await withAggregateLock({
    aggregate: "extractionRun",
    id,
    mode: "shared",
    tx,
  });
  // A statement of its own: it sees who ended the run while the lock waited.
  const [run] = await tx
    .select({ status: extractionRuns.status })
    .from(extractionRuns)
    .where(eq(extractionRuns.id, id))
    .limit(1);
  if (run === undefined) {
    return Result.err(
      new ExtractionRunUnseenError({
        message: "The worker cannot see the run it works for",
      }),
    );
  }
  return Result.ok(
    ACTIVE_EXTRACTION_RUN_STATUSES.some((active) => active === run.status),
  );
};

const runKeyPredicate = ({
  id,
  organizationId,
  workspaceId,
}: ExtractionRunKey) =>
  and(
    eq(extractionRuns.id, id),
    eq(extractionRuns.organizationId, organizationId),
    eq(extractionRuns.workspaceId, workspaceId),
  );

/**
 * Fail the runs whose workers are gone for good: no claim on the matter, no
 * claimed cell, no start that comes back to them. Age alone ends nothing.
 * Answers how many it ended.
 */
const endAbandonedRuns = async (
  db: ExtractionRunDb,
  { announce, before, holdsMatter, limit }: EndAbandonedExtractionRunsOptions,
): Promise<number> => {
  let count = 0;
  const isAbandoned = and(
    inArray(extractionRuns.status, ACTIVE_EXTRACTION_RUN_STATUSES),
    // oxlint-disable-next-line no-truncated-timestamp-comparison/no-truncated-timestamp-comparison -- cutoff read from the caller's clock, never round-tripped through the database
    lte(extractionRuns.updatedAt, before),
    notExists(
      db
        .select({ id: waitingExtractionStarts.id })
        .from(waitingExtractionStarts)
        .where(eq(waitingExtractionStarts.id, extractionRuns.id)),
    ),
    // Only a pending cell is claimed, and those of a matter are indexed.
    notExists(
      db
        .select({ id: fields.id })
        .from(fields)
        .where(
          and(
            eq(fields.workspaceId, extractionRuns.workspaceId),
            sql`${fields.content}->>'type' = 'pending'`,
            eq(fields.ownerRunId, sql`${extractionRuns.id}::text`),
          ),
        ),
    ),
  );
  const runs = await db
    .select({
      id: extractionRuns.id,
      organizationId: extractionRuns.organizationId,
      workspaceId: extractionRuns.workspaceId,
    })
    .from(extractionRuns)
    .where(isAbandoned)
    .orderBy(extractionRuns.updatedAt)
    .limit(limit);
  for (const run of runs) {
    if (await holdsMatter(run)) {
      continue;
    }
    // db-await-in-loop: one short transaction for each of a bounded few.
    const ended = await withAggregateTransaction(db, async (tx) => {
      const { status } = await withAggregateLock({
        aggregate: "extractionRun",
        id: run.id,
        tx,
        wait: "nowait",
      });
      // A worker is claiming cells for it this very moment.
      if (status !== "locked") {
        return [];
      }
      // Looks again: no worker can claim a cell for the run from here on.
      // audit: skip - the run's own bookkeeping; the start was recorded.
      return await tx
        .update(extractionRuns)
        .set({
          errorCode: "ExtractionRunAbandoned",
          finishedAt: new Date(),
          status: "failed",
        })
        .where(and(runKeyPredicate(run), isAbandoned))
        .returning({ id: extractionRuns.id });
    });
    if (ended.length > 0) {
      count += 1;
      announce(run.workspaceId);
    }
  }
  return count;
};

const requireNonnegativeInteger = (value: number, label: string): number => {
  if (!Number.isSafeInteger(value) || value < 0) {
    return panic(`${label} must be a nonnegative safe integer`);
  }
  return value;
};

const normalizeErrorCode = (errorCode: string | undefined): string =>
  (errorCode ?? "ExtractionRunFailed").slice(0, 128);

export type ExtractionRunStore = ReturnType<typeof createExtractionRunStore>;

/**
 * The transitions a run's starter performs before any worker holds the run:
 * create it, then start, skip or fail it, or keep it waiting behind another.
 * Progress, completion and reconciliation belong to the workers.
 */
export type ExtractionRunStartStore = Pick<
  ExtractionRunStore,
  "create" | "fail" | "skip" | "start"
> & {
  waitingStarts: Pick<ExtractionRunStore["waitingStarts"], "keep">;
};

/**
 * Postgres lifecycle store for extraction orchestration. Every mutation is
 * tenant-keyed and terminal states are immutable. Progress accepts absolute
 * Redis SCARD snapshots and advances monotonically, so repeated or out-of-order
 * delivery cannot double-count or move a run backwards.
 *
 * Built over the connection its caller owns: the workflow workers construct
 * one from the host's connection when they start.
 */
export const createExtractionRunStore = (db: ExtractionRunDb) => {
  const fail = async ({
    errorCode,
    id,
    organizationId,
    tx = db,
    workspaceId,
  }: FailExtractionRunOptions): Promise<void> => {
    await tx
      .update(extractionRuns)
      .set({
        errorCode: normalizeErrorCode(errorCode),
        finishedAt: new Date(),
        status: "failed",
      })
      .where(
        and(
          runKeyPredicate({ id, organizationId, workspaceId }),
          inArray(extractionRuns.status, ACTIVE_EXTRACTION_RUN_STATUSES),
        ),
      );
  };

  return {
    fail,
    waitingStarts: createWaitingStartStore(db, { failRun: fail }),

    /**
     * Record the run, or find how far it got when a waiting start is tried again:
     * the phase says whether it may be planned. Recorded under the matter's key:
     * who changes a column with its cells sees the run, or the run, which reads
     * the columns only after this, sees the change.
     */
    create: async ({
      id,
      organizationId,
      requestedBy,
      scope,
      workspaceId,
    }: CreateExtractionRunOptions): Promise<ExtractionRunPhase> => {
      await withAggregateTransaction(db, async (tx) => {
        await setSharedLockTimeout(tx, RECORD_RUN_LOCK_WAIT_MS);
        await lockWorkspaceLifecycle(tx, workspaceId);
        await tx
          .insert(extractionRuns)
          .values({ id, organizationId, requestedBy, scope, workspaceId })
          .onConflictDoNothing();
      });
      const phase = await readExtractionRunPhase(db, {
        id,
        organizationId,
        workspaceId,
      });
      return phase ?? panic("A recorded run must be readable");
    },

    /**
     * Every job of the run is in the queue. Written once, whatever the workers
     * reported or finished meanwhile.
     */
    start: async ({
      id,
      organizationId,
      total,
      workspaceId,
    }: StartExtractionRunOptions): Promise<void> => {
      const validatedTotal = requireNonnegativeInteger(total, "total");
      await db
        .update(extractionRuns)
        .set({
          jobsQueuedAt: new Date(),
          startedAt: sql`COALESCE(${extractionRuns.startedAt}, NOW())`,
          status: sql`CASE
          WHEN ${extractionRuns.status} = 'planning' THEN 'running'
          ELSE ${extractionRuns.status}
        END`,
          // A run whose rest was queued later may have gained documents.
          total: sql`GREATEST(${extractionRuns.completed}, ${validatedTotal}::integer)`,
        })
        .where(
          and(
            runKeyPredicate({ id, organizationId, workspaceId }),
            isNull(extractionRuns.jobsQueuedAt),
          ),
        );
    },

    syncProgress: async ({
      completed,
      id,
      organizationId,
      total,
      workspaceId,
    }: SyncExtractionRunProgressOptions): Promise<void> => {
      const validatedTotal = requireNonnegativeInteger(total, "total");
      const validatedCompleted = requireNonnegativeInteger(
        completed,
        "completed",
      );
      const boundedCompleted = Math.min(validatedCompleted, validatedTotal);
      await db
        .update(extractionRuns)
        .set({
          completed: sql`GREATEST(${extractionRuns.completed}, ${boundedCompleted})`,
          startedAt: sql`COALESCE(${extractionRuns.startedAt}, NOW())`,
          status: sql`CASE
          WHEN GREATEST(${extractionRuns.completed}, ${boundedCompleted}) >= ${validatedTotal}
          THEN 'finalizing'
          ELSE 'running'
        END`,
          total: validatedTotal,
        })
        .where(
          and(
            runKeyPredicate({ id, organizationId, workspaceId }),
            or(
              eq(extractionRuns.status, "planning"),
              and(
                eq(extractionRuns.total, validatedTotal),
                inArray(extractionRuns.status, ["running", "finalizing"]),
              ),
            ),
          ),
        );
    },

    complete: async (run: ExtractionRunKey): Promise<void> => {
      await db
        .update(extractionRuns)
        .set({
          completed: sql`${extractionRuns.total}`,
          finishedAt: new Date(),
          status: sql`CASE
          WHEN ${extractionRuns.errorCode} IS NULL THEN 'completed'
          ELSE 'failed'
        END`,
        })
        .where(
          and(
            runKeyPredicate(run),
            inArray(extractionRuns.status, ["running", "finalizing"]),
          ),
        );
    },

    recordFailure: async ({
      errorCode,
      id,
      organizationId,
      workspaceId,
    }: FinishExtractionRunOptions): Promise<void> => {
      const normalizedErrorCode = normalizeErrorCode(errorCode);
      await db
        .update(extractionRuns)
        .set({
          errorCode: sql`COALESCE(${extractionRuns.errorCode}, ${normalizedErrorCode})`,
        })
        .where(
          and(
            runKeyPredicate({ id, organizationId, workspaceId }),
            inArray(extractionRuns.status, ACTIVE_EXTRACTION_RUN_STATUSES),
          ),
        );
    },

    skip: async (run: ExtractionRunKey): Promise<void> => {
      await db
        .update(extractionRuns)
        .set({ finishedAt: new Date(), status: "skipped" })
        .where(
          and(runKeyPredicate(run), eq(extractionRuns.status, "planning")),
        );
    },

    endAbandoned: async (
      options: EndAbandonedExtractionRunsOptions,
    ): Promise<number> => await endAbandonedRuns(db, options),
  };
};
