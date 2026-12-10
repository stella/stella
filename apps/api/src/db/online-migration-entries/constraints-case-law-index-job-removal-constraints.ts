import {
  CASE_LAW_INDEX_JOB_ERASURE_REASON_CONSTRAINT,
  CASE_LAW_INDEX_JOB_REMOVAL_SHAPE_CONSTRAINT,
} from "../case-law-index-job-removal-constraint-validation";
import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "constraints-case-law-index-job-removal-constraints",
  introducedBy: "20261210143728_case_law_index_job_removal_record",
  lifecycle: "pending",
  type: "constraints",
  values: [
    CASE_LAW_INDEX_JOB_ERASURE_REASON_CONSTRAINT,
    CASE_LAW_INDEX_JOB_REMOVAL_SHAPE_CONSTRAINT,
  ],
} satisfies OnlineMigrationEntry;
