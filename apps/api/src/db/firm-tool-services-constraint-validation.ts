import { readConstraintCompletion } from "./online-constraint-completion";
import { validateOnlineConstraints } from "./online-ddl";
import type { OnlineConstraintValidation } from "./online-ddl";
import type { OnlineRepair } from "./online-migration-connection";

const INTRODUCED_BY = "20261229023303_firm_tool_services";

/** Existing firms inherit the installation defaults through null choices. */
export const FIRM_TOOL_SERVICES_CONSTRAINTS = [
  {
    tableName: "organization_settings",
    constraintName: "organization_settings_tool_services_check",
  },
] satisfies readonly OnlineConstraintValidation[];

export const FIRM_TOOL_SERVICES_CONSTRAINT_VALIDATIONS =
  FIRM_TOOL_SERVICES_CONSTRAINTS.map(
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
