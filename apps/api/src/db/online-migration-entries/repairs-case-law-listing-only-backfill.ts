import { CASE_LAW_LISTING_ONLY_BACKFILL } from "../case-law-listing-only-backfill";
import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "repairs-case-law-listing-only-backfill",
  introducedBy: "20261209133915_case_law_published",
  lifecycle: "pending",
  type: "repairs",
  values: [CASE_LAW_LISTING_ONLY_BACKFILL],
} satisfies OnlineMigrationEntry;
