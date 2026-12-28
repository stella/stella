import { readConstraintCompletion } from "./online-constraint-completion";
import { validateOnlineConstraints } from "./online-ddl";
import type { OnlineConstraintValidation } from "./online-ddl";
import type { OnlineRepair } from "./online-migration-connection";

const INTRODUCED_BY = "20261224122012_legislation_window_missing_end";

/**
 * The check migration 20261224122012_legislation_window_missing_end replaces
 * NOT VALID. It admits every pair the former check admitted, so validation has
 * no data work.
 */
export const LEGISLATION_WINDOW_MISSING_END_CONSTRAINTS = [
  {
    tableName: "legislation_documents",
    constraintName: "legislation_documents_window_disposition_basis_pairing",
  },
] as const satisfies readonly OnlineConstraintValidation[];

export const LEGISLATION_WINDOW_MISSING_END_CONSTRAINT_VALIDATIONS =
  LEGISLATION_WINDOW_MISSING_END_CONSTRAINTS.map(
    (constraint) =>
      ({
        introducedBy: INTRODUCED_BY,
        name: constraint.constraintName,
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
