import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "constraints-case-law-reread-prior-keys",
  introducedBy: "20261226153000_case_law_reread_prior_keys",
  lifecycle: "pending",
  type: "constraints",
  values: [
    {
      tableName: "case_law_reread_items",
      constraintName: "case_law_reread_items_prior_keys_match_state",
    },
  ],
} satisfies OnlineMigrationEntry;
