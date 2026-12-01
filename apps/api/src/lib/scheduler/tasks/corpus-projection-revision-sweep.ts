import { panic, Result } from "better-result";
import { sql } from "drizzle-orm";
import { setTimeout as sleep } from "node:timers/promises";

import {
  BackfillHeldError,
  createScriptBackfillRuntime,
} from "@/api/db/backfill-runtime";
import type { IngestionScopedDb } from "@/api/db/safe-db-types";
import { setSharedTransactionTimeouts } from "@/api/db/shared-pool-timeouts";
import type { SafeId } from "@/api/lib/branded-types";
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
  type SchedulerTaskContext,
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
const INITIAL_BATCH_SIZE = 8;

/**
 * What one batch did. `contended`: a row it chose was locked past the lock
 * timeout (the fenced prune deleting the same rows); nothing was deleted and
 * the next run takes them.
 */
export type CorpusProjectionRevisionSweepBatch =
  { type: "deleted"; deleted: number } | { type: "contended" };

type SweepBatchOptions = {
  ingestionDb: IngestionScopedDb;
  limit: number;
  /** The scheduler run the batch's audit record names. */
  subject: SafeId<"schedulerJobRun">;
  /** Bounds the wait for the corpus schema lane, not only the work after it. */
  signal: AbortSignal;
  laneWaitMs: number;
};

/**
 * Delete one batch of superseded revision rows as the ingestion role, the only
 * role granted DELETE on them, under its own statement and lock timeouts. The
 * batch's audit record commits in the same transaction, so no deletion is
 * visible without it. A canceled statement throws so the backfill runtime can
 * shrink the next batch and defer the run.
 */
export const sweepSupersededCorpusProjectionRevisions = async ({
  ingestionDb,
  limit,
  subject,
  signal,
  laneWaitMs,
}: SweepBatchOptions): Promise<
  Result<CorpusProjectionRevisionSweepBatch, SchedulerTaskFailure>
> => {
  const swept = await Result.tryPromise({
    try: async () =>
      await ingestionDb(
        async (tx) => {
          await setSharedTransactionTimeouts(tx, {
            statementTimeoutMs: BATCH_STATEMENT_TIMEOUT_MS,
            lockTimeoutMs: BATCH_LOCK_TIMEOUT_MS,
          });
          // Prefer the ordered primary-key range to paths that read the heap
          // or build a bitmap for the whole range before applying the limit.
          await tx.execute(sql`
            SELECT set_config('enable_seqscan', 'off', true),
                   set_config('enable_bitmapscan', 'off', true)
          `);
          const deleted = executedRows(
            await tx.execute(
              supersededCorpusIndexProjectionRevisionsDeleteSql(limit),
            ),
          ).find(isRecord)?.["deleted"];
          if (
            typeof deleted !== "number" ||
            !Number.isSafeInteger(deleted) ||
            deleted < 0 ||
            deleted > limit
          ) {
            return panic("Invalid superseded revision sweep result");
          }
          await recordSystemAudit(
            tx,
            "system:corpus-projection-revision-sweep",
            { subject, counts: { deletedRevisions: deleted } },
          );
          return deleted;
        },
        { signal, laneWaitMs },
      ),
    catch: (cause: unknown) => cause,
  });
  if (swept.isErr()) {
    if (isPgError(swept.error, PG_ERROR.QUERY_CANCELED)) {
      throw swept.error;
    }
    return isPgError(swept.error, PG_ERROR.LOCK_NOT_AVAILABLE)
      ? Result.ok({ type: "contended" } as const)
      : Result.err(
          new SchedulerTaskFailure({
            message: "Superseded corpus projection revision batch failed",
            cause: swept.error,
          }),
        );
  }
  return Result.ok({ type: "deleted", deleted: swept.value } as const);
};

type SweepTaskOptions = {
  createRuntime?: typeof createScriptBackfillRuntime;
  getIngestionDb?: typeof getCaseLawIngestionDb;
};

/**
 * Keep `corpus_index_projection_revisions` at about one row per generation.
 * Each projection transaction appends a row and readers take the latest.
 * A run stops when drained, when a batch defers or contends, or at its budget.
 */
const runSweepCorpusProjectionRevisions = async (
  {
    db,
    logger,
    runId,
    signal,
    scheduleContinuation,
    dueAt,
  }: SchedulerTaskContext,
  {
    createRuntime = createScriptBackfillRuntime,
    getIngestionDb = getCaseLawIngestionDb,
  }: SweepTaskOptions,
): Promise<Result<void, SchedulerTaskFailure>> => {
  const clock = () => performance.now();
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
    initialSize: INITIAL_BATCH_SIZE,
    config: {
      ...healthConfig,
      minSize: 1,
      maxSize: CORPUS_PROJECTION_REVISION_SWEEP_MAX_BATCH,
      batchStatementTimeoutMs: BATCH_STATEMENT_TIMEOUT_MS,
      batchLockTimeoutMs: BATCH_LOCK_TIMEOUT_MS,
    },
    observeStatus: logSchedulerBackfillStatus,
    reporting: "changes",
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
          const result = await runtime.step(async ({ size }) => {
            boundedSignal.throwIfAborted();
            const swept = await sweepSupersededCorpusProjectionRevisions({
              ingestionDb: getIngestionDb(),
              limit: size,
              subject: runId,
              signal: boundedSignal,
              laneWaitMs: Math.max(0, Math.ceil(deadline - clock())),
            });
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

export const createSweepCorpusProjectionRevisionsTask =
  (options: SweepTaskOptions = {}): SchedulerTask =>
  async (context) =>
    await runSweepCorpusProjectionRevisions(context, options);

export const sweepCorpusProjectionRevisionsTask =
  createSweepCorpusProjectionRevisionsTask();
