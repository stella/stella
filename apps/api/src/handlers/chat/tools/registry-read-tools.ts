import type { SchemaInput, ServerTool } from "@tanstack/ai";

import type { ProjectedDirectReadToolName } from "@/api/handlers/chat/tools/execute/chat-read-script-policy";
import { READ_TOOL_REF_FIELD_MAP } from "@/api/handlers/chat/tools/registry-adapter/ref-field-map";
import { runRegistryReadTool } from "@/api/handlers/chat/tools/registry-adapter/run-registry-tool";
import {
  buildRegistryDirectTools,
  type RegistryDirectFeatureGate,
  type RegistryDirectToolsProps,
} from "@/api/handlers/chat/tools/registry-direct-tools";
import type { WithToolSchemaInputs } from "@/api/lib/tanstack-ai-schema";
import type { McpChatTurn } from "@/api/mcp/chat-facts";

/** The registry reads chat offers as tools of their own, by their type. */
export type ChatDirectReadToolMap = {
  [K in ProjectedDirectReadToolName]: WithToolSchemaInputs<
    ServerTool<SchemaInput, SchemaInput, K>
  >;
};

type BuildChatDirectReadToolsProps = RegistryDirectToolsProps & {
  chatTurn: McpChatTurn;
  featureGate?: RegistryDirectFeatureGate;
  toolNames: readonly ProjectedDirectReadToolName[];
};

/**
 * The read counterpart of `buildChatWriteTools`: a `direct-only` read as the
 * chat tool of the same name, run and projected as a script's read is.
 */
export const buildChatDirectReadTools = ({
  toolNames,
  ...props
}: BuildChatDirectReadToolsProps): Partial<ChatDirectReadToolMap> =>
  buildRegistryDirectTools({
    ...props,
    tools: toolNames.map((toolName) => ({
      toolName,
      inputProjection: READ_TOOL_REF_FIELD_MAP[toolName],
      description: undefined,
      run: async (call) => await runRegistryReadTool({ ...call, toolName }),
    })),
  });
