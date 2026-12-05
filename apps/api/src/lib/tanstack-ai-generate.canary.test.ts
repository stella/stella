import { APIUserAbortError } from "@anthropic-ai/sdk";
import { EventType, normalizeStreamChunk } from "@tanstack/ai";
import type { AnyTextAdapter, ChatMiddleware, StreamChunk } from "@tanstack/ai";
import { createAnthropicChatWithClient } from "@tanstack/ai-anthropic";
import type { AnthropicMessagesClient } from "@tanstack/ai-anthropic";
import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import * as v from "valibot";

import type { CachingDecision } from "@/api/lib/ai-config";
import { SERVER_ANALYTICS_EVENTS } from "@/api/lib/analytics/server-analytics";
import type { ServerAnalyticsCaptureParams } from "@/api/lib/analytics/server-analytics";
import { createTanStackAIAnalyticsCallbacks } from "@/api/lib/analytics/tanstack-ai";
import type { TanStackAIAnalyticsCallbacks } from "@/api/lib/analytics/tanstack-ai";
import { NO_ORGANIZATION_MODEL_DISPATCH } from "@/api/lib/rate-limit/model-dispatch-admission";
import {
  generateTanStackObjectForTask,
  generateTanStackTextForTask,
  streamTanStackObjectForTask,
} from "@/api/lib/tanstack-ai-generate";
import type { TanStackTextFinishPolicy } from "@/api/lib/tanstack-ai-generate";
import type { ResolvedTanStackTextModel } from "@/api/lib/tanstack-ai-models";
import { MANAGED_MODEL_TIER } from "@/api/lib/usage/managed-model-tier";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

// Real `chat()` runtime, no module mocks. `generateTanStackTextForTask`
// compensates for the chat loop leaving a cancelled provider stream silently
// (a plain `break`, no terminal event, nothing thrown). That shape belongs to
// the SDK, so it is exercised here through the SDK itself: a change to its
// cancellation ordering or terminal events fails this file, not a caller.

const noCaching = {
  enabled: false,
  reason: "org-disabled",
} satisfies CachingDecision;
const TEST_OUTPUT_CEILING_TOKENS = 16;

type CancellationPoint = "mid-stream" | "after-finish";

const createCancellingAdapter = (
  controller: AbortController,
  cancelAt: CancellationPoint,
): AnyTextAdapter => ({
  kind: "text",
  name: "cancelling",
  model: "cancelling",
  "~types": {
    providerOptions: {},
    inputModalities: ["text"],
    messageMetadataByModality: {},
    toolCapabilities: [],
    toolCallMetadata: {},
    systemPromptMetadata: undefined,
  },
  async *chatStream({ runId, threadId }) {
    const resolvedRunId = runId ?? "run-1";
    const resolvedThreadId = threadId;
    const messageId = "provider-message-1";
    yield {
      type: EventType.RUN_STARTED,
      runId: resolvedRunId,
      threadId: resolvedThreadId,
    } satisfies StreamChunk;
    yield {
      type: EventType.TEXT_MESSAGE_START,
      messageId,
      role: "assistant",
    } satisfies StreamChunk;
    yield {
      type: EventType.TEXT_MESSAGE_CONTENT,
      messageId,
      delta: "half an",
    } satisfies StreamChunk;
    if (cancelAt === "mid-stream") {
      controller.abort();
    }
    yield {
      type: EventType.TEXT_MESSAGE_CONTENT,
      messageId,
      delta: " answer",
    } satisfies StreamChunk;
    yield { type: EventType.TEXT_MESSAGE_END, messageId } satisfies StreamChunk;
    yield {
      type: EventType.RUN_FINISHED,
      finishReason: "stop",
      runId: resolvedRunId,
      threadId: resolvedThreadId,
    } satisfies StreamChunk;
    if (cancelAt === "after-finish") {
      controller.abort();
    }
  },
  structuredOutput: () => {
    throw new Error("Structured output is not part of this fixture");
  },
});

