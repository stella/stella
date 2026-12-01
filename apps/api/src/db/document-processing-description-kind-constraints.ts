import { readConstraintCompletion } from "./online-constraint-completion";
import { validateOnlineConstraints } from "./online-ddl";
import type { OnlineConstraintValidation } from "./online-ddl";
import type { OnlineRepair } from "./online-migration-connection";

/**
 * The kind check that migration 20261201065000_document_processing_description_kind
 * replaces NOT VALID to admit `description`: the replacement admits every kind
 * the check it replaces admitted, so every row satisfies it already and there
 * is no data work, only the validation.
 */
export const DOCUMENT_PROCESSING_DESCRIPTION_KIND_CONSTRAINTS = [
  {
    tableName: "document_processing_runs",
    constraintName: "document_processing_runs_kind_values_check",
    introducedBy: "20261201065000_document_processing_description_kind",
  },
] as const satisfies readonly (OnlineConstraintValidation & {
  introducedBy: string;
})[];

export const DOCUMENT_PROCESSING_DESCRIPTION_KIND_CONSTRAINT_VALIDATIONS =
  DOCUMENT_PROCESSING_DESCRIPTION_KIND_CONSTRAINTS.map(
    (constraint) =>
      ({
        // Named apart from the structure kind's validation of the same check.
        name: `${constraint.constraintName}:description-kind`,
        introducedBy: constraint.introducedBy,
        readCompletion: async (connection) =>
          await readConstraintCompletion({
            connection,
            tableName: constraint.tableName,
            constraintName: constraint.constraintName,
            repairName: `${constraint.constraintName}:description-kind`,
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
