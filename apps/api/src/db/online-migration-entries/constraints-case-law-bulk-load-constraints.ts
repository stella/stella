import { CASE_LAW_BULK_LOAD_CONSTRAINTS } from "../case-law-bulk-load-constraint-validation";
import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "constraints-case-law-bulk-load-constraints",
  introducedBy: "20261212231600_case_law_bulk_load_field_overlong",
  lifecycle: "pending",
  type: "constraints",
  values: [...CASE_LAW_BULK_LOAD_CONSTRAINTS],
} satisfies OnlineMigrationEntry;
