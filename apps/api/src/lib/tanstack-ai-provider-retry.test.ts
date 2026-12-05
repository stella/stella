import { EventType, maxIterations, toolDefinition } from "@tanstack/ai";
import type { AdapterYieldChunk, AnyTextAdapter } from "@tanstack/ai";
import { Result } from "better-result";
import { describe, expect, test } from "bun:test";
import * as v from "valibot";

import { toTanStackToolSchema } from "@/api/handlers/chat/tools/tanstack-tool-schema";
import { streamChatChunks } from "@/api/lib/chat/tanstack-chat-runtime";
import type { PublicStreamChunk } from "@/api/lib/chat/tanstack-chat-runtime";
import {
  ModelDeadlineExceededError,
  ProviderCallError,
} from "@/api/lib/errors/provider-call-error";
import {
  markProviderAdapterError,
  providerAdapterEvidence,
} from "@/api/lib/errors/provider-call-failure";
import {
  type ProviderRequest,
  streamProviderRequest,
  withProviderRequest,
} from "@/api/lib/errors/provider-request";
import { PROVIDER_RETRY_WAIT_CAP_MS } from "@/api/lib/errors/provider-retry-delay";
import {
  isTransientProviderFailure,
  PROVIDER_REQUEST_ATTEMPTS,
  providerBackoffMs,
  providerRetryDelay,
} from "@/api/lib/errors/provider-retry-policy";
import {
  AIGenerationCancelledError,
  HandlerError,
} from "@/api/lib/errors/tagged-errors";
import {
  type ProviderRetryOptions,
  withGenerationDeadline,
  withProviderChatRunRetry,
  withProviderRetryWait,
  withProviderStreamRetryWait,
} from "@/api/lib/tanstack-ai-generate";
import type { ResolvedTanStackTextModel } from "@/api/lib/tanstack-ai-models";
import { unrecordedRequestScope } from "@/api/tests/helpers/provider-send";

type FailureOptions = {
  provider?: "anthropic" | "google" | "openai";
  status: number;
  kind: ProviderCallError["kind"];
  retryAfterMs?: number | undefined;
  isRetryable?: boolean | undefined;
};

const providerFailure = ({
  provider = "google",
  status,
  kind,
  retryAfterMs,
  isRetryable,
}: FailureOptions) =>
  new ProviderCallError({
    model: { provider, keySource: "byok" },
    status: 502,
    kind,
    facts: {
      status,
      ...(isRetryable === undefined ? {} : { isRetryable }),
    },
    retryAfterMs,
  });

const rateLimited = (retryAfterMs: number | undefined) =>
  providerFailure({ status: 429, kind: "quota_exhausted", retryAfterMs });

// A call that fails with each queued failure in turn, then answers.
const scripted = (failures: Error[]) => {
  const calls: number[] = [];
  const run = async () => {
    calls.push(performance.now());
    const failure = failures.shift();
    if (failure !== undefined) {
      throw failure;
    }
    return "answer";
  };
  return { calls, run };
};

const settle = async <T>(run: () => Promise<T>) =>
  await Result.tryPromise({
    try: run,
    catch: (error: unknown) => error,
  });

const gapsOf = (calls: readonly number[]) =>
  calls.slice(1).map((at, index) => at - (calls[index] ?? at));

// What each provider SDK retried before Stella turned SDK retries off, and
// what it did not: the generation layer must decide each the same way.
const TRANSIENT = [
  ["a rate limit without a stated delay", rateLimited(undefined)],
  [
    "a provider outage",
    providerFailure({ status: 503, kind: "provider_unavailable" }),
  ],
  ["a request timeout", providerFailure({ status: 408, kind: "unknown" })],
  [
    "a lock timeout from an SDK that retried it",
    providerFailure({ provider: "openai", status: 409, kind: "unknown" }),
  ],
  [
    "a connection failure the provider adapter raised",
    markProviderAdapterError(
      Object.assign(new Error("Connection error."), {
        name: "APIConnectionError",
      }),
    ),
  ],
  [
    "a request timeout the provider adapter raised",
    markProviderAdapterError(
      Object.assign(new Error("Request timed out."), {
        name: "APIConnectionTimeoutError",
      }),
    ),
  ],
  [
    "a network reset the provider adapter raised",
    markProviderAdapterError(
      Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }),
    ),
  ],
  [
    "a refused connection under the adapter's connection failure",
    markProviderAdapterError(
      Object.assign(new Error("Connection error."), {
        name: "APIConnectionError",
        cause: Object.assign(new TypeError("Unable to connect"), {
          code: "ConnectionRefused",
        }),
      }),
    ),
  ],
  [
    "a refused connection a provider run reported in-band",
    new Error("Generation failed", {
      cause: providerAdapterEvidence({ code: "ConnectionRefused" }),
    }),
  ],
  [
    "a status the provider asked to retry",
    providerFailure({ status: 400, kind: "unknown", isRetryable: true }),
  ],
  [
    "an SDK error not yet wrapped",
    Object.assign(new Error("Service Unavailable"), { status: 503 }),
  ],
] as const;

