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
import { abortTransaction } from "@/api/lib/db/transaction-abort";
import {
  CORPUS_CHANGE_LOG_PRUNE_MAX_BATCH,
  type CorpusChangeLogPrunePage,
  parseCorpusChangeLogPrunedThrough,
  pruneCorpusChangeLogPageTx,
} from "@/api/lib/legal-search/corpus-change-log";
import { isPgError, PG_ERROR, pgCancellation } from "@/api/lib/pg-error";
import type { PgCancellation } from "@/api/lib/pg-error";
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

export const PRUNE_CORPUS_CHANGE_LOG_TASK =
  "corpusIndex.pruneChangeLog" as const;

const RUN_BUDGET_MS = 45_000;
// Leave room for a governed indicator read and one bounded delete.
const BATCH_START_RESERVE_MS = 10_000;
const BATCH_STATEMENT_TIMEOUT_MS = 5000;
const BATCH_LOCK_TIMEOUT_MS = 1000;
const INITIAL_BATCH_SIZE = 100;
// Allow roughly 30 minutes at the normal cadence while shrinking and retrying.
const MAX_CONSECUTIVE_DELETE_TIMEOUTS = 30;

class PruneDeleteCanceledError extends TaggedError("PruneDeleteCanceledError")<{
  message: string;
  cause: unknown;
  reason: PgCancellation;
}> {
  static {
    declareFingerprintFields(this, ["reason"]);
  }
}

const isPruneDeleteTimeout = (
  cause: unknown,
): cause is PruneDeleteCanceledError =>
  cause instanceof PruneDeleteCanceledError &&
  cause.reason === "statement_timeout";

/**
 * What one page did. `contended`: a row it chose was locked past the lock
 * timeout; nothing was deleted and the next run takes it. `yielded`: the
 * corpus schema lane stayed held for the page's whole lane budget.
 */
type CorpusChangeLogPruneBatch =
  | ({ type: "pruned" } & CorpusChangeLogPrunePage)
  | { type: "contended" }
  | { type: "yielded" };

type PruneBatchOptions = {
  ingestionDb: IngestionScopedDb;
  after: string | null;
  limit: number;
  /** The scheduler run the page's audit record names. */
  subject: SafeId<"schedulerJobRun">;
  /** Bounds the wait for the corpus schema lane, not only the work after it. */
  signal: AbortSignal;
  laneWaitMs: number;
};

/**
 * Prune one page of the change log as the ingestion role, the only role
 * granted DELETE on it, under its own statement and lock timeouts. The
 * horizon is read in the page's own transaction, so the page never deletes a
 * row a route has not proved. The page's audit record commits with it. A
 * delete statement timeout reaches the backfill runtime so it can shrink the
 * next page and defer the run.
 */
const pruneCorpusChangeLogPage = async ({
  ingestionDb,
  after,
  limit,
  subject,
  signal,
  laneWaitMs,
}: PruneBatchOptions): Promise<
  Result<
    CorpusChangeLogPruneBatch,
    SchedulerTaskFailure | PruneDeleteCanceledError
  >
> => {
  const pruned = await Result.tryPromise({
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
          const page = await Result.tryPromise({
            try: async () =>
              await pruneCorpusChangeLogPageTx(tx, { after, limit }),
            catch: (cause: unknown) => {
              const reason = pgCancellation(cause) ?? null;
              return reason === null
                ? cause
                : new PruneDeleteCanceledError({
                    message: "Corpus change log prune DELETE was canceled",
                    reason,
                    cause,
                  });
            },
          });
          if (page.isErr()) {
            return abortTransaction(page.error);
          }
          if (page.value.deleted < 0 || page.value.deleted > limit) {
            return panic("Invalid corpus change log prune result");
          }
          if (page.value.deleted > 0) {
            await recordSystemAudit(tx, "system:corpus-change-log-prune", {
              subject,
              counts: { deletedChanges: page.value.deleted },
            });
          }
          return page.value;
        },
        { signal, laneWaitMs },
      ),
    catch: (cause: unknown) => cause,
  });
  if (pruned.isErr()) {
    if (isPruneDeleteTimeout(pruned.error)) {
      return Result.err(pruned.error);
    }
    if (CorpusSchemaLaneUnavailableError.is(pruned.error)) {
      return Result.ok({ type: "yielded" } as const);
    }
    return isPgError(pruned.error, PG_ERROR.LOCK_NOT_AVAILABLE)
      ? Result.ok({ type: "contended" } as const)
      : Result.err(
          new SchedulerTaskFailure({
            message: "Corpus change log prune page failed",
            cause: pruned.error,
          }),
        );
  }
  return Result.ok({ type: "pruned", ...pruned.value } as const);
};

