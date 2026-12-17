import { SKILL_LAW_WATCH_TASK } from "@/api/lib/scheduler/tasks/skill-law-watch";

import type { ScheduledJobMeasurement } from "../measurement-definition";
import { measureSkillLawWatchHistory } from "../skill-law-watch-run";

export default {
  task: SKILL_LAW_WATCH_TASK,
  scenarios: [],
  measure: measureSkillLawWatchHistory,
} as const satisfies ScheduledJobMeasurement;
