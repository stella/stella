import { CASE_LAW_DECISION_REVIEW_CONSTRAINTS } from "../case-law-decision-review-constraint-validation";
import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "constraints-case-law-decision-review-constraints",
  introducedBy: "20261214190000_case_law_decision_review_set_aside",
  lifecycle: "pending",
  type: "constraints",
  values: [...CASE_LAW_DECISION_REVIEW_CONSTRAINTS],
} satisfies OnlineMigrationEntry;
