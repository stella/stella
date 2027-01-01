import { readConstraintCompletion } from "./online-constraint-completion";
import { validateOnlineConstraints } from "./online-ddl";
import type { OnlineConstraintValidation } from "./online-ddl";
import type { OnlineRepair } from "./online-migration-connection";

// The nullable attribution columns start empty. Validate the new
// references online, without holding the migration lock for a scan.
export const CLAUSE_BODY_CONSTRAINTS = ["clauses", "clause_versions"].map(
  (tableName) => ({
    tableName,
    constraintName: `${tableName}_body_updated_by_user_id_fk`,
    introducedBy: "20261228235815_clause_autosave_history",
  }),
) satisfies readonly (OnlineConstraintValidation & { introducedBy: string })[];

export const CLAUSE_BODY_CONSTRAINT_VALIDATIONS = CLAUSE_BODY_CONSTRAINTS.map(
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
