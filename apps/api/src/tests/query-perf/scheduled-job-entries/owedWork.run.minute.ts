import { RUN_OWED_WORK_TASK } from "@/api/lib/scheduler/tasks/owed-work";

import type { ScheduledJobMeasurement } from "../measurement-definition";
import { measureOwedWorkRunHistory } from "../owed-work-run";

export default {
  task: RUN_OWED_WORK_TASK,
  scenarios: [],
  measure: measureOwedWorkRunHistory,
} as const satisfies ScheduledJobMeasurement;
