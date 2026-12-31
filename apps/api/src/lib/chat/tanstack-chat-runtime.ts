// The one module that starts a TanStack `chat()` run, and the one that reads
// a key off a chunk that run produced.
//
// `chat()` emits its public chunks in AG-UI spec shape: `normalizeStreamChunk`
// keeps only the spec keys of the event type and moves the rest into
// `metadata.tanstack`, dropping a few outright. Two production defects came
// from reading a moved key at the top level of an engine-emitted chunk, so the
// engine's output is typed as `PublicStreamChunk` — the same union with those
// keys removed from the members that declare them — and every read of one goes
// through a reader here. A consumer that spells `chunk.finishReason` no longer
// compiles.

import { chat, EventType } from "@tanstack/ai";
import type {
  ChatMiddleware,
  RunFinishedEvent,
  SchemaInput,
  StreamChunk,
  StructuredOutputStream,
} from "@tanstack/ai";
import { panic } from "better-result";

import {
  CHAT_TOOL_EXECUTOR_METADATA_KEY,
  type ChatToolExecutor,
  chatToolExecutor,
} from "@stll/api-contract/chat";

import { arrayOrEmpty } from "@/api/lib/array";
import { blankAnswerTextMiddleware } from "@/api/lib/chat/answer-text";
import { TRUNCATED_AT_OUTPUT_CEILING_CODE } from "@/api/lib/chat/provider-stream-contract";
import { stepLedgerProviderMiddleware } from "@/api/lib/chat/step-ledger-provider-copy";
import { failureLabel } from "@/api/lib/observability/failure";
import { readEvidence } from "@/api/lib/observability/failure-evidence";
import { logger } from "@/api/lib/observability/logger";
import { isRecord } from "@/api/lib/type-guards";

/**
 * An engine message is fixed text. What comes with it may hold an error that
 * quotes the request, so only its class, a code of known origin and the name
 * of the middleware it came from are kept.
 */
const logEngineFailure = (
  message: string,
  meta?: Record<string, unknown>,
): void => {
  const failure =
    meta?.["error"] !== undefined
      ? failureLabel(readEvidence(meta["error"]))
      : undefined;
  const middleware = meta?.["middleware"];
  logger.warn("ai.engine_failure", {
    "ai.engine.event": message,
    ...(failure !== undefined && { "ai.engine.failure_type": failure.type }),
    ...(failure?.code !== undefined && {
      "ai.engine.failure_code": failure.code,
    }),
    ...(typeof middleware === "string" && {
      "ai.engine.middleware": middleware,
    }),
  });
};

/** What every run asks of the engine, whatever its caller passes. */
const ENGINE_OPTIONS = {
  promptCache: "none",
  debug: {
    agentLoop: false,
    config: false,
    middleware: false,
    output: false,
    provider: false,
    request: false,
    sandbox: false,
    tools: false,
    logger: {
      debug: () => undefined,
      info: () => undefined,
      warn: logEngineFailure,
      error: logEngineFailure,
    },
  },
} as const satisfies Partial<Parameters<typeof chat>[0]>;

/** Internal snapshot evidence, consumed before persistence and client delivery. */
export const SNAPSHOT_OWNERS_METADATA_KEY = "__stellaSnapshotOwners";

/**
 * Top-level keys `normalizeStreamChunk` takes off an engine-emitted chunk, per
 * event type. Some are moved into `metadata.tanstack` and some are dropped;
 * `tanstack-chat-runtime.test.ts` pins which, in both directions, against the
 * installed SDK.
 *
 * The domain is the event types the engine touches, not every event type: a
 * type it leaves whole has nothing to record here, and a row of `[]` would say
 * only that nobody looked. `Extract` still binds every name to a real event,
 * so a misspelled one drops out of the domain and lands as an excess key.
 *
 * The keys are written as plain strings rather than `EventType` members. Some
 * members of `StreamChunk` discriminate on the enum and some on a bare string
 * literal, and an enum-keyed table is unreachable from the literal spelling.
 */