const PERMANENT = [
  [
    "a billing refusal",
    providerFailure({ status: 402, kind: "provider_billing" }),
  ],
  [
    "rejected credentials",
    providerFailure({ status: 401, kind: "provider_credentials_rejected" }),
  ],
  [
    "a retired model",
    providerFailure({ status: 404, kind: "model_unavailable" }),
  ],
  ["a bad request", providerFailure({ status: 400, kind: "unknown" })],
  [
    "a lock timeout from an SDK that did not retry it",
    providerFailure({ provider: "google", status: 409, kind: "unknown" }),
  ],
  [
    "an outage the provider said not to retry",
    providerFailure({
      status: 503,
      kind: "provider_unavailable",
      isRetryable: false,
    }),
  ],
  [
    "a stream that ended early",
    providerFailure({ status: 200, kind: "provider_stream_incomplete" }),
  ],
  ["an application error", new Error("not a provider failure")],
  [
    "a refused connection outside the provider adapter (an MCP server)",
    Object.assign(new TypeError("Unable to connect"), {
      code: "ECONNREFUSED",
    }),
  ],
  [
    "a reset connection outside the provider adapter (a cache call)",
    Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }),
  ],
  [
    "an SDK connection failure outside the provider adapter",
    Object.assign(new Error("Connection error."), {
      name: "APIConnectionError",
    }),
  ],
  [
    "a cancellation",
    Object.assign(new Error("aborted"), { name: "AbortError" }),
  ],
] as const;

describe("which failures are sent again", () => {
  for (const [name, failure] of TRANSIENT) {
    test(`${name} is retried`, () => {
      expect(isTransientProviderFailure(failure)).toBe(true);
    });
  }
  for (const [name, failure] of PERMANENT) {
    test(`${name} is not retried`, () => {
      expect(isTransientProviderFailure(failure)).toBe(false);
      expect(
        providerRetryDelay({ error: failure, retries: 0, random: 0 }),
      ).toBeUndefined();
    });
  }

  test("an attempt is never sent past the SDKs' default count", () => {
    expect(PROVIDER_REQUEST_ATTEMPTS).toBe(3);
    const failure = rateLimited(undefined);
    expect(
      providerRetryDelay({ error: failure, retries: 1, random: 0 }),
    ).toBeDefined();
    expect(
      providerRetryDelay({ error: failure, retries: 2, random: 0 }),
    ).toBeUndefined();
  });

  test("a stated delay is waited out, up to the cap", () => {
    expect(
      providerRetryDelay({ error: rateLimited(1200), retries: 0, random: 0.5 }),
    ).toBe(1200);
    expect(
      providerRetryDelay({
        error: rateLimited(PROVIDER_RETRY_WAIT_CAP_MS + 1),
        retries: 0,
        random: 0.5,
      }),
    ).toBeUndefined();
  });

  test("an unstated delay follows the SDK backoff within its bounds", () => {
    for (let retry = 0; retry < 12; retry += 1) {
      const longest = Math.min(500 * 2 ** retry, 8000);
      for (const random of [0, 0.25, 0.5, 0.999]) {
        const delay = providerBackoffMs(retry, random);
        expect(delay).toBeLessThanOrEqual(longest);
        expect(delay).toBeGreaterThan(longest * 0.75);
      }
    }
  });
});

// A retried call in the request scope the generation layer opens for it.
const retried = async <T>(
  abortSignal: AbortSignal | undefined,
  run: (request: ProviderRequest) => Promise<T>,
  options?: ProviderRetryOptions,
): Promise<T> =>
  await withProviderRequest(
    unrecordedRequestScope(abortSignal),
    async (request) => await withProviderRetryWait(request, run, options),
  );

