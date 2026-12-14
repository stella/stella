import { CASE_LAW_SOURCE_RECORD_REFERENCE_CONSTRAINTS } from "../case-law-source-record-reference-constraint-validation";
import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "constraints-case-law-source-record-reference-constraints",
  introducedBy: "20261213174500_case_law_source_record_reference",
  lifecycle: "pending",
  type: "constraints",
  values: [...CASE_LAW_SOURCE_RECORD_REFERENCE_CONSTRAINTS],
} satisfies OnlineMigrationEntry;
