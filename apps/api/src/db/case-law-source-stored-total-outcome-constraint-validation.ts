import { readConstraintCompletion } from "./online-constraint-completion";
import { validateOnlineConstraints } from "./online-ddl";
import type { OnlineConstraintValidation } from "./online-ddl";
import type { OnlineRepair } from "./online-migration-connection";

const INTRODUCED_BY =
  "20261204140000_case_law_stored_total_refresh_outcome" as const;

/**
 * A source's last stored-count refresh outcome: the outcome and its date come
 * together, and the outcome is one of the declared values. Added NOT VALID,
 * so they hold for every write at once; existing rows are validated after
 * the deploy.
 */
export const CASE_LAW_SOURCE_STORED_TOTAL_OUTCOME_CONSTRAINTS = [
  {
    tableName: "case_law_sources",
    constraintName: "case_law_sources_stored_total_last_outcome_pair",
    introducedBy: INTRODUCED_BY,
  },
  {
    tableName: "case_law_sources",
    constraintName: "case_law_sources_stored_total_last_outcome_allowed",
    introducedBy: INTRODUCED_BY,
  },
] as const satisfies readonly (OnlineConstraintValidation & {
  introducedBy: string;
})[];

const validationOf = (
  constraint: (typeof CASE_LAW_SOURCE_STORED_TOTAL_OUTCOME_CONSTRAINTS)[number],
) =>
  ({
    name: constraint.constraintName,
    introducedBy: constraint.introducedBy,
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
  }) satisfies OnlineRepair;

export const CASE_LAW_SOURCE_STORED_TOTAL_OUTCOME_CONSTRAINT_VALIDATIONS =
  CASE_LAW_SOURCE_STORED_TOTAL_OUTCOME_CONSTRAINTS.map(validationOf);
