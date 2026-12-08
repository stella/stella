import type { OwnershipEntry } from "../ownership-types.ts";

export default {
  id: "resolve-mcp-tool-name",
  capability: "Reading an MCP tool name from a request",
  owner: ["apps/api/src/mcp/static-tool-definitions.ts"],
  summary:
    "`resolveMcpToolName` turns a name read at run time into one " +
    "`handleMcpToolCall` takes: a name the registry serves keeps its " +
    "registered type, and any other is passed on unchecked, so dispatch " +
    "answers it as an unknown or gateway tool. Only the MCP server reads a " +
    "name from a request, so only it may call the guard; code that names a " +
    "tool itself uses the literal name, and a test or eval exemption uses " +
    "`uncheckedMcpToolName` with its reason. This row covers source, script " +
    "and eval files; the tests that may call it, each with its count and " +
    "reason, are listed in " +
    "apps/api/src/tests/helpers/mcp-tool-args.census.test.ts, " +
    "since `confine-owner` skips tests.",
  enforcement: {
    kind: "function-call",
    name: "resolveMcpToolName",
    within: ["apps/api/src/", "apps/api/scripts/", "apps/api/evals/"],
    allowed: [
      {
        path: "apps/api/src/mcp/server-core.ts",
        reason: "Dispatches the tool name an MCP request carries.",
      },
    ],
  },
} as const satisfies OwnershipEntry;
