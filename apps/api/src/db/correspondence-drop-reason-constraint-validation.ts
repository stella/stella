import { readConstraintCompletion } from "./online-constraint-completion";
import { validateOnlineConstraints } from "./online-ddl";
import type { OnlineConstraintValidation } from "./online-ddl";
import type { OnlineRepair } from "./online-migration-connection";

/**
 * The reasons a refused email may carry, re-added NOT VALID to accept
 * `check_unavailable`; validated online after deploy.
 */
export const CORRESPONDENCE_DROP_REASON_CONSTRAINT = {
  tableName: "correspondence_drop_logs",
  constraintName: "correspondence_drop_logs_reason_check",
  introducedBy: "20261229065128_inbound_email_refused",
} as const satisfies OnlineConstraintValidation & { introducedBy: string };

export const CORRESPONDENCE_DROP_REASON_CONSTRAINT_VALIDATION = {
  name: CORRESPONDENCE_DROP_REASON_CONSTRAINT.constraintName,
  introducedBy: CORRESPONDENCE_DROP_REASON_CONSTRAINT.introducedBy,
  needsIndexes: [],
  readCompletion: async (connection) =>
    await readConstraintCompletion({
      connection,
      tableName: CORRESPONDENCE_DROP_REASON_CONSTRAINT.tableName,
      constraintName: CORRESPONDENCE_DROP_REASON_CONSTRAINT.constraintName,
      repairName: CORRESPONDENCE_DROP_REASON_CONSTRAINT.constraintName,
    }),
  repair: async (connection, tables) =>
    await validateOnlineConstraints({
      connection,
      tables,
      constraints: [CORRESPONDENCE_DROP_REASON_CONSTRAINT],
    }),
} satisfies OnlineRepair;
