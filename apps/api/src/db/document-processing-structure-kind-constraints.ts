import { readConstraintCompletion } from "./online-constraint-completion";
import { validateOnlineConstraints } from "./online-ddl";
import type { OnlineConstraintValidation } from "./online-ddl";
import type { OnlineRepair } from "./online-migration-connection";

/**
 * The processing kind check, re-added NOT VALID under the same name each time
 * a migration widens it: 20261201064900_document_processing_structure_kind
 * for `structure`, 20261204100200_document_processing_description_kind for
 * `description`, then
 * 20261223200000_document_processing_version_word_count_kind for
 * `version-word-count`. Keeping the name keeps a release that validates this
 * check compatible with the widened schema. Each replacement admits every
 * kind the check it replaces admitted, so every row satisfies it already and
 * there is no data work, only the validation after the newest widening, which
 * `introducedBy` names.
 */
export const DOCUMENT_PROCESSING_STRUCTURE_KIND_CONSTRAINTS = [
  {
    tableName: "document_processing_runs",
    constraintName: "document_processing_runs_kind_values_check",
    introducedBy: "20261223200000_document_processing_version_word_count_kind",
  },
] as const satisfies readonly (OnlineConstraintValidation & {
  introducedBy: string;
})[];

export const DOCUMENT_PROCESSING_STRUCTURE_KIND_CONSTRAINT_VALIDATIONS =
  DOCUMENT_PROCESSING_STRUCTURE_KIND_CONSTRAINTS.map(
    (constraint) =>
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
