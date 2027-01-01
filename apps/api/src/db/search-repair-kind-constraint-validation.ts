import { readConstraintCompletion } from "./online-constraint-completion";
import { validateOnlineConstraints } from "./online-ddl";
import type { OnlineConstraintValidation } from "./online-ddl";
import type { OnlineRepair } from "./online-migration-connection";

/**
 * The check of the search repair kinds, which migration
 * 20261224074653_search_repair_chat_threads re-adds NOT VALID to admit one
 * kind more. Every stored row satisfies it, so validation has no data work.
 */
export const SEARCH_REPAIR_KIND_CONSTRAINTS = [
  {
    tableName: "search_projection_repair_queue",
    constraintName: "search_projection_repair_kind_values_check",
  },
] as const satisfies readonly OnlineConstraintValidation[];

export const SEARCH_REPAIR_KIND_CONSTRAINT_VALIDATIONS =
  SEARCH_REPAIR_KIND_CONSTRAINTS.map(
    (constraint) =>
      ({
        name: constraint.constraintName,
        introducedBy: "20261224074653_search_repair_chat_threads",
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
