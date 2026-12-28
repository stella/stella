import type { SchemaInput, ServerTool } from "@tanstack/ai";
import { panic } from "better-result";

import type { RegistryWriteToolName } from "@/api/handlers/chat/tools/registry-adapter/ref-field-map";
import { WRITE_TOOL_REF_FIELD_MAP } from "@/api/handlers/chat/tools/registry-adapter/ref-field-map";
import { runRegistryWriteTool } from "@/api/handlers/chat/tools/registry-adapter/run-registry-write-tool";
import {
  buildRegistryDirectTools,
  type RegistryDirectFeatureGate,
  type RegistryDirectToolsProps,
} from "@/api/handlers/chat/tools/registry-direct-tools";
import type { WithToolSchemaInputs } from "@/api/lib/tanstack-ai-schema";
import type { McpChatTurn } from "@/api/mcp/chat-facts";
import { MODEL_VISIBLE_MCP_TOOL_DEFINITIONS } from "@/api/mcp/static-tool-definitions";

/**
 * Chat's write surface, projected from the `access: "write"` slice of the MCP
 * registry as first-class per-call tools (not sandbox bindings): each is a
 * plain `toolDefinition().server()` whose executor runs the #1011 registry
 * adapter's write orchestrator (`runRegistryWriteTool`). Approval is enforced
 * upstream by the `mutation` chat tool policy (`needsApproval`); the executor
 * only runs once the user approves, so no host call is ever suspended inside
 * the sandbox waiting on a human.
 */

/**
 * The projected write-tool names, derived from the ref-field map's per-tool
 * `chatProjectable` flags (the map is `as const`, so each flag is a literal).
 * `fill_template` is `false` (served by the hand-written template chat tool),
 * so it drops out of this union without a hardcoded exclusion.
 */
type ProjectedWriteToolName = {
  [
    K in RegistryWriteToolName
  ]: (typeof WRITE_TOOL_REF_FIELD_MAP)[K]["chatProjectable"] extends true
    ? K
    : never;
}[RegistryWriteToolName];

/**
 * The keyed write-tool surface chat registers, one entry per projected write
 * tool. Consumed as a type by `BuiltInChatTools` so every projected write name
 * flows into `ChatUITools` (and thus forces a frontend title key).
 */
export type ChatRegistryWriteToolMap = {
  [K in ProjectedWriteToolName]: WithToolSchemaInputs<
    ServerTool<SchemaInput, SchemaInput, K>
  >;
};

/**
 * The projected write tools, in registry order. Derived from the `as const`
 * registry array so each `access: "write"` element's `name` narrows to the
 * `RegistryWriteToolName` union (no cast); the ref-field map then decides
 * projectability per tool.
 */
const projectedWriteToolNames = (): readonly RegistryWriteToolName[] => {
  const names: RegistryWriteToolName[] = [];
  for (const definition of MODEL_VISIBLE_MCP_TOOL_DEFINITIONS) {
    if (definition.access !== "write") {
      continue;
    }
    if (WRITE_TOOL_REF_FIELD_MAP[definition.name].chatProjectable) {
      names.push(definition.name);
    }
  }
  return names;
};

type BuildChatWriteToolsProps = RegistryDirectToolsProps & {
  chatTurn: McpChatTurn;
  featureGate?: RegistryDirectFeatureGate;
  pinServerValidatedWorkspaceId: NonNullable<
    RegistryDirectToolsProps["pinServerValidatedWorkspaceId"]
  >;
  /** Tools this turn does not offer, whatever the registry's own gates say. */
  withheldToolNames: readonly RegistryWriteToolName[];
};

export const buildChatWriteTools = ({
  withheldToolNames,
  ...props
}: BuildChatWriteToolsProps): Partial<ChatRegistryWriteToolMap> =>
  buildRegistryDirectTools({
    ...props,
    tools: projectedWriteToolNames()
      .filter((toolName) => !withheldToolNames.includes(toolName))
      .map((toolName) => {
        const entry = WRITE_TOOL_REF_FIELD_MAP[toolName];
        if (!entry.chatProjectable) {
          return panic(`Chat write tool ${toolName} is not projectable`);
        }
        return {
          toolName,
          inputProjection: entry,
          description:
            "chatDescription" in entry ? entry.chatDescription : undefined,
          run: async (call) =>
            await runRegistryWriteTool({ ...call, toolName }),
        };
      }),
  });
