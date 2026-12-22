import { readConstraintCompletion } from "./online-constraint-completion";
import { validateOnlineConstraints } from "./online-ddl";
import type { OnlineConstraintValidation } from "./online-ddl";
import type { OnlineRepair } from "./online-migration-connection";

const INTRODUCED_BY = "20261222135738_library_stated_citations";

/**
 * The checks migration 20261222135738_library_stated_citations adds NOT VALID. They read columns the migration
 * adds empty or with an admitted default, so validation has no data work.
 */
export const LIBRARY_STATED_CITATIONS_CONSTRAINTS = [
  {
    tableName: "library_citation_occurrences",
    constraintName: "library_citation_occurrences_origin_check",
  },
  {
    tableName: "library_citation_occurrences",
    constraintName: "library_citation_occurrences_resolution_reason_check",
  },
] as const satisfies readonly OnlineConstraintValidation[];

export const LIBRARY_STATED_CITATIONS_CONSTRAINT_VALIDATIONS =
  LIBRARY_STATED_CITATIONS_CONSTRAINTS.map(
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
