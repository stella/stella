import { readConstraintCompletion } from "./online-constraint-completion";
import { validateOnlineConstraints } from "./online-ddl";
import type { OnlineConstraintValidation } from "./online-ddl";
import type { OnlineRepair } from "./online-migration-connection";

/** The checks migration 20261208213341_local_run_network_policy adds NOT VALID. */
export const LOCAL_RUN_NETWORK_POLICY_CONSTRAINTS = [
  {
    tableName: "organization_settings",
    constraintName: "organization_settings_local_run_network_mode_check",
    introducedBy: "20261208213341_local_run_network_policy",
  },
  {
    tableName: "organization_settings",
    constraintName: "organization_settings_local_run_network_domains_check",
    introducedBy: "20261208213341_local_run_network_policy",
  },
] as const satisfies readonly (OnlineConstraintValidation & {
  introducedBy: string;
})[];

export const LOCAL_RUN_NETWORK_POLICY_CONSTRAINT_VALIDATIONS =
  LOCAL_RUN_NETWORK_POLICY_CONSTRAINTS.map(
    (constraint) =>
      ({
        name: constraint.constraintName,
        introducedBy: constraint.introducedBy,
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
