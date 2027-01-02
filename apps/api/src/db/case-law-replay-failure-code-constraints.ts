import { readConstraintCompletion } from "./online-constraint-completion";
import { validateOnlineConstraints } from "./online-ddl";
import type { OnlineConstraintValidation } from "./online-ddl";
import type { OnlineRepair } from "./online-migration-connection";

/**
 * The replay failure class check, re-added NOT VALID under the same name each
 * time a migration widens it: 20261207190000_case_law_replay_lost_citations_failure
 * for `lost-citations`. Keeping the name keeps a release that validates this
 * check compatible with the widened schema. Each replacement admits every
 * class the check it replaces admitted, so every row satisfies it already and
 * there is no data work, only the validation after the newest widening, which
 * `introducedBy` names.
 */
export const CASE_LAW_REPLAY_FAILURE_CODE_CONSTRAINTS = [
  {
    tableName: "case_law_replay_batches",
    constraintName: "case_law_replay_batches_failure_code_check",
    introducedBy: "20261207190000_case_law_replay_lost_citations_failure",
  },
] as const satisfies readonly (OnlineConstraintValidation & {
  introducedBy: string;
})[];

export const CASE_LAW_REPLAY_FAILURE_CODE_CONSTRAINT_VALIDATIONS =
  CASE_LAW_REPLAY_FAILURE_CODE_CONSTRAINTS.map(
    (constraint) =>
      ({
        name: constraint.constraintName,
        introducedBy: constraint.introducedBy,
        needsIndexes: [],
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
