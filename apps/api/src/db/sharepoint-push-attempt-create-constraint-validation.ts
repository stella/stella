import { readConstraintCompletion } from "./online-constraint-completion";
import { validateOnlineConstraints } from "./online-ddl";
import type { OnlineConstraintValidation } from "./online-ddl";
import type { OnlineRepair } from "./online-migration-connection";

const TABLE_NAME = "sharepoint_push_attempts";
const INTRODUCED_BY = "20261213163027_sharepoint_push_attempt_create";

/**
 * The constraints migration 20261213163027_sharepoint_push_attempt_create adds NOT VALID for
 * create attempts. Every existing attempt is an update naming its link and
 * base tag, so validation has no data work.
 */
export const SHAREPOINT_PUSH_ATTEMPT_CREATE_CONSTRAINTS = [
  "sharepoint_push_attempts_entity_workspace_fk",
  "sharepoint_push_attempts_kind_check",
  "sharepoint_push_attempts_content_hash_check",
  "sharepoint_push_attempts_kind_fields_check",
  "sharepoint_push_attempts_error_code_check",
].map((constraintName) => ({
  tableName: TABLE_NAME,
  constraintName,
})) satisfies readonly OnlineConstraintValidation[];

export const SHAREPOINT_PUSH_ATTEMPT_CREATE_CONSTRAINT_VALIDATIONS =
  SHAREPOINT_PUSH_ATTEMPT_CREATE_CONSTRAINTS.map(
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
