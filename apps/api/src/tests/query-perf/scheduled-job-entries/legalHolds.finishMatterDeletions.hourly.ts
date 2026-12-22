import { FINISH_MATTER_DELETIONS_TASK } from "@/api/lib/scheduler/tasks/matter-deletion-finish";

import { measureMatterDeletionFinishHistory } from "../matter-deletion-finish-run";
import type { ScheduledJobMeasurement } from "../measurement-definition";

export default {
  task: FINISH_MATTER_DELETIONS_TASK,
  scenarios: [],
  measure: measureMatterDeletionFinishHistory,
} as const satisfies ScheduledJobMeasurement;
