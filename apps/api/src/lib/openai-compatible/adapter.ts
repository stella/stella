import { EventType, validateJsonSchema } from "@tanstack/ai";
import type { AnyTextAdapter, StreamChunk } from "@tanstack/ai";
import { panic } from "better-result";
import type { ClientOptions } from "openai";

import { PROVIDER_STOP_REASON_KEY } from "@/api/lib/chat/provider-stop-reasons";
import type { OpenAICompatibleModel } from "@/api/lib/openai-compatible/config";
import { withTextRecovery } from "@/api/lib/openai-compatible/stream-text-recovery";
import type {
  OfferedTool,
  TextRecoveryMode,
} from "@/api/lib/openai-compatible/text-recovery";
import { isRecord } from "@/api/lib/type-guards";

/**
 * The key the OpenAI client is built with for a server that takes none. The
 * client refuses to start without one, and would otherwise read OpenAI's
 * key from the process environment; the transport removes the header it
 * produces, so it never leaves the process.
 */
export const OPENAI_COMPATIBLE_KEYLESS = "keyless";

/**
 * Client options that leave nothing to the process environment: without
 * them the client reads `OPENAI_ORG_ID`, `OPENAI_PROJECT_ID` and
 * `OPENAI_LOG`, and would send or log on their account. The key and base
 * URL are always passed, which stops `OPENAI_API_KEY` and `OPENAI_BASE_URL`.
 */
export const OPENAI_COMPATIBLE_CLIENT_ISOLATION = {
  organization: null,
  project: null,
  logLevel: "off",
} as const satisfies Pick<
  ClientOptions,
  "organization" | "project" | "logLevel"
>;

/** Accepts any object: a tool declared without an input schema. */
const ANY_OBJECT_SCHEMA = { type: "object" } as const;

type AdapterTools = Parameters<AnyTextAdapter["chatStream"]>[0]["tools"];

/**
 * The tools a request offers, as recovery checks a call written in text:
 * by name, and against the input schema the engine validates the call with.
 * The engine hands the adapter each schema already converted to JSON Schema.
 */
const offeredToolsOf = (tools: AdapterTools): readonly OfferedTool[] =>
  // A request without tools offers none to recover.
  tools === undefined
    ? []
    : tools.map((tool) => {
        // `AnyTool` types its fields as `any`; read them as unknown.
        const name: unknown = tool.name;
        const declared: unknown = tool.inputSchema;
        const inputJsonSchema = isRecord(declared)
          ? declared
          : ANY_OBJECT_SCHEMA;
        return {
          name:
            typeof name === "string" ? name : panic("A tool name is a string"),
          inputJsonSchema,
          accepts: (args) =>
            !("issues" in validateJsonSchema(inputJsonSchema, args)),
        };
      });

const RECOVERY_MODE_BY_REPLY_START = {
  answer: "text",
  reasoning: "reasoning",
} as const satisfies Record<
  OpenAICompatibleModel["replyStart"],
  TextRecoveryMode
>;

/**
 * `chunks` with the server's finish reason on the run's end, where the
 * stream contract decides it by the Chat Completions table. The adapter
 * ends a run only on a Chat Completions finish reason; any other reason or
 * none ends it with its own error.
 *
 * @yields Every chunk, the run's end with its stop reason.
 */
const withReportedStopReason = async function* (
  chunks: AsyncIterable<StreamChunk>,
): AsyncIterable<StreamChunk> {
  for await (const chunk of chunks) {
    yield chunk.type === EventType.RUN_FINISHED
      ? {
          ...chunk,
          metadata: {
            ...chunk.metadata,
            [PROVIDER_STOP_REASON_KEY]: chunk.finishReason ?? null,
          },
        }
      : chunk;
  }
};

/**
 * `adapter` with its assistant text read for what local models write into
 * it: `<think>` reasoning becomes reasoning events, and a tool call written
 * in a recognised text format, to a tool the request offered and with input
 * its schema accepts, becomes a tool call. Everything else stays text.
 */
export const withOpenAICompatibleTextRecovery = (
  adapter: AnyTextAdapter,
  { replyStart }: Pick<OpenAICompatibleModel, "replyStart">,
): AnyTextAdapter => {
  const chatStream: AnyTextAdapter["chatStream"] = (options) =>
    withTextRecovery(withReportedStopReason(adapter.chatStream(options)), {
      initialMode: RECOVERY_MODE_BY_REPLY_START[replyStart],
      offeredTools: offeredToolsOf(options.tools),
      newToolCallId: () => `call_${Bun.randomUUIDv7()}`,
    });
  return new Proxy(adapter, {
    get: (target, key) => {
      const value: unknown =
        key === "chatStream" ? chatStream : Reflect.get(target, key, target);
      return value;
    },
  });
};
