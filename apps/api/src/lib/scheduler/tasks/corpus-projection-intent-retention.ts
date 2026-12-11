import { Result, TaggedError } from "better-result";
import { eq } from "drizzle-orm";
import { setTimeout as sleep } from "node:timers/promises";

import { declareFingerprintFields } from "@stll/errors";

import {
  BackfillHeldError,
  createScriptBackfillRuntime,
} from "@/api/db/backfill-runtime";
import { CorpusSchemaLaneUnavailableError } from "@/api/db/corpus-schema-lane";
import type { IngestionScopedDb } from "@/api/db/safe-db-types";
import { databaseBackfillStates } from "@/api/db/schema";
import { setSharedTransactionTimeouts } from "@/api/db/shared-pool-timeouts";
import { env } from "@/api/env";
import type { SafeId } from "@/api/lib/branded-types";
import { getCaseLawIngestionDb } from "@/api/lib/case-law-ingestion-db";
import { withAggregateTransaction } from "@/api/lib/db/aggregate-lock";
import { abortTransaction } from "@/api/lib/db/transaction-abort";
import {
  CORPUS_PROJECTION_INTENT_RETENTION_MAX_PAGES,
  type CorpusProjectionIntentRetentionCursor,
  type CorpusProjectionIntentRetentionPage,
  corpusProjectionIntentRetentionResting,
  formatCorpusProjectionIntentRetentionCursor,
  parseCorpusProjectionIntentRetentionCursor,
  pruneCancelledCorpusProjectionIntentsTx,
} from "@/api/lib/legal-search/corpus-index-projection-intent-retention";
import { isPgError, PG_ERROR, pgCancellation } from "@/api/lib/pg-error";
import type { PgCancellation } from "@/api/lib/pg-error";
import {
  logSchedulerBackfillStatus,
  SCHEDULER_BACKFILL_IDS,
  schedulerBackfillConfig,
} from "@/api/lib/scheduler/backfill-config";
import {
  type SchedulerDb,
  type SchedulerTask,
  type SchedulerTaskContext,
  SchedulerTaskFailure,
} from "@/api/lib/scheduler/types";
import { recordSystemAudit } from "@/api/lib/system-audit/record";

export const RETAIN_CORPUS_PROJECTION_INTENTS_TASK =
  "corpusIndex.pruneCancelledIntents" as const;

const RUN_BUDGET_MS = 45_000;
// Leave room for a governed indicator read and one bounded page.
const BATCH_START_RESERVE_MS = 10_000;
const BATCH_STATEMENT_TIMEOUT_MS = 5000;
const BATCH_LOCK_TIMEOUT_MS = 1000;
/** Heap pages the first page of a run reads (about 0.8 MB); the brake sizes the rest. */
const INITIAL_PAGE_COUNT = 100;
// Allow roughly 30 minutes at the normal cadence while shrinking and retrying.
const MAX_CONSECUTIVE_DELETE_TIMEOUTS = 30;

class RetentionDeleteCanceledError extends TaggedError(
  "RetentionDeleteCanceledError",
)<{
  message: string;
  cause: unknown;
  reason: PgCancellation;
}> {
  static {
    declareFingerprintFields(this, ["reason"]);
  }
}

const isRetentionDeleteTimeout = (
  cause: unknown,
): cause is RetentionDeleteCanceledError =>
  cause instanceof RetentionDeleteCanceledError &&
  cause.reason === "statement_timeout";

/**
 * What one page did. `contended`: a lock it needed (the projection mutation
 * fence a flip holds, or a row) stayed held past the lock timeout; nothing
 * was deleted and the next run reads the same pages. `yielded`: the corpus
 * schema lane stayed held for the page's whole lane budget.
 */
export type CorpusProjectionIntentRetentionBatch =
  | ({ type: "pruned" } & CorpusProjectionIntentRetentionPage)
  | { type: "contended" }
  | { type: "yielded" };

type RetentionBatchOptions = {
  ingestionDb: IngestionScopedDb;
  from: CorpusProjectionIntentRetentionCursor;
  pageCount: number;
  now: Date;
  /** The scheduler run the page's audit record names. */
  subject: SafeId<"schedulerJobRun">;
  /** Bounds the wait for the corpus schema lane, not only the work after it. */
  signal: AbortSignal;
  laneWaitMs: number;
};

