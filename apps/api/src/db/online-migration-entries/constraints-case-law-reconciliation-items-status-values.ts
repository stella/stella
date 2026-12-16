import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "constraints-case-law-reconciliation-items-status-values",
  introducedBy: "20261216001557_case_law_reconciliation_owed_items",
  lifecycle: "pending",
  type: "constraints",
  values: [
    {
      tableName: "case_law_reconciliation_items",
      constraintName: "case_law_reconciliation_items_status_values",
    },
  ],
} satisfies OnlineMigrationEntry;
