/**
 * Decisions stored before `case_law_decisions.listing_only` and `published`
 * existed get the values their columns state, as a load-governed scheduler
 * backfill. Every write since a column's migration is derived by its trigger,
 * so the owed rows are a fixed set (`CASE_LAW_LISTING_ONLY_OWED`) and one
 * pass settles them; the job then retires itself, which is the completion a
 * later validation of the columns reads (`readCaseLawListingOnlyBackfillCompletion`).
 *
 * It runs here rather than in a deploy's online phase: a pass writes a row
 * version of every stored decision, which on a corpus-sized table brings the
 * table's own autovacuum round more than once, and the governor rightly slows
 * the pass for it. Only a scheduler job can wait that out without holding a
 * deploy.
 *
 * Each run reads one window of the table in id order
 * (`case_law_decisions_pkey`, `PendingRowPick`), so a statement reads at most
 * one batch of rows however few are still owed, and writes only its owed
 * rows, guarded by the owed predicate: a committed batch is never written
 * again. The batch names `listing_only` and sets it to
 * `case_law_listing_only(metadata)`, the derivation its trigger applies to
 * every write (and applies again to this one); naming it also fires the
 * published trigger, so one row version settles both. Raw SQL keeps
 * `updated_at` as it was. A row a writer holds is passed over and taken again
 * once the walk reaches the end.
 *
 * No index names either column while the backfill runs: a changed column an
 * index reads, even only in its predicate, rules out a heap-only update, and
 * every batch would then write all of the table's indexes.
 */
import { panic, Result } from "better-result";
import { and, eq, sql } from "drizzle-orm";

import type { Verdict } from "@stll/db-load-gate/health";
import { sanitizeErrorAttributesForOutput } from "@stll/errors";

import {
  BackfillHeldError,
  createScriptBackfillRuntime,
  drizzleQuery,
} from "@/api/db/backfill-runtime";
import { scheduledPendingRowWalk } from "@/api/db/pending-row-backfill";
import { schedulerJobs } from "@/api/db/schema";
import { retryLockRefusal } from "@/api/lib/case-law/population-seed-batch";
import {
  logSchedulerBackfillStatus,
  schedulerBackfillConfig,
} from "@/api/lib/scheduler/backfill-config";
import {
  type SchedulerTask,
  SchedulerTaskFailure,
} from "@/api/lib/scheduler/types";
import { recordSystemAudit } from "@/api/lib/system-audit/record";

import {
  CASE_LAW_LISTING_ONLY_BACKFILL_JOB_ID,
  CASE_LAW_LISTING_ONLY_OWED,
} from "./case-law-listing-only-backfill-job";

export const BACKFILL_CASE_LAW_LISTING_ONLY_TASK =
  "caseLaw.backfillListingOnly" as const;

/** Decisions per window; the runtime may shrink it under load, never grow it. */
const PAGE_ROWS = 500;

const CONTINUATION_DELAY_MS = 1000;

/** The walk: one window of the primary key per batch, its owed rows derived. */
export const CASE_LAW_LISTING_ONLY_WALK = scheduledPendingRowWalk({
  name: "case-law-listing-only",
  tableName: "case_law_decisions",
  pending: CASE_LAW_LISTING_ONLY_OWED,
  pick: { kind: "window", pageIndex: "case_law_decisions_pkey" },
  set: "listing_only = case_law_listing_only(metadata)",
  batchSize: PAGE_ROWS,
});

type BackfillOptions = {
  pageRows?: number;
  createRuntime?: typeof createScriptBackfillRuntime;
  readVerdict?: () => Promise<Verdict>;
  clock: () => number;
  observeStatus?: typeof logSchedulerBackfillStatus;
};

export const createCaseLawListingOnlyBackfill =
  ({
    pageRows = PAGE_ROWS,
    createRuntime = createScriptBackfillRuntime,
    readVerdict,
    clock,
    observeStatus = logSchedulerBackfillStatus,
  }: BackfillOptions): SchedulerTask =>
  async ({ db, job, logger, runId, scheduleContinuation, signal }) => {
    if (job.payload?.["completed"] === true) {
      return Result.ok();
    }
    signal.throwIfAborted();
    const leaseToken =
      job.lockedBy ?? panic("Listing-only backfill requires a scheduler lease");
    const size = Math.min(pageRows, CASE_LAW_LISTING_ONLY_WALK.batchSize);
    const runtime = createRuntime({
      db,
      name: CASE_LAW_LISTING_ONLY_BACKFILL_JOB_ID,
      tableName: "case_law_decisions",
      initialSize: size,
      config: {
        ...schedulerBackfillConfig(),
        minSize: Math.min(100, size),
        maxSize: size,
      },
      clock,
      readVerdict,
      observeStatus,
      reporting: "changes",
      statementTimeoutPolicy: "fail",
    });
    // Set inside the step, so read through the object, not a narrowed local.
    const retirement = { leaseLost: false };
    const settled = Result.flatten(
      await Result.tryPromise({
        try: async () => {
          try {
            // A writer holding a row the walk waits for refuses the batch,
            // which rolled back whole, so taking it again replays nothing.
            return await retryLockRefusal(
              async () =>
                await runtime.step(async ({ tx, cursor, size: window }) => {
                  signal.throwIfAborted();
                  const step = await CASE_LAW_LISTING_ONLY_WALK.step({
                    tx: { query: drizzleQuery(tx) },
                    size: window,
                    cursor,
                  });
                  if (step.value > 0) {
                    await recordSystemAudit(
                      tx,
                      "system:case-law-listing-only-backfill",
                      {
                        subject: runId,
                        counts: { updatedDecisions: step.value },
                      },
                    );
                  }
                  if (!step.done) {
                    return step;
                  }
                  // The scheduler's one-shot retirement, persisted with the
                  // final checkpoint so a crash cannot restart the walk.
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
                  return step;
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
          "scheduler.case_law_listing_only_backfill_held",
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
          message: "Case-law listing-only backfill failed",
          cause: settled.error,
        }),
      );
    }
    if (retirement.leaseLost) {
      logger.info("scheduler.case_law_listing_only_backfill_lease_lost", {});
      return Result.ok();
    }
    logger.info("scheduler.case_law_listing_only_backfilled", {
      "listingOnly.updated": settled.value.value,
      "listingOnly.status": settled.value.done ? "complete" : "progress",
    });
    if (!settled.value.done && !signal.aborted) {
      scheduleContinuation(
        new Date(
          clock() + Math.max(CONTINUATION_DELAY_MS, settled.value.sleepMs),
        ),
      );
    }
    return Result.ok();
  };
