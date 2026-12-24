import { expect, test } from "bun:test";

import { scenarioCells } from "../apps/web/e2e/local-run/scenarios";
import { capabilities } from "../packages/agent-engine/src/harness/acp/adapter";
import { ANTIGRAVITY } from "../packages/agent-engine/src/harness/acp/antigravity";
import { CLAUDE_CODE_CAPABILITIES } from "../packages/agent-engine/src/harness/claude-code/adapter";
import { CODEX_CAPABILITIES } from "../packages/agent-engine/src/harness/codex/adapter";

const supported = (record: Readonly<Record<string, boolean>>) =>
  Object.keys(record).filter((capability) => record[capability] === true);

// An ACP agent's capabilities depend on what it reports, so this one reports
// everything stella reads.
const OFFERED = {
  codex: supported(CODEX_CAPABILITIES),
  "claude-code": supported(CLAUDE_CODE_CAPABILITIES),
  antigravity: capabilities(
    {
      protocolVersion: 1,
      agentInfo: { name: "antigravity", version: "1.5.0" },
      agentCapabilities: {
        loadSession: true,
        promptCapabilities: { image: true },
        sessionCapabilities: { resume: {} },
      },
    },
    ANTIGRAVITY,
  ),
} as const;

test("the local run scenarios leave out exactly the capabilities an adapter does not offer", () => {
  const cells = scenarioCells().filter(({ group }) => group === "capability");
  expect(cells.length).toBeGreaterThan(0);
  const wrong = cells.filter(
    ({ scenario, harness, coverage }) =>
      (coverage.type === "not-needed" && coverage.because === "not-offered") ===
      OFFERED[harness].some((capability) => capability === scenario),
  );
  expect(wrong).toEqual([]);
});
