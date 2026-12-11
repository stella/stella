import type { OnlineMigrationEntry } from "../online-migration-entry";

const introducedBy =
  "20261211112639_case_law_provision_citations_eli_idx_retirement";

export default {
  id: "replacements-case-law-provision-citations-eli-idx",
  introducedBy,
  lifecycle: "pending",
  type: "replacements",
  values: [
    {
      introducedBy,
      legacyName: "case_law_provision_citations_eli_idx",
      replacementNames: [],
      tableName: "case_law_provision_citations",
      unread:
        "every read by ELI filters on jurisdiction and work_eli and reads only columns case_law_provision_citations_eli_citing_idx carries; no read orders by the date-first key, and every other read of the table leads by decision id",
    },
  ],
} satisfies OnlineMigrationEntry;