type PruneTaskOptions = {
  createRuntime?: typeof createScriptBackfillRuntime;
  getIngestionDb?: typeof getCaseLawIngestionDb;
};

/**
 * Keep `corpus_change_log` down to the rows some live route has not proved.
 * The runtime's cursor is the prune's position ("pruned through"); a page
 * never reports the pass done, since the log never ends, so the cursor is
 * never reset to the start and no page walks the index entries earlier pages
 * deleted. A run stops when a page leaves nothing below the horizon, when a
 * page defers or contends, or at its budget.
 */
const runPruneCorpusChangeLog = async (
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
  }: PruneTaskOptions,
): Promise<Result<void, SchedulerTaskFailure>> => {
  const clock = (): number => Bun.nanoseconds() / 1_000_000;
  const deadline = clock() + RUN_BUDGET_MS;
  signal.throwIfAborted();
  const boundedSignal = AbortSignal.any([
    signal,
    AbortSignal.timeout(RUN_BUDGET_MS),
  ]);
  const healthConfig = schedulerBackfillConfig();
  const maxBatchesPerRun = RUN_BUDGET_MS / healthConfig.minSleepMs;
  const contended = new Error("Corpus change log prune contended");
  const yielded = new Error("Corpus change log prune yielded");
  const runtime = createRuntime({
    db,
    slotPriority: { kind: "backfill" },
    name: SCHEDULER_BACKFILL_IDS.changeLogPrune,
    tableName: "corpus_change_log",
    initialSize: INITIAL_BATCH_SIZE,
    config: {
      ...healthConfig,
      minSize: 1,
      maxSize: CORPUS_CHANGE_LOG_PRUNE_MAX_BATCH,
      batchStatementTimeoutMs: BATCH_STATEMENT_TIMEOUT_MS,
      batchLockTimeoutMs: BATCH_LOCK_TIMEOUT_MS,
    },
    observeStatus: logSchedulerBackfillStatus,
    reporting: "changes",
    statementTimeoutPolicy: {
      maxConsecutive: MAX_CONSECUTIVE_DELETE_TIMEOUTS,
      isStatementTimeout: isPruneDeleteTimeout,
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
          const result = await runtime.step(async ({ size, cursor }) => {
            boundedSignal.throwIfAborted();
            const page = await pruneCorpusChangeLogPage({
              ingestionDb: getIngestionDb(),
              after: parseCorpusChangeLogPrunedThrough(cursor),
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
            if (page.isErr()) {
              return abortTransaction(page.error);
            }
            if (page.value.type === "contended") {
              return abortTransaction(contended);
            }
            if (page.value.type === "yielded") {
              return abortTransaction(yielded);
            }
            return {
              cursor: page.value.prunedThrough,
              done: false,
              // Nothing below the horizon is left once a page is short.
              value: { ...page.value, drained: page.value.deleted < size },
            };
          });
          logger.info("scheduler.corpus_change_log_pruned", {
            "corpusChangeLog.outcome":
              result.value.horizon === null ? "no-horizon" : "pruned",
            "corpusChangeLog.deleted": result.value.deleted,
          });
          if (result.value.drained) {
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
  if (outcome.error === contended || outcome.error === yielded) {
    logger.info("scheduler.corpus_change_log_pruned", {
      "corpusChangeLog.outcome":
        outcome.error === contended ? "contended" : "yielded",
      "corpusChangeLog.deleted": 0,
    });
    return Result.ok();
  }
  if (outcome.error instanceof SchedulerTaskFailure) {
    return Result.err(outcome.error);
  }
  if (outcome.error instanceof BackfillHeldError) {
    logger.info("scheduler.corpus_change_log_prune_held");
    return Result.ok();
  }
  return Result.err(
    new SchedulerTaskFailure({
      message: "Corpus change log prune failed",
      cause: outcome.error,
    }),
  );
};

export const createPruneCorpusChangeLogTask =
  (options: PruneTaskOptions = {}): SchedulerTask =>
  async (context) =>
    await runPruneCorpusChangeLog(context, options);

export const pruneCorpusChangeLogTask = createPruneCorpusChangeLogTask();
