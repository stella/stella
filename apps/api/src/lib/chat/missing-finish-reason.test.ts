import { EventType } from "@tanstack/ai";
import type { StreamChunk } from "@tanstack/ai";
import { resolveDebugOption } from "@tanstack/ai/adapter-internals";
import { panic } from "better-result";
import { afterAll, describe, expect, test } from "bun:test";

import type {
  OrganizationAIProvider,
  TanStackAIProvider,
} from "@stll/ai-catalog";
import type { AzureFoundryModelFamily } from "@stll/ai-catalog/deployment-capabilities";
import { createTestState } from "@stll/test-state";

import { env } from "@/api/env";
import { classifyRunErrorChunk } from "@/api/handlers/chat/stream-chat";
import { OUTPUT_CEILING_OPTION } from "@/api/lib/chat/output-ceiling";
import { PROVIDER_STOP_REASON_KEY } from "@/api/lib/chat/provider-stop-reasons";
import { createTanStackTextAdapterFactory } from "@/api/lib/tanstack-ai-models";
import { tokenUsageFromTerminalChunk } from "@/api/lib/tanstack-ai-usage";
import { wireChatModel } from "@/api/tests/helpers/provider-wire-contract";
import { bodyBytesOf } from "@/api/tests/helpers/provider-wire-replay";
import { createTestFetch } from "@/api/tests/helpers/test-fetch";

// Every text adapter the factory builds, driven to the end of a provider
// stream that never says why it stopped. The adapters report that ending in
// their own words and the stream contract reads some of those words, so each
// case pins them: an upgrade that rewords one fails its provider's case.
// Only the provider's bytes are scripted; the adapter, its SDK, the factory
// and the contract are the real ones.

const CEILING = 4096;
const TEXT = "Reviewed the lease";
const DEPLOYMENT = "fixture-deployment";

const testState = createTestState({ file: import.meta.path, config: env });
const testFetchState = createTestFetch();

/** What the scripted provider answers the next request with. */
const script: { answer: () => Response } = {
  answer: () => panic("No answer scripted"),
};
const requestedHosts: string[] = [];

// The OpenAI-compatible transport opens its own connections, so its server
// is a real one on loopback; every other provider is reached with `fetch`.
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: (request) => {
    requestedHosts.push(new URL(request.url).host);
    return script.answer();
  },
});
const SERVER_HOST = `127.0.0.1:${String(server.port)}`;
const SERVER_ORIGIN = `http://${SERVER_HOST}`;

afterAll(async () => {
  await server.stop(true);
});

testState.beforeAll(() => {
  // Real adapters, not the local mock model.
  testState.setConfig("USE_MOCK_AI", false);
});

testFetchState.set(
  Object.assign(
    async (input: Parameters<typeof fetch>[0]) => {
      requestedHosts.push(
        new URL(input instanceof Request ? input.url : input).host,
      );
      return await Promise.resolve(script.answer());
    },
    { preconnect: globalThis.fetch.preconnect },
  ),
);

const sse = (events: readonly Record<string, unknown>[]): Response =>
  new Response(
    events
      .map(({ event, ...data }) =>
        [
          ...(typeof event === "string" ? [`event: ${event}\n`] : []),
          `data: ${JSON.stringify(typeof event === "string" ? { type: event, ...data } : data)}\n\n`,
        ].join(""),
      )
      .join(""),
    { headers: { "content-type": "text/event-stream" } },
  );

const chatCompletionsChunk = (values: Record<string, unknown>) => ({
  id: "completion-1",
  object: "chat.completion.chunk",
  created: 1,
  model: "fixture-model",
  ...values,
});
const CHAT_COMPLETIONS_TEXT = {
  choices: [
    {
      index: 0,
      delta: { role: "assistant", content: TEXT },
      finish_reason: null,
    },
  ],
};
const chatCompletionsUsage = (completionTokens: number) => ({
  prompt_tokens: 1,
  completion_tokens: completionTokens,
  total_tokens: 1 + completionTokens,
});

/** The usage arrives with the last text. */
const chatCompletions = (completionTokens: number) =>
  sse([
    chatCompletionsChunk({
      ...CHAT_COMPLETIONS_TEXT,
      usage: chatCompletionsUsage(completionTokens),
    }),
  ]);

/** The usage arrives after the text, on a chunk without choices. */
const chatCompletionsWithUsageTail = (
  completionTokens: number,
  beforeUsage: readonly Record<string, unknown>[] = [],
) =>
  sse([
    chatCompletionsChunk(CHAT_COMPLETIONS_TEXT),
    ...beforeUsage.map(chatCompletionsChunk),
    chatCompletionsChunk({
      choices: [],
      usage: chatCompletionsUsage(completionTokens),
    }),
  ]);

