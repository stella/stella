import { Result } from "better-result";
import { setTimeout as sleep } from "node:timers/promises";

import {
  BackfillHeldError,
  createScriptBackfillRuntime,
} from "@/api/db/backfill-runtime";
import { loadGateHealthConfig } from "@/api/env-online-index";
import { CASE_LAW_POPULATION_FOLD_BATCH_LIMIT } from "@/api/lib/case-law/population-count-limits";
import { foldCaseLawPopulationStep } from "@/api/lib/case-law/population-fold";
import {
  logSchedulerBackfillStatus,
  SCHEDULER_BACKFILL_IDS,
} from "@/api/lib/scheduler/backfill-config";
import {
  schedulerFailureCause,
  type SchedulerTask,
  SchedulerTaskFailure,
} from "@/api/lib/scheduler/types";

export const FOLD_CASE_LAW_POPULATION_COUNTS_TASK =
  "caseLaw.foldPopulationCounts" as const;

const RUN_BUDGET_MS = 45_000;
// Leave room for a governed indicator read and one bounded write transaction.
const BATCH_START_RESERVE_MS = 10_000;

type PopulationFoldOptions = {
  createRuntime?: typeof createScriptBackfillRuntime;
  clock?: () => number;
};

/**
 * Writers append population and calendar deltas; this owner folds bounded
 * batches of both in separate transactions.
 */
export const createCaseLawPopulationFoldTask =
  ({
    createRuntime = createScriptBackfillRuntime,
    clock = () => performance.now(),
  }: PopulationFoldOptions = {}): SchedulerTask =>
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
    const healthConfig = loadGateHealthConfig();
    const maxBatchesPerRun = RUN_BUDGET_MS / healthConfig.minSleepMs;
    const runtime = createRuntime({
      slotPriority: { kind: "backfill" },
      db,
      name: SCHEDULER_BACKFILL_IDS.populationCounts,
      tableName: "case_law_population_deltas",
      initialSize: CASE_LAW_POPULATION_FOLD_BATCH_LIMIT,
      config: {
        ...healthConfig,
        minSize: 128,
        maxSize: CASE_LAW_POPULATION_FOLD_BATCH_LIMIT,
        batchStatementTimeoutMs: 5000,
        batchLockTimeoutMs: 1000,
      },
      observeStatus: logSchedulerBackfillStatus,
      reporting: "changes",
      statementTimeoutPolicy: "fail",
    });
    const outcome = await Result.tryPromise({
      try: async () => {
        try {
          for (let batch = 0; batch < maxBatchesPerRun; batch += 1) {
            if (clock() + BATCH_START_RESERVE_MS >= deadline) {
              scheduleContinuation(dueAt.claimedAtDate());
              return;
            }
            boundedSignal.throwIfAborted();
            const result = await runtime.step(async ({ tx, size }) => {
              boundedSignal.throwIfAborted();
              const { population, calendar, done, busy } =
                await foldCaseLawPopulationStep(tx, { size, subject: runId });
              return {
                cursor: null,
                done,
                value: {
                  folded: population + calendar,
                  done,
                  busy,
                },
              };
            });
            logger.info("scheduler.case_law_population_folded", {
              "caseLawPopulation.deltas": result.value.folded,
            });
            if (result.value.done) {
              return;
            }
            // Nothing folded ends the run, unless the calendar lock was busy:
            // a seed batch holds it while it drains its own deltas, and the
            // queue behind it is still this owner's to fold.
            if (result.value.folded === 0 && !result.value.busy) {
              return;
            }
            if (clock() + result.sleepMs + BATCH_START_RESERVE_MS >= deadline) {
              scheduleContinuation(dueAt.claimedAtDate());
              return;
            }
            await sleep(result.sleepMs, undefined, { signal: boundedSignal });
          }
          scheduleContinuation(dueAt.claimedAtDate());
        } finally {
          await runtime.close();
        }
      },
      catch: (cause: unknown) => cause,
    });
    if (outcome.isErr()) {
      if (outcome.error instanceof BackfillHeldError) {
        logger.info("scheduler.case_law_population_fold_held");
        return Result.ok();
      }
      return Result.err(
        new SchedulerTaskFailure({
          message: "Case-law population fold failed",
          cause: schedulerFailureCause(outcome.error),
        }),
      );
    }
    return Result.ok();
  };

export const foldCaseLawPopulationCountsTask =
  createCaseLawPopulationFoldTask();
