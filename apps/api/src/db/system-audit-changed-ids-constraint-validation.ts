import { readConstraintCompletion } from "./online-constraint-completion";
import { validateOnlineConstraints } from "./online-ddl";
import type { OnlineConstraintValidation } from "./online-ddl";
import type { OnlineRepair } from "./online-migration-connection";

const INTRODUCED_BY = "20261216185609_system_audit_run_changed_ids";

/**
 * The check migration 20261216185609_system_audit_run_changed_ids adds NOT
 * VALID. It reads a column the migration adds as NULL, so validation has no
 * data work.
 */
export const SYSTEM_AUDIT_CHANGED_IDS_CONSTRAINTS = [
  {
    tableName: "system_audit_runs",
    constraintName: "system_audit_runs_changed_ids_check",
  },
] as const satisfies readonly OnlineConstraintValidation[];

export const SYSTEM_AUDIT_CHANGED_IDS_CONSTRAINT_VALIDATIONS =
  SYSTEM_AUDIT_CHANGED_IDS_CONSTRAINTS.map(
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
