import { readConstraintCompletion } from "./online-constraint-completion";
import { validateOnlineConstraints } from "./online-ddl";
import type { OnlineConstraintValidation } from "./online-ddl";
import type { OnlineRepair } from "./online-migration-connection";

/**
 * The publisher total's read state: an unreadable date and its error tag
 * come together, and only after a read. Added NOT VALID, so it holds for
 * every write at once; existing rows are validated after the deploy.
 */
export const CASE_LAW_SOURCE_READ_STATE_CONSTRAINT = {
  tableName: "case_law_sources",
  constraintName: "case_law_sources_reported_total_unreadable_pair",
  introducedBy: "20261206070848_case_law_source_reported_total_read",
} as const satisfies OnlineConstraintValidation & { introducedBy: string };

export const CASE_LAW_SOURCE_READ_STATE_CONSTRAINT_VALIDATION = {
  name: CASE_LAW_SOURCE_READ_STATE_CONSTRAINT.constraintName,
  introducedBy: CASE_LAW_SOURCE_READ_STATE_CONSTRAINT.introducedBy,
  needsIndexes: [],
  readCompletion: async (connection) =>
    await readConstraintCompletion({
      connection,
      tableName: CASE_LAW_SOURCE_READ_STATE_CONSTRAINT.tableName,
      constraintName: CASE_LAW_SOURCE_READ_STATE_CONSTRAINT.constraintName,
      repairName: CASE_LAW_SOURCE_READ_STATE_CONSTRAINT.constraintName,
    }),
  repair: async (connection, tables) =>
    await validateOnlineConstraints({
      connection,
      tables,
      constraints: [CASE_LAW_SOURCE_READ_STATE_CONSTRAINT],
    }),
} satisfies OnlineRepair;
