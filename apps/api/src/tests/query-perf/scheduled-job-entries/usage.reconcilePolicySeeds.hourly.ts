import { RECONCILE_USAGE_POLICY_SEEDS_TASK } from "@/api/lib/scheduler/tasks/usage-policy-seed-reconcile";

import type { ScheduledJobMeasurement } from "../measurement-definition";
import { measureUsagePolicySeedHistory } from "../usage-policy-seed-run";

export default {
  task: RECONCILE_USAGE_POLICY_SEEDS_TASK,
  scenarios: [],
  measure: measureUsagePolicySeedHistory,
} as const satisfies ScheduledJobMeasurement;
