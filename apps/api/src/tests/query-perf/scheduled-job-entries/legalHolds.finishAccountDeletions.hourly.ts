import { FINISH_ACCOUNT_DELETIONS_TASK } from "@/api/lib/scheduler/tasks/account-deletion-finish";

import { measureAccountDeletionFinishHistory } from "../account-deletion-finish-run";
import type { ScheduledJobMeasurement } from "../measurement-definition";

export default {
  task: FINISH_ACCOUNT_DELETIONS_TASK,
  scenarios: [],
  measure: measureAccountDeletionFinishHistory,
  wholeTableReads: "refused",
} as const satisfies ScheduledJobMeasurement;
