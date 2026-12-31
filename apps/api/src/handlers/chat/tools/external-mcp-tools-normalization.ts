import type { SchemaInput } from "@tanstack/ai";

import {
  MCP_CONNECTION_WRITE_POLICY,
  type McpConnectionWritePolicy,
} from "@/api/db/schema";
import { fenceExternalMcpToolExecute } from "@/api/handlers/chat/tools/external-mcp-tool-result-fence";
import {
  applyChatToolPolicies,
  CHAT_TOOL_POLICY_KIND,
} from "@/api/handlers/chat/tools/tool-policy";
import type { ChatTool, ChatToolMap } from "@/api/lib/chat/chat-tool-types";
import { namespaceMcpToolName } from "@/api/lib/mcp-upstream/namespace";
import { logger } from "@/api/lib/observability/logger";
import type {
  NullUnionStrategy,
  ProviderSafeJsonSchemaProjectionOptions,
} from "@/api/lib/provider-safe-json-schema";
import {
  projectBoundedJsonSchema,
  PROVIDER_SCHEMA_DIALECTS,
  SERVICE_SCHEMA_MAX_SIZE,
} from "@/api/lib/provider-safe-json-schema";
import type { ToolSchemaInput } from "@/api/lib/tanstack-ai-schema";
import { isStandardSchemaInput } from "@/api/lib/tanstack-ai-schema";

// External MCP tools arrive with a raw JSON Schema `inputSchema` straight from
// the upstream server (see `toServerTools` in @tanstack/ai-mcp). Providers such
// as Gemini reject schemas that carry keywords outside their OpenAPI-3.0
// subset, so project each one into the portable subset before it backs schema
// validation and the live `mcp` source. Actual Standard Schema wrappers are
// first-party tools already projected at their own seam and are left untouched.
const isPlainJsonSchema = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** What the schemas of one service's tools may take together. All of stella's
 *  own tools take about 200,000, once here and once in each dialect. */
const SERVICE_TOOLS_MAX_SIZE = 10_000_000;

type SchemaRoom = { left: number };

type ChatToolSchema =
  | { status: "ready"; schema: ToolSchemaInput | undefined }
  | { status: "too-large" };

const projectWithin = (
  schema: Record<string, unknown>,
  options: ProviderSafeJsonSchemaProjectionOptions,
  room: SchemaRoom,
) => {
  const maxSize = Math.min(SERVICE_SCHEMA_MAX_SIZE, room.left);
  const projection = projectBoundedJsonSchema(schema, { ...options, maxSize });
  room.left -= projection.status === "too-large" ? maxSize : projection.size;
  return projection;
};

/**
 * Projected once more for its provider, a schema may take more. It has to fit
 * every provider's dialect here, where the tool is offered or not: later the
 * turn has named it to its model.
 */
const toChatToolSchema = (
  schema: Record<string, unknown> | undefined,
  nullUnionStrategy: NullUnionStrategy,
  room: SchemaRoom,
): ChatToolSchema => {
  if (schema === undefined || isStandardSchemaInput(schema)) {
    return { status: "ready", schema };
  }

  const projection = projectWithin(schema, { nullUnionStrategy }, room);
  if (projection.status === "too-large") {
    return projection;
  }
  const { schema: projected, droppedKeywords } = projection;
  for (const dialect of PROVIDER_SCHEMA_DIALECTS) {
    if (projectWithin(projected, dialect, room).status === "too-large") {
      return { status: "too-large" };
    }
  }
  if (droppedKeywords.length > 0) {
    // Telemetry only: never throw. External MCP metadata is user-configured, so
    // log only aggregate projection data.
    logger.warn("Projected external MCP tool schema to provider-safe subset", {
      "schema.dropped_keyword_count": droppedKeywords.length,
    });
  }
  return { status: "ready", schema: projected };
};

/**
 * A tool as an upstream MCP server or the `@tanstack/ai-mcp` client hands it
 * over: schemas typed as the library's broad `SchemaInput`, before the chat
 * boundary narrows them.
 */
type ExternalMcpTool = Omit<ChatTool, "inputSchema" | "outputSchema"> & {
  inputSchema?: SchemaInput | undefined;
  outputSchema?: SchemaInput | undefined;
};

const isExternalSchema = (
  value: unknown,
): value is Record<string, unknown> | undefined =>
  value === undefined || isPlainJsonSchema(value);

/**
 * The chat-side tool. Without one the tool is not offered: a schema is neither
 * an object nor absent, which the chat loop cannot carry, or it is too large.
 */
