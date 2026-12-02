import type { AgentHarness } from "@stll/api-contract/agent-harness";
import { AGENT_HARNESS_NAMES } from "@stll/api-contract/ai-execution";

/** A harness's product name, shown as it is in every locale. */
export const harnessName = (harness: AgentHarness) =>
  AGENT_HARNESS_NAMES[harness];
