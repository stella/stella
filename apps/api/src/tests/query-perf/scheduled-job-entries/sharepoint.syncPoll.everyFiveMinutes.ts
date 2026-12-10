import { SHAREPOINT_SYNC_POLL_TASK } from "@/api/lib/scheduler/tasks/sharepoint-sync-poll";

import type { ScheduledJobMeasurement } from "../measurement-definition";
import { measureSharepointSyncPollHistory } from "../sharepoint-sync-poll-run";

export default {
  task: SHAREPOINT_SYNC_POLL_TASK,
  scenarios: [],
  measure: measureSharepointSyncPollHistory,
  flags: ["FEATURE_SHAREPOINT", "FEATURE_SHAREPOINT_SYNC"],
} as const satisfies ScheduledJobMeasurement;
