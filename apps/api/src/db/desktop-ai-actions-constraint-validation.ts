import { readConstraintCompletion } from "./online-constraint-completion";
import { validateOnlineConstraints } from "./online-ddl";
import type { OnlineConstraintValidation } from "./online-ddl";
import type { OnlineRepair } from "./online-migration-connection";

/** The check migration 20261201064800_desktop_ai_actions adds NOT VALID. */
export const DESKTOP_AI_ACTIONS_CONSTRAINT = {
  tableName: "organization_settings",
  constraintName: "organization_settings_desktop_ai_actions_check",
  introducedBy: "20261201064800_desktop_ai_actions",
} as const satisfies OnlineConstraintValidation & { introducedBy: string };

export const DESKTOP_AI_ACTIONS_CONSTRAINT_VALIDATION = {
  name: DESKTOP_AI_ACTIONS_CONSTRAINT.constraintName,
  introducedBy: DESKTOP_AI_ACTIONS_CONSTRAINT.introducedBy,
  needsIndexes: [],
  readCompletion: async (connection) =>
    await readConstraintCompletion({
      connection,
      tableName: DESKTOP_AI_ACTIONS_CONSTRAINT.tableName,
      constraintName: DESKTOP_AI_ACTIONS_CONSTRAINT.constraintName,
      repairName: DESKTOP_AI_ACTIONS_CONSTRAINT.constraintName,
    }),
  repair: async (connection, tables) =>
    await validateOnlineConstraints({
      connection,
      tables,
      constraints: [DESKTOP_AI_ACTIONS_CONSTRAINT],
    }),
} satisfies OnlineRepair;
