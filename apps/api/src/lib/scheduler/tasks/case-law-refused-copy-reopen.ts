import { Result } from "better-result";
import { setTimeout as sleep } from "node:timers/promises";

import {
  BackfillHeldError,
  BackfillLockWaitError,
  createScriptBackfillRuntime,
} from "@/api/db/backfill-runtime";
import { loadGateHealthConfig } from "@/api/env-online-index";
import { asIngestionRole } from "@/api/lib/db/ingestion-role";
import { CASE_LAW_PROJECTION_REPAIR_BATCH_SIZE } from "@/api/lib/legal-search/corpus-index-projection-desired-state";
import { reopenRefusedCopiesTx } from "@/api/lib/legal-search/refused-copy-reopen";
import { brandPersistedCaseLawDecisionId } from "@/api/lib/safe-id-boundaries";
import {
  logSchedulerBackfillStatus,
  SCHEDULER_BACKFILL_IDS,
} from "@/api/lib/scheduler/backfill-config";
import {
  schedulerFailureCause,
  type SchedulerTask,
  SchedulerTaskFailure,
} from "@/api/lib/scheduler/types";
import { recordSystemAudit } from "@/api/lib/system-audit/record";

export const REOPEN_CASE_LAW_REFUSED_COPIES_TASK =
  "caseLaw.reopenRefusedCopies" as const;

/** A walk stops this long into a run; the next run goes on from its cursor. */
const RUN_BUDGET_MS = 45_000;
// Leave room for a governed indicator read and one bounded batch transaction.
const BATCH_START_RESERVE_MS = 15_000;

type RefusedCopyReopenOptions = {
  createRuntime?: typeof createScriptBackfillRuntime;
  clock?: () => number;
};

type RunStop = "complete" | "budget" | "held" | "lockWait" | "failed";

/**
 * Why a failed step ended the run. A held governor or another writer's row
 * lock rolled the page back whole, and the next run takes it again from the
 * same cursor; anything else fails the run.
 */
const stopOf = (cause: unknown): RunStop => {
  if (cause instanceof BackfillHeldError) {
    return "held";
  }
  return cause instanceof BackfillLockWaitError ? "lockWait" : "failed";
};

/**
 * Walk the decisions a refusal names and hand those with no readable copy
 * back to the deferred document queue (`refused-copy-reopen.ts`), under the
 * load governor. A run ends with the walk or with its budget, and says what it
 * reopened and which decisions it left alone because part of their copy is
 * still served.
 */
export const createCaseLawRefusedCopyReopenTask =
  ({
    createRuntime = createScriptBackfillRuntime,
    clock = () => performance.now(),
  }: RefusedCopyReopenOptions = {}): SchedulerTask =>
  async ({ db, logger, runId, signal }) => {
    const deadline = clock() + RUN_BUDGET_MS;
    signal.throwIfAborted();
    const boundedSignal = AbortSignal.any([
      signal,
      AbortSignal.timeout(RUN_BUDGET_MS),
    ]);
    const healthConfig = loadGateHealthConfig();
    const maxStepsPerRun = RUN_BUDGET_MS / healthConfig.minSleepMs;
    const runtime = createRuntime({
      slotPriority: { kind: "backfill" },
      db,
      name: SCHEDULER_BACKFILL_IDS.refusedCopies,
      tableName: "case_law_decisions",
      initialSize: CASE_LAW_PROJECTION_REPAIR_BATCH_SIZE,
      config: {
        ...healthConfig,
        minSize: 1,
        maxSize: CASE_LAW_PROJECTION_REPAIR_BATCH_SIZE,
        batchStatementTimeoutMs: 10_000,
        batchLockTimeoutMs: 1000,
      },
      observeStatus: logSchedulerBackfillStatus,
      reporting: "changes",
      statementTimeoutPolicy: "fail",
    });
    const totals = { reopened: 0, partlyRefused: 0 };
    const outcome = await Result.tryPromise({
      try: async () => {
        try {
          for (let step = 0; step < maxStepsPerRun; step += 1) {
            if (clock() + BATCH_START_RESERVE_MS >= deadline) {
              return "budget" as const;
            }
            boundedSignal.throwIfAborted();
            // db-await-in-loop: one governed page per step, each from the cursor the last one left, at most maxStepsPerRun steps before the deadline.
            const { value, sleepMs } = await runtime.step(
              async ({ tx, cursor, size }) => {
                const reopen = await asIngestionRole(
                  tx,
                  async () =>
                    await reopenRefusedCopiesTx(tx, {
                      after:
                        cursor === null
                          ? null
                          : brandPersistedCaseLawDecisionId(cursor),
                      limit: size,
                    }),
                );
                if (reopen.reopened.length > 0) {
                  await recordSystemAudit(
                    tx,
                    "system:case-law-refused-copy-reopen",
                    {
                      subject: runId,
                      counts: { reopenedDecisions: reopen.reopened.length },
                    },
                  );
                }
                return {
                  cursor: reopen.cursor,
                  done: reopen.cursor === null,
                  value: reopen,
                };
              },
            );
            totals.reopened += value.reopened.length;
            totals.partlyRefused += value.partlyRefused.length;
            if (value.partlyRefused.length > 0) {
              logger.warn("scheduler.case_law_refused_copies_left", {
                "caseLawRefusedCopy.decisionIds": value.partlyRefused.join(","),
              });
            }
            if (value.cursor === null) {
              return "complete" as const;
            }
            if (clock() + sleepMs + BATCH_START_RESERVE_MS >= deadline) {
              return "budget" as const;
            }
            await sleep(sleepMs, undefined, { signal: boundedSignal });
          }
          return "budget" as const;
        } finally {
          await runtime.close();
        }
      },
      catch: (cause: unknown) => cause,
    });
    const stop = outcome.match<RunStop>({ ok: (end) => end, err: stopOf });
    logger.info("scheduler.case_law_refused_copies_reopened", {
      "caseLawRefusedCopy.reopened": totals.reopened,
      "caseLawRefusedCopy.partlyRefused": totals.partlyRefused,
      "caseLawRefusedCopy.stop": stop,
    });
    if (outcome.isOk() || stop !== "failed") {
      return Result.ok();
    }
    return Result.err(
      new SchedulerTaskFailure({
        message: "Case-law refused copy reopen failed",
        cause: schedulerFailureCause(outcome.error),
      }),
    );
  };

export const reopenCaseLawRefusedCopiesTask =
  createCaseLawRefusedCopyReopenTask();