describe("withProviderRetryWait", () => {
  test("waits out a short stated delay and tries again", async () => {
    const call = scripted([rateLimited(40)]);
    expect(await retried(undefined, call.run)).toBe("answer");
    expect(call.calls).toHaveLength(2);
    const [gap = 0] = gapsOf(call.calls);
    expect(gap).toBeGreaterThanOrEqual(35);
  });

  test("an outage is retried on the SDK backoff, then answers", async () => {
    const outage = () =>
      providerFailure({ status: 503, kind: "provider_unavailable" });
    const call = scripted([outage(), outage()]);
    expect(await retried(undefined, call.run, { random: () => 0 })).toBe(
      "answer",
    );
    expect(call.calls).toHaveLength(PROVIDER_REQUEST_ATTEMPTS);
    const [first = 0, second = 0] = gapsOf(call.calls);
    expect(first).toBeGreaterThanOrEqual(490);
    expect(first).toBeLessThan(900);
    expect(second).toBeGreaterThanOrEqual(990);
    expect(second).toBeLessThan(1500);
  });

  test("the last attempt's failure reaches the caller with its delay", async () => {
    const last = rateLimited(5);
    const call = scripted([rateLimited(5), rateLimited(5), last]);
    const outcome = await settle(
      async () => await retried(undefined, call.run),
    );
    expect(call.calls).toHaveLength(PROVIDER_REQUEST_ATTEMPTS);
    expect(Result.isError(outcome) && outcome.error).toBe(last);
  });

  for (const [name, failure] of [
    ["a delay past the cap", rateLimited(PROVIDER_RETRY_WAIT_CAP_MS + 1)],
    ...PERMANENT,
  ] as const) {
    test(`${name}: no wait, no second call`, async () => {
      const call = scripted([failure]);
      const outcome = await settle(
        async () => await retried(undefined, call.run),
      );
      expect(call.calls).toHaveLength(1);
      expect(Result.isError(outcome) && outcome.error).toBe(failure);
    });
  }

  test("a cancellation during the wait ends as a cancelled generation", async () => {
    const controller = new AbortController();
    const reason = new Error("caller left");
    const call = scripted([rateLimited(PROVIDER_RETRY_WAIT_CAP_MS)]);
    const pending = settle(
      async () => await retried(controller.signal, call.run),
    );
    for (let turn = 0; turn < 20; turn += 1) {
      await Promise.resolve();
    }
    controller.abort(reason);
    const outcome = await pending;
    expect(call.calls).toHaveLength(1);
    const error = Result.isError(outcome) ? outcome.error : undefined;
    expect(error).toBeInstanceOf(HandlerError);
    expect(
      error instanceof HandlerError ? error.cause : undefined,
    ).toBeInstanceOf(AIGenerationCancelledError);
  });

  test("a wait the deadline cannot cover is skipped and the refusal keeps its delay", async () => {
    const refusal = rateLimited(PROVIDER_RETRY_WAIT_CAP_MS);
    const call = scripted([refusal]);
    const outcome = await settle(
      async () =>
        await withGenerationDeadline(
          { deadlineMs: 2000 },
          async (signal, deadlineAt) =>
            await retried(signal, call.run, { deadlineAt }),
        ),
    );
    expect(call.calls).toHaveLength(1);
    expect(Result.isError(outcome) && outcome.error).toBe(refusal);
  });

  test("a wait the deadline covers still runs again", async () => {
    const call = scripted([rateLimited(20)]);
    expect(
      await withGenerationDeadline(
        { deadlineMs: 5000 },
        async (signal, deadlineAt) =>
          await retried(signal, call.run, { deadlineAt }),
      ),
    ).toBe("answer");
    expect(call.calls).toHaveLength(2);
  });

  test("a deadline during the wait settles as the deadline", async () => {
    const call = scripted([rateLimited(PROVIDER_RETRY_WAIT_CAP_MS)]);
    const outcome = await settle(
      async () =>
        await withGenerationDeadline(
          { deadlineMs: 20 },
          async (signal) => await retried(signal, call.run),
        ),
    );
    expect(call.calls).toHaveLength(1);
    expect(Result.isError(outcome) && outcome.error).toBeInstanceOf(
      ModelDeadlineExceededError,
    );
  });

  test("an SDK error not yet wrapped is read the same way", async () => {
    const sdk = Object.assign(new Error("Too Many Requests"), {
      status: 429,
      headers: new Headers({ "retry-after-ms": "10" }),
    });
    const call = scripted([sdk]);
    expect(await retried(undefined, call.run)).toBe("answer");
    expect(call.calls).toHaveLength(2);
  });
});

