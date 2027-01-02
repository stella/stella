import { readConstraintCompletion } from "./online-constraint-completion";
import { validateOnlineConstraints } from "./online-ddl";
import type { OnlineConstraintValidation } from "./online-ddl";
import type { OnlineRepair } from "./online-migration-connection";

const INTRODUCED_BY = "20261213174500_case_law_source_record_reference";

/**
 * The two type checks migration 20261213174500_case_law_source_record_reference
 * replaces NOT VALID to admit a source record's address. Every value they
 * admitted before stays admitted, so validation has no data work.
 */
export const CASE_LAW_SOURCE_RECORD_REFERENCE_CONSTRAINTS = [
  {
    tableName: "case_law_decision_identifiers",
    constraintName: "case_law_decision_identifiers_type_values",
  },
  {
    tableName: "case_law_decisions",
    constraintName: "case_law_decisions_case_number_type_values",
  },
] as const satisfies readonly OnlineConstraintValidation[];

export const CASE_LAW_SOURCE_RECORD_REFERENCE_CONSTRAINT_VALIDATIONS =
  CASE_LAW_SOURCE_RECORD_REFERENCE_CONSTRAINTS.map(
    (constraint) =>
      ({
        introducedBy: INTRODUCED_BY,
        name: constraint.constraintName,
        needsIndexes: [],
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