const createAnthropicOutputCeilingStream = async function* () {
  yield {
    type: "message_start",
    message: {
      id: "provider-message-1",
      type: "message",
      role: "assistant",
      content: [],
      model: "claude-sonnet-4-6",
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 10, output_tokens: 0 },
    },
  };
  yield {
    type: "content_block_start",
    index: 0,
    content_block: { type: "text", text: "", citations: null },
  };
  yield {
    type: "content_block_delta",
    index: 0,
    delta: { type: "text_delta", text: "as far as it got", citations: null },
  };
  yield { type: "content_block_stop", index: 0 };
  yield {
    type: "message_delta",
    delta: { stop_reason: "max_tokens", stop_sequence: null },
    usage: { input_tokens: 10, output_tokens: 4 },
  };
  yield { type: "message_stop" };
};

const anthropicClient = {
  beta: {
    messages: {
      create: async () => createAnthropicOutputCeilingStream(),
    },
  },
} satisfies AnthropicMessagesClient;

const outputCeilingModel = {
  // The injected transport removes network nondeterminism; the installed
  // Anthropic adapter still maps provider events into TanStack lifecycle events.
  adapter: createAnthropicChatWithClient("claude-sonnet-4-6", anthropicClient),
  keySource: "instance",
  modelId: "claude-sonnet-4-6",
  modelOptions: {},
  provider: "anthropic",
} as ResolvedTanStackTextModel;

const generateAtOutputCeiling = async ({
  finishPolicy,
  terminalEvents,
}: {
  finishPolicy: TanStackTextFinishPolicy;
  terminalEvents: string[];
}) => {
  const boundModelIds: string[] = [];
  const middleware = {
    onError: () => {
      terminalEvents.push("error");
    },
    onFinish: (_context, { finishReason }) => {
      terminalEvents.push(`finish:${finishReason ?? "unknown"}`);
    },
  } satisfies ChatMiddleware;
  const middlewareFor = () => middleware;
  const forModel: TanStackAIAnalyticsCallbacks["forModel"] = (model) => {
    boundModelIds.push(model.modelId);
    return {
      captureError: () => undefined,
      captureUnsentEnd: () => undefined,
      openRequest: () => undefined,
      forModel,
      middlewareFor,
    };
  };

  return await generateTanStackTextForTask({
    dataClass: "public_corpus",
    analytics: {
      captureError: () => undefined,
      captureUnsentEnd: () => undefined,
      openRequest: () => undefined,
      forModel,
      middlewareFor,
    },
    caching: noCaching,
    finishPolicy,
    maxOutputTokens: TEST_OUTPUT_CEILING_TOKENS,
    organizationId: null,
    userId: null,
    admission: NO_ORGANIZATION_MODEL_DISPATCH,
    orgAIConfig: null,
    prompt: "Rewrite it.",
    resolveTextModel: () => outputCeilingModel,
    task: "chat",
    serviceTier: "standard",
    tenantWorkspaceIds: [],
  }).finally(() => {
    expect(boundModelIds).toEqual([outputCeilingModel.modelId]);
  });
};

const generateWithCancellation = async (cancelAt: CancellationPoint) => {
  const controller = new AbortController();
  // SAFETY: the adapter is the only part of the resolved model the real chat
  // loop reads on this path; the rest is bookkeeping this canary never routes
  // through a provider.
  const model = {
    adapter: createCancellingAdapter(controller, cancelAt),
    keySource: "instance",
    modelId: "cancelling",
    modelOptions: {},
    provider: "openai",
  } as ResolvedTanStackTextModel;

  return await generateTanStackTextForTask({
    dataClass: "public_corpus",
    abortSignal: controller.signal,
    caching: noCaching,
    finishPolicy: "require-complete",
    organizationId: null,
    userId: null,
    admission: NO_ORGANIZATION_MODEL_DISPATCH,
    orgAIConfig: null,
    prompt: "Rewrite it.",
    resolveTextModel: () => model,
    task: "chat",
    serviceTier: "standard",
    tenantWorkspaceIds: [],
  });
};

// The SDK's own normalizer is the source of truth for where a non-spec field
// lands on a public chunk. Pinning it here names the contract the reader in
// tanstack-ai-generate.ts depends on: when an SDK update stops moving the
// reason, this fails at the mapping, not at the next scheduled provider run.
describe("TanStack public chunk shape", () => {
  test("moves the finish reason off RUN_FINISHED into metadata.tanstack", () => {
    const [normalized] = normalizeStreamChunk({
      type: EventType.RUN_FINISHED,
      finishReason: "stop",
      runId: "run-1",
      threadId: "thread-1",
    });

    if (normalized?.type !== EventType.RUN_FINISHED) {
      throw new TypeError("normalizeStreamChunk changed the event type");
    }
    expect(normalized).not.toHaveProperty("finishReason");
    expect(normalized.metadata?.tanstack?.finishReason).toBe("stop");
  });
});

