import type { AgentHarness } from "@stll/api-contract/agent-harness";

/** Product names of the harnesses, shown as they are in every locale. */
const HARNESS_NAMES = {
  codex: "Codex",
  "claude-code": "Claude Code",
  opencode: "OpenCode",
  antigravity: "Antigravity",
} as const satisfies Record<AgentHarness, string>;

export const harnessName = (harness: AgentHarness) => HARNESS_NAMES[harness];