type StrippedChunkType = Extract<
  `${StreamChunk["type"]}`,
  | "RUN_ERROR"
  | "RUN_FINISHED"
  | "TEXT_MESSAGE_CONTENT"
  | "TOOL_CALL_ARGS"
  | "TOOL_CALL_END"
  | "TOOL_CALL_START"
>;

export const STRIPPED_CHUNK_KEYS = {
  RUN_FINISHED: ["finishReason", "model"],
  RUN_ERROR: ["error", "finishReason", "model", "runId", "threadId"],
  TOOL_CALL_START: ["toolName"],
  TOOL_CALL_END: ["input", "output", "result", "state", "toolName"],
  // The engine skips this trio wholesale on the two high-frequency delta
  // events, so both rows carry all three whether or not an adapter sets them.
  TEXT_MESSAGE_CONTENT: ["args", "content", "model"],
  TOOL_CALL_ARGS: ["args", "content", "model"],
} as const satisfies Record<StrippedChunkType, readonly string[]>;

type StrippedChunkKeys = typeof STRIPPED_CHUNK_KEYS;

type StrippedKeysFor<TType> = TType extends keyof StrippedChunkKeys
  ? StrippedChunkKeys[TType][number]
  : never;

// AG-UI's `BaseEvent` carries `[k: string]: unknown`, so a member that extends
// it already answers any key read, and `Omit` over one collapses it into a
// bare index signature that no longer discriminates the union. Those members
// pass through untouched. The members TanStack declares field by field — the
// ones a non-spec read can compile against — lose the keys the engine takes.
type StrippedFrom<TChunk, TType> = string extends keyof TChunk
  ? never
  : Extract<StrippedKeysFor<TType>, keyof TChunk>;

type PublicChunk<TChunk> = TChunk extends { type: infer TType }
  ? [StrippedFrom<TChunk, TType>] extends [never]
    ? TChunk
    : Omit<TChunk, StrippedFrom<TChunk, TType>>
  : never;

/**
 * A chunk in the shape `chat()` hands it out. Assignable to and from
 * `StreamChunk` — every stripped field is optional in the SDK types — so this
 * is a reading discipline rather than a barrier: it makes the top-level read
 * of a moved key a compile error and says nothing about where a chunk travels.
 */
export type PublicStreamChunk = PublicChunk<StreamChunk>;

/**
 * One member of `PublicStreamChunk`, by event type. The template literal
 * accepts either spelling of a discriminant: `StreamChunk` mixes members that
 * discriminate on an `EventType` member with members that discriminate on a
 * bare string literal, and an enum member is not interchangeable with its
 * literal in a type position.
 */
export type PublicChunkOfType<TType extends `${StreamChunk["type"]}`> = Extract<
  PublicStreamChunk,
  { type: TType }
>;

export type PublicRunFinishedChunk = PublicChunkOfType<"RUN_FINISHED">;
export type PublicToolCallStartChunk = PublicChunkOfType<"TOOL_CALL_START">;
export type PublicToolCallEndChunk = PublicChunkOfType<"TOOL_CALL_END">;

/** How a text run ended, as `RUN_FINISHED` reports it. */
export type TanStackTextFinishReason = Exclude<
  RunFinishedEvent["finishReason"],
  undefined
>;

// Top level first, then `metadata.tanstack`: the precedence the SDK's own
// `StreamProcessor` applies. A chunk that never went through the engine (a
// fixture, an event this service synthesises) carries the value at the top
// level, and so does one this service transformed and re-emitted.
const readEngineField = (chunk: object, key: string): unknown => {
  if (Object.hasOwn(chunk, key)) {
    const topLevel: unknown = Reflect.get(chunk, key);
    if (topLevel !== undefined) {
      return topLevel;
    }
  }
  const metadata: unknown = Reflect.get(chunk, "metadata");
  const tanstack: unknown = isRecord(metadata)
    ? metadata["tanstack"]
    : undefined;
  return isRecord(tanstack) ? tanstack[key] : undefined;
};

