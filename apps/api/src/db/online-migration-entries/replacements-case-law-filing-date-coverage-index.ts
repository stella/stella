import type { OnlineMigrationEntry } from "../online-migration-entry";

const introducedBy = "20261216043527_case_law_published_flag_walk_indexes";

export default {
  id: "replacements-case-law-filing-date-coverage-index",
  introducedBy,
  lifecycle: "pending",
  type: "replacements",
  values: [
    {
      introducedBy,
      legacyName: "case_law_decisions_source_filing_date_coverage_idx",
      replacementNames: [],
      tableName: "case_law_decisions",
      unread:
        "the coverage page reads its first and last year from the stored population counts; no other read filters by a docket's filing year, and no query-plan contract scans it",
    },
  ],
} satisfies OnlineMigrationEntry;