type Item =
  | { type: "start" }
  | { type: "text"; text: string }
  | { type: "error"; failure: Error };

const isStart = (item: Item) => item.type === "start";
const failureOf = (item: Item) =>
  item.type === "error" ? item.failure : undefined;

/** Streams that each run its script in turn; a thrown entry throws there. */
const scriptedStreams = (scripts: (Item | Error)[][]) => {
  let opened = 0;
  const open = async function* (): AsyncIterable<Item> {
    const script = scripts[opened] ?? [];
    opened += 1;
    for (const entry of script) {
      if (entry instanceof Error) {
        throw entry;
      }
      yield entry;
    }
  };
  return { open, opened: () => opened };
};

const collect = async (stream: AsyncIterable<Item>) => {
  const items: Item[] = [];
  for await (const item of stream) {
    items.push(item);
  }
  return items;
};

const start: Item = { type: "start" };
const text = (value: string): Item => ({ type: "text", text: value });

// A retried stream in the request scope the generation layer opens for it.
const retriedStream = (
  abortSignal: AbortSignal | undefined,
  options: Parameters<typeof withProviderStreamRetryWait<Item>>[1],
) =>
  streamProviderRequest(unrecordedRequestScope(abortSignal), (request) =>
    withProviderStreamRetryWait(request, options),
  );

describe("withProviderStreamRetryWait", () => {
  test("a stream that fails before its output is opened again, and the caller sees one run", async () => {
    const streams = scriptedStreams([
      [start, rateLimited(1)],
      [start, { type: "error", failure: rateLimited(1) }],
      [start, text("answer")],
    ]);
    const items = await collect(
      retriedStream(undefined, {
        open: streams.open,
        isPreamble: isStart,
        failureOf,
      }),
    );
    expect(streams.opened()).toBe(PROVIDER_REQUEST_ATTEMPTS);
    expect(items).toEqual([start, text("answer")]);
  });

  test("a failure after output reaches the caller and nothing is sent again", async () => {
    const failure = rateLimited(1);
    const streams = scriptedStreams([[start, text("partial"), failure]]);
    const items: Item[] = [];
    const outcome = await settle(async () => {
      for await (const item of retriedStream(undefined, {
        open: streams.open,
        isPreamble: isStart,
        failureOf,
      })) {
        items.push(item);
      }
    });
    expect(streams.opened()).toBe(1);
    expect(items).toEqual([start, text("partial")]);
    expect(Result.isError(outcome) && outcome.error).toBe(failure);
  });

  test("an in-band failure that is not retried arrives in-band with the rest of the run", async () => {
    const refusal: Item = {
      type: "error",
      failure: providerFailure({ status: 400, kind: "unknown" }),
    };
    const streams = scriptedStreams([[start, refusal, text("after")]]);
    const items = await collect(
      retriedStream(undefined, {
        open: streams.open,
        isPreamble: isStart,
        failureOf,
      }),
    );
    expect(streams.opened()).toBe(1);
    expect(items).toEqual([start, refusal, text("after")]);
  });

  test("the attempts are bounded: the last failure reaches the caller", async () => {
    const last: Item = { type: "error", failure: rateLimited(1) };
    const streams = scriptedStreams([
      [start, { type: "error", failure: rateLimited(1) }],
      [start, { type: "error", failure: rateLimited(1) }],
      [start, last],
      [start, text("never sent")],
    ]);
    const items = await collect(
      retriedStream(undefined, {
        open: streams.open,
        isPreamble: isStart,
        failureOf,
      }),
    );
    expect(streams.opened()).toBe(PROVIDER_REQUEST_ATTEMPTS);
    expect(items).toEqual([start, last]);
  });

  test("the last attempt's thrown failure reaches the caller after its preamble", async () => {
    const last = rateLimited(1);
    const streams = scriptedStreams([
      [start, rateLimited(1)],
      [start, rateLimited(1)],
      [start, last],
    ]);
    const items: Item[] = [];
    const outcome = await settle(async () => {
      for await (const item of retriedStream(undefined, {
        open: streams.open,
        isPreamble: isStart,
        failureOf,
      })) {
        items.push(item);
      }
    });
    expect(streams.opened()).toBe(PROVIDER_REQUEST_ATTEMPTS);
    expect(items).toEqual([start]);
    expect(Result.isError(outcome) && outcome.error).toBe(last);
  });

  test("a run cancelled as its request fails is not opened again", async () => {
    const controller = new AbortController();
    const failure = rateLimited(1);
    let opened = 0;
    const open = async function* (): AsyncIterable<Item> {
      opened += 1;
      yield start;
      controller.abort(new Error("caller left"));
      throw failure;
    };
    const outcome = await settle(
      async () =>
        await collect(
          retriedStream(controller.signal, {
            open,
            isPreamble: isStart,
            failureOf,
          }),
        ),
    );
    expect(opened).toBe(1);
    expect(Result.isError(outcome) && outcome.error).toBe(failure);
  });
});