export const finishReasonOf = (
  chunk: PublicRunFinishedChunk,
): TanStackTextFinishReason => {
  const engineChunk: RunFinishedEvent = chunk;
  return (
    engineChunk.finishReason ??
    engineChunk.metadata?.tanstack?.finishReason ??
    null
  );
};

/** Parsed tool arguments. Anthropic delivers these on `TOOL_CALL_END` only. */
export const toolCallEndInputOf = (chunk: PublicToolCallEndChunk): unknown =>
  readEngineField(chunk, "input");

export const toolCallEndOutputOf = (chunk: PublicToolCallEndChunk): unknown =>
  readEngineField(chunk, "output");

/**
 * `TOOL_CALL_START` carries the spec key `toolCallName`. Older synthetic
 * events and `TOOL_CALL_END` may carry `toolName` at the top level or in
 * `metadata.tanstack`; keep that read at this compatibility boundary.
 */
export const toolCallNameOf = (
  chunk: PublicToolCallStartChunk | PublicToolCallEndChunk,
): string | undefined => {
  const name =
    readEngineField(chunk, "toolCallName") ??
    readEngineField(chunk, "toolName");
  return typeof name === "string" ? name : undefined;
};

// `chat()` resolves seven type parameters from its argument and exports none
// of the option types it builds them from, so a generic pass-through would
// have to re-declare the whole signature. These wrappers take the options type
// with those parameters at their constraints instead: every option the call
// sites pass still type-checks, and only the adapter-specific narrowing of
// `messages` and `modelOptions` widens.
//
// `middleware` is the exception. At the constraint it collapses to `never`,
// because the SDK builds it from the inferred middleware tuple to run a
// capability-coverage check whose marker type the package does not export.
// The exported element type stands in its place: a middleware that declared a
// `requires` name would no longer be checked against the array's providers.
// No middleware in this repository declares one, and the pair that has to
// travel together (the sandbox adapter and its capability) is returned as a
// pair by its owner rather than assembled at the call site.
// Stella's cache policy owns native markers and scoped keys. TanStack v1's
// automatic cache defaults would otherwise re-enable caching for disabled
// requests and move markers across conversation prefixes.
//
// The generation layer is the one place a model request is sent again
// (`provider-retry-policy.ts`), where every send is counted and recorded.
// The engine's own resend paths are closed: its `retry` option (off by
// default) is not an option here, and `refuseEngineResend` refuses a
// middleware `onModelError`, which can call `ctx.retry()`.
type ChatOptions = Omit<
  Parameters<typeof chat>[0],
  "middleware" | "promptCache" | "retry"
> & {
  middleware?: ChatMiddleware[];
};

/** What the model, the page and the store read of a call the output limit cut
 *  off before it started. */
export const CUT_OFF_CALL_ERROR =
  "The answer reached its output limit before this call started, so it never ran. Send the call again if it is still needed, and split a large input into smaller calls.";

/**
 * Words the result of a call the output limit cut off. The engine answers such
 * a call itself, with the ceiling code and without starting it. An error of a
 * call that started may carry the same code, and its effect is unknown, so the
 * run's starts decide. First in the chain: an earlier `onBeforeToolCall`
 * decision would hide a start, and a later middleware's replacement stands.
 */
const createCutOffCallMiddleware = (): ChatMiddleware => {
  const started = new Set<string>();
  return {
    name: "stella-cut-off-calls",
    onBeforeToolCall: (_context, { toolCallId }) => {
      started.add(toolCallId);
    },
    onAfterToolCall: (_context, { error, toolCallId }) =>
      error instanceof Error &&
      "code" in error &&
      error.code === TRUNCATED_AT_OUTPUT_CEILING_CODE &&
      !started.has(toolCallId)
        ? { type: "replaceResult", result: { error: CUT_OFF_CALL_ERROR } }
        : undefined,
  };
};

