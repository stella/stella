import { EARLIER_NOT_VALID_CONSTRAINT_VALIDATIONS } from "../earlier-not-valid-constraint-validation";
import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "repairs-earlier-not-valid-constraint-validations",
  introducedBy: "20261209114652_legal_list_claim_review_reason_cutoff",
  lifecycle: "pending",
  type: "repairs",
  values: [...EARLIER_NOT_VALID_CONSTRAINT_VALIDATIONS],
} satisfies OnlineMigrationEntry;
