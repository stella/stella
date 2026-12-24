import { SWEEP_CONTACT_EXTRACTION_UPLOADS_TASK } from "@/api/lib/scheduler/tasks/contact-extraction-upload-sweep";

import { measureContactExtractionUploadSweepHistory } from "../contact-extraction-upload-sweep-run";
import type { ScheduledJobMeasurement } from "../measurement-definition";

export default {
  task: SWEEP_CONTACT_EXTRACTION_UPLOADS_TASK,
  scenarios: [],
  measure: measureContactExtractionUploadSweepHistory,
} as const satisfies ScheduledJobMeasurement;
