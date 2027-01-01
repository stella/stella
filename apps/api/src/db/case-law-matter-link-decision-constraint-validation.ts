import { readConstraintCompletion } from "./online-constraint-completion";
import { validateOnlineConstraints } from "./online-ddl";
import type { OnlineConstraintValidation } from "./online-ddl";
import type { MigrationOwnedOnlineRepair } from "./online-migration-connection";

/**
 * The restricting decision key migration
 * 20261210161031_case_law_matter_link_decision_restrict puts in place of the
 * cascading one, NOT VALID. Every stored link already names an existing
 * decision, since the cascading key it replaces held, so validation has no
 * data work.
 */
export const CASE_LAW_MATTER_LINK_DECISION_CONSTRAINT = {
  tableName: "case_law_matter_links",
  constraintName:
    "case_law_matter_links_decision_id_case_law_decisions_id_fkey",
} as const satisfies OnlineConstraintValidation;

export const CASE_LAW_MATTER_LINK_DECISION_CONSTRAINT_VALIDATION = {
  introducedBy: "20261210161031_case_law_matter_link_decision_restrict",
  name: CASE_LAW_MATTER_LINK_DECISION_CONSTRAINT.constraintName,
  needsIndexes: [],
  readCompletion: async (connection) =>
    await readConstraintCompletion({
      connection,
      ...CASE_LAW_MATTER_LINK_DECISION_CONSTRAINT,
      repairName: CASE_LAW_MATTER_LINK_DECISION_CONSTRAINT.constraintName,
    }),
  repair: async (connection, tables) =>
    await validateOnlineConstraints({
      connection,
      tables,
      constraints: [CASE_LAW_MATTER_LINK_DECISION_CONSTRAINT],
    }),
} satisfies MigrationOwnedOnlineRepair;
