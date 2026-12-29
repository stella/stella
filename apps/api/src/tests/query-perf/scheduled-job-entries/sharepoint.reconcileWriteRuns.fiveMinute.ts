import { RECONCILE_SHAREPOINT_WRITE_RUNS_TASK } from "@/api/lib/scheduler/tasks/sharepoint-write-run-reconcile";

import type { ScheduledJobMeasurement } from "../measurement-definition";
import { measureSharepointWriteRunReconcileHistory } from "../sharepoint-write-run-job-run";

export default {
  task: RECONCILE_SHAREPOINT_WRITE_RUNS_TASK,
  scenarios: [],
  measure: measureSharepointWriteRunReconcileHistory,
} as const satisfies ScheduledJobMeasurement;