const projectExternalMcpTool = ({
  connectorSlug,
  exposedToolName,
  nullUnionStrategy,
  room,
  tool,
}: {
  connectorSlug: string;
  exposedToolName: string;
  nullUnionStrategy: NullUnionStrategy;
  room: SchemaRoom;
  tool: ExternalMcpTool;
}):
  | { status: "offered"; tool: ChatTool }
  | { status: "not-an-object" | "too-large" } => {
  const { execute, inputSchema, outputSchema } = tool;
  if (!isExternalSchema(inputSchema) || !isExternalSchema(outputSchema)) {
    // Telemetry only, and no tool name: external MCP metadata is user-configured.
    logger.warn("Skipped external MCP tool with a non-object schema");
    return { status: "not-an-object" };
  }

  const input = toChatToolSchema(inputSchema, nullUnionStrategy, room);
  if (input.status === "too-large") {
    return input;
  }
  const output = toChatToolSchema(outputSchema, nullUnionStrategy, room);
  if (output.status === "too-large") {
    return output;
  }

  // Results from a third-party server reach the model fenced as untrusted
  // data with their provenance, on the same object the live source executes.
  const provenance = { connectorSlug, toolName: tool.name };
  const chatTool: ChatTool = {
    ...tool,
    ...(execute
      ? { execute: fenceExternalMcpToolExecute(provenance, execute) }
      : {}),
    name: exposedToolName,
    lazy: true,
    inputSchema: input.schema,
    outputSchema: output.schema,
  };
  return { status: "offered", tool: chatTool };
};

/**
 * Whether an external MCP tool explicitly declares `readOnlyHint: true` in its
 * MCP annotations. Fails closed: missing or non-true annotations are treated as
 * potentially mutating.
 */
const isExternalMcpToolReadOnly = (tool: ExternalMcpTool): boolean => {
  const metadata = tool.metadata;
  if (!isPlainJsonSchema(metadata)) {
    return false;
  }
  const mcp = metadata["mcp"];
  if (!isPlainJsonSchema(mcp)) {
    return false;
  }
  const annotations = mcp["annotations"];
  if (!isPlainJsonSchema(annotations)) {
    return false;
  }
  return annotations["readOnlyHint"] === true;
};

type NormalizeExternalMcpToolsForChatInput = {
  allowedTools: readonly string[] | null;
  connectorSlug: string;
  nullUnionStrategy: NullUnionStrategy;
  tools: readonly ExternalMcpTool[];
  writePolicy?: McpConnectionWritePolicy | undefined;
};

type NormalizedExternalMcpToolsForChat = {
  readOnlyExposedToolNames: string[];
  toolNames: string[];
  tools: ChatToolMap;
};

export const normalizeExternalMcpToolsForChat = ({
  allowedTools,
  connectorSlug,
  nullUnionStrategy,
  tools,
  writePolicy = MCP_CONNECTION_WRITE_POLICY.askBeforeWriting,
}: NormalizeExternalMcpToolsForChatInput): NormalizedExternalMcpToolsForChat => {
  const allowedToolNames = allowedTools ? new Set(allowedTools) : null;
  const loadedToolEntries = new Map<string, ChatToolMap[string]>();
  const readOnlyByExposedName = new Map<string, boolean>();
  const toolNames: string[] = [];
  const room: SchemaRoom = { left: SERVICE_TOOLS_MAX_SIZE };
  let tooLargeCount = 0;

  for (const toolDefinition of tools) {
    const rawToolName = toolDefinition.name;
    if (allowedToolNames && !allowedToolNames.has(rawToolName)) {
      continue;
    }

    const readOnly = isExternalMcpToolReadOnly(toolDefinition);
    if (writePolicy === MCP_CONNECTION_WRITE_POLICY.readOnly && !readOnly) {
      continue;
    }

    const exposedToolName = namespaceMcpToolName({
      connectorSlug,
      toolName: rawToolName,
    });
    const projection = projectExternalMcpTool({
      connectorSlug,
      exposedToolName,
      nullUnionStrategy,
      room,
      tool: toolDefinition,
    });
    if (projection.status !== "offered") {
      tooLargeCount += projection.status === "too-large" ? 1 : 0;
      continue;
    }
    toolNames.push(rawToolName);
    loadedToolEntries.set(exposedToolName, projection.tool);
    // Keep read-only status bound to the surviving entry on name collisions:
    // if a write tool overwrites a read-only tool with the same exposed name,
    // the exposed name must NOT remain classified as read-only.
    readOnlyByExposedName.set(exposedToolName, readOnly);
  }

  if (tooLargeCount > 0) {
    // Counts only: names and schemas come from the service.
    logger.warn("Skipped external MCP tools with too large schemas", {
      "tool.count": tools.length,
      "tool.skipped_count": tooLargeCount,
    });
  }

  const readOnlyExposedToolNames = Array.from(readOnlyByExposedName.entries())
    .filter(([, isReadOnly]) => isReadOnly)
    .map(([exposedToolName]) => exposedToolName);

  // External MCP tools must always require approval here, regardless of the
  // upstream server's own (possibly absent) `needsApproval` flag. These
  // normalized tools back both schema validation and the live `mcp` source
  // handed to `chat()`, so the policy is stamped on the exact objects the
  // model can invoke, rather than relying on a `getChatTools` caller.
  return {
    readOnlyExposedToolNames,
    toolNames,
    tools: applyChatToolPolicies({
      defaultPolicyKind: CHAT_TOOL_POLICY_KIND.external,
      tools: Object.fromEntries(loadedToolEntries),
    }),
  };
};
