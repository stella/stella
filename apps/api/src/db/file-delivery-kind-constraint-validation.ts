import { readConstraintCompletion } from "./online-constraint-completion";
import { validateOnlineConstraints } from "./online-ddl";
import type { OnlineConstraintValidation } from "./online-ddl";
import type { OnlineRepair } from "./online-migration-connection";

/**
 * Migration 20261204100000_temporary_file_delivery widens the kinds a staged
 * upload may have and adds the check NOT VALID. Every row written before it
 * holds one of the narrower kinds, which the check accepts; new rows are
 * checked from the start. Validating here keeps the scan out of the schema
 * transaction.
 */
export const FILE_DELIVERY_KIND_CONSTRAINT = {
  introducedBy: "20261204100000_temporary_file_delivery",
  tableName: "file_comparison_uploads",
  constraintName: "file_comparison_uploads_kind_check",
} as const satisfies OnlineConstraintValidation & { introducedBy: string };

export const FILE_DELIVERY_KIND_CONSTRAINT_VALIDATION = {
  name: FILE_DELIVERY_KIND_CONSTRAINT.constraintName,
  introducedBy: FILE_DELIVERY_KIND_CONSTRAINT.introducedBy,
  needsIndexes: [],
  readCompletion: async (connection) =>
    await readConstraintCompletion({
      connection,
      tableName: FILE_DELIVERY_KIND_CONSTRAINT.tableName,
      constraintName: FILE_DELIVERY_KIND_CONSTRAINT.constraintName,
      repairName: FILE_DELIVERY_KIND_CONSTRAINT.constraintName,
    }),
  repair: async (connection, tables) =>
    await validateOnlineConstraints({
      connection,
      tables,
      constraints: [FILE_DELIVERY_KIND_CONSTRAINT],
    }),
} satisfies OnlineRepair;
