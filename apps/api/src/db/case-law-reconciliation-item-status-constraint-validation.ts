import { readConstraintCompletion } from "./online-constraint-completion";
import { validateOnlineConstraints } from "./online-ddl";
import type { OnlineConstraintValidation } from "./online-ddl";
import type { MigrationOwnedOnlineRepair } from "./online-migration-connection";

/**
 * The status check migration 20261216113420_case_law_reconciliation_owed_items
 * widens NOT VALID on the reconciliation items. Every stored row already met
 * the narrower check it replaces, so validation has no data work.
 */
export const CASE_LAW_RECONCILIATION_ITEM_STATUS_CONSTRAINT = {
  tableName: "case_law_reconciliation_items",
  constraintName: "case_law_reconciliation_items_status_values",
} as const satisfies OnlineConstraintValidation;

export const CASE_LAW_RECONCILIATION_ITEM_STATUS_CONSTRAINT_VALIDATION = {
  introducedBy: "20261216113420_case_law_reconciliation_owed_items",
  name: CASE_LAW_RECONCILIATION_ITEM_STATUS_CONSTRAINT.constraintName,
  needsIndexes: [],
  readCompletion: async (connection) =>
    await readConstraintCompletion({
      connection,
      ...CASE_LAW_RECONCILIATION_ITEM_STATUS_CONSTRAINT,
      repairName: CASE_LAW_RECONCILIATION_ITEM_STATUS_CONSTRAINT.constraintName,
    }),
  repair: async (connection, tables) =>
    await validateOnlineConstraints({
      connection,
      tables,
      constraints: [CASE_LAW_RECONCILIATION_ITEM_STATUS_CONSTRAINT],
    }),
} satisfies MigrationOwnedOnlineRepair;
