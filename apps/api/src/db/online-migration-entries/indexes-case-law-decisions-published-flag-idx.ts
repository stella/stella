import { CASE_LAW_PUBLISHED_FLAG_INDEXES } from "../case-law-published-flag-indexes";
import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "indexes-case-law-decisions-published-flag-idx",
  introducedBy: "20261218144727_case_law_published_flag_indexes",
  lifecycle: "pending",
  type: "indexes",
  // The busiest reads first.
  values: [
    CASE_LAW_PUBLISHED_FLAG_INDEXES.searchCandidate,
    CASE_LAW_PUBLISHED_FLAG_INDEXES.languageGroup,
    CASE_LAW_PUBLISHED_FLAG_INDEXES.citationMatchKey,
    CASE_LAW_PUBLISHED_FLAG_INDEXES.countryCourtDate,
    CASE_LAW_PUBLISHED_FLAG_INDEXES.countryDate,
    CASE_LAW_PUBLISHED_FLAG_INDEXES.sourceArrivals,
    CASE_LAW_PUBLISHED_FLAG_INDEXES.countryLanguageSource,
  ],
} satisfies OnlineMigrationEntry;
