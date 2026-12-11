import { CASE_LAW_LIVE_LEGACY_RAW_INDEX } from "@/api/lib/legal-search/case-law-legacy-reference-sql";

import type { OnlineMigrationEntry } from "../online-migration-entry";

const introducedBy = "20261211113855_case_law_live_legacy_raw_unpacked_index";

export default {
  id: "replacements-case-law-decisions-live-legacy-raw-source-idx",
  introducedBy,
  lifecycle: "pending",
  type: "replacements",
  // The older index also held every packed pointer, which the probe never
  // reads; it is dropped once the narrower one is valid and ready.
  values: [
    {
      introducedBy,
      legacyName: "case_law_decisions_live_legacy_raw_source_idx",
      replacementNames: [CASE_LAW_LIVE_LEGACY_RAW_INDEX],
    },
  ],
} satisfies OnlineMigrationEntry;
