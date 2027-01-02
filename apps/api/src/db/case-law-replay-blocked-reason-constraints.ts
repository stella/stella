import { readConstraintCompletion } from "./online-constraint-completion";
import { validateOnlineConstraints } from "./online-ddl";
import type { OnlineConstraintValidation } from "./online-ddl";
import type { OnlineRepair } from "./online-migration-connection";

/**
 * The replay receipt reason check, re-added NOT VALID under the same name
 * each time a migration widens it:
 * 20261209003000_case_law_replay_kept_observation for `kept-observation`,
 * 20261214053000_case_law_replay_unresolved_overlap for `unresolved-overlap`,
 * 20261225122553_case_law_replay_unsettled_document for `unsettled-document`.
 * Keeping the name keeps a release that validates this check compatible with
 * the widened schema. Each replacement admits every reason the check it
 * replaces admitted, so every row satisfies it already and there is no data
 * work, only the validation after the newest widening, which `introducedBy`
 * names.
 */
export const CASE_LAW_REPLAY_BLOCKED_REASON_CONSTRAINTS = [
  {
    tableName: "case_law_replay_blocked",
    constraintName: "case_law_replay_blocked_reason_check",
    introducedBy: "20261225122553_case_law_replay_unsettled_document",
  },
] as const satisfies readonly (OnlineConstraintValidation & {
  introducedBy: string;
})[];

export const CASE_LAW_REPLAY_BLOCKED_REASON_CONSTRAINT_VALIDATIONS =
  CASE_LAW_REPLAY_BLOCKED_REASON_CONSTRAINTS.map(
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
