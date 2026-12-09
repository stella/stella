import { EARLIER_NOT_VALID_CONSTRAINTS } from "../earlier-not-valid-constraint-validation";
import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "constraints-earlier-not-valid-constraints",
  introducedBy: "20261209163024_legal_list_claim_review_reason_cutoff",
  lifecycle: "pending",
  type: "constraints",
  values: [...EARLIER_NOT_VALID_CONSTRAINTS],
} satisfies OnlineMigrationEntry;
