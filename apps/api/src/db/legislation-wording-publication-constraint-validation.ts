import { readConstraintCompletion } from "./online-constraint-completion";
import { validateOnlineConstraints } from "./online-ddl";
import type { OnlineConstraintValidation } from "./online-ddl";
import type { OnlineRepair } from "./online-migration-connection";

const INTRODUCED_BY = "20261216185608_legislation_wording_publication";

/**
 * The checks migration 20261216185608_legislation_wording_publication adds NOT
 * VALID. The kind list admits every value it admitted before, and the shape
 * check reads a column the migration adds as NULL, so validation has no data
 * work.
 */
export const LEGISLATION_WORDING_PUBLICATION_CONSTRAINTS = [
  {
    tableName: "legislation_documents",
    constraintName: "legislation_documents_expression_kind_values",
  },
  {
    tableName: "legislation_documents",
    constraintName: "legislation_documents_wording_publication_shape",
  },
] as const satisfies readonly OnlineConstraintValidation[];

export const LEGISLATION_WORDING_PUBLICATION_CONSTRAINT_VALIDATIONS =
  LEGISLATION_WORDING_PUBLICATION_CONSTRAINTS.map(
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