type ScriptedTurn = "rate-limited" | "answer" | "tool-call-then-outage";

/**
 * A provider adapter that answers each request with the next scripted turn:
 * a 429 before any output (its body carries a short retry-after), a text
 * answer, or a tool call followed by an outage on the request after it.
 */
const scriptedAdapter = (turns: ScriptedTurn[]) => {
  const requests: string[] = [];
  const adapter: AnyTextAdapter = {
    kind: "text",
    name: "scripted",
    model: "scripted",
    "~types": {
      providerOptions: {},
      inputModalities: ["text"],
      messageMetadataByModality: {},
      toolCapabilities: [],
      toolCallMetadata: {},
      systemPromptMetadata: undefined,
    },
    async *chatStream({ runId, threadId }) {
      const turn = turns.shift() ?? "answer";
      requests.push(turn);
      const run = { runId: runId ?? "run-1", threadId };
      yield { type: EventType.RUN_STARTED, ...run } satisfies AdapterYieldChunk;
      if (turn === "rate-limited") {
        yield {
          type: EventType.RUN_ERROR,
          message: "Rate limited",
          code: "429",
          rawEvent: {
            status: 429,
            headers: { "retry-after-ms": "1" },
            error: { type: "rate_limit_error" },
          },
        } satisfies AdapterYieldChunk;
        return;
      }
      if (turn === "tool-call-then-outage") {
        turns.unshift("rate-limited");
        yield {
          type: EventType.TOOL_CALL_START,
          toolCallId: "call-1",
          toolCallName: "lookup",
          parentMessageId: "provider-message-1",
        } satisfies AdapterYieldChunk;
        yield {
          type: EventType.TOOL_CALL_ARGS,
          toolCallId: "call-1",
          delta: "{}",
        } satisfies AdapterYieldChunk;
        yield {
          type: EventType.TOOL_CALL_END,
          toolCallId: "call-1",
        } satisfies AdapterYieldChunk;
        yield {
          type: EventType.RUN_FINISHED,
          ...run,
          finishReason: "tool_calls",
        } satisfies AdapterYieldChunk;
        return;
      }
      yield {
        type: EventType.TEXT_MESSAGE_START,
        messageId: "provider-message-1",
        role: "assistant",
      } satisfies AdapterYieldChunk;
      yield {
        type: EventType.TEXT_MESSAGE_CONTENT,
        messageId: "provider-message-1",
        delta: "answer",
      } satisfies AdapterYieldChunk;
      yield {
        type: EventType.TEXT_MESSAGE_END,
        messageId: "provider-message-1",
      } satisfies AdapterYieldChunk;
      yield {
        type: EventType.RUN_FINISHED,
        ...run,
        finishReason: "stop",
      } satisfies AdapterYieldChunk;
    },
    structuredOutput: () => {
      throw new Error("Structured output is not part of this fixture");
    },
  };
  const model = {
    adapter,
    keySource: "byok",
    modelId: "scripted",
    modelOptions: {},
    provider: "anthropic",
  } satisfies ResolvedTanStackTextModel;
  return { model, requests };
};

const chatRunTypes = async (stream: AsyncIterable<PublicStreamChunk>) => {
  const types: PublicStreamChunk["type"][] = [];
  for await (const chunk of stream) {
    types.push(chunk.type);
  }
  return types;
};

