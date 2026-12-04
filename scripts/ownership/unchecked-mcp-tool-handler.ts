import type { OwnershipEntry } from "../ownership-types.ts";

export default {
  id: "unchecked-mcp-tool-handler",
  capability: "Calling an MCP tool handler directly without its input type",
  owner: ["apps/api/src/tests/helpers/mcp-tool-args.ts"],
  summary:
    "`mcpToolHandler` types a direct handler call by the input that tool " +
    "advertises. `uncheckedMcpToolHandler` takes any arguments, still checks " +
    "the name against the set, and carries its reason at the call, so a test " +
    "can send what the schema refuses. Each file that takes this exemption " +
    "is listed here. " +
    "`confine-owner` does not lint tests yet, so today the rule holds " +
    "every non-test module and the list records the tests that take it.",
  enforcement: {
    kind: "function-call",
    name: "uncheckedMcpToolHandler",
    within: ["apps/api/src/"],
    allowed: [
      {
        path: "apps/api/src/handlers/chat/tools/registry-adapter/registry-projection-contract.test.ts",
        reason: "Sends the citation fixture's arguments, built at run time.",
      },
      {
        path: "apps/api/src/mcp/document-file-upload.test.ts",
        reason:
          "Sends a tool input its schema refuses, with the reason at the call.",
      },
      {
        path: "apps/api/src/mcp/feedback-tools.test.ts",
        reason: "Sends reports the approval binding refuses.",
      },
      {
        path: "apps/api/src/mcp/legal-resolve-tools.test.ts",
        reason:
          "Sends refused inputs and boundary-normalized input typed at run time.",
      },
      {
        path: "apps/api/src/mcp/research-admin-tools.test.ts",
        reason:
          "Sends a tool input its schema refuses, with the reason at the call.",
      },
      {
        path: "apps/api/src/tests/helpers/mcp-tool-args.test.ts",
        reason: "Tests the unchecked accessor itself.",
      },
    ],
  },
} as const satisfies OwnershipEntry;