/**
 * Refuses a run the engine could send a model call of again: one that
 * still carries `retry` (an object wider than its type), or a middleware
 * with `onModelError`. Every `chat()` call here passes through it.
 */
const refuseEngineResend = (options: ChatOptions): void => {
  if ("retry" in options) {
    panic("A chat run resends nothing itself: drop its `retry` option");
  }
  if (options.middleware?.some((hook) => hook.onModelError !== undefined)) {
    panic("A chat run resends nothing itself: drop the `onModelError` hook");
  }
};

/** The streaming text form. Output shape and tool ordering belong to the owner. */
export type StreamChatChunksOptions = Omit<
  ChatOptions,
  "outputSchema" | "stream" | "toolExecution"
>;

const providerToolMetadata = (metadata: unknown) => {
  if (!isRecord(metadata)) {
    return metadata;
  }
  const { [CHAT_TOOL_EXECUTOR_METADATA_KEY]: _executor, ...provider } =
    metadata;
  return Object.keys(provider).length === 0 ? undefined : provider;
};

type ToolCallExecutorOptions = { id: string; name: string };

type SubagentMessagePart = Extract<
  NonNullable<StreamChatChunksOptions["messages"]>[number],
  { parts: unknown }
>["parts"][number];

/** Every call a sub-agent part's child holds, at every depth, with the
 *  executor the child's run stamped on it. */
const recordChildExecutors = (
  part: Extract<SubagentMessagePart, { type: "subagent" }>,
  executors: Map<string, ChatToolExecutor>,
): void => {
  for (const message of part.subagent.messages) {
    for (const child of message.parts) {
      if (child.type === "subagent") {
        recordChildExecutors(child, executors);
        continue;
      }
      const executor = chatToolExecutor(child);
      if (child.type === "tool-call" && executor !== null) {
        executors.set(child.id, executor);
      }
    }
  }
};