const responses = (completionTokens: number) => {
  const response = {
    id: "response-1",
    object: "response",
    created_at: 1,
    status: "in_progress",
    error: null,
    incomplete_details: null,
    model: "fixture-model",
    output: [],
    usage: {
      input_tokens: 1,
      output_tokens: completionTokens,
      total_tokens: 1 + completionTokens,
    },
  };
  return sse([
    { event: "response.created", response },
    { event: "response.in_progress", response },
    {
      event: "response.output_item.added",
      output_index: 0,
      item: {
        id: "message-1",
        type: "message",
        status: "in_progress",
        role: "assistant",
        content: [],
      },
    },
    {
      event: "response.content_part.added",
      item_id: "message-1",
      output_index: 0,
      content_index: 0,
      part: { type: "output_text", text: "", annotations: [] },
    },
    {
      event: "response.output_text.delta",
      item_id: "message-1",
      output_index: 0,
      content_index: 0,
      delta: TEXT,
    },
  ]);
};

const anthropicMessages = (completionTokens: number) =>
  sse([
    {
      event: "message_start",
      message: {
        id: "message-1",
        type: "message",
        role: "assistant",
        model: "fixture-model",
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1 },
      },
    },
    {
      event: "content_block_start",
      index: 0,
      content_block: { type: "text", text: "" },
    },
    {
      event: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text: TEXT },
    },
    { event: "content_block_stop", index: 0 },
    {
      event: "message_delta",
      delta: { stop_reason: null, stop_sequence: null },
      usage: { output_tokens: completionTokens },
    },
  ]);

const geminiContent = (completionTokens: number) =>
  sse([
    {
      candidates: [
        { index: 0, content: { role: "model", parts: [{ text: TEXT }] } },
      ],
      usageMetadata: {
        promptTokenCount: 1,
        candidatesTokenCount: completionTokens,
        totalTokenCount: 1 + completionTokens,
      },
    },
  ]);

const bedrockConverse = (completionTokens: number) => {
  const message = (type: string, payload: Record<string, unknown>) => ({
    headers: {
      ":event-type": type,
      ":content-type": "application/json",
      ":message-type": "event",
    },
    payload,
  });
  return new Response(
    bodyBytesOf({
      encoding: "aws-eventstream",
      messages: [
        message("messageStart", { role: "assistant" }),
        message("contentBlockDelta", {
          contentBlockIndex: 0,
          delta: { text: TEXT },
        }),
        message("contentBlockStop", { contentBlockIndex: 0 }),
        message("metadata", {
          usage: {
            inputTokens: 1,
            outputTokens: completionTokens,
            totalTokens: 1 + completionTokens,
          },
          metrics: { latencyMs: 1 },
        }),
      ],
    }),
    { headers: { "content-type": "application/vnd.amazon.eventstream" } },
  );
};

/** What the contract makes of the ending once usage has spent the ceiling. */
const SPENT_READING = {
  /** The ceiling cut the answer: a `length` finish. */
  incompleteAnswer: "incomplete_answer",
  /** The adapter's error stands although its usage shows the ceiling spent. */
  incompleteStream: "incomplete_stream",
  /**
   * The adapter's error stands and carries no usage: the API reports usage
   * only with the event this stream never sent, so nothing can show the
   * ceiling spent.
   */
  usageUnavailable: "usage_unavailable",
} as const;

type MissingFinishCase = {
  factory: Parameters<typeof createTanStackTextAdapterFactory>[0];
  modelId: string;
  /** The API the adapter speaks: it names the ceiling's model option. */
  wire: TanStackAIProvider;
  host: string;
  answer: (completionTokens: number) => Response;
  /** The adapter's own report of the ending, word for word. */
  report: { code: string; message: string };
  spent: (typeof SPENT_READING)[keyof typeof SPENT_READING];
};

const KEY = { apiKey: "fixture-key", dataClass: "customer" } as const;

const azureFoundryFactory = (family: AzureFoundryModelFamily) =>
  ({
    provider: "azure_foundry",
    ...KEY,
    azureFoundry: {
      resource: { host: "fixture.openai.azure.com", name: "fixture" },
      deployments: [{ name: DEPLOYMENT, family }],
    },
  }) as const;

const ANTHROPIC_REPORT = {
  code: "incomplete-stream",
  message: "Anthropic stream ended before a stop reason",
} as const;
const RESPONSES_REPORT = {
  code: "incomplete-stream",
  message: "Response stream ended before response.completed",
} as const;

/** Every provider a text adapter is built for, an Azure deployment once per
 *  model family because each family speaks its own API. */
type AdapterKey =
  | Exclude<OrganizationAIProvider, "azure_foundry">
  | `azure_foundry/${AzureFoundryModelFamily}`;

