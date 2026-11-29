import { readConstraintCompletion } from "./online-constraint-completion";
import { validateOnlineConstraints } from "./online-ddl";
import type { OnlineConstraintValidation } from "./online-ddl";
import type { OnlineRepair } from "./online-migration-connection";

/**
 * The feature id check migration 20261129150000_activity_timeline_self_serve
 * widens to accept the activity timeline as a self-serve feature, re-added
 * NOT VALID. Every existing row names a feature the old check accepted.
 */
export const FEATURE_ENROLMENT_ACTIVITY_TIMELINE_CONSTRAINTS = [
  {
    tableName: "feature_enrolments",
    constraintName: "feature_enrolments_feature_id_check",
    introducedBy: "20261129150000_activity_timeline_self_serve",
  },
] as const satisfies readonly (OnlineConstraintValidation & {
  introducedBy: string;
})[];

export const FEATURE_ENROLMENT_ACTIVITY_TIMELINE_CONSTRAINT_VALIDATIONS =
  FEATURE_ENROLMENT_ACTIVITY_TIMELINE_CONSTRAINTS.map(
    (constraint) =>
      ({
        name: constraint.constraintName,
        introducedBy: constraint.introducedBy,
        readCompletion: async (connection) =>
          await readConstraintCompletion({
            connection,
            tableName: constraint.tableName,
            constraintName: constraint.constraintName,
            repairName: constraint.constraintName,
          }),
        // VALIDATE takes SHARE UPDATE EXCLUSIVE, so writers keep going while
        // it scans.
        repair: async (connection, tables) =>
          await validateOnlineConstraints({
            connection,
            tables,
            constraints: [constraint],
          }),
      }) satisfies OnlineRepair,
  );
