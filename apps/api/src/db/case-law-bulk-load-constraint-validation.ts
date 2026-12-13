import { readConstraintCompletion } from "./online-constraint-completion";
import { validateOnlineConstraints } from "./online-ddl";
import type { OnlineConstraintValidation } from "./online-ddl";
import type { OnlineRepair } from "./online-migration-connection";

const INTRODUCED_BY = "20261212231600_case_law_bulk_load_field_overlong";

/**
 * The kind check migration 20261212231600_case_law_bulk_load_field_overlong
 * replaces NOT VALID to admit `field-overlong`. No existing row has that kind,
 * so validation has no data work.
 */
export const CASE_LAW_BULK_LOAD_CONSTRAINTS = [
  {
    tableName: "case_law_bulk_load_exceptions",
    constraintName: "case_law_bulk_load_exceptions_kind_values",
  },
] as const satisfies readonly OnlineConstraintValidation[];

export const CASE_LAW_BULK_LOAD_CONSTRAINT_VALIDATIONS =
  CASE_LAW_BULK_LOAD_CONSTRAINTS.map(
    (constraint) =>
      ({
        introducedBy: INTRODUCED_BY,
        name: constraint.constraintName,
        readCompletion: async (connection) =>
          await readConstraintCompletion({
            connection,
            tableName: constraint.tableName,
            constraintName: constraint.constraintName,
            repairName: constraint.constraintName,
          }),
        repair: async (connection, tables) =>
          await validateOnlineConstraints({
            connection,
            tables,
            constraints: [constraint],
          }),
      }) satisfies OnlineRepair,
  );
