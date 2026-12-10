import type { OwnershipEntry } from "../ownership-types.ts";

export default {
  id: "case-law-listing-only-write",
  capability: "Writing a decision's derived listing-only column",
  owner: ["apps/api/src/lib/scheduler/tasks/case-law-listing-only-backfill.ts"],
  summary:
    "`case_law_decisions.listing_only` is derived from the metadata marker by the trigger `case_law_decisions_zz_listing_only`, which replaces any value a writer sets. Writers change the marker in metadata; only the backfill that derives rows written before the column (the scheduler task `caseLaw.backfillListingOnly`, in raw SQL) names the column, so no second writer can make it drift from the marker.",
  enforcement: {
    kind: "table-column-write",
    specifiers: ["@/api/db/schema", "@/api/db/schema/case-law"],
    table: "caseLawDecisions",
    columns: ["listingOnly"],
    allowed: [],
  },
} as const satisfies OwnershipEntry;
