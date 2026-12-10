import {
  CASE_LAW_INDEX_JOB_ERASURE_REASON_CONSTRAINT_VALIDATION,
  CASE_LAW_INDEX_JOB_REMOVAL_SHAPE_CONSTRAINT_VALIDATION,
} from "../case-law-index-job-removal-constraint-validation";
import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "repairs-case-law-index-job-removal-constraint-validation",
  introducedBy: "20261210161033_case_law_index_job_removal_record",
  lifecycle: "pending",
  type: "repairs",
  values: [
    CASE_LAW_INDEX_JOB_ERASURE_REASON_CONSTRAINT_VALIDATION,
    CASE_LAW_INDEX_JOB_REMOVAL_SHAPE_CONSTRAINT_VALIDATION,
  ],
} satisfies OnlineMigrationEntry;
