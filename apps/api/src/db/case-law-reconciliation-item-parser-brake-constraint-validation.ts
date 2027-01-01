import { readConstraintCompletion } from "./online-constraint-completion";
import { validateOnlineConstraints } from "./online-ddl";
import type { OnlineConstraintValidation } from "./online-ddl";
import type { MigrationOwnedOnlineRepair } from "./online-migration-connection";

/**
 * The parser brake migration 20261231172300_case_law_reconciliation_parser_brake
 * adds the all-or-none check NOT VALID on case_law_reconciliation_items. Every
 * stored row has NULL in all four new columns, so validation has no data work.
 */
export const CASE_LAW_RECONCILIATION_ITEM_PARSER_BRAKE_CONSTRAINT = {
  tableName: "case_law_reconciliation_items",
  constraintName: "case_law_reconciliation_items_parser_brake_complete",
} as const satisfies OnlineConstraintValidation;

export const CASE_LAW_RECONCILIATION_ITEM_PARSER_BRAKE_CONSTRAINT_VALIDATION = {
  introducedBy: "20261231172300_case_law_reconciliation_parser_brake",
  name: CASE_LAW_RECONCILIATION_ITEM_PARSER_BRAKE_CONSTRAINT.constraintName,
  needsIndexes: [],
  readCompletion: async (connection) =>
    await readConstraintCompletion({
      connection,
      ...CASE_LAW_RECONCILIATION_ITEM_PARSER_BRAKE_CONSTRAINT,
      repairName:
        CASE_LAW_RECONCILIATION_ITEM_PARSER_BRAKE_CONSTRAINT.constraintName,
    }),
  repair: async (connection, tables) =>
    await validateOnlineConstraints({
      connection,
      tables,
      constraints: [CASE_LAW_RECONCILIATION_ITEM_PARSER_BRAKE_CONSTRAINT],
    }),
} satisfies MigrationOwnedOnlineRepair;
