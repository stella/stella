import { CASE_LAW_SOURCE_RECORD_REFERENCE_CONSTRAINT_VALIDATIONS } from "../case-law-source-record-reference-constraint-validation";
import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "repairs-case-law-source-record-reference-constraint-validation",
  introducedBy: "20261213174500_case_law_source_record_reference",
  lifecycle: "pending",
  type: "repairs",
  values: [...CASE_LAW_SOURCE_RECORD_REFERENCE_CONSTRAINT_VALIDATIONS],
} satisfies OnlineMigrationEntry;
