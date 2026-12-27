import { constraintRepairs } from "./constraint-repairs";
import type { OnlineConstraintValidation } from "./online-ddl";

const INTRODUCED_BY = "20261226223220_case_law_reread_prior_keys";

/** Added NOT VALID with its nullable columns, so every stored row fits. */
export const CASE_LAW_REREAD_PRIOR_KEYS_CONSTRAINTS = [
  {
    tableName: "case_law_reread_items",
    constraintName: "case_law_reread_items_prior_keys_match_state",
  },
] as const satisfies readonly OnlineConstraintValidation[];

export const CASE_LAW_REREAD_PRIOR_KEYS_CONSTRAINT_VALIDATIONS =
  constraintRepairs(INTRODUCED_BY, CASE_LAW_REREAD_PRIOR_KEYS_CONSTRAINTS);
