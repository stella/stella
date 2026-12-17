import { REMEDY_UNLINKED_REASON_CONSTRAINTS } from "../case-law-decision-review-constraint-validation";
import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "constraints-case-law-decision-review-unlinked-reason",
  introducedBy: "20261217081340_case_law_decision_review_unlinked_reason",
  lifecycle: "pending",
  type: "constraints",
  values: [...REMEDY_UNLINKED_REASON_CONSTRAINTS],
} satisfies OnlineMigrationEntry;
