import { panic, Result } from "better-result";
import { and, eq, sql } from "drizzle-orm";

import type { Verdict } from "@stll/db-load-gate/health";
import { sanitizeErrorAttributesForOutput } from "@stll/errors";

import {
  BackfillHeldError,
  createScriptBackfillRuntime,
} from "@/api/db/backfill-runtime";
import { schedulerJobs } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { retryLockRefusal } from "@/api/lib/case-law/population-seed-batch";
import {
  logSchedulerBackfillStatus,
  schedulerBackfillConfig,
} from "@/api/lib/scheduler/backfill-config";
import {
  schedulerFailureCause,
  type SchedulerTask,
  type SchedulerTaskContext,
  SchedulerTaskFailure,
} from "@/api/lib/scheduler/types";

const CONTINUATION_DELAY_MS = 1000;

/** What a caller (the registry, a test) sets of a one-shot backfill's run. */
export type OneShotBackfillOptions = {
  pageRows?: number;
  createRuntime?: typeof createScriptBackfillRuntime;
  readVerdict?: () => Promise<Verdict>;
  clock: () => number;
  observeStatus?: typeof logSchedulerBackfillStatus;
};

type OneShotBackfillBatch = (options: {
  tx: Transaction;
  cursor: string | null;
  size: number;
  runId: SchedulerTaskContext["runId"];
  signal: AbortSignal;
}) => Promise<{
  cursor: string | null;
  done: boolean;
  value: number;
  /** When an unfinished walk goes on: at once when omitted. */
  resume?: "at-once" | "next-scheduled-run";
}>;

/** One historical backfill over a fixed set of rows, run once to its end. */
type OneShotBackfill = {
  /** The job's id, which also names the runtime's checkpoint. */
  name: string;
  /** The table whose health governs each batch. */
  tableName: string;
  /** Rows per batch; the runtime may shrink it under load, never grow it. */
  pageRows: number;
  /** Stops each run before any database work, with its own event. */
  killSwitch?: { engaged: () => boolean; event: string };
  /**
   * One batch from `cursor`, audited by the owning module: `done` once it
   * finds nothing left, which retires the job in the same transaction.
   */
  batch: OneShotBackfillBatch;
  events: {
    held: string;
    leaseLost: string;
    progress: string;
    failure: string;
  };
  /** The prefix of the progress record's attributes. */
  attribute: string;
};

/**
 * A load-governed scheduler task that runs one batch of a backfill per run
 * and continues itself, unless a batch leaves the rest to the job's next
 * scheduled run, until a batch finds nothing left; then, under the
 * run's lease and with that final checkpoint, it disables its one-shot job
 * and records `completed`, so a crash cannot restart the walk. A runner that
 * lost its lease records nothing and leaves the cursor to the lease holder; a
 * held batch writes nothing and waits for the job's next run.
 */
export const createOneShotBackfillTask =
  (
    backfill: OneShotBackfill,
    {
      createRuntime = createScriptBackfillRuntime,
      readVerdict,
      clock,
      observeStatus = logSchedulerBackfillStatus,
    }: Omit<OneShotBackfillOptions, "pageRows">,
  ): SchedulerTask =>
  async ({ db, job, logger, runId, scheduleContinuation, signal }) => {
    if (backfill.killSwitch?.engaged() === true) {
      logger.info(backfill.killSwitch.event, {});
      return Result.ok();
    }
    if (job.payload?.["completed"] === true) {
      return Result.ok();
    }
    signal.throwIfAborted();
    const leaseToken =
      job.lockedBy ?? panic(`Backfill ${backfill.name} requires a lease`);
    const runtime = createRuntime({
      slotPriority: { kind: "backfill" },
      db,
      name: backfill.name,
      tableName: backfill.tableName,
      initialSize: backfill.pageRows,
      config: {
        ...schedulerBackfillConfig(),
        minSize: Math.min(100, backfill.pageRows),
        maxSize: backfill.pageRows,
      },
      clock,
      readVerdict,
      observeStatus,
      reporting: "changes",
      statementTimeoutPolicy: "fail",
    });
    // Set inside the step, so read through the object, not a narrowed local.
    const retirement = { leaseLost: false };
    const pace: { resume: "at-once" | "next-scheduled-run" } = {
      resume: "at-once",
    };
    const settled = Result.flatten(
      await Result.tryPromise({
        try: async () => {
          try {
            // A writer's lock that refused the batch rolled it back whole,
            // so taking it again replays nothing.
            return await retryLockRefusal(
              async () =>
                await runtime.step(async ({ tx, cursor, size }) => {
                  signal.throwIfAborted();
                  const step = await backfill.batch({
                    tx,
                    cursor,
                    size,
                    runId,
                    signal,
                  });
                  if (!step.done) {
                    pace.resume = step.resume ?? "at-once";
                    return step;
                  }
                  // audit: skip — retires the one-shot job; each batch's
                  // owner audits its own writes, and scheduler job runs keep
                  // the operator trail.
                  const retired = await tx
                    .update(schedulerJobs)
                    .set({
                      enabled: false,
                      payload: sql`coalesce(${schedulerJobs.payload}, '{}'::jsonb) || '{"completed":true}'::jsonb`,
                    })
                    .where(
                      and(
                        eq(schedulerJobs.id, job.id),
                        eq(schedulerJobs.lockedBy, leaseToken),
                      ),
                    )
                    .returning({ id: schedulerJobs.id });
                  if (retired.length === 0) {
                    // Another runner owns the job now: completion stays
                    // unrecorded and the walk keeps its cursor for it.
                    retirement.leaseLost = true;
                    return { cursor, done: false, value: 0 };
                  }
                  return { cursor: null, done: true, value: step.value };
                }),
              { canRetry: () => !signal.aborted },
            );
          } finally {
            await runtime.close();
          }
        },
        catch: (cause: unknown) => cause,
      }),
    );
    if (settled.isErr()) {
      if (settled.error instanceof BackfillHeldError) {
        logger.info(
          backfill.events.held,
          sanitizeErrorAttributesForOutput({
            ...(settled.error.holdUntil === null
              ? {}
              : { holdUntil: settled.error.holdUntil }),
            ...(settled.error.heldSince === null
              ? {}
              : { heldSince: settled.error.heldSince }),
          }),
        );
        return Result.ok();
      }
      return Result.err(
        new SchedulerTaskFailure({
          message: backfill.events.failure,
          cause: schedulerFailureCause(settled.error),
        }),
      );
    }
    if (retirement.leaseLost) {
      logger.info(backfill.events.leaseLost, {});
      return Result.ok();
    }
    logger.info(backfill.events.progress, {
      [`${backfill.attribute}.updated`]: settled.value.value,
      [`${backfill.attribute}.status`]: settled.value.done
        ? "complete"
        : "progress",
    });
    if (!settled.value.done && pace.resume === "at-once" && !signal.aborted) {
      scheduleContinuation(
        new Date(
          clock() + Math.max(CONTINUATION_DELAY_MS, settled.value.sleepMs),
        ),
      );
    }
    return Result.ok();
  };