export const streamChatChunks = async function* (
  options: StreamChatChunksOptions,
): AsyncIterable<PublicStreamChunk> {
  refuseEngineResend(options);
  const executors = new Map<string, "server" | "client">();
  // A stored call keeps its owner, a harness's included: a cloud turn that
  // replays one never runs it, and persisting the turn refuses one it would.
  const storedExecutors = new Map<string, ChatToolExecutor>();
  // The SDK owns error results for unknown model-emitted tool names too.
  const executorForCall = ({
    id,
    name,
  }: ToolCallExecutorOptions): ChatToolExecutor =>
    storedExecutors.get(id) ?? executors.get(name) ?? "server";
  // Input-complete server calls can wait behind an approval. Their executor
  // must survive snapshots so the browser does not offer a client resolution.
  const messages = arrayOrEmpty(options.messages).map((message) => {
    if ("parts" in message) {
      return {
        ...message,
        parts: message.parts.map((part) => {
          if (part.type === "subagent") {
            // A sub-agent's child runs its own engine, which strips its calls
            // when it resumes them; their owners are recorded here so a
            // snapshot of this run names them too.
            recordChildExecutors(part, storedExecutors);
            return part;
          }
          if (part.type !== "tool-call") {
            return part;
          }
          const { metadata, ...call } = part;
          const executor = chatToolExecutor(part);
          if (executor !== null) {
            storedExecutors.set(part.id, executor);
          }
          const provider = providerToolMetadata(metadata);
          return {
            ...call,
            ...(provider === undefined ? {} : { metadata: provider }),
          };
        }),
      };
    }
    if (message.toolCalls === undefined) {
      return message;
    }
    return {
      ...message,
      toolCalls: message.toolCalls.map(({ metadata, ...call }) => {
        const executor = chatToolExecutor({ type: "tool-call", metadata });
        if (executor !== null) {
          storedExecutors.set(call.id, executor);
        }
        const provider = providerToolMetadata(metadata);
        return {
          ...call,
          ...(provider === undefined ? {} : { metadata: provider }),
        };
      }),
    };
  });
  const middleware = [
    createCutOffCallMiddleware(),
    ...arrayOrEmpty(options.middleware),
  ];
  middleware.push({
    name: "stella-tool-executors",
    onConfig: (_context, config) => {
      // The final SDK configuration includes MCP and discovered lazy tools.
      for (const tool of config.tools) {
        executors.set(tool.name, tool.execute ? "server" : "client");
      }
    },
  });
  // Last, so they read the provider copy every middleware before them settled.
  middleware.push(blankAnswerTextMiddleware, stepLedgerProviderMiddleware);
  for await (const chunk of chat({
    ...options,
    ...ENGINE_OPTIONS,
    messages,
    toolExecution: "sequential",
    middleware,
  })) {
    if (chunk.type === "TOOL_CALL_START") {
      // A sub-agent child's call was stamped by the child's own run, from the
      // child's tool list; this run's tools do not name it.
      if (
        chunk.subagentRunId !== undefined &&
        chatToolExecutor({ type: "tool-call", metadata: chunk.metadata }) !==
          null
      ) {
        yield chunk;
        continue;
      }
      const executor = executorForCall({
        id: chunk.toolCallId,
        name: chunk.toolCallName,
      });
      yield {
        ...chunk,
        metadata: {
          ...chunk.metadata,
          [CHAT_TOOL_EXECUTOR_METADATA_KEY]: executor,
        },
      };
      continue;
    }
    if (chunk.type === EventType.MESSAGES_SNAPSHOT) {
      yield {
        ...chunk,
        messages: chunk.messages.map((message) => {
          if (message.role !== "assistant" || message.toolCalls === undefined) {
            return message;
          }
          // A sub-agent child's row (`subagentRunId`): its calls belong to the
          // child's tools, not this run's, and keep what the child stamped.
          const childRun: unknown = Reflect.get(message, "subagentRunId");
          if (typeof childRun === "string") {
            return message;
          }
          const tanstack = isRecord(message.metadata?.["tanstack"])
            ? message.metadata["tanstack"]
            : {};
          const previousMetadata = isRecord(tanstack["toolCallMetadata"])
            ? tanstack["toolCallMetadata"]
            : {};
          return {
            ...message,
            metadata: {
              ...message.metadata,
              tanstack: {
                ...tanstack,
                toolCallMetadata: Object.fromEntries(
                  message.toolCalls.map((call) => {
                    const executor = executorForCall({
                      id: call.id,
                      name: call.function.name,
                    });
                    const previous = previousMetadata[call.id];
                    const metadata = isRecord(previous)
                      ? previous
                      : call.metadata;
                    return [
                      call.id,
                      {
                        ...metadata,
                        [CHAT_TOOL_EXECUTOR_METADATA_KEY]: executor,
                      },
                    ];
                  }),
                ),
              },
            },
          };
        }),
      };
      continue;
    }
    yield chunk;
  }
};

export type ChatObjectOptions = StreamChatChunksOptions & {
  outputSchema: SchemaInput;
};

/**
 * The awaited structured-output form. The engine validates against the schema
 * it was handed; callers parse the result with their own schema, so it stays
 * `unknown` here.
 */
export const generateChatObject = async (
  options: ChatObjectOptions,
): Promise<unknown> => {
  refuseEngineResend(options);
  return await chat({ ...options, ...ENGINE_OPTIONS });
};

type StructuredOutputStreamChunk =
  StructuredOutputStream extends AsyncIterable<infer TChunk> ? TChunk : never;

export type PublicStructuredOutputChunk =
  PublicChunk<StructuredOutputStreamChunk>;

/**
 * The streaming structured-output form: JSON deltas on
 * `TEXT_MESSAGE_CONTENT`, then a terminal `structured-output.complete`.
 */
export const streamChatObject = (
  options: ChatObjectOptions,
): AsyncIterable<PublicStructuredOutputChunk> => {
  refuseEngineResend(options);
  return chat({ ...options, ...ENGINE_OPTIONS, stream: true });
};
