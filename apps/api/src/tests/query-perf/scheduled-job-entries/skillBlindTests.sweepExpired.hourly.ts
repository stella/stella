import { SWEEP_SKILL_BLIND_TESTS_TASK } from "@/api/lib/scheduler/tasks/skill-blind-test-retention";

import type { ScheduledJobMeasurement } from "../measurement-definition";
import { measureSkillBlindTestSweepHistory } from "../skill-blind-test-job-runs";

export default {
  task: SWEEP_SKILL_BLIND_TESTS_TASK,
  scenarios: [],
  measure: measureSkillBlindTestSweepHistory,
} as const satisfies ScheduledJobMeasurement;
