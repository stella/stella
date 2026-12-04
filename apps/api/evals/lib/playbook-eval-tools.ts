/**
 * What the two playbook evals share (`playbook-authoring.ts` and
 * `playbook-builder.ts`): the production tool definitions as an MCP client is
 * served them, the envelope readers, and one model turn over those tools.
 */

import { EventType, maxIterations, toolDefinition } from "@tanstack/ai";
import type { AnyServerTool, ModelMessage, TokenUsage } from "@tanstack/ai";
import { panic } from "better-result";

import { MODEL_DEFAULTS_LEDGER } from "@stll/ai-catalog/model-defaults-ledger";

import { toTanStackToolSchema } from "@/api/handlers/chat/tools/tanstack-tool-schema";
import type { LIST_TEMPLATES_TOOL_NAME } from "@/api/handlers/chat/tools/template-tools";
import { resolveCaching } from "@/api/lib/ai-config";
import {
  streamChatChunks,
  toolCallEndInputOf,
  toolCallNameOf,
} from "@/api/lib/chat/tanstack-chat-runtime";
import type { PublicStreamChunk } from "@/api/lib/chat/tanstack-chat-runtime";
import {
  mergeGenerationOptions,
  systemPromptsPatch,
} from "@/api/lib/tanstack-ai-generate";
import type { ResolvedTanStackTextModel } from "@/api/lib/tanstack-ai-models";
import { isRecord } from "@/api/lib/type-guards";
import { DOCUMENT_TOOL_DEFINITIONS } from "@/api/mcp/document-tools";
import { KNOWLEDGE_TOOL_DEFINITIONS } from "@/api/mcp/knowledge-tools";
import { STELLA_TOOL_DEFINITIONS } from "@/api/mcp/stella-tools";
import { TEMPLATE_TOOL_SET } from "@/api/mcp/template-tools";
import type { serializeToolResult } from "@/api/mcp/tool-utils";

import { runEvalModelTurn } from "./model-turn";
import { SAVE_PLAYBOOK } from "./playbook-builder-scenarios";
import type { MatterToolName } from "./playbook-builder-scenarios";

// A bare id resolves through whichever configured provider rates it; Claude
// ids are pinned to Anthropic so another default provider cannot claim them.
// The instance default chat model is the one a chat without an organization
// override runs, so the chat surface is measured on it; gpt-5.4-mini is the
// smallest OpenAI model chats run in the field, and the one the skill text
// was first seen to lose.
export const DEFAULT_PLAYBOOK_EVAL_MODELS = [
  "anthropic::claude-haiku-4-5-20251001",
  "gpt-5.4-mini",
  "gpt-5.6-luna",
  MODEL_DEFAULTS_LEDGER.chat.openai.candidate.modelId,
];

const MAX_OUTPUT_TOKENS = 16_000;

export const LIST_PLAYBOOKS = "list_playbooks";
export const TOOL_NAMES = [LIST_PLAYBOOKS, SAVE_PLAYBOOK] as const;

type ToolTrace = { name: string; input: unknown; result?: unknown };

type ProductionToolName =
  | (typeof TOOL_NAMES)[number]
  | MatterToolName
  | typeof LIST_TEMPLATES_TOOL_NAME;

const PRODUCTION_DEFINITIONS = [
  ...KNOWLEDGE_TOOL_DEFINITIONS,
  ...STELLA_TOOL_DEFINITIONS,
  ...DOCUMENT_TOOL_DEFINITIONS,
  ...TEMPLATE_TOOL_SET.definitions,
];

const definitionOf = (name: ProductionToolName) =>
  PRODUCTION_DEFINITIONS.find((definition) => definition.name === name) ??
  panic(`The static tool registry has no ${name}`);

/**
 * The tool as an MCP client is served it: the wire JSON Schema, and no
 * validation in the transport. Production validates inside the tool site, and
 * a transport that pre-validated would refuse calls the server answers with an
 * envelope, leaving nothing in the trace to score.
 */
export const productionTool = (
  name: ProductionToolName,
  handler: (input: unknown) => Promise<unknown>,
): AnyServerTool => {
  const definition = definitionOf(name);
  const schema = toTanStackToolSchema(definition.inputSchemaSource);
  const wireSchema = () => definition.inputSchema;
  return toolDefinition({
    name,
    description: definition.description,
    inputSchema: {
      ...schema,
      "~standard": {
        ...schema["~standard"],
        validate: (value: unknown) => ({ value }),
        jsonSchema: { input: wireSchema, output: wireSchema },
      },
    },
  }).server(handler);
};

/** The JSON an MCP client reads from a tool result's first text block. */
export const payloadOf = (
  result: ReturnType<typeof serializeToolResult>,
): unknown => {
  const text = result.content.at(0);
  return text?.type === "text" ? JSON.parse(text.text) : null;
};

export const errorCodeOf = (payload: unknown): string | null => {
  const error = isRecord(payload) ? payload["error"] : undefined;
  if (!isRecord(error)) {
    return null;
  }
  return typeof error["code"] === "string" ? error["code"] : "error";
};

type ModelTurn = {
  error: string | null;
  finalText: string;
  latencyMs: number;
  usage: TokenUsage | null;
  rawCalls: ToolTrace[];
};

type ModelTurnOptions = {
  model: ResolvedTanStackTextModel;
  messages: ModelMessage[];
  system: string;
  tools: AnyServerTool[];
  iterations: number;
  timeoutMs: number;
  /** Sees every chunk, so a caller can keep the conversation for a later turn. */
  onChunk?: (chunk: PublicStreamChunk) => void;
};

export const runModelTurn = async ({
  model,
  messages,
  system,
  tools,
  iterations,
  timeoutMs,
  onChunk,
}: ModelTurnOptions): Promise<ModelTurn> => {
  const caching = resolveCaching({
    promptCachingEnabled: false,
    task: "short-text",
    scopeKey: null,
  });
  const rawCalls: ToolTrace[] = [];
  const callNames = new Map<string, string>();
  let finalText = "";
  const { error, latencyMs, usage } = await runEvalModelTurn({
    timeoutMs,
    chat: (abortController) =>
      streamChatChunks({
        threadId: Bun.randomUUIDv7(),
        abortController,
        adapter: model.adapter,
        messages,
        agentLoopStrategy: maxIterations(iterations),
        ...systemPromptsPatch({ caching, model, system }),
        modelOptions: mergeGenerationOptions({
          caching,
          model,
          maxOutputTokens: MAX_OUTPUT_TOKENS,
          serviceTier: "standard",
          temperature: 0,
        }),
        tools,
      }),
    onChunk: (chunk) => {
      onChunk?.(chunk);
      if (chunk.type === EventType.TEXT_MESSAGE_CONTENT) {
        finalText += chunk.delta;
        return;
      }
      if (chunk.type === EventType.TOOL_CALL_START) {
        const name = toolCallNameOf(chunk);
        if (name !== undefined) {
          callNames.set(chunk.toolCallId, name);
        }
        return;
      }
      if (chunk.type === EventType.TOOL_CALL_END) {
        rawCalls.push({
          name: toolCallNameOf(chunk) ?? callNames.get(chunk.toolCallId) ?? "",
          input: toolCallEndInputOf(chunk),
        });
      }
    },
  });
  return { error, finalText, latencyMs, usage, rawCalls };
};
