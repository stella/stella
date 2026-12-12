import { panic, Result, TaggedError } from "better-result";
import { sql } from "drizzle-orm";
import { setTimeout as sleep } from "node:timers/promises";

import { declareFingerprintFields } from "@stll/errors";

import {
  BackfillHeldError,
  createScriptBackfillRuntime,
} from "@/api/db/backfill-runtime";
import { CorpusSchemaLaneUnavailableError } from "@/api/db/corpus-schema-lane";
import type { IngestionScopedDb } from "@/api/db/safe-db-types";
import { setSharedTransactionTimeouts } from "@/api/db/shared-pool-timeouts";
import type { SafeId } from "@/api/lib/branded-types";
import { getCaseLawIngestionDb } from "@/api/lib/case-law-ingestion-db";
import { executedRows } from "@/api/lib/db/executed-rows";
import { abortTransaction } from "@/api/lib/db/transaction-abort";
import {
  CORPUS_PROJECTION_REVISION_SWEEP_MAX_BATCH,
  supersededCorpusIndexProjectionRevisionsDeleteSql,
} from "@/api/lib/legal-search/corpus-index-projection-revision";
import { isPgError, PG_ERROR, pgCancellation } from "@/api/lib/pg-error";
import type { PgCancellation } from "@/api/lib/pg-error";
import {
  logSchedulerBackfillStatus,
  SCHEDULER_BACKFILL_IDS,
  schedulerBackfillConfig,
} from "@/api/lib/scheduler/backfill-config";
import {
  schedulerFailureCause,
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
// Allow roughly 30 minutes at the normal cadence while shrinking and retrying.
const MAX_CONSECUTIVE_DELETE_TIMEOUTS = 30;

class SweepDeleteCanceledError extends TaggedError("SweepDeleteCanceledError")<{
  message: string;
  cause: unknown;
  reason: PgCancellation;
}> {
  static {
    declareFingerprintFields(this, ["reason"]);
  }
}

// Only the known timeout diagnostic qualifies; an unrecognized (including
// localized) cancellation fails normally.
const deleteCancellationReason = (
  cause: unknown,
): SweepDeleteCanceledError["reason"] | null => pgCancellation(cause) ?? null;

const isSweepDeleteTimeout = (
  cause: unknown,
): cause is SweepDeleteCanceledError =>
  cause instanceof SweepDeleteCanceledError &&
  cause.reason === "statement_timeout";

/**
 * What one batch did. `contended`: a row it chose was locked past the lock
 * timeout (the fenced prune deleting the same rows); nothing was deleted and
 * the next run takes them. `yielded`: the corpus schema lane stayed held for
 * the batch's whole lane budget; nothing was deleted and the next run retries.
 */
export type CorpusProjectionRevisionSweepBatch =
  | { type: "deleted"; deleted: number }
  | { type: "contended" }
  | { type: "yielded" };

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
 * visible without it. A delete statement timeout reaches the backfill runtime
 * so it can shrink the next batch and defer the run.
 */
export const sweepSupersededCorpusProjectionRevisions = async ({
  ingestionDb,
  limit,
  subject,
  signal,
  laneWaitMs,
}: SweepBatchOptions): Promise<
  Result<
    CorpusProjectionRevisionSweepBatch,
    SchedulerTaskFailure | SweepDeleteCanceledError
  >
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
          const deletion = await Result.tryPromise({
            try: async () =>
              await tx.execute(
                supersededCorpusIndexProjectionRevisionsDeleteSql(limit),
              ),
            catch: (cause: unknown) => {
              const reason = deleteCancellationReason(cause);
              return reason === null
                ? cause
                : new SweepDeleteCanceledError({
                    message: "Corpus projection revision DELETE was canceled",
                    reason,
                    cause,
                  });
            },
          });
          if (deletion.isErr()) {
            return abortTransaction(deletion.error);
          }
          const deleted = executedRows(deletion.value).find(isRecord)?.[
            "deleted"
          ];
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
    if (isSweepDeleteTimeout(swept.error)) {
      return Result.err(swept.error);
    }
    if (CorpusSchemaLaneUnavailableError.is(swept.error)) {
      return Result.ok({ type: "yielded" } as const);
    }
    return isPgError(swept.error, PG_ERROR.LOCK_NOT_AVAILABLE)
      ? Result.ok({ type: "contended" } as const)
      : Result.err(
          new SchedulerTaskFailure({
            message: "Superseded corpus projection revision batch failed",
            cause: schedulerFailureCause(swept.error),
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
  const contended = new Error("Corpus projection revision sweep contended");
  const yielded = new Error("Corpus projection revision sweep yielded");
  const runtime = createRuntime({
    slotPriority: { kind: "backfill" },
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
    statementTimeoutPolicy: {
      maxConsecutive: MAX_CONSECUTIVE_DELETE_TIMEOUTS,
      isStatementTimeout: isSweepDeleteTimeout,
    },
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
              // The lane wait ends before the run budget, leaving room for
              // the bounded delete once the lane is granted.
              laneWaitMs: Math.max(
                0,
                Math.floor(deadline - clock() - BATCH_STATEMENT_TIMEOUT_MS),
              ),
            });
            if (swept.isErr()) {
              return abortTransaction(swept.error);
            }
            if (swept.value.type === "contended") {
              return abortTransaction(contended);
            }
            if (swept.value.type === "yielded") {
              return abortTransaction(yielded);
            }
            return {
              cursor: null,
              done: swept.value.deleted < size,
              value: swept.value.deleted,
            };
          });
          logger.info("scheduler.corpus_projection_revisions_swept", {
            "corpusProjectionRevisions.outcome": "deleted",
            "corpusProjectionRevisions.deleted": result.value,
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
  if (outcome.error === contended) {
    logger.info("scheduler.corpus_projection_revisions_swept", {
      "corpusProjectionRevisions.outcome": "contended",
      "corpusProjectionRevisions.deleted": 0,
    });
    return Result.ok();
  }
  if (outcome.error === yielded) {
    logger.info("scheduler.corpus_projection_revisions_swept", {
      "corpusProjectionRevisions.outcome": "yielded",
      "corpusProjectionRevisions.deleted": 0,
    });
    return Result.ok();
  }
  if (outcome.error instanceof SchedulerTaskFailure) {
    const cause = outcome.error.cause;
    if (
      cause instanceof SweepDeleteCanceledError &&
      cause.reason === "user_request"
    ) {
      logger.info(
        "scheduler.corpus_projection_revision_delete_operator_canceled",
      );
    }
    return Result.err(outcome.error);
  }
  if (outcome.error instanceof BackfillHeldError) {
    logger.info("scheduler.corpus_projection_revision_sweep_held");
    return Result.ok();
  }
  return Result.err(
    new SchedulerTaskFailure({
      message: "Superseded corpus projection revision sweep failed",
      cause: schedulerFailureCause(outcome.error),
    }),
  );
};

export const createSweepCorpusProjectionRevisionsTask =
  (options: SweepTaskOptions = {}): SchedulerTask =>
  async (context) =>
    await runSweepCorpusProjectionRevisions(context, options);

export const sweepCorpusProjectionRevisionsTask =
  createSweepCorpusProjectionRevisionsTask();
