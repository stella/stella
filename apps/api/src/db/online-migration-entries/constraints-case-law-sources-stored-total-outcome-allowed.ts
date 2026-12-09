import { CASE_LAW_SOURCE_STORED_TOTAL_OUTCOME_ALLOWED_CONSTRAINTS } from "../case-law-source-stored-total-outcome-constraint-validation";
import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "constraints-case-law-sources-stored-total-outcome-allowed",
  introducedBy: "20261209075624_case_law_stored_total_outcome_narrow",
  lifecycle: "pending",
  type: "constraints",
  values: [...CASE_LAW_SOURCE_STORED_TOTAL_OUTCOME_ALLOWED_CONSTRAINTS],
} satisfies OnlineMigrationEntry;
