import type { OwnershipEntry } from "../ownership-types.ts";

export default {
  id: "unchecked-mcp-tool-name",
  capability: "Widening an MCP tool name to skip its input type",
  owner: ["apps/api/src/tests/helpers/mcp-tool-args.ts"],
  summary:
    "`handleMcpToolCall` types a literal tool name's arguments by the input " +
    "that tool advertises. `uncheckedMcpToolName` widens the name so a test " +
    "can send what the schema refuses, a retired alias, or a name only the " +
    "gateway dispatches, with the reason at the call. " +
    "This row covers source files, which may not call it; the tests " +
    "that may, each with its reason, are listed in " +
    "apps/api/src/tests/helpers/mcp-tool-args.census.test.ts, " +
    "since `confine-owner` skips tests.",
  enforcement: {
    kind: "function-call",
    name: "uncheckedMcpToolName",
    within: ["apps/api/src/"],
    allowed: [],
  },
} as const satisfies OwnershipEntry;
