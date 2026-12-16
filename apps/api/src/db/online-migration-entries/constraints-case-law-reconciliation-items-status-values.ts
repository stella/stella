import { CASE_LAW_RECONCILIATION_ITEM_STATUS_CONSTRAINT } from "../case-law-reconciliation-item-status-constraint-validation";
import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "constraints-case-law-reconciliation-items-status-values",
  introducedBy: "20261216053318_case_law_reconciliation_owed_items",
  lifecycle: "pending",
  type: "constraints",
  values: [CASE_LAW_RECONCILIATION_ITEM_STATUS_CONSTRAINT],
} satisfies OnlineMigrationEntry;
