import { describe, expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

import { MCP_CONNECT_WEIGHT_DIRECTORY } from "@stll/scripts/src/generated-files";

import {
  CONNECT_WEIGHT_ESTIMATOR,
  defaultConnectWeightShards,
  measureConnectTool,
} from "@/api/mcp/connect-tool-weights";

import { syncCapabilityShards } from "../../scripts/lib/capability-shards";

// The budget itself is the ratchet's: scripts/ratchet.ts sums these files in
// the base and head trees, so a change that grows the connect-time text, the
// largest tool, or what the default audience hands a model fails unless it
// funds the rise with a reasoned allowance.
describe("MCP connect-time tool budget", () => {
  test("committed per-tool weights match the registry, one file per tool", async () => {
    const drift = await syncCapabilityShards({
      directory: fileURLToPath(
        new URL(`../../../../${MCP_CONNECT_WEIGHT_DIRECTORY}`, import.meta.url),
      ),
      shards: defaultConnectWeightShards(),
      mode: "check",
    });
    expect(
      drift,
      "Regenerate with `bun run codegen:registry` in packages/cli.",
    ).toEqual([]);
  });

  test("the estimator counts prose and schema JSON at their own rates", () => {
    expect(
      measureConnectTool({
        name: "abc",
        description: "defghi",
        inputSchema: { a: 1 },
      }),
    ).toEqual({
      name: "abc",
      nameChars: 3,
      descriptionChars: 6,
      inputSchemaChars: 7,
      totalChars: 16,
      // ceil(9 / 3 + 7 / 2.4) = ceil(5.916...)
      estimatedTokens: 6,
    });
    expect(CONNECT_WEIGHT_ESTIMATOR.proseCharactersPerToken).toBe(3);
  });
});
