import { CASE_LAW_BULK_LOAD_REPLACE_CONSTRAINTS } from "../case-law-bulk-load-constraint-validation";
import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "constraints-case-law-bulk-load-replace-constraints",
  introducedBy: "20261215081204_case_law_bulk_load_replace",
  lifecycle: "pending",
  type: "constraints",
  values: [...CASE_LAW_BULK_LOAD_REPLACE_CONSTRAINTS],
} satisfies OnlineMigrationEntry;
