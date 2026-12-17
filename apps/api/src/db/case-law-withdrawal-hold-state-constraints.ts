import { readConstraintCompletion } from "./online-constraint-completion";
import { validateOnlineConstraints } from "./online-ddl";
import type { OnlineConstraintValidation } from "./online-ddl";
import type { OnlineRepair } from "./online-migration-connection";

const INTRODUCED_BY = "20261217003104_case_law_withdrawal_hold_refused";

/**
 * The withdrawal hold state check, re-added NOT VALID under the same name by
 * 20261217003104_case_law_withdrawal_hold_refused for `refused`. It admits
 * every state the check it replaces admitted, so there is no data work, only
 * the validation.
 */
export const CASE_LAW_WITHDRAWAL_HOLD_STATE_CONSTRAINTS = [
  {
    tableName: "case_law_withdrawal_holds",
    constraintName: "case_law_withdrawal_holds_state_values",
  },
] as const satisfies readonly OnlineConstraintValidation[];

export const CASE_LAW_WITHDRAWAL_HOLD_STATE_CONSTRAINT_VALIDATIONS =
  CASE_LAW_WITHDRAWAL_HOLD_STATE_CONSTRAINTS.map(
    (constraint) =>
      ({
        name: constraint.constraintName,
        introducedBy: INTRODUCED_BY,
        readCompletion: async (connection) =>
          await readConstraintCompletion({
            connection,
            tableName: constraint.tableName,
            constraintName: constraint.constraintName,
            repairName: constraint.constraintName,
          }),
        // VALIDATE takes SHARE UPDATE EXCLUSIVE, so writers keep going while
        // it scans.
        repair: async (connection, tables) =>
          await validateOnlineConstraints({
            connection,
            tables,
            constraints: [constraint],
          }),
      }) satisfies OnlineRepair,
  );
