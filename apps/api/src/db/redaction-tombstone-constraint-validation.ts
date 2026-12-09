/**
 * Online validation of `case_law_decisions_redacted_payload_erased`, which
 * 20261120190700_case_law_redacted_inline_raw added NOT VALID: a redacted
 * decision keeps none of its payload. Every redaction since writes its
 * tombstone; the redaction tombstone backfill (a scheduler job) erases the
 * payload earlier redactions left behind. This validates the constraint once
 * that backfill reports its fixed point.
 *
 * Until the constraint is validated the repair reads pending, with the
 * job's cursor as its checkpoint while the backfill runs: the scheduler
 * advances it, the migrate run admits it, and the pending drain calls the
 * repair again. A row the backfill left violating fails the validation, which
 * reports the constraint and table. Completion is the catalog fact
 * `pg_constraint.convalidated`.
 */
import { readRedactionTombstoneBackfillCompletion } from "@/api/lib/scheduler/tasks/case-law-redaction-tombstone-backfill-job";

import { readConstraintValidated } from "./online-constraint-completion";
import { validateOnlineConstraints } from "./online-ddl";
import type { OnlineConstraintValidation } from "./online-ddl";
import type {
  MigrationOwnedOnlineRepair,
  OnlineMigrationConnection,
  OnlineRepairCompletion,
} from "./online-migration-connection";

const REPAIR_NAME = "case-law-redacted-payload-erased";
const TABLE_NAME = "case_law_decisions";
const CONSTRAINT_NAME = "case_law_decisions_redacted_payload_erased";

export const REDACTION_TOMBSTONE_CONSTRAINTS = [
  { tableName: TABLE_NAME, constraintName: CONSTRAINT_NAME },
] as const satisfies readonly OnlineConstraintValidation[];

const readCompletion = async (
  connection: OnlineMigrationConnection,
): Promise<OnlineRepairCompletion> => {
  if (
    await readConstraintValidated({
      connection,
      constraintName: CONSTRAINT_NAME,
      tableName: TABLE_NAME,
      reader: `Online repair ${REPAIR_NAME}`,
    })
  ) {
    return { type: "complete" };
  }
  // Pending in both states, never incomplete: the backfill can reach its
  // fixed point between the repair's read and this one, and the next call
  // of the repair validates either way.
  const backfill = await readRedactionTombstoneBackfillCompletion(connection);
  return {
    type: "pending",
    reason:
      backfill.type === "pending"
        ? `constraint ${CONSTRAINT_NAME} waits for the redaction tombstone backfill`
        : `constraint ${CONSTRAINT_NAME} is not validated`,
    cursor: backfill.type === "pending" ? backfill.cursor : null,
    holdUntil: null,
    heldSince: null,
  };
};

export const REDACTION_TOMBSTONE_CONSTRAINT_VALIDATION: MigrationOwnedOnlineRepair =
  {
    introducedBy: "20261209163024_legal_list_claim_review_reason_cutoff",
    name: REPAIR_NAME,
    readCompletion,
    repair: async (connection, tables) =>
      // Until the backfill's fixed point, older rows may still hold payload:
      // the job's next pass continues, and a later run validates.
      (await readRedactionTombstoneBackfillCompletion(connection)).type ===
      "pending"
        ? { type: "complete" }
        : await validateOnlineConstraints({
            connection,
            tables,
            constraints: REDACTION_TOMBSTONE_CONSTRAINTS,
          }),
  };