describe("TanStack completed-run canary", () => {
  test("a run that finished on stop satisfies a complete-output caller", async () => {
    const controller = new AbortController();
    // SAFETY: the adapter is the only part of the resolved model the real chat
    // loop reads on this path.
    const model = {
      adapter: createCancellingAdapter(controller, "after-finish"),
      keySource: "instance",
      modelId: "cancelling",
      modelOptions: {},
      provider: "openai",
    } as ResolvedTanStackTextModel;

    expect(
      await generateTanStackTextForTask({
        dataClass: "public_corpus",
        caching: noCaching,
        finishPolicy: "require-complete",
        organizationId: null,
        userId: null,
        admission: NO_ORGANIZATION_MODEL_DISPATCH,
        orgAIConfig: null,
        prompt: "Rewrite it.",
        resolveTextModel: () => model,
        task: "chat",
        serviceTier: "standard",
        tenantWorkspaceIds: [],
      }),
    ).toBe("half an answer");
  });
});

describe("TanStack cancellation canary", () => {
  test("a run cancelled mid-stream rejects instead of returning its prefix", async () => {
    const caught = await generateWithCancellation("mid-stream").then(
      () => undefined,
      (error: unknown) => error,
    );

    expect(caught).toMatchObject({ status: 502 });
  });

  test("a run that finished before the cancellation keeps its output", async () => {
    expect(await generateWithCancellation("after-finish")).toBe(
      "half an answer",
    );
  });
});

describe("TanStack output-ceiling canary", () => {
  test("returns partial text through a real chat run to an output-ceiling caller and finishes middleware at length", async () => {
    const terminalEvents: string[] = [];

    expect(
      await generateAtOutputCeiling({
        finishPolicy: "allow-output-ceiling",
        terminalEvents,
      }),
    ).toBe("as far as it got");
    expect(terminalEvents).toEqual(["finish:length"]);
  });

  test("lets a complete-output caller reject the same length finish", async () => {
    const terminalEvents: string[] = [];

    const failure = await generateAtOutputCeiling({
      finishPolicy: "require-complete",
      terminalEvents,
    }).then(
      () => undefined,
      (error: unknown) => error,
    );

    expect(failure).toMatchObject({ status: 502 });
    expect(terminalEvents).toEqual(["finish:length"]);
  });

  test("keeps a truncated structured-output run as an error", async () => {
    const drain = async () => {
      for await (const _event of streamTanStackObjectForTask({
        dataClass: "public_corpus",
        caching: noCaching,
        maxOutputTokens: TEST_OUTPUT_CEILING_TOKENS,
        organizationId: null,
        userId: null,
        admission: NO_ORGANIZATION_MODEL_DISPATCH,
        orgAIConfig: null,
        outputSchema: v.strictObject({ answer: v.string() }),
        prompt: "Extract the answer.",
        resolveTextModel: () => outputCeilingModel,
        task: "pdf",
        serviceTier: "standard",
        tenantWorkspaceIds: [],
      })) {
        continue;
      }
    };

    const failure = await drain().then(
      () => undefined,
      (error: unknown) => error,
    );

    expect(failure).toMatchObject({ code: "max_tokens", status: 502 });
  });
});

