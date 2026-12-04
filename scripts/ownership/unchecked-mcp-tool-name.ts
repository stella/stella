import type { OwnershipEntry } from "../ownership-types.ts";

export default {
  id: "unchecked-mcp-tool-name",
  capability: "Widening an MCP tool name to skip its input type",
  owner: ["apps/api/src/tests/helpers/mcp-tool-args.ts"],
  summary:
    "`handleMcpToolCall` types a literal tool name's arguments by the input " +
    "that tool advertises. `uncheckedMcpToolName` widens the name so a test " +
    "can send what the schema refuses, a retired alias, or a name only the " +
    "gateway dispatches, with the reason at the call. Each file that takes " +
    "this exemption is listed here. " +
    "`confine-owner` does not lint tests yet, so today the rule holds " +
    "every non-test module and the list records the tests that take it.",
  enforcement: {
    kind: "function-call",
    name: "uncheckedMcpToolName",
    within: ["apps/api/src/"],
    allowed: [
      {
        path: "apps/api/src/mcp/capability-tools.test.ts",
        reason:
          "Picks the capability executor at run time, including for unknown ids.",
      },
      {
        path: "apps/api/src/mcp/case-law-results-app-search.test.ts",
        reason:
          "Sends the results app's submissions, which carry keys the tool tolerates.",
      },
      {
        path: "apps/api/src/mcp/feature-access.test.ts",
        reason:
          "Sends a tool input its schema refuses, with the reason at the call.",
      },
      {
        path: "apps/api/src/mcp/gateway/list-tools.test.ts",
        reason: "Calls a skill tool only the gateway dispatches.",
      },
      {
        path: "apps/api/src/mcp/gateway/skill-tool-contract.integration.test.ts",
        reason: "Calls a skill tool only the gateway dispatches.",
      },
      {
        path: "apps/api/src/mcp/gateway/tool-projection-cache.test.ts",
        reason:
          "Sends a tool input its schema refuses, with the reason at the call.",
      },
      {
        path: "apps/api/src/mcp/knowledge-tools.test.ts",
        reason:
          "Sends a tool input its schema refuses, with the reason at the call.",
      },
      {
        path: "apps/api/src/mcp/onboarding.test.ts",
        reason:
          "Sends a tool input its schema refuses, with the reason at the call.",
      },
      {
        path: "apps/api/src/mcp/template-tools.test.ts",
        reason: "Sends retired aliases, tolerated nulls and refused entries.",
      },
      {
        path: "apps/api/src/mcp/tool-call-outcome.test.ts",
        reason: "Sends refused inputs and names only the gateway dispatches.",
      },
    ],
  },
} as const satisfies OwnershipEntry;
