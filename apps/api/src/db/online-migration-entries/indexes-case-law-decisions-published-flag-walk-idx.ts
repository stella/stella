import { CASE_LAW_PUBLISHED_FLAG_WALK_INDEXES } from "../case-law-published-flag-indexes";
import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "indexes-case-law-decisions-published-flag-walk-idx",
  introducedBy: "20261217102319_case_law_published_flag_walk_indexes",
  lifecycle: "pending",
  type: "indexes",
  // The busiest walks first.
  values: [
    CASE_LAW_PUBLISHED_FLAG_WALK_INDEXES.listedDate,
    CASE_LAW_PUBLISHED_FLAG_WALK_INDEXES.listedCourtDate,
    CASE_LAW_PUBLISHED_FLAG_WALK_INDEXES.listedDecisionTypeDate,
    CASE_LAW_PUBLISHED_FLAG_WALK_INDEXES.listedLanguageDate,
    CASE_LAW_PUBLISHED_FLAG_WALK_INDEXES.countryAuthority,
  ],
} satisfies OnlineMigrationEntry;
