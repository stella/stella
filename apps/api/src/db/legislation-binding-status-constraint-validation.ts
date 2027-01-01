import { readConstraintCompletion } from "./online-constraint-completion";
import { validateOnlineConstraints } from "./online-ddl";
import type { OnlineConstraintValidation } from "./online-ddl";
import type { OnlineRepair } from "./online-migration-connection";

const INTRODUCED_BY = "20261222105000_legislation_binding_status";

/**
 * The check migration 20261222105000_legislation_binding_status adds NOT VALID.
 * It reads a column the migration adds with an admitted default, so
 * validation has no data work.
 */
export const LEGISLATION_BINDING_STATUS_CONSTRAINT = {
  tableName: "legislation_documents",
  constraintName: "legislation_documents_binding_status_values",
} as const satisfies OnlineConstraintValidation;

export const LEGISLATION_BINDING_STATUS_CONSTRAINT_VALIDATION = {
  introducedBy: INTRODUCED_BY,
  name: LEGISLATION_BINDING_STATUS_CONSTRAINT.constraintName,
  needsIndexes: [],
  readCompletion: async (connection) =>
    await readConstraintCompletion({
      connection,
      tableName: LEGISLATION_BINDING_STATUS_CONSTRAINT.tableName,
      constraintName: LEGISLATION_BINDING_STATUS_CONSTRAINT.constraintName,
      repairName: LEGISLATION_BINDING_STATUS_CONSTRAINT.constraintName,
    }),
  repair: async (connection, tables) =>
    await validateOnlineConstraints({
      connection,
      tables,
      constraints: [LEGISLATION_BINDING_STATUS_CONSTRAINT],
    }),
} satisfies OnlineRepair;
