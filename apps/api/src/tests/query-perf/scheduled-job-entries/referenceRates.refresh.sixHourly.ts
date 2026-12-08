import { REFRESH_REFERENCE_RATES_TASK } from "@/api/lib/scheduler/tasks/reference-rates-refresh";

import type { ScheduledJobMeasurement } from "../measurement-definition";
import { measureReferenceRateRefreshHistory } from "../reference-rates-refresh-run";

export default {
  task: REFRESH_REFERENCE_RATES_TASK,
  scenarios: [],
  measure: measureReferenceRateRefreshHistory,
} as const satisfies ScheduledJobMeasurement;
