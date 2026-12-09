/**
 * Decisions stored before `case_law_decisions.listing_only` and `published`
 * existed get the values their columns state: the online repair behind
 * migration 20261209133915_case_law_published, which adds the second. Every
 * write since a column's migration is derived by its trigger, so the owed
 * rows are a fixed set: those stored before the first, and those stored
 * between the two, which hold `listing_only` but not `published`.
 *
 * The batch names `listing_only` and sets it to
 * `case_law_listing_only(metadata)`, the derivation its trigger applies to
 * every write (and applies again to this one); naming it also fires the
 * published trigger, so one row version settles both. Raw SQL keeps
 * `updated_at` as it was. Only an owed row is written, guarded by the owed
 * predicate: a committed batch is never written again and a re-run changes
 * nothing. The pass walks the table in id order, one window at a time
 * (`PendingRowPick`), so every statement reads at most one batch of rows
 * however few are still owed. Once a pass completes, only rows whose content
 * changed since are owed (`content_changed_at`, stamped on every insert and
 * metadata write).
 *
 * No index names either column while the walk runs: a changed column an
 * index reads, even only in its predicate, rules out a heap-only update, and
 * every batch would then write all of the table's indexes.
 */
import {
  CASE_LAW_DECISION_CONTENT_WATERMARK,
  createPendingRowBackfill,
  type PendingRowBackfillOptions,
} from "./pending-row-backfill";

/** Decisions per batch; the runtime may shrink it under load. */
const BATCH = 500;

/** The migration that added the later column, `published`, and its trigger. */
const CASE_LAW_PUBLISHED_MIGRATION = "20261209133915_case_law_published";

/** The rows a pass owes before the watermark narrows them. */
const OWED = "(listing_only IS NULL OR published IS NULL)";

export const createCaseLawListingOnlyBackfill = ({
  batchSize = BATCH,
  ...options
}: PendingRowBackfillOptions = {}) =>
  createPendingRowBackfill(
    {
      name: "case-law-listing-only",
      introducedBy: CASE_LAW_PUBLISHED_MIGRATION,
      tableName: "case_law_decisions",
      pending: OWED,
      reason:
        "decisions stored before the listing-only and published columns await them",
      batchSize,
      walk: {
        pick: { kind: "window", pageIndex: "case_law_decisions_pkey" },
        set: "listing_only = case_law_listing_only(metadata)",
        // Before the first pass completes; after it, the watermark's seek
        // order reads only the rows changed since.
        probe: (owed) =>
          `SELECT 1 FROM public.case_law_decisions WHERE ${owed} ORDER BY id LIMIT 1`,
      },
      watermark: CASE_LAW_DECISION_CONTENT_WATERMARK,
    },
    options,
  );

export const CASE_LAW_LISTING_ONLY_BACKFILL =
  createCaseLawListingOnlyBackfill();
