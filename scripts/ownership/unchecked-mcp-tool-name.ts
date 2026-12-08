import type { OwnershipEntry } from "../ownership-types.ts";

export default {
  id: "unchecked-mcp-tool-name",
  capability: "Widening an MCP tool name to skip its input type",
  owner: ["apps/api/src/tests/helpers/mcp-tool-args.ts"],
  summary:
    "`handleMcpToolCall` takes a registered tool name with exactly the input " +
    "that tool advertises, or an `UncheckedMcpToolName`; a plain string fails " +
    "typecheck. Production reads a name at run time through " +
    "`resolveMcpToolName`. `uncheckedMcpToolName` marks a name so a test " +
    "can send what the schema refuses, a retired alias, or a name only the " +
    "gateway dispatches, with the reason at the call. " +
    "This row covers source, eval and script files, which may not call it " +
    "except the eval runners that forward a model's raw input; the tests " +
    "that may, each with its reason, are listed in " +
    "apps/api/src/tests/helpers/mcp-tool-args.census.test.ts, " +
    "since `confine-owner` skips tests.",
  enforcement: {
    kind: "function-call",
    name: "uncheckedMcpToolName",
    within: ["apps/api/src/", "apps/api/evals/", "apps/api/scripts/"],
    allowed: [
      {
        path: "apps/api/evals/playbook-authoring.ts",
        reason:
          "Forwards the model's raw tool input, which the tool's schema checks when it runs; the tool name is chosen by the model.",
      },
      {
        path: "apps/api/evals/lib/statute-coverage-tools.ts",
        reason:
          "Forwards the model's raw read_statute input, which the tool's schema checks when it runs, so the eval sees the tool's own refusals.",
      },
      {
        path: "apps/api/evals/playbook-builder.ts",
        reason:
          "Forwards the model's raw tool input, which the tool's schema checks when it runs; the tool name is chosen by the model.",
      },
    ],
  },
} as const satisfies OwnershipEntry;
