import { panic, Result } from "better-result";
import { sql } from "drizzle-orm";
import { setTimeout as sleep } from "node:timers/promises";

import {
  BackfillHeldError,
  createScriptBackfillRuntime,
} from "@/api/db/backfill-runtime";
import type { ScopedDb } from "@/api/db/safe-db-types";
import { getCaseLawIngestionDb } from "@/api/lib/case-law-ingestion-db";
import { executedRows } from "@/api/lib/db/executed-rows";
import {
  CORPUS_PROJECTION_REVISION_SWEEP_MAX_BATCH,
  supersededCorpusIndexProjectionRevisionsDeleteSql,
} from "@/api/lib/legal-search/corpus-index-projection-revision";
import { isPgError, PG_ERROR } from "@/api/lib/pg-error";
import {
  logSchedulerBackfillStatus,
  SCHEDULER_BACKFILL_IDS,
  schedulerBackfillConfig,
} from "@/api/lib/scheduler/backfill-config";
import {
  type SchedulerTask,
  SchedulerTaskFailure,
} from "@/api/lib/scheduler/types";
import { recordSystemAudit } from "@/api/lib/system-audit/record";
import { isRecord } from "@/api/lib/type-guards";

export const SWEEP_CORPUS_PROJECTION_REVISIONS_TASK =
  "corpusIndex.sweepSupersededRevisions" as const;

const RUN_BUDGET_MS = 45_000;
// Leave room for a governed indicator read and one bounded delete.
const BATCH_START_RESERVE_MS = 10_000;
const BATCH_STATEMENT_TIMEOUT_MS = 5000;
const BATCH_LOCK_TIMEOUT_MS = 1000;

/**
 * What one batch did. `contended`: a row it chose was locked past the lock
 * timeout (the fenced prune deleting the same rows); nothing was deleted and
 * the next run takes them.
 */
export type CorpusProjectionRevisionSweepBatch =
  { type: "deleted"; deleted: number } | { type: "contended" };

/**
 * Delete one batch of superseded revision rows as the ingestion role, the only
 * role granted DELETE on them, under its own statement and lock timeouts.
 */
export const sweepSupersededCorpusProjectionRevisions = async (
  ingestionDb: ScopedDb,
  limit: number,
): Promise<
  Result<CorpusProjectionRevisionSweepBatch, SchedulerTaskFailure>
> => {
  const swept = await Result.tryPromise({
    try: async () =>
      await ingestionDb(async (tx) => {
        await tx.execute(sql`
          SELECT set_config('statement_timeout', ${`${String(BATCH_STATEMENT_TIMEOUT_MS)}ms`}, true),
                 set_config('lock_timeout', ${`${String(BATCH_LOCK_TIMEOUT_MS)}ms`}, true)
        `);
        return executedRows(
          await tx.execute(
            supersededCorpusIndexProjectionRevisionsDeleteSql(limit),
          ),
        ).find(isRecord)?.["deleted"];
      }),
    catch: (cause: unknown) => cause,
  });
  if (swept.isErr()) {
    return isPgError(swept.error, PG_ERROR.LOCK_NOT_AVAILABLE)
      ? Result.ok({ type: "contended" } as const)
      : Result.err(
          new SchedulerTaskFailure({
            message: "Superseded corpus projection revision batch failed",
            cause: swept.error,
          }),
        );
  }
  const deleted = swept.value;
  if (
    typeof deleted !== "number" ||
    !Number.isSafeInteger(deleted) ||
    deleted < 0 ||
    deleted > limit
  ) {
    return panic("Invalid superseded revision sweep result");
  }
  return Result.ok({ type: "deleted", deleted } as const);
};

type RevisionSweepOptions = {
  createRuntime?: typeof createScriptBackfillRuntime;
  ingestionDb?: ScopedDb;
  clock?: () => number;
};

/**
 * Keep `corpus_index_projection_revisions` at about one row per generation.
 * Every projection transaction appends a row and readers only ever take the
 * latest, so without this sweep the table grows with every write. Batches run
 * under the database-load governor; a run stops when nothing is left, when a
 * batch is contended, or at its budget, which schedules a continuation.
 */
