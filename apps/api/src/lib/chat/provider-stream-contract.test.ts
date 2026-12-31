import { chat, EventType, maxIterations, toolDefinition } from "@tanstack/ai";
import type { AnyTextAdapter, ModelMessage, StreamChunk } from "@tanstack/ai";
import { createAnthropicChat } from "@tanstack/ai-anthropic";
import { createOpenaiChat } from "@tanstack/ai-openai";
import { resolveDebugOption } from "@tanstack/ai/adapter-internals";
import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import * as v from "valibot";

import { BYOK_MODEL_OPTIONS } from "@stll/ai-catalog";
import { rejectionOf } from "@stll/property-testing/rejection";

import { toTanStackToolSchema } from "@/api/handlers/chat/tools/tanstack-tool-schema";
import {
  INCOMPLETE_STREAM_CODE,
  readOutputCeilingStopAsLength,
  withProviderStreamContract,
  withRunToolCallIds,
} from "@/api/lib/chat/provider-stream-contract";
import { reasoningProvenanceForSignature } from "@/api/lib/chat/reasoning-provenance";
import { ToolCallIdLedger } from "@/api/lib/chat/unique-tool-call-ids";
import {
  resetMetricLineSinkForTesting,
  setMetricLineSinkForTesting,
} from "@/api/lib/observability/request-metrics";
import { createStellaAnthropicChat } from "@/api/lib/tanstack-ai-models";
import { isRecord } from "@/api/lib/type-guards";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

// The product catalogue can precede the SDK's static model union, and supplies
// the model data the adapter's tables lack: use the production factory.
const catalogAnthropicChat = createStellaAnthropicChat;

const started: StreamChunk = {
  type: EventType.RUN_STARTED,
  runId: "run",
  threadId: "thread",
  timestamp: 1,
};
const delta: StreamChunk = {
  type: EventType.TEXT_MESSAGE_CONTENT,
  messageId: "message",
  delta: "The cass",
  timestamp: 1,
};
const failed: StreamChunk = {
  type: EventType.RUN_ERROR,
  message: "rate limited",
  timestamp: 1,
};
const finished: StreamChunk = {
  type: EventType.RUN_FINISHED,
  runId: "run",
  threadId: "thread",
  finishReason: "stop",
  timestamp: 1,
};

/** An adapter whose stream yields `chunks`, then throws when told to. */
const adapterOf = (
  chunks: readonly StreamChunk[],
  thenThrow = false,
): AnyTextAdapter =>
  asTestRaw<AnyTextAdapter>({
    kind: "text",
    model: "model",
    name: "fixture",
    label: () => "fixture",
    async *chatStream() {
      await Promise.resolve();
      yield* chunks;
      if (thenThrow) {
        panic("the provider connection dropped");
      }
    },
  });

const run = async (adapter: AnyTextAdapter, signal?: AbortSignal) => {
  const chunks: StreamChunk[] = [];
  for await (const chunk of withProviderStreamContract(adapter).chatStream({
    threadId: "provider-stream-contract-thread",
    logger: resolveDebugOption(false),
    messages: [],
    model: "model",
    ...(signal === undefined ? {} : { request: { signal } }),
  })) {
    chunks.push(chunk);
  }
  return chunks.map((chunk) =>
    chunk.type === EventType.RUN_ERROR
      ? `${chunk.type}:${chunk.code ?? ""}`
      : chunk.type,
  );
};

