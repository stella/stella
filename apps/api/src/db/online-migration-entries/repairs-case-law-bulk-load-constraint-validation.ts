import { CASE_LAW_BULK_LOAD_CONSTRAINT_VALIDATIONS } from "../case-law-bulk-load-constraint-validation";
import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "repairs-case-law-bulk-load-constraint-validation",
  introducedBy: "20261212231600_case_law_bulk_load_field_overlong",
  lifecycle: "pending",
  type: "repairs",
  values: [...CASE_LAW_BULK_LOAD_CONSTRAINT_VALIDATIONS],
} satisfies OnlineMigrationEntry;