describe("TanStack Anthropic abort canary", () => {
  type RequestEnding =
    | {
        event: typeof SERVER_ANALYTICS_EVENTS.aiGenerationCancelled;
        attempts: number;
      }
    | {
        event: typeof SERVER_ANALYTICS_EVENTS.aiGenerationFailed;
        failure_origin: "model_run";
        attempts: number;
      }
    | {
        event: typeof SERVER_ANALYTICS_EVENTS.aiGenerationFailed;
        failure_origin: "outside_run";
      };

  // The Anthropic SDK rejects a call whose signal fired with its own
  // `APIUserAbortError`, which carries no reason; the adapter reports it
  // in-band (a stream) or as a new error (structured output). The engine
  // reads the request's signal, not that error, so the run still ends as
  // the abort says.
  const ANTHROPIC_ABORTS = [
    {
      signal: "cancellation",
      reason: () => new DOMException("The caller left", "AbortError"),
      ending: {
        event: SERVER_ANALYTICS_EVENTS.aiGenerationCancelled,
        attempts: 1,
      },
      failureKinds: [],
    },
    {
      signal: "deadline",
      reason: () => new DOMException("The deadline passed", "TimeoutError"),
      ending: {
        event: SERVER_ANALYTICS_EVENTS.aiGenerationFailed,
        failure_origin: "model_run",
        attempts: 1,
      },
      failureKinds: ["deadline_exceeded"],
    },
  ] as const;
  test.each(
    (["text", "object"] as const).flatMap((path) =>
      ANTHROPIC_ABORTS.map((abort) => ({ path, ...abort })),
    ),
  )(
    "a $signal the Anthropic SDK reports as its own abort ends a $path request as the abort says",
    async ({ path, reason, ending, failureKinds }) => {
      const events: ServerAnalyticsCaptureParams[] = [];
      const family = createTanStackAIAnalyticsCallbacks({
        dataClass: "customer",
        analytics: {
          capture: (event) => {
            events.push(event);
          },
          flush: async () => undefined,
          identifyOrganizationGroup: () => undefined,
        },
        feature: "test.anthropic-abort",
        modelTier: MANAGED_MODEL_TIER.standard,
        traceId: "trace-anthropic-abort",
      });
      const controller = new AbortController();
      const client = asTestRaw<AnthropicMessagesClient>({
        beta: {
          messages: {
            create: async () => {
              controller.abort(reason());
              await Promise.resolve();
              throw new APIUserAbortError();
            },
          },
        },
      });
      const anthropicModel = asTestRaw<ResolvedTanStackTextModel>({
        adapter: createAnthropicChatWithClient("claude-opus-4-6", client),
        keySource: "instance",
        modelId: "claude-opus-4-6",
        modelOptions: {},
        provider: "anthropic",
      });
      const request = {
        abortSignal: controller.signal,
        admission: NO_ORGANIZATION_MODEL_DISPATCH,
        analytics: family,
        caching: noCaching,
        dataClass: "customer",
        finishPolicy: "require-complete",
        managedAIResidency: "eu",
        organizationId: null,
        orgAIConfig: null,
        prompt: "Say hello.",
        resolveTextModel: () => anthropicModel,
        serviceTier: "standard",
        task: "chat",
        tenantWorkspaceIds: [],
        userId: null,
      } as const;

      const run = async () => {
        switch (path) {
          case "text":
            return await generateTanStackTextForTask(request);
          case "object":
            return await generateTanStackObjectForTask({
              ...request,
              outputSchema: v.strictObject({ answer: v.string() }),
            });
          default:
            path satisfies never;
            return panic("Unhandled request path");
        }
      };
      const failure = await run().then(
        () => panic("Expected the request to fail"),
        (error: unknown) => error,
      );
      family.captureError(failure);

      expect(
        // Every other captured event (call records, exceptions) is left out.
        events.flatMap((captured): RequestEnding[] => {
          if (
            captured.event === SERVER_ANALYTICS_EVENTS.aiGenerationCancelled
          ) {
            return [
              { event: captured.event, attempts: captured.properties.attempts },
            ];
          }
          if (captured.event !== SERVER_ANALYTICS_EVENTS.aiGenerationFailed) {
            return [];
          }
          return captured.properties.failure_origin === "model_run"
            ? [
                {
                  event: captured.event,
                  failure_origin: captured.properties.failure_origin,
                  attempts: captured.properties.attempts,
                },
              ]
            : [
                {
                  event: captured.event,
                  failure_origin: captured.properties.failure_origin,
                },
              ];
        }),
      ).toEqual([ending]);
      expect(
        events.flatMap((captured) =>
          captured.event === SERVER_ANALYTICS_EVENTS.aiGenerationFailed
            ? [captured.properties.failure_kind]
            : [],
        ),
      ).toEqual([...failureKinds]);
    },
  );
});
