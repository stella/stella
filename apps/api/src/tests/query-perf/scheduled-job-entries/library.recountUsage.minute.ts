import { RECOUNT_LIBRARY_USAGE_TASK } from "@/api/lib/scheduler/tasks/library-usage-recount";

import { measureLibraryUsageRecountHistory } from "../library-usage-recount-run";
import type { ScheduledJobMeasurement } from "../measurement-definition";

export default {
  task: RECOUNT_LIBRARY_USAGE_TASK,
  scenarios: [],
  measure: measureLibraryUsageRecountHistory,
} as const satisfies ScheduledJobMeasurement;
