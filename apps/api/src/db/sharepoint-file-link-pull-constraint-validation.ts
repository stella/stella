import { readConstraintCompletion } from "./online-constraint-completion";
import { validateOnlineConstraints } from "./online-ddl";
import type { OnlineConstraintValidation } from "./online-ddl";
import type { OnlineRepair } from "./online-migration-connection";

const TABLE_NAME = "sharepoint_file_links";
const INTRODUCED_BY = "20261210041307_sharepoint_file_link_pull";

/**
 * The checks migration 20261210041307_sharepoint_file_link_pull adds NOT
 * VALID: the failure-code check, and the two status checks it replaces under
 * their names to admit `pull_failed`. No existing row carries a failure code
 * or that status, so validation has no data work.
 */
export const SHAREPOINT_FILE_LINK_PULL_CONSTRAINTS = [
  "sharepoint_file_links_failure_code_check",
  "sharepoint_file_links_status_check",
  "sharepoint_file_links_status_fields_check",
].map((constraintName) => ({
  tableName: TABLE_NAME,
  constraintName,
})) satisfies readonly OnlineConstraintValidation[];

export const SHAREPOINT_FILE_LINK_PULL_CONSTRAINT_VALIDATIONS =
  SHAREPOINT_FILE_LINK_PULL_CONSTRAINTS.map(
    (constraint) =>
      ({
        introducedBy: INTRODUCED_BY,
        name: constraint.constraintName,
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
