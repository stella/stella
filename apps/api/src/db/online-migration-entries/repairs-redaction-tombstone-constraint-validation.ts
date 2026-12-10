import type { OnlineMigrationEntry } from "../online-migration-entry";
import { REDACTION_TOMBSTONE_CONSTRAINT_VALIDATION } from "../redaction-tombstone-constraint-validation";

export default {
  id: "repairs-redaction-tombstone-constraint-validation",
  introducedBy: "20261209163024_legal_list_claim_review_reason_cutoff",
  lifecycle: "pending",
  type: "repairs",
  values: [REDACTION_TOMBSTONE_CONSTRAINT_VALIDATION],
} satisfies OnlineMigrationEntry;
