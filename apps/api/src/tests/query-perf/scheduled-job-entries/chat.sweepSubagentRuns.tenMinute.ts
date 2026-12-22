import { SWEEP_CHAT_SUBAGENT_RUNS_TASK } from "@/api/lib/scheduler/tasks/chat-subagent-run-retention";

import { measureChatSubagentRunSweepHistory } from "../chat-subagent-run-sweep-run";
import type { ScheduledJobMeasurement } from "../measurement-definition";

export default {
  task: SWEEP_CHAT_SUBAGENT_RUNS_TASK,
  scenarios: [],
  measure: measureChatSubagentRunSweepHistory,
} as const satisfies ScheduledJobMeasurement;
