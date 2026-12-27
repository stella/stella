import { constraintRepairs } from "./constraint-repairs";
import type { OnlineConstraintValidation } from "./online-ddl";

const INTRODUCED_BY = "20261227110000_case_law_reread_ledger";

export const CASE_LAW_REREAD_LEDGER_CONSTRAINTS = [
  {
    tableName: "case_law_reread_runs",
    constraintName: "case_law_reread_runs_status_values",
  },
] as const satisfies readonly OnlineConstraintValidation[];

export const CASE_LAW_REREAD_LEDGER_CONSTRAINT_VALIDATIONS = constraintRepairs(
  INTRODUCED_BY,
  CASE_LAW_REREAD_LEDGER_CONSTRAINTS,
);
