import type { OnlineMigrationEntry } from "../online-migration-entry";

/**
 * Migration 20261204032000_case_law_source_reported_total_read adds this
 * check NOT VALID: it holds for every write at once, and existing rows are
 * validated here, after the deploy.
 */
export default {
  id: "constraints-case-law-sources-reported-total-unreadable-pair",
  revision: 1632,
  lifecycle: "pending",
  type: "constraints",
  values: [
    {
      tableName: "case_law_sources",
      constraintName: "case_law_sources_reported_total_unreadable_pair",
    },
  ],
} satisfies OnlineMigrationEntry;
