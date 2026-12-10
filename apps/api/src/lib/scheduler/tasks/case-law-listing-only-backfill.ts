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
import { drizzleQuery } from "@/api/db/backfill-runtime";
import { scheduledPendingRowWalk } from "@/api/db/pending-row-backfill";
import type { SchedulerTask } from "@/api/lib/scheduler/types";
import { recordSystemAudit } from "@/api/lib/system-audit/record";

import {
  CASE_LAW_LISTING_ONLY_BACKFILL_JOB_ID,
  CASE_LAW_LISTING_ONLY_OWED,
} from "./case-law-listing-only-backfill-job";
import {
  createOneShotBackfillTask,
  type OneShotBackfillOptions,
} from "./one-shot-backfill";

export const BACKFILL_CASE_LAW_LISTING_ONLY_TASK =
  "caseLaw.backfillListingOnly" as const;

/** Decisions per window; the runtime may shrink it under load, never grow it. */
const PAGE_ROWS = 500;

/** The walk: one window of the primary key per batch, its owed rows derived. */
export const CASE_LAW_LISTING_ONLY_WALK = scheduledPendingRowWalk({
  name: "case-law-listing-only",
  tableName: "case_law_decisions",
  pending: CASE_LAW_LISTING_ONLY_OWED,
  pick: { kind: "window", pageIndex: "case_law_decisions_pkey" },
  set: "listing_only = case_law_listing_only(metadata)",
  batchSize: PAGE_ROWS,
});

export const createCaseLawListingOnlyBackfill = ({
  pageRows = PAGE_ROWS,
  ...options
}: OneShotBackfillOptions): SchedulerTask =>
  createOneShotBackfillTask(
    {
      name: CASE_LAW_LISTING_ONLY_BACKFILL_JOB_ID,
      tableName: "case_law_decisions",
      pageRows: Math.min(pageRows, CASE_LAW_LISTING_ONLY_WALK.batchSize),
      batch: async ({ tx, cursor, size, runId }) => {
        const step = await CASE_LAW_LISTING_ONLY_WALK.step({
          tx: { query: drizzleQuery(tx) },
          size,
          cursor,
        });
        if (step.value > 0) {
          await recordSystemAudit(tx, "system:case-law-listing-only-backfill", {
            subject: runId,
            counts: { updatedDecisions: step.value },
          });
        }
        return step;
      },
      events: {
        held: "scheduler.case_law_listing_only_backfill_held",
        leaseLost: "scheduler.case_law_listing_only_backfill_lease_lost",
        progress: "scheduler.case_law_listing_only_backfilled",
        failure: "Case-law listing-only backfill failed",
      },
      attribute: "listingOnly",
    },
    options,
  );
