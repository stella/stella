import { readConstraintCompletion } from "./online-constraint-completion";
import { validateOnlineConstraints } from "./online-ddl";
import type { OnlineConstraintValidation } from "./online-ddl";
import type { OnlineRepair } from "./online-migration-connection";

const INTRODUCED_BY = "20261211213512_sharepoint_file_write_policy";

/**
 * The write opt-in check migration 20261211213512_sharepoint_file_write_policy adds NOT VALID. Every existing row
 * holds the column's default, false, so validation has no data work.
 */
export const SHAREPOINT_FILE_WRITE_POLICY_CONSTRAINTS = [
  {
    tableName: "organization_settings",
    constraintName: "organization_settings_sharepoint_file_write_check",
  },
] satisfies readonly OnlineConstraintValidation[];

export const SHAREPOINT_FILE_WRITE_POLICY_CONSTRAINT_VALIDATIONS =
  SHAREPOINT_FILE_WRITE_POLICY_CONSTRAINTS.map(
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
