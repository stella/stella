import { CASE_LAW_BULK_LOAD_REPLACE_CONSTRAINT_VALIDATIONS } from "../case-law-bulk-load-constraint-validation";
import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "repairs-case-law-bulk-load-replace-constraint-validation",
  introducedBy: "20261216055519_case_law_bulk_load_replace",
  lifecycle: "pending",
  type: "repairs",
  values: [...CASE_LAW_BULK_LOAD_REPLACE_CONSTRAINT_VALIDATIONS],
} satisfies OnlineMigrationEntry;
