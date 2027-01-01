import { LIBRARY_LAST_EDITOR_MIGRATION } from "./library-last-editor-backfill";
import { readConstraintCompletion } from "./online-constraint-completion";
import { validateOnlineConstraints } from "./online-ddl";
import type { OnlineConstraintValidation } from "./online-ddl";
import type { OnlineRepair } from "./online-migration-connection";

/**
 * The last-editor references migration 20261207120000_library_last_editor
 * adds NOT VALID. The column it adds starts empty and the backfill writes only
 * people who exist, so every row already passes; there is no data work, only
 * the validation.
 */
export const LIBRARY_LAST_EDITOR_CONSTRAINTS = [
  "templates",
  "clauses",
  "style_sets",
  "agent_skills",
  "playbook_definitions",
].map((tableName) => ({
  tableName,
  constraintName: `${tableName}_updated_by_user_id_fk`,
  introducedBy: LIBRARY_LAST_EDITOR_MIGRATION,
})) satisfies readonly (OnlineConstraintValidation & {
  introducedBy: string;
})[];

export const LIBRARY_LAST_EDITOR_CONSTRAINT_VALIDATIONS =
  LIBRARY_LAST_EDITOR_CONSTRAINTS.map(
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
        // VALIDATE takes SHARE UPDATE EXCLUSIVE, so writers keep going while
        // it scans.
        repair: async (connection, tables) =>
          await validateOnlineConstraints({
            connection,
            tables,
            constraints: [constraint],
          }),
      }) satisfies OnlineRepair,
  );
