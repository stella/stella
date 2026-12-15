import { readConstraintCompletion } from "./online-constraint-completion";
import { validateOnlineConstraints } from "./online-ddl";
import type { OnlineConstraintValidation } from "./online-ddl";
import type { OnlineRepair } from "./online-migration-connection";

export const CASE_LAW_DECISION_REVIEW_CONSTRAINTS_INTRODUCED_BY =
  "20261214190000_case_law_decision_review_set_aside";

/**
 * The outcome check migration
 * 20261214190000_case_law_decision_review_set_aside replaces NOT VALID to
 * admit `set_aside_in_whole_or_part`. No existing row has that outcome, so
 * validation has no data work.
 */
export const CASE_LAW_DECISION_REVIEW_CONSTRAINTS = [
  {
    tableName: "case_law_decision_reviews",
    constraintName: "case_law_decision_reviews_outcome_values",
  },
] as const satisfies readonly OnlineConstraintValidation[];

export const CASE_LAW_DECISION_REVIEW_CONSTRAINT_VALIDATIONS =
  CASE_LAW_DECISION_REVIEW_CONSTRAINTS.map(
    (constraint) =>
      ({
        introducedBy: CASE_LAW_DECISION_REVIEW_CONSTRAINTS_INTRODUCED_BY,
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