/**
 * Prune one page range of the intents heap as the ingestion role, through
 * the database function that alone deletes intents outside a retired
 * generation, under its own statement and lock timeouts. The page's audit
 * record commits with it. A delete statement timeout reaches the backfill
 * runtime so it can shrink the next page and defer the run.
 */
export const pruneCancelledCorpusProjectionIntentsPage = async ({
  ingestionDb,
  from,
  pageCount,
  now,
  subject,
  signal,
  laneWaitMs,
}: RetentionBatchOptions): Promise<
  Result<
    CorpusProjectionIntentRetentionBatch,
    SchedulerTaskFailure | RetentionDeleteCanceledError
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
          const page = await Result.tryPromise({
            try: async () =>
              await pruneCancelledCorpusProjectionIntentsTx(tx, {
                from,
                pageCount,
                now,
              }),
            catch: (cause: unknown) => {
              const reason = pgCancellation(cause) ?? null;
              return reason === null
                ? cause
                : new RetentionDeleteCanceledError({
                    message: "Cancelled intent retention DELETE was canceled",
                    reason,
                    cause,
                  });
            },
          });
          if (page.isErr()) {
            return abortTransaction(page.error);
          }
          if (page.value.deleted > 0) {
            await recordSystemAudit(
              tx,
              "system:corpus-projection-intent-retention",
              { subject, counts: { deletedIntents: page.value.deleted } },
            );
          }
          return page.value;
        },
        { signal, laneWaitMs },
      ),
    catch: (cause: unknown) => cause,
  });
  if (pruned.isErr()) {
    if (isRetentionDeleteTimeout(pruned.error)) {
      return Result.err(pruned.error);
    }
    if (CorpusSchemaLaneUnavailableError.is(pruned.error)) {
      return Result.ok({ type: "yielded" } as const);
    }
    return isPgError(pruned.error, PG_ERROR.LOCK_NOT_AVAILABLE)
      ? Result.ok({ type: "contended" } as const)
      : Result.err(
          new SchedulerTaskFailure({
            message: "Cancelled intent retention page failed",
            cause: pruned.error,
          }),
        );
  }
  return Result.ok({ type: "pruned", ...pruned.value } as const);
};

const CURSOR_READ_TIMEOUTS = {
  statementTimeoutMs: 5000,
  lockTimeoutMs: 1000,
} as const;

/** The walk's stored position, read before a run takes a backfill slot. */
const readRetentionCursor = async (db: SchedulerDb): Promise<string | null> =>
  await withAggregateTransaction(db, async (tx) => {
    await setSharedTransactionTimeouts(tx, CURSOR_READ_TIMEOUTS);
    const [row] = await tx
      .select({ cursor: databaseBackfillStates.cursor })
      .from(databaseBackfillStates)
      .where(
        eq(databaseBackfillStates.name, SCHEDULER_BACKFILL_IDS.intentRetention),
      )
      .limit(1);
    return row?.cursor ?? null;
  });

/** What one runtime step did: a page walked, or nothing while resting. */
type RetentionStep =
  | { type: "resting" }
  | ({ type: "pruned" } & CorpusProjectionIntentRetentionPage);

type RetentionTaskOptions = {
  createRuntime?: typeof createScriptBackfillRuntime;
  getIngestionDb?: typeof getCaseLawIngestionDb;
  readCursor?: (db: SchedulerDb) => Promise<string | null>;
  enabled?: () => boolean;
};

const logResting = (logger: SchedulerTaskContext["logger"]) => {
  logger.info("scheduler.corpus_projection_intents_retained", {
    "corpusProjectionIntents.outcome": "resting",
    "corpusProjectionIntents.deleted": 0,
  });
};

/**
 * Walk the intents heap and delete the revisions cancelled more than a day
 * ago. The runtime's cursor is the walk's position; a page never reports the
 * pass done (that would reset the cursor to the start at once), so a pass
 * that reaches the end of the heap stores a rest instead and the next pass
 * starts a day later. A run stops while resting, when a page defers or
 * contends, when a pass ends, or at its budget.
 */