describe("the provider stream contract", () => {
  const failedInRun: StreamChunk = { ...failed, runId: "run" };
  const namedRuns: {
    asked: string | undefined;
    end: StreamChunk;
    named: (string | undefined)[];
  }[] = [
    { asked: "turn-run", end: finished, named: ["turn-run", "turn-run"] },
    { asked: undefined, end: finished, named: ["run", "run"] },
    { asked: "turn-run", end: failedInRun, named: ["turn-run", "turn-run"] },
    { asked: undefined, end: failedInRun, named: ["run", "run"] },
    // A failure that names no run still names none.
    { asked: "turn-run", end: failed, named: ["turn-run", undefined] },
  ];
  test.each(namedRuns)(
    "a run asked for as $asked that ends with $end.type is named $named",
    async ({ asked, end, named }) => {
      const runIds: (string | undefined)[] = [];
      for await (const chunk of withProviderStreamContract(
        adapterOf([started, delta, end]),
      ).chatStream({
        threadId: "provider-stream-contract-thread",
        logger: resolveDebugOption(false),
        messages: [],
        model: "model",
        ...(asked === undefined ? {} : { runId: asked }),
      })) {
        if (
          chunk.type === EventType.RUN_STARTED ||
          chunk.type === EventType.RUN_FINISHED ||
          chunk.type === EventType.RUN_ERROR
        ) {
          runIds.push(chunk.runId);
        }
      }
      expect(runIds).toEqual(named);
    },
  );

  test("preserves activity snapshots and deltas while holding an output ceiling finish", async () => {
    const activities = [
      {
        type: "ACTIVITY_SNAPSHOT",
        messageId: "progress",
        activityType: "review",
        content: { progress: 1 },
      },
      {
        type: "ACTIVITY_DELTA",
        messageId: "progress",
        activityType: "review",
        patch: [{ op: "replace", path: "/progress", value: 2 }],
      },
    ] satisfies StreamChunk[];
    const source = async function* () {
      yield started;
      yield { ...failed, code: "max_tokens" };
      yield* activities;
    };
    const received: StreamChunk[] = [];
    for await (const chunk of readOutputCeilingStopAsLength(source())) {
      received.push(chunk);
    }
    expect(received).toEqual([
      started,
      ...activities,
      {
        type: EventType.RUN_FINISHED,
        finishReason: "length",
        runId: "run",
        threadId: "thread",
        timestamp: 1,
      },
    ]);
  });

  test("SDK iterations count reasoning drops once per turn and a later turn counts again", async () => {
    const lines: string[] = [];
    setMetricLineSinkForTesting((line) => {
      lines.push(line);
    });
    const base = withProviderStreamContract(adapterOf([finished]), "openai");
    const messages = [
      {
        role: "assistant",
        content: "Historical answer",
        thinking: [{ content: "Legacy first" }, { content: "Legacy second" }],
      },
    ] satisfies ModelMessage[];
    const request = {
      threadId: "provider-stream-contract-thread",
      logger: resolveDebugOption(false),
      messages,
      model: "gpt-6-sol",
    };
    try {
      const turn = withRunToolCallIds(base, new ToolCallIdLedger([]));
      for (let iteration = 0; iteration < 4; iteration += 1) {
        for await (const chunk of turn.chatStream(structuredClone(request))) {
          expect(chunk.type).toBe(EventType.RUN_FINISHED);
        }
      }
      expect(lines).toHaveLength(1);
      expect(JSON.parse(lines.at(0) ?? "{}")).toMatchObject({
        fromProvider: "unknown",
        toProvider: "openai",
        reason: "missing-provenance",
        "chat.reasoning_replay_dropped": 2,
      });
      const laterTurn = withRunToolCallIds(base, new ToolCallIdLedger([]));
      for await (const chunk of laterTurn.chatStream(request)) {
        expect(chunk.type).toBe(EventType.RUN_FINISHED);
      }
      expect(lines).toHaveLength(2);
    } finally {
      resetMetricLineSinkForTesting();
    }
  });

  test("a stream that stops before its terminal event ends in a run error", async () => {
    expect(await run(adapterOf([started, delta]))).toEqual([
      "RUN_STARTED",
      "TEXT_MESSAGE_CONTENT",
      `RUN_ERROR:${INCOMPLETE_STREAM_CODE}`,
    ]);
  });

  test("a throw before the terminal event becomes the run error", async () => {
    expect(await run(adapterOf([started, delta], true))).toEqual([
      "RUN_STARTED",
      "TEXT_MESSAGE_CONTENT",
      "RUN_ERROR:",
    ]);
  });

  test("nothing follows the terminal event, thrown or yielded", async () => {
    expect(await run(adapterOf([started, failed, finished], true))).toEqual([
      "RUN_STARTED",
      "RUN_ERROR:",
    ]);
  });

  test("a cancelled run ends where the cancel left it", async () => {
    const controller = new AbortController();
    controller.abort();
    expect(await run(adapterOf([started, delta]), controller.signal)).toEqual([
      "RUN_STARTED",
      "TEXT_MESSAGE_CONTENT",
    ]);
  });

  test("a reader that stops early closes the adapter's stream", async () => {
    let closed = false;
    const adapter = asTestRaw<AnyTextAdapter>({
      kind: "text",
      model: "model",
      name: "fixture",
      async *chatStream() {
        try {
          await Promise.resolve();
          yield started;
          yield delta;
          yield finished;
        } finally {
          closed = true;
        }
      },
    });
    for await (const chunk of withProviderStreamContract(adapter).chatStream({
      threadId: "provider-stream-contract-thread",
      logger: resolveDebugOption(false),
      messages: [],
      model: "model",
    })) {
      if (chunk.type === EventType.RUN_STARTED) {
        break;
      }
    }
    expect(closed).toBe(true);
  });

  test("a run's call id ledger reaches the stream, never the request", async () => {
    const seen: unknown[] = [];
    const adapter = asTestRaw<AnyTextAdapter>({
      kind: "text",
      model: "model",
      name: "fixture",
      async *chatStream(options: unknown) {
        seen.push(options);
        await Promise.resolve();
        yield started;
        yield {
          type: EventType.TOOL_CALL_START,
          toolCallId: "call_0",
          toolCallName: "search",
          toolName: "search",
          timestamp: 1,
        };
        yield finished;
      },
    });
    const request = {
      threadId: "provider-stream-contract-thread",
      logger: resolveDebugOption(false),
      messages: [],
      model: "model",
    };
    const ids: string[] = [];
    for await (const chunk of withRunToolCallIds(
      withProviderStreamContract(adapter),
      new ToolCallIdLedger(["call_0"]),
    ).chatStream(request)) {
      if (chunk.type === EventType.TOOL_CALL_START) {
        ids.push(chunk.toolCallId);
      }
    }
    expect(ids).toEqual(["call_0_2"]);
    expect(seen).toHaveLength(1);
    expect(seen.at(0)).toBe(request);
  });

  test("an adapter is held to the contract once", () => {
    const contracted = withProviderStreamContract(adapterOf([]));
    expect(() => withProviderStreamContract(contracted)).toThrow(
      "already held to the provider stream contract",
    );
    expect(() =>
      withProviderStreamContract(
        withRunToolCallIds(contracted, new ToolCallIdLedger([])),
      ),
    ).toThrow("already held to the provider stream contract");
  });

  test("a run's ledger binds only to a contracted adapter", () => {
    expect(() =>
      withRunToolCallIds(adapterOf([]), new ToolCallIdLedger([])),
    ).toThrow("must be held to the provider stream contract");
  });

  test("every other member is the adapter's own", () => {
    const adapter = adapterOf([]);
    const contracted = withProviderStreamContract(adapter);
    expect(contracted.name).toBe("fixture");
    expect(contracted.model).toBe("model");
  });
});

