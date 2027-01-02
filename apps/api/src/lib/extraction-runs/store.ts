import { panic } from "better-result";
import { and, eq, inArray, isNull, lte, or, sql } from "drizzle-orm";

import type { rootDb } from "@/api/db/root";
import { extractionRuns } from "@/api/db/schema";
import type { ExtractionRunScope } from "@/api/db/schema";
import { setSharedLockTimeout } from "@/api/db/shared-pool-timeouts";
import type { SafeId } from "@/api/lib/branded-types";
import {
  lockWorkspaceLifecycle,
  withAggregateTransaction,
} from "@/api/lib/db/aggregate-lock";
import { readExtractionRunPhase } from "@/api/lib/extraction-runs/phase";
import type { ExtractionRunPhase } from "@/api/lib/extraction-runs/phase";
import { createWaitingStartStore } from "@/api/lib/extraction-runs/waiting-starts";
import { brandPersistedWorkspaceId } from "@/api/lib/safe-id-boundaries";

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

type FailActiveExtractionRunsOptions = {
  errorCode: string;
  workspaceId: SafeId<"workspace">;
};

type ListStaleActiveWorkspaceIdsOptions = {
  before: Date;
  limit: number;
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

    failActiveForWorkspace: async ({
      errorCode,
      workspaceId,
    }: FailActiveExtractionRunsOptions): Promise<void> => {
      await db
        .update(extractionRuns)
        .set({
          errorCode: normalizeErrorCode(errorCode),
          finishedAt: new Date(),
          status: "failed",
        })
        .where(
          and(
            eq(extractionRuns.workspaceId, workspaceId),
            inArray(extractionRuns.status, ACTIVE_EXTRACTION_RUN_STATUSES),
          ),
        );
    },

    listStaleActiveWorkspaceIds: async ({
      before,
      limit,
    }: ListStaleActiveWorkspaceIdsOptions): Promise<SafeId<"workspace">[]> => {
      const validatedLimit = requireNonnegativeInteger(limit, "limit");
      if (validatedLimit === 0) {
        return [];
      }
      const rows = await db
        .selectDistinct({ workspaceId: extractionRuns.workspaceId })
        .from(extractionRuns)
        .where(
          and(
            inArray(extractionRuns.status, ACTIVE_EXTRACTION_RUN_STATUSES),
            // oxlint-disable-next-line no-truncated-timestamp-comparison/no-truncated-timestamp-comparison -- cutoff read from the caller's clock, never round-tripped through the database
            lte(extractionRuns.updatedAt, before),
          ),
        )
        .limit(validatedLimit);
      return rows.map((row) => brandPersistedWorkspaceId(row.workspaceId));
    },
  };
};
