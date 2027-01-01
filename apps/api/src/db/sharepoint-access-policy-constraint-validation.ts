import { readConstraintCompletion } from "./online-constraint-completion";
import { validateOnlineConstraints } from "./online-ddl";
import type { OnlineConstraintValidation } from "./online-ddl";
import type { OnlineRepair } from "./online-migration-connection";

const INTRODUCED_BY = "20261213095727_sharepoint_access_policy";

/**
 * The access policy check migration 20261213095727_sharepoint_access_policy
 * adds NOT VALID. Every existing row holds the column's default, 'off', so
 * validation has no data work.
 */
export const SHAREPOINT_ACCESS_POLICY_CONSTRAINTS = [
  {
    tableName: "organization_settings",
    constraintName: "organization_settings_sharepoint_access_policy_check",
  },
] satisfies readonly OnlineConstraintValidation[];

export const SHAREPOINT_ACCESS_POLICY_CONSTRAINT_VALIDATIONS =
  SHAREPOINT_ACCESS_POLICY_CONSTRAINTS.map(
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
