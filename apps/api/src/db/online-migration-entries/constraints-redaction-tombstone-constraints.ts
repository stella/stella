import type { OnlineMigrationEntry } from "../online-migration-entry";
import { REDACTION_TOMBSTONE_CONSTRAINTS } from "../redaction-tombstone-constraint-validation";

export default {
  id: "constraints-redaction-tombstone-constraints",
  introducedBy: "20261209163024_legal_list_claim_review_reason_cutoff",
  lifecycle: "pending",
  type: "constraints",
  values: [...REDACTION_TOMBSTONE_CONSTRAINTS],
} satisfies OnlineMigrationEntry;
