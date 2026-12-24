import { Result } from "better-result";
import { describe, expect, test } from "bun:test";

import {
  claudeCodeRequired,
  isolatedClaudeCode,
  REAL_CLAUDE_CODE_VERSION,
} from "../../../scripts/real-claude-code";
import { PROTOCOL_LOG_OFF } from "../../protocol-log";
import { createClaudeCodeHarnessAdapter } from "./adapter";

/**
 * Checks against the Claude Code release the desktop installs, which CI
 * installs on Linux. No sign-in, no key and no host but 127.0.0.1: the
 * adapter refuses a turn without a sign-in, so these end at the handshake.
 */
describe.skipIf(!claudeCodeRequired)("the pinned Claude Code on Linux", () => {
  // timeout: the first start of a 300 MB program on a CI runner's cold disk
  test("answers the handshake signed out, with no network, and ends by itself", async () => {
    const claudeCode = isolatedClaudeCode();
    try {
      expect(claudeCode.interfaces()).toEqual(["lo"]);
      const backgroundErrors: unknown[] = [];
      const adapter = createClaudeCodeHarnessAdapter({
        launch: claudeCode.launch,
        protocolLog: PROTOCOL_LOG_OFF,
        claudeConfigDir: claudeCode.claudeConfigDir,
        environment: claudeCode.environment,
        gracePeriodMs: 10_000,
        requestTimeoutMs: 30_000,
        onBackgroundError: (error) => {
          backgroundErrors.push(error);
        },
        platform: process.platform,
      });

      const probed = await adapter.probe();

      expect(
        Result.isOk(probed) ? probed.value : probed.error,
        claudeCode.stderr(),
      ).toMatchObject({
        version: REAL_CLAUDE_CODE_VERSION,
        auth: { type: "signed_out" },
        models: [],
        usageLimit: null,
      });
      expect(claudeCode.exitCode(), claudeCode.stderr()).toBe(0);
      expect(backgroundErrors).toEqual([]);
    } finally {
      claudeCode.remove();
    }
  }, 60_000);
});

test.skipIf(process.platform === "linux")(
  "a real Claude Code is refused anywhere but on Linux",
  () => {
    expect(() => isolatedClaudeCode()).toThrow("on Linux only");
  },
);
