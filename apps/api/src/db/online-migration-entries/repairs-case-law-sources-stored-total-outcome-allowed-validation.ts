import { CASE_LAW_SOURCE_STORED_TOTAL_OUTCOME_ALLOWED_CONSTRAINT_VALIDATIONS } from "../case-law-source-stored-total-outcome-constraint-validation";
import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "repairs-case-law-sources-stored-total-outcome-allowed-validation",
  introducedBy: "20261209075624_case_law_stored_total_outcome_narrow",
  lifecycle: "pending",
  type: "repairs",
  values: [
    ...CASE_LAW_SOURCE_STORED_TOTAL_OUTCOME_ALLOWED_CONSTRAINT_VALIDATIONS,
  ],
} satisfies OnlineMigrationEntry;
