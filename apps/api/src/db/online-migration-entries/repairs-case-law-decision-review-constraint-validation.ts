import { CASE_LAW_DECISION_REVIEW_CONSTRAINT_VALIDATIONS } from "../case-law-decision-review-constraint-validation";
import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "repairs-case-law-decision-review-constraint-validation",
  introducedBy: "20261215030319_case_law_decision_review_set_aside",
  lifecycle: "pending",
  type: "repairs",
  values: [...CASE_LAW_DECISION_REVIEW_CONSTRAINT_VALIDATIONS],
} satisfies OnlineMigrationEntry;
