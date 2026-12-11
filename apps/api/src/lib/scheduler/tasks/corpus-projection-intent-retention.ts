import { Result, TaggedError } from "better-result";
import { eq } from "drizzle-orm";

import { declareFingerprintFields } from "@stll/errors";

import { createScriptBackfillRuntime } from "@/api/db/backfill-runtime";
import { databaseBackfillStates } from "@/api/db/schema";
import { setSharedTransactionTimeouts } from "@/api/db/shared-pool-timeouts";
import { env } from "@/api/env";
import { getCaseLawIngestionDb } from "@/api/lib/case-law-ingestion-db";
import { withAggregateTransaction } from "@/api/lib/db/aggregate-lock";
import {
  CORPUS_PROJECTION_INTENT_RETENTION_MAX_PAGES,
  type CorpusProjectionIntentRetentionPage,
  corpusProjectionIntentRetentionResting,
  formatCorpusProjectionIntentRetentionCursor,
  parseCorpusProjectionIntentRetentionCursor,
  pruneCancelledCorpusProjectionIntentsTx,
} from "@/api/lib/legal-search/corpus-index-projection-intent-retention";
import type { PgCancellation } from "@/api/lib/pg-error";
import { SCHEDULER_BACKFILL_IDS } from "@/api/lib/scheduler/backfill-config";
import {
  runIngestionDeletePage,
  runIngestionDeleteWalk,
} from "@/api/lib/scheduler/tasks/ingestion-delete-walk";
import type {
  SchedulerDb,
  SchedulerTask,
  SchedulerTaskContext,
  SchedulerTaskFailure,
} from "@/api/lib/scheduler/types";
import { recordSystemAudit } from "@/api/lib/system-audit/record";

export const RETAIN_CORPUS_PROJECTION_INTENTS_TASK =
  "corpusIndex.pruneCancelledIntents" as const;

/** Heap pages the first page of a run reads (about 0.8 MB); the brake sizes the rest. */
const INITIAL_PAGE_COUNT = 100;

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
 * ago, a page range at a time, as the ingestion role, through the database
 * function that alone deletes intents outside a retired generation; each
 * page's audit record commits with it. The runtime's cursor is the walk's
 * position; a pass that reaches the end of the heap stores a rest, and the
 * next pass starts a day later. A run stops while resting, when a page
 * defers or contends, when a pass ends, or at its budget.
 */
const runRetainCorpusProjectionIntents = async (
  context: SchedulerTaskContext,
  {
    createRuntime = createScriptBackfillRuntime,
    getIngestionDb = getCaseLawIngestionDb,
    readCursor = readRetentionCursor,
    enabled = () => env.CORPUS_PROJECTION_INTENT_RETENTION_ENABLED,
  }: RetentionTaskOptions,
): Promise<Result<void, SchedulerTaskFailure>> => {
  const { db, logger, runId, dueAt } = context;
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
  return await runIngestionDeleteWalk<RetentionStep>(context, {
    createRuntime,
    name: SCHEDULER_BACKFILL_IDS.intentRetention,
    tableName: "corpus_index_projection_intents",
    initialSize: INITIAL_PAGE_COUNT,
    maxSize: CORPUS_PROJECTION_INTENT_RETENTION_MAX_PAGES,
    isStatementTimeout: isRetentionDeleteTimeout,
    label: "Cancelled intent retention",
    page: async ({ size, cursor, laneWaitMs, signal }) => {
      const from = parseCorpusProjectionIntentRetentionCursor(cursor);
      // The rest and its end are decided on the slot the run was due for.
      const at = dueAt.claimedAtDate();
      if (corpusProjectionIntentRetentionResting(from, at)) {
        // Another run began the rest after this one read the cursor:
        // commit the cursor as it stands, which clears any hold.
        return Result.ok({
          type: "stepped",
          cursor,
          value: { type: "resting" },
        } as const);
      }
      const page = await runIngestionDeletePage({
        ingestionDb: getIngestionDb(),
        signal,
        laneWaitMs,
        canceled: (reason, cause) =>
          new RetentionDeleteCanceledError({
            message: "Cancelled intent retention DELETE was canceled",
            reason,
            cause,
          }),
        isTimeout: isRetentionDeleteTimeout,
        failureMessage: "Cancelled intent retention page failed",
        work: async (tx, deleting) => {
          const pruned = await deleting(
            async () =>
              await pruneCancelledCorpusProjectionIntentsTx(tx, {
                from,
                pageCount: size,
                now: at,
              }),
          );
          if (pruned.deleted > 0) {
            await recordSystemAudit(
              tx,
              "system:corpus-projection-intent-retention",
              { subject: runId, counts: { deletedIntents: pruned.deleted } },
            );
          }
          return pruned;
        },
      });
      return page.map((ran) =>
        ran.type === "deleted"
          ? {
              type: "stepped" as const,
              cursor: formatCorpusProjectionIntentRetentionCursor(
                ran.value.next,
              ),
              value: { type: "pruned" as const, ...ran.value },
            }
          : ran,
      );
    },
    stepped: (value) => {
      if (value.type === "resting") {
        logResting(logger);
        return true;
      }
      logger.info("scheduler.corpus_projection_intents_retained", {
        "corpusProjectionIntents.outcome": "pruned",
        "corpusProjectionIntents.deleted": value.deleted,
        "corpusProjectionIntents.nextPage": value.next.page,
        "corpusProjectionIntents.relationPages": value.relationPages,
      });
      return value.next.restUntil !== null;
    },
    stalled: (stall) => {
      logger.info("scheduler.corpus_projection_intents_retained", {
        "corpusProjectionIntents.outcome": stall,
        "corpusProjectionIntents.deleted": 0,
      });
    },
    held: () => {
      logger.info("scheduler.corpus_projection_intent_retention_held");
    },
  });
};

export const createRetainCorpusProjectionIntentsTask =
  (options: RetentionTaskOptions = {}): SchedulerTask =>
  async (context) =>
    await runRetainCorpusProjectionIntents(context, options);

export const retainCorpusProjectionIntentsTask =
  createRetainCorpusProjectionIntentsTask();
