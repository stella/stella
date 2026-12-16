import { readConstraintCompletion } from "./online-constraint-completion";
import { validateOnlineConstraints } from "./online-ddl";
import type { OnlineConstraintValidation } from "./online-ddl";
import type { OnlineRepair } from "./online-migration-connection";

const CASE_LAW_DECISION_REVIEW_CONSTRAINTS_INTRODUCED_BY =
  "20261217075610_case_law_decision_review_set_aside";
const REMEDY_UNLINKED_REASON_CONSTRAINTS_INTRODUCED_BY =
  "20261216010500_case_law_decision_review_unlinked_reason";

/**
 * The outcome check migration
 * 20261217075610_case_law_decision_review_set_aside replaces NOT VALID to
 * admit `set_aside_in_whole_or_part`. No existing row has that outcome, so
 * validation has no data work.
 */
export const CASE_LAW_DECISION_REVIEW_CONSTRAINTS = [
  {
    tableName: "case_law_decision_reviews",
    constraintName: "case_law_decision_reviews_outcome_values",
  },
] as const satisfies readonly OnlineConstraintValidation[];

/**
 * The checks on `unlinked_reason` migration
 * 20261216010500_case_law_decision_review_unlinked_reason adds NOT VALID with
 * the column. Every row from before it holds null, so validation has no data
 * work.
 */
export const REMEDY_UNLINKED_REASON_CONSTRAINTS = [
  {
    tableName: "case_law_decision_reviews",
    constraintName: "case_law_decision_reviews_unlinked_reason_values",
  },
  {
    tableName: "case_law_decision_reviews",
    constraintName: "case_law_decision_reviews_unlinked_reason_unlinked",
  },
] as const satisfies readonly OnlineConstraintValidation[];

const validationOf = (
  introducedBy: string,
  constraint: OnlineConstraintValidation,
): OnlineRepair => ({
  introducedBy,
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
});

export const CASE_LAW_DECISION_REVIEW_CONSTRAINT_VALIDATIONS =
  CASE_LAW_DECISION_REVIEW_CONSTRAINTS.map((constraint) =>
    validationOf(
      CASE_LAW_DECISION_REVIEW_CONSTRAINTS_INTRODUCED_BY,
      constraint,
    ),
  );

export const REMEDY_UNLINKED_REASON_CONSTRAINT_VALIDATIONS =
  REMEDY_UNLINKED_REASON_CONSTRAINTS.map((constraint) =>
    validationOf(REMEDY_UNLINKED_REASON_CONSTRAINTS_INTRODUCED_BY, constraint),
  );
