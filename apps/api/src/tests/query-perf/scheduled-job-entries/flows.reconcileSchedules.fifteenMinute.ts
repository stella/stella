import { RECONCILE_FLOW_SCHEDULES_TASK } from "@/api/lib/scheduler/flow-schedule-identity";

import { measureFlowScheduleReconcileHistory } from "../flow-schedule-reconcile-run";
import type { ScheduledJobMeasurement } from "../measurement-definition";

export default {
  task: RECONCILE_FLOW_SCHEDULES_TASK,
  scenarios: [],
  measure: measureFlowScheduleReconcileHistory,
} as const satisfies ScheduledJobMeasurement;
