import type { OnlineMigrationEntry } from "../online-migration-entry";

const introducedBy =
  "20261211112639_case_law_provision_citations_eli_idx_retirement";

export default {
  id: "replacements-case-law-provision-citations-eli-idx",
  introducedBy,
  lifecycle: "pending",
  type: "replacements",
  // Every read by ELI filters on jurisdiction and work_eli and reads only
  // columns the citing index carries; no read orders by the date-first key,
  // and every other read of the table leads by decision id. Naming the
  // citing index makes the drop wait until it is valid and ready.
  values: [
    {
      introducedBy,
      legacyName: "case_law_provision_citations_eli_idx",
      replacementNames: ["case_law_provision_citations_eli_citing_idx"],
    },
  ],
} satisfies OnlineMigrationEntry;