const runRetainCorpusProjectionIntents = async (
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
    readCursor = readRetentionCursor,
    enabled = () => env.CORPUS_PROJECTION_INTENT_RETENTION_ENABLED,
  }: RetentionTaskOptions,
): Promise<Result<void, SchedulerTaskFailure>> => {
  // Off until the reclaim is decided: no cursor read, no slot, no delete.
  if (!enabled()) {
    logger.info("scheduler.corpus_projection_intents_retained", {
      "corpusProjectionIntents.outcome": "disabled",
      "corpusProjectionIntents.deleted": 0,
    });
    return Result.ok();
  }
  // A resting walk stops here, before it takes a backfill slot or reads the
  // load governor: a hold recorded while resting would outlive the rest,
  // since no page commits to clear it until the rest ends.
  if (
    corpusProjectionIntentRetentionResting(
      parseCorpusProjectionIntentRetentionCursor(await readCursor(db)),
      dueAt.claimedAtDate(),
    )
  ) {
    logResting(logger);
    return Result.ok();
  }
  const clock = () => performance.now();
  const deadline = clock() + RUN_BUDGET_MS;
  signal.throwIfAborted();
  const boundedSignal = AbortSignal.any([
    signal,
    AbortSignal.timeout(RUN_BUDGET_MS),
  ]);
  const healthConfig = schedulerBackfillConfig();
  const maxBatchesPerRun = RUN_BUDGET_MS / healthConfig.minSleepMs;
  const contended = new Error("Cancelled intent retention contended");
  const yielded = new Error("Cancelled intent retention yielded");
  const runtime = createRuntime({
    db,
    slotPriority: { kind: "backfill" },
    name: SCHEDULER_BACKFILL_IDS.intentRetention,
    tableName: "corpus_index_projection_intents",
    initialSize: INITIAL_PAGE_COUNT,
    config: {
      ...healthConfig,
      minSize: 1,
      maxSize: CORPUS_PROJECTION_INTENT_RETENTION_MAX_PAGES,
      batchStatementTimeoutMs: BATCH_STATEMENT_TIMEOUT_MS,
      batchLockTimeoutMs: BATCH_LOCK_TIMEOUT_MS,
    },
    observeStatus: logSchedulerBackfillStatus,
    reporting: "changes",
    statementTimeoutPolicy: {
      maxConsecutive: MAX_CONSECUTIVE_DELETE_TIMEOUTS,
      isStatementTimeout: isRetentionDeleteTimeout,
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
          const result = await runtime.step(
            async ({
              size,
              cursor,
            }): Promise<{
              cursor: string | null;
              done: boolean;
              value: RetentionStep;
            }> => {
              boundedSignal.throwIfAborted();
              const from = parseCorpusProjectionIntentRetentionCursor(cursor);
              // The rest and its end are decided on the slot the run was due for.
              const at = dueAt.claimedAtDate();
              if (corpusProjectionIntentRetentionResting(from, at)) {
                // Another run began the rest after this one read the cursor:
                // commit the cursor as it stands, which clears any hold.
                return {
                  cursor,
                  done: false,
                  value: { type: "resting" } as const,
                };
              }
              const page = await pruneCancelledCorpusProjectionIntentsPage({
                ingestionDb: getIngestionDb(),
                from,
                pageCount: size,
                now: at,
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
                cursor: formatCorpusProjectionIntentRetentionCursor(
                  page.value.next,
                ),
                done: false,
                value: page.value,
              };
            },
          );
          if (result.value.type === "resting") {
            logResting(logger);
            return Result.ok();
          }
          logger.info("scheduler.corpus_projection_intents_retained", {
            "corpusProjectionIntents.outcome": "pruned",
            "corpusProjectionIntents.deleted": result.value.deleted,
            "corpusProjectionIntents.nextPage": result.value.next.page,
            "corpusProjectionIntents.relationPages": result.value.relationPages,
          });
          if (result.value.next.restUntil !== null) {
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
    logger.info("scheduler.corpus_projection_intents_retained", {
      "corpusProjectionIntents.outcome":
        outcome.error === contended ? "contended" : "yielded",
      "corpusProjectionIntents.deleted": 0,
    });
    return Result.ok();
  }
  if (outcome.error instanceof SchedulerTaskFailure) {
    return Result.err(outcome.error);
  }
  if (outcome.error instanceof BackfillHeldError) {
    logger.info("scheduler.corpus_projection_intent_retention_held");
    return Result.ok();
  }
  return Result.err(
    new SchedulerTaskFailure({
      message: "Cancelled intent retention failed",
      cause: outcome.error,
    }),
  );
};

export const createRetainCorpusProjectionIntentsTask =
  (options: RetentionTaskOptions = {}): SchedulerTask =>
  async (context) =>
    await runRetainCorpusProjectionIntents(context, options);

export const retainCorpusProjectionIntentsTask =
  createRetainCorpusProjectionIntentsTask();
