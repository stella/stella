import { toolDefinition } from "@tanstack/ai";
import { panic, Result } from "better-result";

import {
  type ResolveCurrentChatExecutionContext,
  resolveCurrentChatRegistryContext,
} from "@/api/handlers/chat/tools/registry-adapter/current-execution-context";
import {
  buildMcpContextFromChat,
  type ChatRegistryContextDeps,
} from "@/api/handlers/chat/tools/registry-adapter/mcp-chat-context";
import { toToolInputSchema } from "@/api/handlers/chat/tools/registry-adapter/tool-input-schema";
import { raiseChatToolError } from "@/api/handlers/chat/tools/tool-failure";
import type { ChatToolMap } from "@/api/lib/chat/chat-tool-types";
import { resolveCredentialMemberExecutionContext } from "@/api/lib/chat/credential-member-execution-context";
import type { ChatRefRegistry } from "@/api/lib/chat/ref-registry";
import type { ChatToolDefectMemo } from "@/api/lib/chat/tool-defect-memo";
import { knownDefectRefusalMessage } from "@/api/lib/chat/tool-defect-memo";
import { ChatToolError } from "@/api/lib/errors/tagged-errors";
import { isRecord } from "@/api/lib/type-guards";
import type { McpRequestResources } from "@/api/mcp/context";
import {
  isMcpDescriptorFeatureEnabled,
  projectMcpFeatureInput,
} from "@/api/mcp/feature-access";
import {
  hiddenMcpDescriptors,
  scopeStaticMcpDescriptorProse,
} from "@/api/mcp/feature-access-prose";
import {
  DEFAULT_MCP_TOOL_DEFINITIONS,
  getChatRegistryToolDefinition,
} from "@/api/mcp/static-tool-definitions";
import {
  hasMcpToolAuthority,
  isAccountAuthorizedForMcpTool,
} from "@/api/mcp/write-tool-authority";

/** What every registry tool chat offers as a tool of its own needs. */
export type RegistryDirectToolsProps = ChatRegistryContextDeps & {
  refRegistry: ChatRefRegistry;
  toolDefectMemo: ChatToolDefectMemo;
  /**
   * The caller's complete authority as it stands when a tool runs. Defaults
   * to fresh membership, matter, feature, and database-scope resolution.
   */
  resolveCurrentExecutionContext?: ResolveCurrentChatExecutionContext;
};

export type RegistryDirectFeatureGate = "applied" | "call-time";

type RegistryDirectTool = {
  toolName: string;
  inputProjection: Parameters<typeof toToolInputSchema>[1];
  /** Chat wording; the registry's own where absent. */
  description: string | undefined;
  run: (call: {
    args: Record<string, unknown>;
    context: McpRequestResources;
    refRegistry: ChatRefRegistry;
  }) => Promise<Result<unknown, ChatToolError>>;
};

/**
 * Registry tools as first-class chat tools, reads and writes alike: offered
 * under the gates MCP discovery applies, and run against the caller's access
 * as it stands at the call. How a call runs is the entry's own `run`.
 */
export const buildRegistryDirectTools = ({
  featureGate = "applied",
  tools,
  refRegistry,
  resolveCurrentExecutionContext = resolveCredentialMemberExecutionContext,
  toolDefectMemo,
  ...contextDeps
}: RegistryDirectToolsProps & {
  /**
   * `call-time` registers a tool whose feature is off, so a stored call still
   * has its schema; running one meets the caller's access as it stands.
   */
  featureGate?: RegistryDirectFeatureGate;
  tools: readonly RegistryDirectTool[];
}): ChatToolMap => {
  const context = buildMcpContextFromChat(contextDeps);
  const hidden = hiddenMcpDescriptors(context, DEFAULT_MCP_TOOL_DEFINITIONS);

  const toolEntries = new Map<string, ChatToolMap[string]>();
  for (const { description, inputProjection, run, toolName } of tools) {
    const definition = projectMcpFeatureInput(
      context,
      getChatRegistryToolDefinition(toolName) ??
        panic(`Chat tool ${toolName} is missing from the static registry`),
    );
    // The same declared gates MCP discovery applies: a member who cannot run
    // any of the tool's operations, or an account its declared account
    // access refuses, is not offered it.
    if (
      !hasMcpToolAuthority(context, definition) ||
      !isAccountAuthorizedForMcpTool(context.userEmail, definition) ||
      (featureGate === "applied" &&
        !isMcpDescriptorFeatureEnabled({
          context,
          kind: "tools",
          id: definition.name,
          featureId: definition.featureId,
        }))
    ) {
      continue;
    }

    toolEntries.set(
      toolName,
      toolDefinition({
        name: toolName,
        // Registry text or its shipped chat wording.
        description: scopeStaticMcpDescriptorProse(
          description ?? definition.description,
          hidden,
        ),
        inputSchema: toToolInputSchema(definition.inputSchema, inputProjection),
      }).server(async (args: unknown) => {
        const toolArgs = isRecord(args) ? args : {};
        // Same mechanical retry policy as the code-mode read runner: a call
        // that already failed with a server defect this turn is refused before
        // dispatch instead of re-executed.
        if (toolDefectMemo.isKnownDefect(toolName, toolArgs)) {
          return raiseChatToolError(
            new ChatToolError({
              kind: "server-defect",
              message: knownDefectRefusalMessage(toolName),
            }),
          );
        }
        const executionDeps = await resolveCurrentChatRegistryContext({
          contextDeps,
          resolveCurrentExecutionContext,
        });
        const result = Result.isError(executionDeps)
          ? executionDeps
          : await run({
              args: toolArgs,
              context: buildMcpContextFromChat(executionDeps.value),
              refRegistry,
            });
        if (Result.isError(result)) {
          if (result.error.kind === "server-defect") {
            toolDefectMemo.recordDefect(toolName, toolArgs);
          }
          return raiseChatToolError(result.error);
        }
        return result.value;
      }),
    );
  }
  return Object.fromEntries(toolEntries);
};
