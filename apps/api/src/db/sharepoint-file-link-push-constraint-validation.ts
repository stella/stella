import { readConstraintCompletion } from "./online-constraint-completion";
import { validateOnlineConstraints } from "./online-ddl";
import type { OnlineConstraintValidation } from "./online-ddl";
import type { OnlineRepair } from "./online-migration-connection";

const TABLE_NAME = "sharepoint_file_links";
const INTRODUCED_BY = "20261212085316_sharepoint_file_link_push_states";

/**
 * The two status checks migration 20261212085316_sharepoint_file_link_push_states
 * replaces NOT VALID to admit the push states. No existing row is in a push
 * state, so validation has no data work.
 */
export const SHAREPOINT_FILE_LINK_PUSH_CONSTRAINTS = [
  "sharepoint_file_links_status_check",
  "sharepoint_file_links_status_fields_check",
].map((constraintName) => ({
  tableName: TABLE_NAME,
  constraintName,
})) satisfies readonly OnlineConstraintValidation[];

export const SHAREPOINT_FILE_LINK_PUSH_CONSTRAINT_VALIDATIONS =
  SHAREPOINT_FILE_LINK_PUSH_CONSTRAINTS.map(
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