// --- Reasoning across providers ----------------------------------------------

type ProviderFetch = typeof globalThis.fetch;

/** A `fetch` that answers every request with `answer` and records its body. */
const recordingFetch = (answer: () => Response) => {
  const bodies: unknown[] = [];
  const fetch: ProviderFetch = Object.assign(
    async (
      input: Parameters<ProviderFetch>[0],
      init?: RequestInit,
    ): Promise<Response> => {
      const request =
        input instanceof Request ? input : new Request(input.toString(), init);
      bodies.push(await request.clone().json());
      return answer();
    },
    { preconnect: globalThis.fetch.preconnect },
  );
  return { bodies, fetch };
};

const eventStream = (
  events: readonly ({ type: string } & Record<string, unknown>)[],
) =>
  new Response(
    events
      .map(
        (event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`,
      )
      .join(""),
    { headers: { "content-type": "text/event-stream" } },
  );

const refused = () =>
  new Response(
    JSON.stringify({
      error: { message: "stop", type: "invalid_request_error" },
      type: "error",
    }),
    { status: 400, headers: { "content-type": "application/json" } },
  );

const REASONING = "The user asked for the draft.";

/** Anthropic's streamed answer with a signed thinking block. */
const anthropicReasoningAnswer = () =>
  eventStream([
    {
      type: "message_start",
      message: {
        id: "msg_1",
        type: "message",
        role: "assistant",
        model: "claude-sonnet-4-6",
        content: [],
        stop_reason: null,
        usage: { input_tokens: 1, output_tokens: 0 },
      },
    },
    {
      type: "content_block_start",
      index: 0,
      content_block: { type: "thinking", thinking: "", signature: "" },
    },
    {
      type: "content_block_delta",
      index: 0,
      delta: { type: "thinking_delta", thinking: REASONING },
    },
    {
      type: "content_block_delta",
      index: 0,
      delta: { type: "signature_delta", signature: "EqQBCkgIBxABGAIqQJ4xY0b8" },
    },
    { type: "content_block_stop", index: 0 },
    {
      type: "content_block_start",
      index: 1,
      content_block: { type: "text", text: "" },
    },
    {
      type: "content_block_delta",
      index: 1,
      delta: { type: "text_delta", text: "Done." },
    },
    { type: "content_block_stop", index: 1 },
    {
      type: "message_delta",
      delta: { stop_reason: "end_turn" },
      usage: { output_tokens: 2 },
    },
    { type: "message_stop" },
  ]);

/** OpenAI's streamed Responses answer with a reasoning item. */
const openAiReasoningAnswer = () => {
  const response = {
    id: "resp_1",
    object: "response",
    model: "gpt-5.2",
    status: "completed",
    output: [
      {
        type: "reasoning",
        id: "rs_1",
        encrypted_content: "gAAAAABencrypted",
        summary: [{ type: "summary_text", text: REASONING }],
      },
      {
        type: "message",
        id: "msg_1",
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text: "Done.", annotations: [] }],
      },
    ],
    usage: { input_tokens: 1, output_tokens: 2, total_tokens: 3 },
  };
  return eventStream([
    {
      type: "response.created",
      response: { ...response, status: "in_progress", output: [] },
    },
    { type: "response.completed", response },
  ]);
};

const REASONING_PROVIDERS = ["anthropic", "openai"] as const;
type ReasoningProvider = (typeof REASONING_PROVIDERS)[number];

const reasoningAnswers = {
  anthropic: anthropicReasoningAnswer,
  openai: openAiReasoningAnswer,
} satisfies Record<ReasoningProvider, () => Response>;

/** What a provider's request shows of reasoning replayed to it. */
const replayedReasoning = {
  anthropic: '"type":"thinking"',
  openai: '"type":"reasoning"',
} satisfies Record<ReasoningProvider, string>;

type AnthropicTestModel = Parameters<typeof createAnthropicChat>[0];

const reasoningAdapter = (
  provider: ReasoningProvider,
  fetch: ProviderFetch,
  anthropicModel: AnthropicTestModel = "claude-sonnet-4-6",
): AnyTextAdapter =>
  withProviderStreamContract(
    provider === "anthropic"
      ? createAnthropicChat(anthropicModel, "test-anthropic-key", {
          fetch,
        })
      : createOpenaiChat("gpt-5.2", "test-openai-key", { fetch }),
    provider,
  );

/** The signed reasoning `provider`'s adapter reads from its answer. */
const reasoningSignedBy = async (
  provider: ReasoningProvider,
  anthropicModel?: AnthropicTestModel,
) => {
  const { fetch } = recordingFetch(reasoningAnswers[provider]);
  const adapter = reasoningAdapter(provider, fetch, anthropicModel);
  const signatures: string[] = [];
  for await (const chunk of adapter.chatStream({
    threadId: "provider-stream-contract-thread",
    logger: resolveDebugOption(false),
    messages: [{ role: "user", content: "Delete the draft." }],
    model: adapter.model,
  })) {
    if (
      chunk.type === EventType.REASONING_ENCRYPTED_VALUE &&
      chunk.subtype === "message" &&
      chunk.encryptedValue !== ""
    ) {
      signatures.push(chunk.encryptedValue);
    }
  }
  expect(signatures).toHaveLength(1);
  const signature = signatures.join("");
  return {
    content: REASONING,
    signature,
    provenance: reasoningProvenanceForSignature({
      provider,
      modelId: adapter.model,
      signature,
    }),
  };
};

/** The body `provider`'s adapter sends for a thread holding `thinking`. */
const requestWithReasoning = async (
  provider: ReasoningProvider,
  thinking: { content: string; signature: string },
) => {
  const { bodies, fetch } = recordingFetch(refused);
  const adapter = reasoningAdapter(provider, fetch);
  for await (const _chunk of adapter.chatStream({
    threadId: "provider-stream-contract-thread",
    logger: resolveDebugOption(false),
    messages: [
      { role: "user", content: "Delete the draft." },
      { role: "assistant", content: "Done.", thinking: [thinking] },
      { role: "user", content: "Thanks." },
    ],
    model: adapter.model,
  })) {
    // The refusal ends the stream once the request is written.
  }
  expect(bodies).toHaveLength(1);
  return JSON.stringify(bodies.at(0));
};

describe("signed reasoning in a thread's history", () => {
  for (const origin of REASONING_PROVIDERS) {
    for (const target of REASONING_PROVIDERS) {
      const kept = origin === target && target !== "anthropic";
      test(`${origin} reasoning is ${kept ? "sent back to" : "left out of"} the ${target} request`, async () => {
        const body = await requestWithReasoning(
          target,
          await reasoningSignedBy(origin),
        );
        if (kept) {
          expect(body).toContain(replayedReasoning[target]);
        } else {
          expect(body).not.toContain(replayedReasoning[target]);
          expect(body).not.toContain(REASONING);
        }
      });
    }
  }
});

for (const boundary of ["base contract", "run tool-call ledger"] as const) {
  test(`the SDK tool loop replays current Anthropic thinking unchanged with one result through the ${boundary}`, async () => {
    const sink: ModelMessage[][] = [];
    const model = "claude-sonnet-4-6";
    const signature = "current-turn-signature";
    const raw: AnyTextAdapter = {
      ...adapterOf([]),
      model,
      async *chatStream({ messages, runId, threadId }) {
        sink.push(structuredClone(messages));
        yield {
          ...started,
          runId: runId ?? "run",
          threadId,
          model,
        };
        if (sink.length === 1) {
          yield {
            type: EventType.REASONING_START,
            messageId: "thinking-1",
            model,
            timestamp: 1,
          };
          yield {
            type: EventType.REASONING_MESSAGE_START,
            messageId: "thinking-1",
            role: "reasoning",
            model,
            timestamp: 1,
          };
          yield {
            type: EventType.REASONING_MESSAGE_CONTENT,
            messageId: "thinking-1",
            delta: "Original thinking",
            model,
            timestamp: 1,
          };
          yield {
            type: EventType.REASONING_ENCRYPTED_VALUE,
            subtype: "message",
            entityId: "thinking-1",
            encryptedValue: signature,
            model,
            timestamp: 1,
          };
          yield {
            type: EventType.REASONING_MESSAGE_END,
            messageId: "thinking-1",
            model,
            timestamp: 1,
          };
          yield {
            type: EventType.REASONING_END,
            messageId: "thinking-1",
            model,
            timestamp: 1,
          };
          yield {
            type: EventType.TOOL_CALL_START,
            toolCallId: "call-1",
            toolCallName: "search",
            model,
            timestamp: 1,
          };
          yield {
            type: EventType.TOOL_CALL_ARGS,
            toolCallId: "call-1",
            delta: "{}",
            model,
            timestamp: 1,
          };
          yield {
            type: "TOOL_CALL_END",
            toolCallId: "call-1",
            input: {},
            model,
            timestamp: 1,
          };
          yield { ...finished, model, finishReason: "tool_calls" };
          return;
        }
        yield { ...delta, delta: "Answer", model };
        yield { ...finished, model };
      },
    };
    const baseContract = withProviderStreamContract(raw, "anthropic");
    const adapter =
      boundary === "base contract"
        ? baseContract
        : withRunToolCallIds(baseContract, new ToolCallIdLedger([]));
    const search = toolDefinition({
      name: "search",
      description: "Search",
      inputSchema: toTanStackToolSchema(v.object({})),
    }).server(async () => ({ found: true }));
    for await (const _chunk of chat({
      threadId: "test-thread",
      adapter,
      messages: [{ role: "user", content: "Search" }],
      tools: [search],
      agentLoopStrategy: maxIterations(3),
    })) {
      // Drain the SDK's real conversion and tool-execution loop.
    }
    expect(sink).toHaveLength(2);
    const continuation = sink.at(1) ?? [];
    expect(
      continuation.flatMap((message) => message.thinking ?? []),
    ).toEqual<unknown>([
      {
        content: "Original thinking",
        signature,
        provenance: {
          provider: "anthropic",
          model,
          format: "anthropic-thinking-signature",
        },
      },
    ]);
    const calls = continuation.flatMap((message) => message.toolCalls ?? []);
    expect(calls.map(({ id }) => id)).toEqual(["call-1"]);
    expect(
      continuation
        .filter((message) => message.role === "tool")
        .map(({ toolCallId }) => toolCallId),
    ).toEqual(["call-1"]);
  });
}

describe("a resumed tool-use turn whose reasoning cannot be replayed", () => {
  const openCall = {
    id: "call-1",
    type: "function",
    function: { name: "delete", arguments: "{}" },
  } as const;

  /** A tool-use turn holding `thinking`, its call answered. */
  const openTurn = (thinking: ModelMessage["thinking"]): ModelMessage[] => [
    { role: "user", content: "Delete the draft." },
    {
      role: "assistant",
      content: null,
      toolCalls: [openCall],
      ...(thinking === undefined ? {} : { thinking }),
    },
    {
      role: "tool",
      toolCallId: openCall.id,
      content: JSON.stringify({ status: "completed" }),
    },
  ];
  /** Reasoning stored before reasoning carried provenance. */
  const legacyReasoning = [
    { content: REASONING, signature: "stored-signature" },
  ];
  const anthropicThinking = { thinking: { type: "adaptive" } };
  const outputSchema = { type: "object", properties: {}, required: [] };

  const onlyBody = (bodies: readonly unknown[]) => {
    expect(bodies).toHaveLength(1);
    const body: unknown = bodies.at(0);
    return isRecord(body) ? body : panic("The request body is not an object");
  };

  /** The body `provider` sends to continue a tool-use turn holding `thinking`. */
  const continuationBody = async (
    provider: ReasoningProvider,
    thinking: ModelMessage["thinking"],
    modelOptions: Record<string, unknown>,
  ) => {
    const { bodies, fetch } = recordingFetch(refused);
    const adapter = reasoningAdapter(provider, fetch);
    for await (const _chunk of adapter.chatStream({
      threadId: "provider-stream-contract-thread",
      logger: resolveDebugOption(false),
      messages: openTurn(thinking),
      model: adapter.model,
      modelOptions,
    })) {
      // The refusal ends the stream once the request is written.
    }
    return onlyBody(bodies);
  };

  /** Each Anthropic content block as role, type and the call it names. */
  const anthropicBlocks = (body: Record<string, unknown>) => {
    const messages = body["messages"];
    return (Array.isArray(messages) ? messages : []).flatMap(
      (message: unknown) => {
        if (!isRecord(message) || !Array.isArray(message["content"])) {
          return [];
        }
        const role = message["role"];
        return message["content"].flatMap((block: unknown) =>
          isRecord(block)
            ? [
                {
                  role,
                  type: block["type"],
                  call: block["id"] ?? block["tool_use_id"],
                },
              ]
            : [],
        );
      },
    );
  };

  const expectAnthropicContinuationWithoutThinking = (
    body: Record<string, unknown>,
  ) => {
    expect(body["thinking"]).toEqual({ type: "disabled" });
    const blocks = anthropicBlocks(body);
    expect(blocks.filter(({ type }) => type === "thinking")).toEqual([]);
    const use = blocks.findIndex(({ type }) => type === "tool_use");
    const result = blocks.findIndex(({ type }) => type === "tool_result");
    expect(blocks.at(use)).toEqual({
      role: "assistant",
      type: "tool_use",
      call: openCall.id,
    });
    expect(blocks.at(result)).toEqual({
      role: "user",
      type: "tool_result",
      call: openCall.id,
    });
    expect(result).toBeGreaterThan(use);
  };

  test("Anthropic continues it with thinking disabled for that request and the call still answered", async () => {
    // Stored before reasoning carried provenance: it cannot be replayed.
    const body = await continuationBody(
      "anthropic",
      legacyReasoning,
      anthropicThinking,
    );
    expectAnthropicContinuationWithoutThinking(body);
  });

  test("Anthropic structured output continues it with thinking disabled and the call still answered", async () => {
    const { bodies, fetch } = recordingFetch(refused);
    const adapter = reasoningAdapter("anthropic", fetch);
    const refusal: unknown = await rejectionOf(
      adapter.structuredOutput({
        chatOptions: {
          threadId: "provider-stream-contract-thread",
          logger: resolveDebugOption(false),
          messages: openTurn(legacyReasoning),
          model: adapter.model,
          modelOptions: anthropicThinking,
        },
        outputSchema,
      }),
    );
    // The recorded answer refuses; only the request matters here.
    expect(refusal).toMatchObject({
      message: expect.stringContaining(
        "Structured output generation failed: 400",
      ),
    });
    expectAnthropicContinuationWithoutThinking(onlyBody(bodies));
  });

  test("a structured output stream continues it with thinking disabled and the call still answered", async () => {
    const requests: unknown[] = [];
    const adapter = withProviderStreamContract(
      asTestRaw<AnyTextAdapter>({
        ...adapterOf([]),
        model: "claude-sonnet-4-6",
        structuredOutput: async () => panic("Only the stream is requested"),
        async *structuredOutputStream(options: { chatOptions: unknown }) {
          requests.push(options.chatOptions);
          await Promise.resolve();
          yield* [];
        },
      }),
      "anthropic",
    );
    const stream =
      adapter.structuredOutputStream ??
      panic("The contract hides the structured output stream");
    for await (const _chunk of stream({
      chatOptions: {
        threadId: "provider-stream-contract-thread",
        logger: resolveDebugOption(false),
        messages: openTurn(legacyReasoning),
        model: adapter.model,
        modelOptions: anthropicThinking,
      },
      outputSchema,
    })) {
      // The fixture answers nothing; only the request matters here.
    }
    expect(requests).toHaveLength(1);
    expect(requests.at(0)).toMatchObject({
      modelOptions: { thinking: { type: "disabled" } },
      messages: [
        { role: "user" },
        { role: "assistant", toolCalls: [{ id: openCall.id }] },
        { role: "tool", toolCallId: openCall.id },
      ],
    });
    const request = requests.at(0);
    const assistant =
      isRecord(request) && Array.isArray(request["messages"])
        ? request["messages"].at(1)
        : undefined;
    expect(isRecord(assistant) && "thinking" in assistant).toBe(false);
  });

  test("OpenAI continues it with its reasoning options unchanged", async () => {
    const body = await continuationBody(
      "openai",
      [{ content: REASONING, signature: "stored-signature" }],
      { reasoning: { effort: "medium" } },
    );
    expect(body["reasoning"]).toMatchObject({ effort: "medium" });
    expect(body["thinking"]).toBeUndefined();
  });

  test("a follow-up after a document edit keeps the tool exchange without its prior thinking", async () => {
    const thinking = await reasoningSignedBy("anthropic", "claude-sonnet-5-5");
    const { bodies, fetch } = recordingFetch(refused);
    const adapter = reasoningAdapter("anthropic", fetch, "claude-sonnet-5-5");
    for await (const _chunk of adapter.chatStream({
      threadId: "provider-stream-contract-thread",
      logger: resolveDebugOption(false),
      tools: [
        {
          name: "edit_document",
          description: "Edit document version 2",
          inputSchema: { type: "object", properties: {} },
        },
      ],
      systemPrompts: ["Editable document version 2"],
      messages: [
        { role: "user", content: "Delete the draft." },
        {
          role: "assistant",
          content: null,
          toolCalls: [openCall],
          thinking: [thinking],
        },
        { role: "tool", toolCallId: openCall.id, content: "Version 2 saved" },
        { role: "assistant", content: "Done." },
        { role: "user", content: "What changed?" },
      ],
      model: adapter.model,
      modelOptions: anthropicThinking,
    })) {
      // The recording transport stops after the real adapter serializes the request.
    }
    const body = onlyBody(bodies);
    const wire = JSON.stringify(body);
    expect(wire).toContain("Editable document version 2");
    expect(wire).toContain("Edit document version 2");
    expect(wire).toContain("Version 2 saved");
    expect(wire).toContain("What changed?");
    expect(wire).not.toContain(thinking.signature);
    expect(wire).not.toContain(REASONING);
    expect(body["thinking"]).toEqual({ type: "adaptive" });
  });

  test("Anthropic keeps thinking when the turn's own reasoning is replayed", async () => {
    const thinking = await reasoningSignedBy("anthropic");
    const body = await continuationBody("anthropic", [thinking], {
      thinking: { type: "adaptive" },
    });
    expect(body["thinking"]).toEqual({ type: "adaptive" });
    expect(
      anthropicBlocks(body).filter(({ type }) => type === "thinking"),
    ).toHaveLength(1);
  });
});

describe("Anthropic native reasoning across adapter upgrades", () => {
  const schema = {
    type: "object",
    properties: { answer: { type: "string" } },
    required: ["answer"],
    additionalProperties: false,
  };
  const success = () =>
    Response.json({
      id: "msg_structured",
      type: "message",
      role: "assistant",
      model: "claude-sonnet-4-6",
      content: [{ type: "text", text: '{"answer":"yes"}' }],
      stop_reason: "end_turn",
      stop_sequence: null,
      usage: { input_tokens: 20, output_tokens: 8 },
    });
  const policies = [
    { name: "provider default", options: {} },
    { name: "adaptive default", options: { thinking: { type: "adaptive" } } },
    { name: "disabled", options: { thinking: { type: "disabled" } } },
    {
      name: "explicit budget",
      options: { thinking: { type: "enabled", budget_tokens: 10_000 } },
    },
    {
      name: "explicit effort",
      options: {
        thinking: { type: "adaptive" },
        output_config: { effort: "high" },
      },
    },
  ] as const;
  for (const policy of policies) {
    for (const mode of ["stream", "structured"] as const) {
      test(`${mode} preserves ${policy.name} without inventing effort or display`, async () => {
        const { bodies, fetch } = recordingFetch(
          mode === "structured" ? success : refused,
        );
        const adapter: AnyTextAdapter = createAnthropicChat(
          "claude-sonnet-4-6",
          "test-key",
          { fetch },
        );
        const chatOptions = {
          threadId: "provider-stream-contract-thread",
          logger: resolveDebugOption(false),
          model: adapter.model,
          messages: [{ role: "user", content: "Answer" }],
          modelOptions: policy.options,
        } satisfies Parameters<AnyTextAdapter["chatStream"]>[0];
        if (mode === "stream") {
          for await (const _chunk of adapter.chatStream(chatOptions)) {
            // Record the actual SDK request; the fixture refuses it.
          }
        } else {
          const result = await adapter.structuredOutput({
            chatOptions,
            outputSchema: schema,
          });
          expect(result.data).toEqual({ answer: "yes" });
          expect(result.usage).toMatchObject({
            promptTokens: 20,
            completionTokens: 8,
            totalTokens: 28,
          });
        }
        expect(bodies).toHaveLength(1);
        const body = bodies[0];
        if (!isRecord(body)) {
          panic("The request must be an object");
        }
        expect(body["thinking"]).toEqual(
          "thinking" in policy.options ? policy.options.thinking : undefined,
        );
        const nativeSchema =
          mode === "structured" &&
          "thinking" in policy.options &&
          policy.options.thinking.type !== "disabled";
        const effort =
          "output_config" in policy.options
            ? policy.options.output_config
            : undefined;
        expect(body["output_config"]).toEqual(
          nativeSchema
            ? { ...effort, format: { type: "json_schema", schema } }
            : effort,
        );
        if (nativeSchema) {
          expect(body["tool_choice"]).toBeUndefined();
          expect(body["tools"]).toBeUndefined();
        }
      });
    }
  }

  for (const mode of ["stream", "structured"] as const) {
    test(`${mode} rejects competing reasoning representations before dispatch`, async () => {
      const { bodies, fetch } = recordingFetch(refused);
      const adapter: AnyTextAdapter = createAnthropicChat(
        "claude-sonnet-4-6",
        "test-key",
        { fetch },
      );
      const chatOptions = {
        threadId: "provider-stream-contract-thread",
        logger: resolveDebugOption(false),
        model: adapter.model,
        messages: [{ role: "user", content: "Answer" }],
        reasoning: { level: "high", summary: false },
        modelOptions: { thinking: { type: "adaptive" } },
      } satisfies Parameters<AnyTextAdapter["chatStream"]>[0];
      if (mode === "stream") {
        const chunks = [];
        for await (const chunk of adapter.chatStream(chatOptions)) {
          chunks.push(chunk);
        }
        expect(chunks).toContainEqual(
          expect.objectContaining({
            type: EventType.RUN_ERROR,
            message:
              "Specify either reasoning or native Anthropic thinking/effort options, not both.",
          }),
        );
      } else {
        expect(
          await rejectionOf(
            adapter.structuredOutput({
              chatOptions,
              outputSchema: { type: "object" },
            }),
          ),
        ).toMatchObject({
          message:
            "Specify either reasoning or native Anthropic thinking/effort options, not both.",
        });
      }
      expect(bodies).toHaveLength(0);
    });
  }
  test("every offered Anthropic model supports the schema path required by thinking", () => {
    for (const model of BYOK_MODEL_OPTIONS.anthropic) {
      const adapter: AnyTextAdapter = catalogAnthropicChat(model, "test-key");
      expect(adapter.supportsCombinedToolsAndSchema?.(), model).toBe(true);
    }
  });

  test("streaming merges the generated schema with native effort", async () => {
    const { bodies, fetch } = recordingFetch(refused);
    const adapter: AnyTextAdapter = createAnthropicChat(
      "claude-sonnet-4-6",
      "test-key",
      { fetch },
    );
    for await (const _chunk of adapter.chatStream({
      threadId: "provider-stream-contract-thread",
      logger: resolveDebugOption(false),
      model: adapter.model,
      messages: [{ role: "user", content: "Answer" }],
      modelOptions: {
        thinking: { type: "adaptive" },
        output_config: { effort: "high" },
      },
      outputSchema: schema,
    })) {
      // Drain the real adapter stream; this canary observes its emitted request.
    }
    expect(bodies).toHaveLength(1);
    const body = bodies[0];
    if (!isRecord(body)) {
      panic("The request must be an object");
    }
    expect(body["output_config"]).toEqual({
      effort: "high",
      format: { type: "json_schema", schema },
    });
  });

  for (const model of [
    "claude-fable-5-2",
    "claude-haiku-4-5-20251001",
  ] as const) {
    test(`${model} preserves thinking through a successful native schema response`, async () => {
      const { bodies, fetch } = recordingFetch(success);
      const adapter: AnyTextAdapter = catalogAnthropicChat(model, "test-key", {
        fetch,
      });
      const thinking =
        model === "claude-fable-5-2"
          ? { type: "adaptive" }
          : { type: "enabled", budget_tokens: 10_000 };
      const result = await adapter.structuredOutput({
        chatOptions: {
          threadId: "provider-stream-contract-thread",
          logger: resolveDebugOption(false),
          model,
          messages: [{ role: "user", content: "Answer" }],
          modelOptions: { thinking },
        },
        outputSchema: schema,
      });
      expect(result.data).toEqual({ answer: "yes" });
      expect(bodies).toHaveLength(1);
      const body = bodies[0];
      if (!isRecord(body)) {
        panic("The request must be an object");
      }
      expect(body["thinking"]).toEqual(thinking);
      expect(body["output_config"]).toEqual({
        format: { type: "json_schema", schema },
      });
      expect(body["tool_choice"]).toBeUndefined();
    });
  }
});