describe("a chat turn's provider stream (withProviderChatRunRetry)", () => {
  test("a rate limit before any output is sent again, and the turn shows one run", async () => {
    const { model, requests } = scriptedAdapter(["rate-limited", "answer"]);
    const types = await chatRunTypes(
      withProviderChatRunRetry({
        scope: unrecordedRequestScope(),
        model,
        open: (retryGuard) =>
          streamChatChunks({
            adapter: model.adapter,
            messages: [{ role: "user", content: "Reply." }],
            middleware: [retryGuard],
            threadId: "t-1",
          }),
      }),
    );
    expect(requests).toEqual(["rate-limited", "answer"]);
    expect(types.filter((type) => type === EventType.RUN_STARTED)).toHaveLength(
      1,
    );
    expect(types).not.toContain(EventType.RUN_ERROR);
    expect(types).toContain(EventType.TEXT_MESSAGE_CONTENT);
  });

  test("a failure after a tool call is not sent again: the tool may have acted", async () => {
    const { model, requests } = scriptedAdapter(["tool-call-then-outage"]);
    const calls: string[] = [];
    const lookup = toolDefinition({
      name: "lookup",
      description: "Looks a value up",
      inputSchema: toTanStackToolSchema(v.object({})),
    }).server(async () => {
      calls.push("lookup");
      return { value: 1 };
    });
    const types = await chatRunTypes(
      withProviderChatRunRetry({
        scope: unrecordedRequestScope(),
        model,
        open: (retryGuard) =>
          streamChatChunks({
            adapter: model.adapter,
            agentLoopStrategy: maxIterations(3),
            messages: [{ role: "user", content: "Look it up." }],
            middleware: [retryGuard],
            threadId: "t-1",
            tools: [lookup],
          }),
      }),
    );
    expect(requests).toEqual(["tool-call-then-outage", "rate-limited"]);
    expect(calls).toEqual(["lookup"]);
    expect(types.at(-1)).toBe(EventType.RUN_ERROR);
  });

  test("a socket failure outside the provider adapter is not sent again", async () => {
    const { model, requests } = scriptedAdapter(["answer"]);
    let opened = 0;
    // An MCP connection or a middleware's cache call refused before the
    // request went out.
    const refused = {
      name: "connector",
      onStart: () => {
        throw Object.assign(new TypeError("Unable to connect"), {
          code: "ECONNREFUSED",
        });
      },
    };
    const outcome = await Result.tryPromise({
      try: async () =>
        await chatRunTypes(
          withProviderChatRunRetry({
            scope: unrecordedRequestScope(),
            model,
            open: (retryGuard) => {
              opened += 1;
              return streamChatChunks({
                adapter: model.adapter,
                messages: [{ role: "user", content: "Reply." }],
                middleware: [refused, retryGuard],
                threadId: "t-1",
              });
            },
          }),
        ),
      catch: (error: unknown) => error,
    });
    expect(opened).toBe(1);
    expect(requests.length).toBeLessThanOrEqual(1);
    if (Result.isOk(outcome)) {
      expect(outcome.value.at(-1)).toBe(EventType.RUN_ERROR);
    }
  });

  test("a resumed run whose pending tool ran is not sent again after a failure", async () => {
    const { model, requests } = scriptedAdapter(["answer"]);
    const calls: string[] = [];
    let opened = 0;
    const lookup = toolDefinition({
      name: "lookup",
      description: "Looks a value up",
      inputSchema: toTanStackToolSchema(v.object({})),
    }).server(async () => {
      calls.push("lookup");
      return { value: 1 };
    });
    // A transient failure after the tool ran and before any output.
    const outage = {
      name: "after-tool",
      onAfterToolCall: () => {
        throw Object.assign(new Error("Service Unavailable"), {
          status: 503,
        });
      },
    };
    await Result.tryPromise({
      try: async () =>
        await chatRunTypes(
          withProviderChatRunRetry({
            scope: unrecordedRequestScope(),
            model,
            open: (retryGuard) => {
              opened += 1;
              return streamChatChunks({
                adapter: model.adapter,
                agentLoopStrategy: maxIterations(3),
                messages: [
                  { role: "user", content: "Look it up." },
                  {
                    role: "assistant",
                    content: null,
                    toolCalls: [
                      {
                        id: "call-1",
                        type: "function",
                        function: { name: "lookup", arguments: "{}" },
                      },
                    ],
                  },
                ],
                middleware: [retryGuard, outage],
                threadId: "t-1",
                tools: [lookup],
              });
            },
          }),
        ),
      catch: (error: unknown) => error,
    });
    expect(calls).toEqual(["lookup"]);
    expect(opened).toBe(1);
    expect(requests.length).toBeLessThanOrEqual(1);
  });
});
