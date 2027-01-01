import { readConstraintCompletion } from "./online-constraint-completion";
import { validateOnlineConstraints } from "./online-ddl";
import type { OnlineConstraintValidation } from "./online-ddl";
import type { OnlineRepair } from "./online-migration-connection";

const INTRODUCED_BY = "20261224122012_legislation_window_missing_end";

/**
 * What migration 20261224122012_legislation_window_missing_end leaves NOT
 * VALID: nothing any more. Its pairing check is replaced again by migration
 * 20270101123500_legislation_applicability_and_taken_down, whose entry
 * validates it; this entry's id stays, as every shipped entry's does.
 */
export const LEGISLATION_WINDOW_MISSING_END_CONSTRAINTS: readonly OnlineConstraintValidation[] =
  [];

export const LEGISLATION_WINDOW_MISSING_END_CONSTRAINT_VALIDATIONS =
  LEGISLATION_WINDOW_MISSING_END_CONSTRAINTS.map(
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