const CASES = {
  google: {
    factory: { provider: "google", ...KEY },
    modelId: wireChatModel("google"),
    wire: "google",
    host: "generativelanguage.googleapis.com",
    answer: geminiContent,
    report: {
      code: "truncated-stream",
      message: "Gemini stream ended without a finishReason",
    },
    spent: SPENT_READING.incompleteStream,
  },
  openrouter: {
    factory: { provider: "openrouter", ...KEY },
    modelId: wireChatModel("openrouter"),
    wire: "openrouter",
    host: "openrouter.ai",
    answer: chatCompletionsWithUsageTail,
    report: {
      code: "incomplete-stream",
      message:
        "openrouter.chatStream ended before the provider sent a finish reason",
    },
    spent: SPENT_READING.incompleteAnswer,
  },
  openai: {
    factory: { provider: "openai", ...KEY },
    modelId: wireChatModel("openai"),
    wire: "openai",
    host: "api.openai.com",
    answer: responses,
    report: RESPONSES_REPORT,
    spent: SPENT_READING.usageUnavailable,
  },
  anthropic: {
    factory: { provider: "anthropic", ...KEY },
    modelId: wireChatModel("anthropic"),
    wire: "anthropic",
    host: "api.anthropic.com",
    answer: anthropicMessages,
    report: ANTHROPIC_REPORT,
    spent: SPENT_READING.incompleteStream,
  },
  bedrock: {
    factory: { provider: "bedrock", ...KEY },
    modelId: wireChatModel("bedrock"),
    wire: "bedrock",
    host: "bedrock-runtime.us-east-1.amazonaws.com",
    answer: bedrockConverse,
    report: {
      code: "incomplete-stream",
      message: "Bedrock Converse stream ended without messageStop",
    },
    spent: SPENT_READING.incompleteStream,
  },
  mistral: {
    factory: { provider: "mistral", ...KEY },
    modelId: wireChatModel("mistral"),
    wire: "mistral",
    host: "api.mistral.ai",
    answer: chatCompletions,
    report: {
      code: "incomplete-stream",
      message: "Mistral stream ended before a finish reason",
    },
    spent: SPENT_READING.incompleteAnswer,
  },
  "azure_foundry/openai": {
    factory: azureFoundryFactory("openai"),
    modelId: DEPLOYMENT,
    wire: "openai",
    host: "fixture.openai.azure.com",
    answer: responses,
    report: RESPONSES_REPORT,
    spent: SPENT_READING.usageUnavailable,
  },
  "azure_foundry/anthropic": {
    factory: azureFoundryFactory("anthropic"),
    modelId: DEPLOYMENT,
    wire: "anthropic",
    host: "fixture.services.ai.azure.com",
    answer: anthropicMessages,
    report: ANTHROPIC_REPORT,
    spent: SPENT_READING.incompleteStream,
  },
  openai_compatible: {
    factory: {
      provider: "openai_compatible",
      dataClass: "customer",
      openAICompatible: {
        baseURL: `${SERVER_ORIGIN}/v1`,
        apiKey: undefined,
        models: [
          {
            id: DEPLOYMENT,
            toolCalling: "unsupported",
            replyStart: "answer",
            contextWindowTokens: 32_768,
          },
        ],
        network: { type: "operator-private-origins", origins: [SERVER_ORIGIN] },
      },
    },
    modelId: DEPLOYMENT,
    wire: "mistral",
    host: SERVER_HOST,
    answer: chatCompletions,
    report: {
      code: "incomplete-stream",
      message:
        "Chat Completions stream ended without a finish_reason or usage-only tail",
    },
    spent: SPENT_READING.incompleteStream,
  },
} as const satisfies Record<AdapterKey, MissingFinishCase>;

/** The one terminal event of the case's stream, after its text. */
const endOf = async (
  { factory, modelId, wire, host, answer }: MissingFinishCase,
  completionTokens: number,
  ceiling: number | "unset" = CEILING,
) => {
  script.answer = () => answer(completionTokens);
  requestedHosts.length = 0;
  const adapter = createTanStackTextAdapterFactory(factory)(modelId);
  const chunks: StreamChunk[] = [];
  for await (const chunk of adapter.chatStream({
    logger: resolveDebugOption(false),
    messages: [{ role: "user", content: "Summarize the lease." }],
    model: adapter.model,
    modelOptions:
      ceiling === "unset" ? {} : { [OUTPUT_CEILING_OPTION[wire]]: ceiling },
    runId: "missing-finish-run",
    threadId: "missing-finish-thread",
  })) {
    chunks.push(chunk);
  }
  expect(requestedHosts).toEqual([host]);
  expect(
    chunks
      .flatMap((chunk) =>
        chunk.type === EventType.TEXT_MESSAGE_CONTENT ? [chunk.delta] : [],
      )
      .join(""),
  ).toBe(TEXT);
  const terminals = chunks.filter(
    (chunk) =>
      chunk.type === EventType.RUN_FINISHED ||
      chunk.type === EventType.RUN_ERROR,
  );
  expect(terminals).toHaveLength(1);
  const end = terminals.at(0) ?? panic("The run has no terminal event");
  // The mark of a missing reason stays inside the stream contract.
  expect(end.metadata ?? {}).not.toHaveProperty(PROVIDER_STOP_REASON_KEY);
  expect(chunks.at(-1)).toBe(end);
  return end;
};

