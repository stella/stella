import { CASE_LAW_RECONCILIATION_ITEM_STATUS_CONSTRAINT_VALIDATION } from "../case-law-reconciliation-item-status-constraint-validation";
import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "repairs-case-law-reconciliation-items-status-validation",
  introducedBy: "20261216053318_case_law_reconciliation_owed_items",
  lifecycle: "pending",
  type: "repairs",
  values: [CASE_LAW_RECONCILIATION_ITEM_STATUS_CONSTRAINT_VALIDATION],
} satisfies OnlineMigrationEntry;
