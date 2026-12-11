import { panic, type Result, TaggedError } from "better-result";
import { sql } from "drizzle-orm";

import { declareFingerprintFields } from "@stll/errors";

import { createScriptBackfillRuntime } from "@/api/db/backfill-runtime";
import { getCaseLawIngestionDb } from "@/api/lib/case-law-ingestion-db";
import {
  CORPUS_CHANGE_LOG_PRUNE_MAX_BATCH,
  type CorpusChangeLogPrunePage,
  parseCorpusChangeLogPrunedThrough,
  pruneCorpusChangeLogPageTx,
} from "@/api/lib/legal-search/corpus-change-log";
import type { PgCancellation } from "@/api/lib/pg-error";
import { SCHEDULER_BACKFILL_IDS } from "@/api/lib/scheduler/backfill-config";
import {
  runIngestionDeletePage,
  runIngestionDeleteWalk,
} from "@/api/lib/scheduler/tasks/ingestion-delete-walk";
import type {
  SchedulerTask,
  SchedulerTaskContext,
  SchedulerTaskFailure,
} from "@/api/lib/scheduler/types";
import { recordSystemAudit } from "@/api/lib/system-audit/record";

export const PRUNE_CORPUS_CHANGE_LOG_TASK =
  "corpusIndex.pruneChangeLog" as const;

const INITIAL_BATCH_SIZE = 100;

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
 *
 * Each page reads the horizon in its own transaction, so it never deletes a
 * row a route has not proved, and its audit record commits with it.
 */
const runPruneCorpusChangeLog = async (
  context: SchedulerTaskContext,
  {
    createRuntime = createScriptBackfillRuntime,
    getIngestionDb = getCaseLawIngestionDb,
  }: PruneTaskOptions,
): Promise<Result<void, SchedulerTaskFailure>> =>
  await runIngestionDeleteWalk<CorpusChangeLogPrunePage & { drained: boolean }>(
    context,
    {
      createRuntime,
      name: SCHEDULER_BACKFILL_IDS.changeLogPrune,
      tableName: "corpus_change_log",
      initialSize: INITIAL_BATCH_SIZE,
      maxSize: CORPUS_CHANGE_LOG_PRUNE_MAX_BATCH,
      isStatementTimeout: isPruneDeleteTimeout,
      label: "Corpus change log prune",
      page: async ({ size, cursor, laneWaitMs, signal }) => {
        const after = parseCorpusChangeLogPrunedThrough(cursor);
        const page = await runIngestionDeletePage({
          ingestionDb: getIngestionDb(),
          signal,
          laneWaitMs,
          canceled: (reason, cause) =>
            new PruneDeleteCanceledError({
              message: "Corpus change log prune DELETE was canceled",
              reason,
              cause,
            }),
          isTimeout: isPruneDeleteTimeout,
          failureMessage: "Corpus change log prune page failed",
          work: async (tx, deleting) => {
            // Prefer the ordered primary-key range to paths that read the
            // heap or build a bitmap for the whole range before the limit.
            await tx.execute(sql`
              SELECT set_config('enable_seqscan', 'off', true),
                     set_config('enable_bitmapscan', 'off', true)
            `);
            const pruned = await deleting(
              async () =>
                await pruneCorpusChangeLogPageTx(tx, { after, limit: size }),
            );
            if (pruned.deleted < 0 || pruned.deleted > size) {
              return panic("Invalid corpus change log prune result");
            }
            if (pruned.deleted > 0) {
              await recordSystemAudit(tx, "system:corpus-change-log-prune", {
                subject: context.runId,
                counts: { deletedChanges: pruned.deleted },
              });
            }
            return pruned;
          },
        });
        return page.map((ran) =>
          ran.type === "deleted"
            ? {
                type: "stepped" as const,
                cursor: ran.value.prunedThrough,
                // Nothing below the horizon is left once a page is short.
                value: { ...ran.value, drained: ran.value.deleted < size },
              }
            : ran,
        );
      },
      stepped: (value) => {
        context.logger.info("scheduler.corpus_change_log_pruned", {
          "corpusChangeLog.outcome":
            value.horizon === null ? "no-horizon" : "pruned",
          "corpusChangeLog.deleted": value.deleted,
        });
        return value.drained;
      },
      stalled: (stall) => {
        context.logger.info("scheduler.corpus_change_log_pruned", {
          "corpusChangeLog.outcome": stall,
          "corpusChangeLog.deleted": 0,
        });
      },
      held: () => {
        context.logger.info("scheduler.corpus_change_log_prune_held");
      },
    },
  );

export const createPruneCorpusChangeLogTask =
  (options: PruneTaskOptions = {}): SchedulerTask =>
  async (context) =>
    await runPruneCorpusChangeLog(context, options);

export const pruneCorpusChangeLogTask = createPruneCorpusChangeLogTask();
