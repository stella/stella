import { readConstraintCompletion } from "./online-constraint-completion";
import { validateOnlineConstraints } from "./online-ddl";
import type { OnlineConstraintValidation } from "./online-ddl";
import type { OnlineRepair } from "./online-migration-connection";

const INTRODUCED_BY = "20261225065054_legal_list_purpose";

/**
 * The check of a list's purpose, which migration
 * 20261225065054_legal_list_purpose adds NOT VALID beside the column. Lists made
 * before it hold null, which the check admits, so validation has no data work.
 */
export const LEGAL_LIST_PURPOSE_CONSTRAINTS = [
  {
    tableName: "legal_lists",
    constraintName: "legal_lists_purpose_check",
  },
] as const satisfies readonly OnlineConstraintValidation[];

export const LEGAL_LIST_PURPOSE_CONSTRAINT_VALIDATIONS =
  LEGAL_LIST_PURPOSE_CONSTRAINTS.map(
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
