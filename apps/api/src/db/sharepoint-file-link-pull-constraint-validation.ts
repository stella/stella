import { readConstraintCompletion } from "./online-constraint-completion";
import { validateOnlineConstraints } from "./online-ddl";
import type { OnlineConstraintValidation } from "./online-ddl";
import type { OnlineRepair } from "./online-migration-connection";

const TABLE_NAME = "sharepoint_file_links";
const INTRODUCED_BY = "20261211090622_sharepoint_file_link_pull";

/**
 * The failure-code check migration 20261211090622_sharepoint_file_link_pull
 * adds NOT VALID. No existing row carries a failure code, so validation has
 * no data work. The two status checks it replaces to admit `pull_failed` are
 * re-added by 20261212085316_sharepoint_file_link_push_states, whose
 * entry validates them.
 */
export const SHAREPOINT_FILE_LINK_PULL_CONSTRAINTS = [
  "sharepoint_file_links_failure_code_check",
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