export const createCorpusProjectionRevisionSweepTask =
  ({
    createRuntime = createScriptBackfillRuntime,
    ingestionDb,
    clock = () => performance.now(),
  }: RevisionSweepOptions = {}): SchedulerTask =>
  async ({
    db,
    logger,
    runId,
    signal,
    scheduleContinuation,
    dueAt,
  }): Promise<Result<void, SchedulerTaskFailure>> => {
    const deadline = clock() + RUN_BUDGET_MS;
    signal.throwIfAborted();
    const boundedSignal = AbortSignal.any([
      signal,
      AbortSignal.timeout(RUN_BUDGET_MS),
    ]);
    const healthConfig = schedulerBackfillConfig();
    const maxBatchesPerRun = RUN_BUDGET_MS / healthConfig.minSleepMs;
    const runtime = createRuntime({
      db,
      name: SCHEDULER_BACKFILL_IDS.projectionRevisions,
      tableName: "corpus_index_projection_revisions",
      initialSize: CORPUS_PROJECTION_REVISION_SWEEP_MAX_BATCH,
      config: {
        ...healthConfig,
        minSize: 500,
        maxSize: CORPUS_PROJECTION_REVISION_SWEEP_MAX_BATCH,
        batchStatementTimeoutMs: BATCH_STATEMENT_TIMEOUT_MS,
        batchLockTimeoutMs: BATCH_LOCK_TIMEOUT_MS,
      },
      observeStatus: logSchedulerBackfillStatus,
      reporting: "changes",
      statementTimeoutPolicy: "fail",
    });
    const outcome = await Result.tryPromise({
      try: async (): Promise<Result<void, SchedulerTaskFailure>> => {
        try {
          for (let batch = 0; batch < maxBatchesPerRun; batch += 1) {
            if (clock() + BATCH_START_RESERVE_MS >= deadline) {
              scheduleContinuation(dueAt.claimedAtDate());
              return Result.ok();
            }
            boundedSignal.throwIfAborted();
            const result = await runtime.step(async ({ tx, size }) => {
              boundedSignal.throwIfAborted();
              const swept = await sweepSupersededCorpusProjectionRevisions(
                ingestionDb ?? getCaseLawIngestionDb(),
                size,
              );
              if (swept.isOk()) {
                await recordSystemAudit(
                  tx,
                  "system:corpus-projection-revision-sweep",
                  {
                    subject: runId,
                    counts: {
                      deletedRevisions:
                        swept.value.type === "deleted"
                          ? swept.value.deleted
                          : 0,
                    },
                  },
                );
              }
              return {
                cursor: null,
                done:
                  swept.isErr() ||
                  swept.value.type === "contended" ||
                  swept.value.deleted < size,
                value: swept,
              };
            });
            if (result.value.isErr()) {
              return Result.err(result.value.error);
            }
            const swept = result.value.value;
            logger.info("scheduler.corpus_projection_revisions_swept", {
              "corpusProjectionRevisions.outcome": swept.type,
              "corpusProjectionRevisions.deleted":
                swept.type === "deleted" ? swept.deleted : 0,
            });
            if (result.done) {
              return Result.ok();
            }
            if (clock() + result.sleepMs + BATCH_START_RESERVE_MS >= deadline) {
              scheduleContinuation(dueAt.claimedAtDate());
              return Result.ok();
            }
            await sleep(result.sleepMs, undefined, { signal: boundedSignal });
          }
          scheduleContinuation(dueAt.claimedAtDate());
          return Result.ok();
        } finally {
          await runtime.close();
        }
      },
      catch: (cause: unknown) => cause,
    });
    if (outcome.isOk()) {
      return outcome.value;
    }
    if (outcome.error instanceof BackfillHeldError) {
      logger.info("scheduler.corpus_projection_revision_sweep_held");
      return Result.ok();
    }
    return Result.err(
      new SchedulerTaskFailure({
        message: "Superseded corpus projection revision sweep failed",
        cause: outcome.error,
      }),
    );
  };

export const sweepCorpusProjectionRevisionsTask =
  createCorpusProjectionRevisionSweepTask();