const expectIncompleteStream = (
  end: Awaited<ReturnType<typeof endOf>>,
  { report, spent }: MissingFinishCase,
  completionTokens: number,
) => {
  if (end.type !== EventType.RUN_ERROR) {
    panic(`Expected a run error, got ${JSON.stringify(end)}`);
  }
  expect({ code: end.code, message: end.message }).toEqual(report);
  expect(classifyRunErrorChunk(end)).toBe("provider_stream_incomplete");
  expect(tokenUsageFromTerminalChunk(end)?.completionTokens).toBe(
    spent === SPENT_READING.usageUnavailable ? undefined : completionTokens,
  );
};

describe("a provider stream that ends without a finish reason", () => {
  for (const [provider, scenario] of Object.entries<MissingFinishCase>(CASES)) {
    test(`${provider}: reads as ${scenario.spent} once usage spent the ceiling`, async () => {
      const end = await endOf(scenario, CEILING);
      if (scenario.spent === SPENT_READING.incompleteAnswer) {
        expect(end).toMatchObject({
          type: EventType.RUN_FINISHED,
          finishReason: "length",
          usage: { completionTokens: CEILING },
        });
        return;
      }
      expectIncompleteStream(end, scenario, CEILING);
    });

    test(`${provider}: stays an incomplete stream below the ceiling`, async () => {
      const end = await endOf(scenario, CEILING - 1);
      expectIncompleteStream(end, scenario, CEILING - 1);
    });
  }
});

// The Chat Completions adapter takes a usage-only last chunk as the end of
// the answer and names the finish itself, so only the usage can say that the
// ceiling cut it.
describe("an OpenAI-compatible answer that ends with a usage-only chunk", () => {
  /** The end of the answer, with `beforeUsage` between text and usage. */
  const tailEndOf = async ({
    beforeUsage,
    completionTokens,
    ceiling,
  }: {
    beforeUsage?: readonly Record<string, unknown>[];
    completionTokens: number;
    ceiling: number | "unset";
  }) =>
    await endOf(
      {
        ...CASES.openai_compatible,
        answer: (tokens) => chatCompletionsWithUsageTail(tokens, beforeUsage),
      },
      completionTokens,
      ceiling,
    );
  const lastChoice = (values: Record<string, unknown>) => ({
    choices: [{ index: 0, delta: {}, finish_reason: null, ...values }],
  });

  test("is cut off when the usage spent the ceiling", async () => {
    expect(
      await tailEndOf({ completionTokens: CEILING, ceiling: CEILING }),
    ).toMatchObject({
      type: EventType.RUN_FINISHED,
      finishReason: "length",
      usage: { completionTokens: CEILING },
    });
  });

  test("is complete below the ceiling, and at any usage without one", async () => {
    for (const { completionTokens, ceiling } of [
      { completionTokens: CEILING - 1, ceiling: CEILING },
      { completionTokens: CEILING, ceiling: "unset" },
    ] as const) {
      expect(await tailEndOf({ completionTokens, ceiling })).toMatchObject({
        type: EventType.RUN_FINISHED,
        finishReason: "stop",
        usage: { completionTokens },
      });
    }
  });

  test("is complete at the ceiling when the server named the stop", async () => {
    expect(
      await tailEndOf({
        beforeUsage: [lastChoice({ finish_reason: "stop" })],
        completionTokens: CEILING,
        ceiling: CEILING,
      }),
    ).toMatchObject({
      type: EventType.RUN_FINISHED,
      finishReason: "stop",
      metadata: { stopReason: "stop" },
    });
  });

  test("stays a tool call at the ceiling", async () => {
    expect(
      await tailEndOf({
        beforeUsage: [
          lastChoice({
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: "call-1",
                  type: "function",
                  function: { name: "lookup", arguments: "{}" },
                },
              ],
            },
          }),
        ],
        completionTokens: CEILING,
        ceiling: CEILING,
      }),
    ).toMatchObject({
      type: EventType.RUN_FINISHED,
      finishReason: "tool_calls",
    });
  });
});
