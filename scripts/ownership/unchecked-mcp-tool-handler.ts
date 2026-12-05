import type { OwnershipEntry } from "../ownership-types.ts";

export default {
  id: "unchecked-mcp-tool-handler",
  capability: "Calling an MCP tool handler directly without its input type",
  owner: ["apps/api/src/tests/helpers/mcp-tool-args.ts"],
  summary:
    "`mcpToolHandler` types a direct handler call by the input that tool " +
    "advertises. `uncheckedMcpToolHandler` takes any arguments, still checks " +
    "the name against the set, and carries its reason at the call, so a test " +
    "can send what the schema refuses. " +
    "This row covers source and script files, which may not call it; the tests " +
    "that may, each with its reason, are listed in " +
    "apps/api/src/tests/helpers/mcp-tool-args.census.test.ts, " +
    "since `confine-owner` skips tests.",
  enforcement: {
    kind: "function-call",
    name: "uncheckedMcpToolHandler",
    within: ["apps/api/src/", "apps/api/scripts/"],
    allowed: [],
  },
} as const satisfies OwnershipEntry;
