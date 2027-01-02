import { readConstraintCompletion } from "./online-constraint-completion";
import { validateOnlineConstraints } from "./online-ddl";
import type { OnlineConstraintValidation } from "./online-ddl";
import type { OnlineRepair } from "./online-migration-connection";

const INTRODUCED_BY = "20261201031600_case_law_decision_source_redistribution";

/**
 * The value check migration 20261201031600 adds NOT VALID. Every existing
 * row holds the constant `allowed` default, so it already passes; there is
 * no data work, only the validation.
 */
export const CASE_LAW_DECISION_SOURCE_REDISTRIBUTION_CONSTRAINT = {
  tableName: "case_law_decisions",
  constraintName: "case_law_decisions_source_redistribution_values",
} as const satisfies OnlineConstraintValidation;

export const CASE_LAW_DECISION_SOURCE_REDISTRIBUTION_VALIDATION = {
  name: CASE_LAW_DECISION_SOURCE_REDISTRIBUTION_CONSTRAINT.constraintName,
  introducedBy: INTRODUCED_BY,
  needsIndexes: [],
  readCompletion: async (connection) =>
    await readConstraintCompletion({
      connection,
      ...CASE_LAW_DECISION_SOURCE_REDISTRIBUTION_CONSTRAINT,
      repairName:
        CASE_LAW_DECISION_SOURCE_REDISTRIBUTION_CONSTRAINT.constraintName,
    }),
  // VALIDATE takes SHARE UPDATE EXCLUSIVE, so writers keep going while it
  // scans.
  repair: async (connection, tables) =>
    await validateOnlineConstraints({
      connection,
      tables,
      constraints: [CASE_LAW_DECISION_SOURCE_REDISTRIBUTION_CONSTRAINT],
    }),
} satisfies OnlineRepair;
