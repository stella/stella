import { Result } from "better-result";
import { setTimeout as sleep } from "node:timers/promises";

import {
  BackfillHeldError,
  createScriptBackfillRuntime,
} from "@/api/db/backfill-runtime";
import type { Transaction } from "@/api/db/types";
import {
  CASE_LAW_POPULATION_SEED_BATCH_SIZE,
  caseLawPopulationSeedConfig,
  retryLockRefusal,
} from "@/api/lib/case-law/population-seed-batch";
import {
  logSchedulerBackfillStatus,
  schedulerBackfillConfig,
} from "@/api/lib/scheduler/backfill-config";
import {
  type SchedulerDb,
  schedulerFailureCause,
  type SchedulerTask,
  type SchedulerTaskContext,
  SchedulerTaskFailure,
} from "@/api/lib/scheduler/types";

const RUN_BUDGET_MS = 45_000;
/**
 * Room for a governed indicator read and a typical seed batch. No batch or
 * lock-refusal retry starts inside it, so a run overruns its budget by at most
 * one batch's statement timeout.
 */
const BATCH_START_RESERVE_MS = 10_000;

type CountSeedBatch = { cursor: string | null; done: boolean; value: number };

/** What one maintained count's seed owner runs and reports. */
export type CaseLawCountSeed = {
  /** The online repair whose checkpoint and heavy-work slot the runs share. */
  repairName: string;
  /** The table whose contention holds a batch (`write` contention). */
  tableName: string;
  /** Whether the seed has finished; a finished seed costs one read a run. */
  isComplete: (db: SchedulerDb) => Promise<boolean>;
  /** One seed batch, audited by the owning module. */
  seedBatch: (options: {
    tx: Transaction;
    size: number;
    runId: SchedulerTaskContext["runId"];
  }) => Promise<CountSeedBatch>;
  events: {
    seeded: string;
    held: string;
    complete: string;
    /** The log attribute that carries a batch's projected decisions. */
    projected: string;
    failure: string;
  };
};

type CountSeedOptions = {
  createRuntime?: typeof createScriptBackfillRuntime;
  clock?: () => number;
};

/**
 * A load-governed, bounded owner for one count seed: it resumes the seed's
 * checkpoint in runs of at most `RUN_BUDGET_MS` until the seed reports
 * complete, yielding whenever the governor holds the batch.
 */
export const createCaseLawCountSeedTask =
  (
    seed: CaseLawCountSeed,
    {
      createRuntime = createScriptBackfillRuntime,
      clock = () => performance.now(),
    }: CountSeedOptions = {},
  ): SchedulerTask =>
  async ({
    db,
    logger,
    runId,
    signal,
    scheduleContinuation,
    dueAt,
  }): Promise<Result<void, SchedulerTaskFailure>> => {
    signal.throwIfAborted();
    if (await seed.isComplete(db)) {
      return Result.ok();
    }
    const startedAt = clock();
    const deadline = startedAt + RUN_BUDGET_MS;
    // `clock` is monotonic, so the wall-clock time is the claim plus the time
    // this run has spent.
    const continueAfter = (pauseMs: number) => {
      scheduleContinuation(
        new Date(
          dueAt.claimedAtDate().getTime() + (clock() - startedAt) + pauseMs,
        ),
      );
    };
    const runtime = createRuntime({
      slotPriority: { kind: "backfill" },
      db,
      name: seed.repairName,
      tableName: seed.tableName,
      initialSize: CASE_LAW_POPULATION_SEED_BATCH_SIZE,
      config: caseLawPopulationSeedConfig(schedulerBackfillConfig()),
      observeStatus: logSchedulerBackfillStatus,
      reporting: "changes",
      statementTimeoutPolicy: "fail",
    });
    const outcome = Result.flatten(
      await Result.tryPromise({
        try: async (): Promise<Result<"complete" | "continued", unknown>> => {
          try {
            let pauseMs = 0;
            while (clock() + BATCH_START_RESERVE_MS < deadline) {
              signal.throwIfAborted();
              const deferral: { pauseMs: number | null } = { pauseMs: null };
              const seeded = await retryLockRefusal(
                async () =>
                  await runtime.step(async ({ tx, size }) => {
                    signal.throwIfAborted();
                    return await seed.seedBatch({ tx, size, runId });
                  }),
                {
                  canRetry: (backoffMs) => {
                    const fits =
                      clock() + backoffMs + BATCH_START_RESERVE_MS < deadline;
                    deferral.pauseMs = fits ? null : backoffMs;
                    return fits;
                  },
                },
              );
              if (seeded.isErr()) {
                // A refusal the budget leaves no time to retry: the batch
                // rolled back whole, so the next run takes it up.
                if (deferral.pauseMs !== null) {
                  pauseMs = deferral.pauseMs;
                  break;
                }
                return Result.err(seeded.error);
              }
              const result = seeded.value;
              logger.info(seed.events.seeded, {
                [seed.events.projected]: result.value,
              });
              if (result.done) {
                return Result.ok("complete");
              }
              if (
                clock() + result.sleepMs + BATCH_START_RESERVE_MS >=
                deadline
              ) {
                pauseMs = result.sleepMs;
                break;
              }
              await sleep(result.sleepMs, undefined, { signal });
            }
            continueAfter(pauseMs);
            return Result.ok("continued");
          } finally {
            await runtime.close();
          }
        },
        catch: (cause: unknown) => cause,
      }),
    );
    if (outcome.isErr()) {
      if (outcome.error instanceof BackfillHeldError) {
        logger.info(seed.events.held);
        return Result.ok();
      }
      return Result.err(
        new SchedulerTaskFailure({
          message: seed.events.failure,
          cause: schedulerFailureCause(outcome.error),
        }),
      );
    }
    if (outcome.value === "complete") {
      logger.info(seed.events.complete);
    }
    return Result.ok();
  };
