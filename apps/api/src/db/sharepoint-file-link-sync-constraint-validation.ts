import { readConstraintCompletion } from "./online-constraint-completion";
import { validateOnlineConstraints } from "./online-ddl";
import type { OnlineConstraintValidation } from "./online-ddl";
import type { OnlineRepair } from "./online-migration-connection";

const TABLE_NAME = "sharepoint_file_links";
const INTRODUCED_BY = "20261209131044_sharepoint_file_link_sync";

/**
 * The checks and the member foreign key migration 20261209131044_sharepoint_file_link_sync adds
 * NOT VALID. They constrain only the columns that migration adds, whose
 * defaults every existing row satisfies, so validation has no data work.
 * Its two status checks are re-added by
 * 20261211090622_sharepoint_file_link_pull, whose entry validates them.
 */
export const SHAREPOINT_FILE_LINK_SYNC_CONSTRAINTS = [
  "sharepoint_file_links_sync_user_id_user_id_fkey",
  "sharepoint_file_links_mode_check",
  "sharepoint_file_links_mode_fields_check",
  "sharepoint_file_links_snapshot_status_check",
].map((constraintName) => ({
  tableName: TABLE_NAME,
  constraintName,
})) satisfies readonly OnlineConstraintValidation[];

export const SHAREPOINT_FILE_LINK_SYNC_CONSTRAINT_VALIDATIONS =
  SHAREPOINT_FILE_LINK_SYNC_CONSTRAINTS.map(
    (constraint) =>
      ({
        introducedBy: INTRODUCED_BY,
        name: constraint.constraintName,
        needsIndexes: [],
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
