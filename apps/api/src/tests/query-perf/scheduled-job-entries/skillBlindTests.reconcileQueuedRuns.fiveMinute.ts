import { RECONCILE_SKILL_BLIND_TESTS_TASK } from "@/api/lib/scheduler/tasks/skill-blind-test-reconcile";

import type { ScheduledJobMeasurement } from "../measurement-definition";
import { measureSkillBlindTestReconcileHistory } from "../skill-blind-test-job-runs";

export default {
  task: RECONCILE_SKILL_BLIND_TESTS_TASK,
  scenarios: [],
  measure: measureSkillBlindTestReconcileHistory,
} as const satisfies ScheduledJobMeasurement;
