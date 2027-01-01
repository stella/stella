import { readConstraintCompletion } from "./online-constraint-completion";
import { validateOnlineConstraints } from "./online-ddl";
import type { OnlineConstraintValidation } from "./online-ddl";
import type { OnlineRepair } from "./online-migration-connection";

/**
 * The check migration 20261222152000_library_stated_citations leaves NOT
 * VALID. It reads a column the migration adds with an admitted default, so
 * validation has no data work. Its check of the reasons is replaced by
 * migration 20261223131636_library_shared_act_names, whose entry validates it.
 */
export const LIBRARY_STATED_CITATIONS_CONSTRAINTS = [
  {
    tableName: "library_citation_occurrences",
    constraintName: "library_citation_occurrences_origin_check",
  },
] as const satisfies readonly OnlineConstraintValidation[];

/**
 * The check migration 20261223131636_library_shared_act_names re-adds NOT
 * VALID to admit one reason more. Every stored row satisfies it, so validation
 * has no data work.
 */
export const LIBRARY_SHARED_ACT_NAMES_CONSTRAINTS = [
  {
    tableName: "library_citation_occurrences",
    constraintName: "library_citation_occurrences_resolution_reason_check",
  },
] as const satisfies readonly OnlineConstraintValidation[];

const validationsOf = (
  introducedBy: string,
  constraints: readonly OnlineConstraintValidation[],
) =>
  constraints.map(
    (constraint) =>
      ({
        introducedBy,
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

export const LIBRARY_STATED_CITATIONS_CONSTRAINT_VALIDATIONS = validationsOf(
  "20261222152000_library_stated_citations",
  LIBRARY_STATED_CITATIONS_CONSTRAINTS,
);

export const LIBRARY_SHARED_ACT_NAMES_CONSTRAINT_VALIDATIONS = validationsOf(
  "20261223131636_library_shared_act_names",
  LIBRARY_SHARED_ACT_NAMES_CONSTRAINTS,
);
