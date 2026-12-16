import { REMEDY_UNLINKED_REASON_CONSTRAINT_VALIDATIONS } from "../case-law-decision-review-constraint-validation";
import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "repairs-case-law-decision-review-unlinked-reason-validation",
  introducedBy: "20261216010500_case_law_decision_review_unlinked_reason",
  lifecycle: "pending",
  type: "repairs",
  values: [...REMEDY_UNLINKED_REASON_CONSTRAINT_VALIDATIONS],
} satisfies OnlineMigrationEntry;
