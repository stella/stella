import type {
  AnyTextAdapter,
  ChatMiddlewareContext,
  StreamChunk,
  TokenUsage,
} from "@tanstack/ai";
import { EventType, toolDefinition } from "@tanstack/ai";
import { panic } from "better-result";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";
import * as fc from "fast-check";

import { PROVIDER_SETUP_ERROR_CODE } from "@stll/api-contract/provider-setup";
import { assertProperty } from "@stll/property-testing";
import { rejectionOf } from "@stll/property-testing/rejection";
import { createTestState } from "@stll/test-state";

import { env } from "@/api/env";
import type { OrgAIConfig } from "@/api/lib/ai-config";
import { toSafeId } from "@/api/lib/branded-types";
import {
  generateChatObject,
  streamChatChunks,
  streamChatObject,
} from "@/api/lib/chat/tanstack-chat-runtime";
import { withProviderRequest } from "@/api/lib/errors/provider-request";
import { sendThrough } from "@/api/lib/tanstack-ai-generate";
import { tokenUsageFromTerminalChunk } from "@/api/lib/tanstack-ai-usage";
import { MANAGED_MODEL_TIER } from "@/api/lib/usage/managed-model-tier";
import { PROVIDER_SETUP_ERROR_FIXTURES } from "@/api/tests/fixtures/provider-setup-errors";
import {
  openTestSend,
  unrecordedRequestScope,
} from "@/api/tests/helpers/provider-send";
import { createScopedDbMock } from "@/api/tests/scoped-db-mock";

import { SERVER_ANALYTICS_EVENTS } from "./server-analytics";
import type { ServerAnalytics } from "./server-analytics";
import type { TanStackAIAnalyticsCallbacks } from "./tanstack-ai";

// The static imports above already parsed the environment, so the instance
// deployment these tests meter on is pinned on the parsed config: a write to
// `process.env` here would leave the outcome to whatever `.env` the run loads.
const configState = createTestState({ file: import.meta.path, config: env });
configState.setConfig("AI_PROVIDER", "openai");
configState.setConfig("OPENAI_API_KEY", "test-openai-instance-key");
configState.setConfig("REQUIRE_PERSONAL_AI_KEY", false);

const loadTanStackAIAnalytics = async () => await import("./tanstack-ai");

const orgId = toSafeId<"organization">("org_tanstack_analytics");
const userId = toSafeId<"user">("user_tanstack_analytics");
const workspaceId = toSafeId<"workspace">("workspace_tanstack_analytics");

const usage = {
  promptTokens: 1_000_000,
  completionTokens: 0,
  totalTokens: 1_000_000,
} satisfies TokenUsage;

const createOpenAIOrgAIConfig = (): OrgAIConfig => ({
  providers: [
    {
      apiKey: "test-openai-org-key",
      provider: "openai",
    },
  ],
  overrideModels: {
    chat: { provider: "openai", modelId: "gpt-5.4-mini" },
    fast: { provider: "openai", modelId: "gpt-6-luna" },
    pdf: { provider: "openai", modelId: "gpt-5.4" },
    reasoning: { provider: "openai", modelId: "gpt-5.4" },
  },
  decision: null,
});

const createAnthropicOrgAIConfig = (): OrgAIConfig => ({
  providers: [
    {
      apiKey: "test-anthropic-org-key",
      provider: "anthropic",
    },
  ],
  overrideModels: {
    chat: { provider: "anthropic", modelId: "claude-sonnet-5" },
    fast: { provider: "anthropic", modelId: "claude-sonnet-5" },
    pdf: { provider: "anthropic", modelId: "claude-sonnet-5" },
    reasoning: { provider: "anthropic", modelId: "claude-sonnet-5" },
  },
  decision: null,
});

const createMiddlewareContext = ({
  deferred = [],
  emitted = [],
  iteration = 0,
  modelOptions,
  runId = "run_1",
}: {
  deferred?: Promise<unknown>[];
  emitted?: StreamChunk[];
  iteration?: number;
  modelOptions?: Record<string, unknown>;
  runId?: string;
} = {}): ChatMiddlewareContext => ({
  activity: "chat",
  requestId: "request_1",
  streamId: "stream_1",
  runId,
  threadId: "thread_1",
  phase: "modelStream",
  iteration,
  chunkIndex: 0,
  callMetadata: {},
  abort: () => undefined,
  retry: () => undefined,
  // The engine pushes CUSTOM chunks onto the stream through this; the
  // analytics callbacks under test only read the context.
  emitCustomEvent: () => undefined,
  // As the engine does: the definition checks the content and builds the
  // ACTIVITY_SNAPSHOT chunk, which joins the stream.
  emitActivity: (definition, id, content) => {
    emitted.push(definition.snapshot(id, content));
  },
  context: undefined,
  defer: (promise) => {
    deferred.push(promise);
  },
  provider: "openai",
  model: "gpt-5.4-mini",
  source: "server",
  streaming: true,
  systemPrompts: [],
  options: undefined,
  modelOptions,
  messageCount: 1,
  hasTools: true,
  currentMessageId: null,
  accumulatedContent: "",
  messages: [],
  createId: (prefix) => `${prefix}_1`,
  // The capability registry and accessors are part of TanStack's middleware
  // context contract, but the analytics callbacks under test read only the
  // plain context fields above, never the capability machinery.
  // SAFETY: stub registry; `CapabilityRegistry` is not publicly constructible
  // and the hooks never touch `capabilities`/`get`/`getOptional`/`provide`.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  capabilities: {} as unknown as ChatMiddlewareContext["capabilities"],
  get: () => {
    throw new Error("capability access is not exercised in these tests");
  },
  getOptional: () => undefined,
  provide: () => undefined,
});

const recordedUsageLedger = () => {
  const inserted = Promise.withResolvers<unknown>();
  const insertedRows: unknown[] = [];
  const { safeDb } = createScopedDbMock({
    select: () => ({
      from: () => ({
        where: () => ({
          limit: async () => [
            {
              currentPeriodEnd: new Date("2026-07-01T00:00:00.000Z"),
              currentPeriodStart: new Date("2026-06-01T00:00:00.000Z"),
              status: "active",
            },
          ],
          for: async () => [{ id: workspaceId }],
        }),
      }),
    }),
    insert: () => ({
      values: (values: unknown) => {
        insertedRows.push(values);
        inserted.resolve(values);
        return {
          onConflictDoNothing: () => ({
            returning: async () => [{ id: "usage_event_1" }],
          }),
        };
      },
    }),
  });
  return { insertedRows, safeDb, firstRow: inserted.promise };
};

describe("createTanStackAIAnalyticsCallbacks", () => {
  test("records the matter of a desktop answer without charging the plan", async () => {
    const { createTanStackAIAnalyticsCallbacks } =
      await loadTanStackAIAnalytics();
    const { safeDb, firstRow } = recordedUsageLedger();
    const callbacks = createTanStackAIAnalyticsCallbacks({
      modelTier: MANAGED_MODEL_TIER.standard,
      dataClass: "customer",
      analytics: {
        capture: () => undefined,
        flush: async () => undefined,
        identifyOrganizationGroup: () => undefined,
      },
      feature: "chat.thread_recap",
      modelTask: "short-text",
      traceId: "trace_desktop",
      usageMetering: {
        organizationId: orgId,
        userId,
        workspaceId,
        safeDb,
        serviceTier: "standard",
        actionType: "chat",
      },
    });
    const { desktopUsageFromMessage } =
      await import("@/api/lib/usage/desktop-usage");
    callbacks.captureDesktopGeneration?.({
      harness: "local",
      model: "local-model",
      usage: desktopUsageFromMessage({
        type: "run.event",
        chunk: {
          type: EventType.RUN_FINISHED,
          runId: "run_1",
          threadId: "thread",
          usage: [
            {
              inputTokens: 32,
              outputTokens: 7,
              totalTokens: 39,
              cachedInputTokens: 10,
            },
          ],
        },
      }),
      runId: "run_1",
      latencyMs: 200,
    });
    expect(await firstRow).toMatchObject({
      workspaceId,
      userId,
      organizationId: orgId,
      modelProvider: "desktop",
      modelId: null,
      idempotencyKey: "desktop:run_1",
      unitsConsumed: 0,
      rawUsageMicroUnits: null,
      inputTokens: 32,
      outputTokens: 7,
      cacheReadTokens: 10,
      reasoningTokens: null,
    });
  });

  test("captures completion events from TanStack middleware hooks", async () => {
    const { createTanStackAIAnalyticsCallbacks } =
      await loadTanStackAIAnalytics();
    const events: Parameters<ServerAnalytics["capture"]>[0][] = [];
    const analytics: ServerAnalytics = {
      capture: (event) => {
        events.push(event);
      },
      flush: async () => undefined,
      identifyOrganizationGroup: () => undefined,
    };
    const callbacks = createTanStackAIAnalyticsCallbacks({
      usageMetering: "no_organization",
      modelTier: MANAGED_MODEL_TIER.standard,
      dataClass: "public_corpus",
      analytics,
      distinctId: "user_123",
      feature: "chat.stream",
      orgAIConfig: createOpenAIOrgAIConfig(),
      properties: { workspace_id: "workspace_safe", unsafe: "drop" },
      traceId: "trace_complete",
    });
    const ctx = createMiddlewareContext();
    const send = openTestSend();
    const middleware = callbacks.middlewareFor(send.attempt);

    await middleware.onIteration?.(ctx, {
      iteration: 0,
      messageId: "msg_1",
    });
    // The engine reports a call's usage after its terminal chunk.
    await middleware.onChunk?.(ctx, {
      type: EventType.RUN_FINISHED,
      runId: ctx.runId,
      threadId: ctx.threadId,
      finishReason: "tool_calls",
    });
    await middleware.onUsage?.(ctx, usage);
    await middleware.onAfterToolCall?.(ctx, {
      duration: 10,
      ok: true,
      result: { ok: true },
      tool: undefined,
      toolCall: {
        id: "tool_1",
        type: "function",
        function: { name: "search", arguments: "{}" },
      },
      toolCallId: "tool_1",
      toolName: "search",
    });
    // The generation event belongs to the model call, not the run: it is
    // already captured before the terminal hook.
    expect(
      events.filter(
        (event) => event.event === SERVER_ANALYTICS_EVENTS.aiGeneration,
      ),
    ).toHaveLength(1);
    await middleware.onFinish?.(ctx, {
      content: "Done",
      duration: 4200,
      finishReason: "stop",
      usage,
    });
    // The request records its end when its scope lets go of the send.
    await send.end({ type: "returned" });

    expect(events).toHaveLength(2);
    const generation = events.find(
      (event) => event.event === SERVER_ANALYTICS_EVENTS.aiGeneration,
    );
    expect(generation).toMatchObject({
      distinctId: "user_123",
      properties: {
        $ai_input_tokens: usage.promptTokens,
        $ai_model: "gpt-5.4-mini",
        $ai_output_tokens: usage.completionTokens,
        $ai_provider: "openai",
        $ai_span_id: "run_1:0",
        $ai_trace_id: "trace_complete",
        feature: "chat.stream",
      },
    });
    // Privacy mode by construction: the standard event never carries prompt
    // or completion content.
    expect(generation?.properties).not.toHaveProperty("$ai_input");
    expect(generation?.properties).not.toHaveProperty("$ai_output_choices");
    const completed = events.find(
      (event) => event.event === SERVER_ANALYTICS_EVENTS.aiGenerationCompleted,
    );
    expect(completed).toMatchObject({
      distinctId: "user_123",
      event: SERVER_ANALYTICS_EVENTS.aiGenerationCompleted,
      properties: {
        feature: "chat.stream",
        model: "gpt-5.4-mini",
        model_key_source: "byok",
        provider: "openai",
        tool_count_bucket: "1",
        workspace_id: "workspace_safe",
      },
    });
    expect(completed?.properties).not.toHaveProperty("unsafe");
  });

  test("groups events by the analytics organization without usage metering", async () => {
    const { createTanStackAIAnalyticsCallbacks } =
      await loadTanStackAIAnalytics();
    const events: Parameters<ServerAnalytics["capture"]>[0][] = [];
    const analytics: ServerAnalytics = {
      capture: (event) => {
        events.push(event);
      },
      flush: async () => undefined,
      identifyOrganizationGroup: () => undefined,
    };
    // Org-scoped but unmetered (fixed-cost feature): the analytics-only
    // organization id must group generation, completion, and failure events
    // exactly like the metering-derived id does.
    const callbacks = createTanStackAIAnalyticsCallbacks({
      usageMetering: "no_organization",
      modelTier: MANAGED_MODEL_TIER.standard,
      dataClass: "public_corpus",
      analytics,
      feature: "case-law.analysis",
      organizationId: orgId,
      orgAIConfig: createOpenAIOrgAIConfig(),
      properties: { jurisdiction: "CZE" },
      traceId: "trace_grouped",
    });
    const ctx = createMiddlewareContext();

    // No metering: the generation event still fires from usage.
    const send = openTestSend();
    const middleware = callbacks.middlewareFor(send.attempt);
    await middleware.onUsage?.(ctx, usage);
    await middleware.onFinish?.(ctx, {
      content: "Done",
      duration: 4200,
      finishReason: "stop",
      usage,
    });
    await send.end({ type: "returned" });
    callbacks.captureError(new Error("boom"));

    const eventNames = events.map((event) => event.event);
    expect(eventNames).toContain(SERVER_ANALYTICS_EVENTS.aiGeneration);
    expect(eventNames).toContain(SERVER_ANALYTICS_EVENTS.aiGenerationCompleted);
    for (const event of events) {
      expect(event.groups).toEqual({ organization: orgId });
    }
    // `jurisdiction` is a newly allowlisted safe property and must survive
    // into the completed event.
    const completed = events.find(
      (event) => event.event === SERVER_ANALYTICS_EVENTS.aiGenerationCompleted,
    );
    expect(completed?.properties).toMatchObject({ jurisdiction: "CZE" });
  });

  test.each(["chat", "short-text"] as const)(
    "records %s usage through TanStack deferred side effects",
    async (modelTask) => {
      const { createTanStackAIAnalyticsCallbacks } =
        await loadTanStackAIAnalytics();
      const periodStart = new Date("2026-06-01T00:00:00.000Z");
      const periodEnd = new Date("2026-07-01T00:00:00.000Z");
      const insertedRows: unknown[] = [];
      const tx = {
        select: () => ({
          from: () => ({
            where: () => ({
              limit: async () => [
                {
                  currentPeriodEnd: periodEnd,
                  currentPeriodStart: periodStart,
                  status: "active",
                },
              ],
              for: async () => [{ id: workspaceId }],
            }),
          }),
        }),
        insert: () => ({
          values: (values: unknown) => {
            insertedRows.push(values);
            return {
              onConflictDoNothing: () => ({
                returning: async () => [{ id: "usage_event_1" }],
              }),
            };
          },
        }),
      };
      const { safeDb } = createScopedDbMock(tx);
      const analytics: ServerAnalytics = {
        capture: () => undefined,
        flush: async () => undefined,
        identifyOrganizationGroup: () => undefined,
      };
      const callbacks = createTanStackAIAnalyticsCallbacks({
        modelTier: MANAGED_MODEL_TIER.standard,
        dataClass: "public_corpus",
        analytics,
        feature: "chat.stream",
        modelTask,
        traceId: "trace_usage",
        usageMetering: {
          actionType: "chat",
          organizationId: orgId,
          safeDb,
          serviceTier: "standard",
          userId,
          workspaceId,
        },
      });
      const deferred: Promise<unknown>[] = [];

      await callbacks
        .middlewareFor(openTestSend().attempt)
        .onUsage?.(createMiddlewareContext({ deferred }), usage);
      await callbacks
        .middlewareFor(openTestSend().attempt)
        .onUsage?.(createMiddlewareContext({ deferred, iteration: 1 }), usage);
      await callbacks
        .middlewareFor(openTestSend().attempt)
        .onUsage?.(
          createMiddlewareContext({ deferred, runId: "run_2" }),
          usage,
        );
      // A retry starts a new send with the same run id and first usage index.
      await callbacks
        .middlewareFor(openTestSend().attempt)
        .onFinish?.(createMiddlewareContext(), {
          content: "Done",
          duration: 4200,
          finishReason: "stop",
          usage,
        });
      await callbacks
        .middlewareFor(openTestSend().attempt)
        .onUsage?.(createMiddlewareContext({ deferred }), usage);
      await Promise.all(deferred);

      expect(insertedRows).toHaveLength(4);
      expect(insertedRows[3]).toMatchObject({ unitsConsumed: 0 });
      expect(insertedRows[3]).not.toEqual(insertedRows[0]);
      expect(JSON.stringify(insertedRows)).not.toContain("run_1");
      expect(insertedRows[0]).toEqual(
        expect.objectContaining({
          actionType: "chat",
          isByok: false,
          idempotencyKey: expect.stringMatching(/^generation:[0-9a-f-]+$/u),
          modelRole: modelTask,
          organizationId: orgId,
          periodEnd,
          periodStart,
          serviceTier: "standard",
          traceId: "trace_usage",
          userId,
          workspaceId,
        }),
      );
      expect(insertedRows[1]).toMatchObject({
        idempotencyKey: expect.stringMatching(/^generation:[0-9a-f-]+$/u),
        traceId: "trace_usage",
      });
      expect(insertedRows[2]).toMatchObject({
        idempotencyKey: expect.stringMatching(/^generation:[0-9a-f-]+$/u),
        traceId: "trace_usage",
      });
    },
  );

  test("meters an Anthropic warm cache from canonical total input", async () => {
    const { createTanStackAIAnalyticsCallbacks } =
      await loadTanStackAIAnalytics();
    const insertedRows: unknown[] = [];
    const tx = {
      select: () => ({
        from: () => ({
          where: () => ({
            limit: async () => [
              {
                currentPeriodEnd: new Date("2026-07-01T00:00:00.000Z"),
                currentPeriodStart: new Date("2026-06-01T00:00:00.000Z"),
                status: "active",
              },
            ],
            for: async () => [{ id: workspaceId }],
          }),
        }),
      }),
      insert: () => ({
        values: (values: unknown) => {
          insertedRows.push(values);
          return {
            onConflictDoNothing: () => ({
              returning: async () => [{ id: "usage_event_1" }],
            }),
          };
        },
      }),
    };
    const { safeDb } = createScopedDbMock(tx);
    const callbacks = createTanStackAIAnalyticsCallbacks({
      modelTier: MANAGED_MODEL_TIER.standard,
      dataClass: "public_corpus",
      analytics: {
        capture: () => undefined,
        flush: async () => undefined,
        identifyOrganizationGroup: () => undefined,
      },
      feature: "chat.stream",
      modelTask: "chat",
      orgAIConfig: createAnthropicOrgAIConfig(),
      traceId: "trace_anthropic_warm_cache",
      usageMetering: {
        actionType: "chat",
        organizationId: orgId,
        safeDb,
        serviceTier: "standard",
        userId,
        workspaceId,
      },
    });
    const deferred: Promise<unknown>[] = [];

    // TanStack includes both cache operations in canonical promptTokens.
    await callbacks
      .middlewareFor(openTestSend().attempt)
      .onUsage?.(createMiddlewareContext({ deferred }), {
        completionTokens: 1538,
        promptTokens: 46_503,
        promptTokensDetails: { cachedTokens: 45_082, cacheWriteTokens: 1204 },
        totalTokens: 48_041,
      });
    await Promise.all(deferred);

    expect(insertedRows).toHaveLength(1);
    // 217 uncached at 200_000/MTok = 44, 1204 cache-write at
    // 250_000/MTok = 301, 45_082 cache-read at 20_000/MTok = 902, and
    // 1538 output at 1_000_000/MTok = 1538.
    expect(insertedRows[0]).toMatchObject({
      isByok: true,
      rawUsageMicroUnits: 44 + 301 + 902 + 1538,
    });
  });

  test("survives a faulty usage payload without rejecting the stream hook", async () => {
    const { createTanStackAIAnalyticsCallbacks } =
      await loadTanStackAIAnalytics();
    const insertedRows: unknown[] = [];
    const tx = {
      insert: () => ({
        values: (values: unknown) => {
          insertedRows.push(values);
          return {
            onConflictDoNothing: () => ({
              returning: async () => [{ id: "usage_event_1" }],
            }),
          };
        },
      }),
    };
    const { safeDb } = createScopedDbMock(tx);
    const callbacks = createTanStackAIAnalyticsCallbacks({
      modelTier: MANAGED_MODEL_TIER.standard,
      dataClass: "public_corpus",
      analytics: {
        capture: () => undefined,
        flush: async () => undefined,
        identifyOrganizationGroup: () => undefined,
      },
      feature: "chat.stream",
      modelTask: "chat",
      orgAIConfig: createOpenAIOrgAIConfig(),
      traceId: "trace_poisoned_usage",
      usageMetering: {
        actionType: "chat",
        organizationId: orgId,
        safeDb,
        serviceTier: "standard",
        userId,
        workspaceId,
      },
    });
    const deferred: Promise<unknown>[] = [];
    // Stands in for any future metering bug: reading the payload throws.
    const poisonedUsage = Object.defineProperty(
      { completionTokens: 0, promptTokens: 0, totalTokens: 0 },
      "promptTokens",
      {
        get: (): number => {
          throw new Error("poisoned usage payload");
        },
      },
    ) satisfies TokenUsage;

    // The hook is called from inside the provider stream: a metering
    // fault must be swallowed and reported, never propagated.
    expect(() => {
      void callbacks
        .middlewareFor(openTestSend().attempt)
        .onUsage?.(createMiddlewareContext({ deferred }), poisonedUsage);
    }).not.toThrow();
    await Promise.all(deferred);
    expect(insertedRows).toHaveLength(0);
  });

  test("rates consumption against the explicitly selected model", async () => {
    const { createTanStackAIAnalyticsCallbacks } =
      await loadTanStackAIAnalytics();
    const { usageUnitsFromTokens } = await import("@/api/lib/usage/unit-model");
    const periodStart = new Date("2026-06-01T00:00:00.000Z");
    const periodEnd = new Date("2026-07-01T00:00:00.000Z");
    const insertedRows: unknown[] = [];
    const tx = {
      select: () => ({
        from: () => ({
          where: () => ({
            limit: async () => [
              {
                currentPeriodEnd: periodEnd,
                currentPeriodStart: periodStart,
                status: "active",
              },
            ],
            for: async () => [{ id: workspaceId }],
          }),
        }),
      }),
      insert: () => ({
        values: (values: unknown) => {
          insertedRows.push(values);
          return {
            onConflictDoNothing: () => ({
              returning: async () => [{ id: "usage_event_1" }],
            }),
          };
        },
      }),
    };
    const { safeDb } = createScopedDbMock(tx);
    const events: Parameters<ServerAnalytics["capture"]>[0][] = [];
    const analytics: ServerAnalytics = {
      capture: (event) => {
        events.push(event);
      },
      flush: async () => undefined,
      identifyOrganizationGroup: () => undefined,
    };
    const callbacks = createTanStackAIAnalyticsCallbacks({
      modelTier: MANAGED_MODEL_TIER.standard,
      dataClass: "public_corpus",
      analytics,
      feature: "chat.stream",
      modelTask: "chat",
      orgAIConfig: createOpenAIOrgAIConfig(),
      selectedModelId: "openai::gpt-5.6",
      traceId: "trace_selected_model",
      usageMetering: {
        actionType: "chat",
        organizationId: orgId,
        safeDb,
        serviceTier: "standard",
        userId,
        workspaceId,
      },
    });
    const deferred: Promise<unknown>[] = [];

    await callbacks
      .middlewareFor(openTestSend().attempt)
      .onUsage?.(createMiddlewareContext({ deferred }), usage);
    await callbacks
      .middlewareFor(openTestSend().attempt)
      .onFinish?.(createMiddlewareContext(), {
        content: "Done",
        duration: 4200,
        finishReason: "stop",
        usage,
      });
    await Promise.all(deferred);

    const ratedMicroUnits = (modelId: string) =>
      usageUnitsFromTokens({
        actionType: "chat",
        isByok: true,
        modelId,
        outputTokens: usage.completionTokens,
        serviceTier: "standard",
        uncachedInputTokens: usage.promptTokens,
      }).rawUsageMicroUnits;

    // The org config's chat role default is gpt-5.4-mini: metering and
    // analytics must both name the model that actually served the turn.
    expect(ratedMicroUnits("gpt-5.6")).not.toBe(
      ratedMicroUnits("gpt-5.4-mini"),
    );
    expect(insertedRows).toHaveLength(1);
    expect(insertedRows[0]).toMatchObject({
      rawUsageMicroUnits: ratedMicroUnits("gpt-5.6"),
    });
    expect(events[0]?.properties).toMatchObject({
      $ai_model: "gpt-5.6",
      $ai_provider: "openai",
    });
  });

  test("records an organization's own deployment model unpriced", async () => {
    const { createTanStackAIAnalyticsCallbacks } =
      await loadTanStackAIAnalytics();
    const { installRecordingAnalytics } =
      await import("@/api/tests/helpers/recording-telemetry");
    const insertedRows: unknown[] = [];
    const { safeDb } = createScopedDbMock({
      select: () => ({
        from: () => ({
          where: () => ({
            limit: async () => [
              {
                currentPeriodEnd: new Date("2026-07-01T00:00:00.000Z"),
                currentPeriodStart: new Date("2026-06-01T00:00:00.000Z"),
                status: "active",
              },
            ],
            for: async () => [{ id: workspaceId }],
          }),
        }),
      }),
      // No update: a lane counter write would fail the settlement.
      insert: () => ({
        values: (values: unknown) => {
          insertedRows.push(values);
          return {
            onConflictDoNothing: () => ({
              returning: async () => [{ id: "usage_event_1" }],
            }),
          };
        },
      }),
    });
    const callbacks = createTanStackAIAnalyticsCallbacks({
      modelTier: MANAGED_MODEL_TIER.standard,
      dataClass: "public_corpus",
      analytics: {
        capture: () => undefined,
        flush: async () => undefined,
        identifyOrganizationGroup: () => undefined,
      },
      feature: "chat.stream",
      modelTask: "chat",
      orgAIConfig: {
        providers: [
          {
            provider: "openai_compatible",
            baseURL: "https://models.example.test/v1",
            models: [
              {
                id: "org-llama-70b",
                toolCalling: "supported",
                replyStart: "answer",
                contextWindowTokens: 32_768,
              },
            ],
          },
        ],
        overrideModels: {
          chat: { provider: "openai_compatible", modelId: "org-llama-70b" },
        },
        decision: null,
      },
      traceId: "trace_deployment_model",
      usageMetering: {
        actionType: "chat",
        lane: "allowance",
        organizationId: orgId,
        safeDb,
        serviceTier: "standard",
        userId,
        workspaceId,
      },
    });
    const deferred: Promise<unknown>[] = [];
    const recording = installRecordingAnalytics();

    try {
      await callbacks
        .middlewareFor(openTestSend().attempt)
        .onUsage?.(createMiddlewareContext({ deferred }), usage);
      await Promise.all(deferred);

      expect(insertedRows).toEqual([
        expect.objectContaining({
          isByok: true,
          rawUsageMicroUnits: null,
          unitsConsumed: 0,
        }),
      ]);
      expect(recording.exceptions()).toEqual([]);
    } finally {
      recording.restore();
    }
  });

  test("rates interleaved requests against their bound models without changing shared callbacks", async () => {
    const { createTanStackAIAnalyticsCallbacks } =
      await loadTanStackAIAnalytics();
    const { usageUnitsFromTokens } = await import("@/api/lib/usage/unit-model");
    const insertedRows: unknown[] = [];
    const { safeDb } = createScopedDbMock({
      select: () => ({
        from: () => ({
          where: () => ({
            limit: async () => [
              {
                currentPeriodEnd: new Date("2026-07-01T00:00:00.000Z"),
                currentPeriodStart: new Date("2026-06-01T00:00:00.000Z"),
                status: "active",
              },
            ],
            for: async () => [{ id: workspaceId }],
          }),
        }),
      }),
      insert: () => ({
        values: (values: unknown) => {
          insertedRows.push(values);
          return {
            onConflictDoNothing: () => ({
              returning: async () => [{ id: "usage_event_1" }],
            }),
          };
        },
      }),
    });
    const events: Parameters<ServerAnalytics["capture"]>[0][] = [];
    const callbacks = createTanStackAIAnalyticsCallbacks({
      modelTier: MANAGED_MODEL_TIER.standard,
      dataClass: "public_corpus",
      analytics: {
        capture: (event) => {
          events.push(event);
        },
        flush: async () => undefined,
        identifyOrganizationGroup: () => undefined,
      },
      feature: "structured.answer",
      modelTask: "chat",
      orgAIConfig: createOpenAIOrgAIConfig(),
      traceId: "trace_bound_models",
      usageMetering: {
        actionType: "chat",
        organizationId: orgId,
        safeDb,
        serviceTier: "standard",
        userId,
        workspaceId,
      },
    });
    const deferred: Promise<unknown>[] = [];
    const originalContext = createMiddlewareContext({
      deferred,
      runId: "original",
    });
    // Prime the shared callback's cached primary identity before binding.
    await callbacks
      .middlewareFor(openTestSend().attempt)
      .onUsage?.(originalContext, usage);
    const fallback = callbacks.forModel({
      keySource: "instance",
      modelId: "claude-sonnet-5",
      provider: "anthropic",
    });
    const primary = callbacks.forModel({
      keySource: "byok",
      modelId: "gpt-5.6",
      provider: "openai",
    });
    await fallback
      .middlewareFor(openTestSend().attempt)
      .onUsage?.(
        createMiddlewareContext({ deferred, runId: "fallback" }),
        usage,
      );
    await primary
      .middlewareFor(openTestSend().attempt)
      .onUsage?.(
        createMiddlewareContext({ deferred, runId: "primary" }),
        usage,
      );
    await callbacks
      .middlewareFor(openTestSend().attempt)
      .onUsage?.(
        createMiddlewareContext({ deferred, runId: "original", iteration: 1 }),
        usage,
      );
    await Promise.all(deferred);

    const expectedModels = [
      { modelId: "gpt-5.4-mini", provider: "openai", isByok: true },
      { modelId: "claude-sonnet-5", provider: "anthropic", isByok: false },
      { modelId: "gpt-5.6", provider: "openai", isByok: true },
      { modelId: "gpt-5.4-mini", provider: "openai", isByok: true },
    ];
    const generations = events.filter(
      (event) => event.event === SERVER_ANALYTICS_EVENTS.aiGeneration,
    );
    expect(insertedRows).toHaveLength(expectedModels.length);
    expect(generations).toHaveLength(expectedModels.length);
    const expectedRates = expectedModels.map(({ modelId, isByok }) =>
      usageUnitsFromTokens({
        actionType: "chat",
        isByok,
        modelId,
        outputTokens: usage.completionTokens,
        serviceTier: "standard",
        uncachedInputTokens: usage.promptTokens,
      }),
    );
    expect(expectedRates[0]?.rawUsageMicroUnits).not.toBe(
      expectedRates[1]?.rawUsageMicroUnits,
    );
    for (const [index, model] of expectedModels.entries()) {
      expect(insertedRows[index]).toMatchObject({
        ...expectedRates[index],
        isByok: model.isByok,
        organizationId: orgId,
        traceId: "trace_bound_models",
      });
      expect(generations[index]).toMatchObject({
        groups: { organization: orgId },
        properties: {
          $ai_model: model.modelId,
          $ai_provider: model.provider,
        },
      });
    }
    expect(fallback.usageMetering).toBe(callbacks.usageMetering);
  });

  test("records a role's usage under the role, at the role's model or the bound one", async () => {
    const { createTanStackAIAnalyticsCallbacks } =
      await loadTanStackAIAnalytics();
    const { usageUnitsFromTokens } = await import("@/api/lib/usage/unit-model");
    const ratedMicroUnits = (modelId: string) =>
      usageUnitsFromTokens({
        actionType: "chat",
        isByok: true,
        modelId,
        outputTokens: usage.completionTokens,
        serviceTier: "standard",
        uncachedInputTokens: usage.promptTokens,
      }).rawUsageMicroUnits;
    // Three distinct rates, so rating the wrong model fails below.
    expect(
      new Set(["gpt-6-luna", "gpt-5.4-mini", "gpt-5.6"].map(ratedMicroUnits))
        .size,
    ).toBe(3);
    const insertedRows: unknown[] = [];
    const { safeDb } = createScopedDbMock({
      select: () => ({
        from: () => ({
          where: () => ({
            limit: async () => [
              {
                currentPeriodEnd: new Date("2026-07-01T00:00:00.000Z"),
                currentPeriodStart: new Date("2026-06-01T00:00:00.000Z"),
                status: "active",
              },
            ],
            for: async () => [{ id: workspaceId }],
          }),
        }),
      }),
      insert: () => ({
        values: (values: unknown) => {
          insertedRows.push(values);
          return {
            onConflictDoNothing: () => ({
              returning: async () => [{ id: "usage_event_1" }],
            }),
          };
        },
      }),
    });
    const events: Parameters<ServerAnalytics["capture"]>[0][] = [];
    // No browsing pick: the role runs on the org's fast model (gpt-6-luna),
    // which differs from the chat model a task-keyed default would rate.
    const orgAIConfig = createOpenAIOrgAIConfig();
    expect(orgAIConfig.overrideModels?.browse).toBeUndefined();
    const callbacks = createTanStackAIAnalyticsCallbacks({
      modelTier: MANAGED_MODEL_TIER.standard,
      dataClass: "public_corpus",
      analytics: {
        capture: (event) => {
          events.push(event);
        },
        flush: async () => undefined,
        identifyOrganizationGroup: () => undefined,
      },
      feature: "chat.browse",
      modelOverrideGroup: "browse",
      orgAIConfig,
      traceId: "trace_browse_role",
      usageMetering: {
        actionType: "chat",
        organizationId: orgId,
        safeDb,
        serviceTier: "standard",
        userId,
        workspaceId,
      },
    });
    const deferred: Promise<unknown>[] = [];
    await callbacks
      .middlewareFor(openTestSend().attempt)
      .onUsage?.(
        createMiddlewareContext({ deferred, runId: "resolved" }),
        usage,
      );
    const bound = callbacks.forModel({
      keySource: "byok",
      modelId: "gpt-5.6",
      provider: "openai",
    });
    await bound
      .middlewareFor(openTestSend().attempt)
      .onUsage?.(createMiddlewareContext({ deferred, runId: "bound" }), usage);
    await Promise.all(deferred);

    expect(insertedRows).toHaveLength(2);
    expect(insertedRows[0]).toMatchObject({
      modelRole: "browse",
      rawUsageMicroUnits: ratedMicroUnits("gpt-6-luna"),
    });
    expect(insertedRows[1]).toMatchObject({
      modelRole: "browse",
      rawUsageMicroUnits: ratedMicroUnits("gpt-5.6"),
    });
    const generations = events.filter(
      (event) => event.event === SERVER_ANALYTICS_EVENTS.aiGeneration,
    );
    expect(generations.map((event) => event.properties["$ai_model"])).toEqual([
      "gpt-6-luna",
      "gpt-5.6",
    ]);
  });

  test("meters standard-tier fallback usage as standard", async () => {
    const { createTanStackAIAnalyticsCallbacks } =
      await loadTanStackAIAnalytics();
    const periodStart = new Date("2026-06-01T00:00:00.000Z");
    const periodEnd = new Date("2026-07-01T00:00:00.000Z");
    const insertedRows: unknown[] = [];
    const tx = {
      select: () => ({
        from: () => ({
          where: () => ({
            limit: async () => [
              {
                currentPeriodEnd: periodEnd,
                currentPeriodStart: periodStart,
                status: "active",
              },
            ],
            for: async () => [{ id: workspaceId }],
          }),
        }),
      }),
      insert: () => ({
        values: (values: unknown) => {
          insertedRows.push(values);
          return {
            onConflictDoNothing: () => ({
              returning: async () => [{ id: "usage_event_1" }],
            }),
          };
        },
      }),
    };
    const { safeDb } = createScopedDbMock(tx);
    const analytics: ServerAnalytics = {
      capture: () => undefined,
      flush: async () => undefined,
      identifyOrganizationGroup: () => undefined,
    };
    const callbacks = createTanStackAIAnalyticsCallbacks({
      modelTier: MANAGED_MODEL_TIER.standard,
      dataClass: "public_corpus",
      analytics,
      feature: "chat.stream",
      modelTask: "chat",
      traceId: "trace_fallback_usage",
      usageMetering: {
        actionType: "chat",
        organizationId: orgId,
        safeDb,
        serviceTier: "flex",
        userId,
        workspaceId,
      },
    });
    const deferred: Promise<unknown>[] = [];

    await callbacks.middlewareFor(openTestSend().attempt).onUsage?.(
      createMiddlewareContext({
        deferred,
        modelOptions: { service_tier: "default" },
      }),
      usage,
    );
    await Promise.all(deferred);

    expect(insertedRows).toHaveLength(1);
    expect(insertedRows[0]).toMatchObject({
      idempotencyKey: expect.stringMatching(/^generation:[0-9a-f-]+$/u),
      serviceTier: "standard",
      traceId: "trace_fallback_usage",
    });
  });

  test("deduplicates TanStack middleware and catch-path errors", async () => {
    const { createTanStackAIAnalyticsCallbacks } =
      await loadTanStackAIAnalytics();
    const events: Parameters<ServerAnalytics["capture"]>[0][] = [];
    const analytics: ServerAnalytics = {
      capture: (event) => {
        events.push(event);
      },
      flush: async () => undefined,
      identifyOrganizationGroup: () => undefined,
    };
    const callbacks = createTanStackAIAnalyticsCallbacks({
      usageMetering: "no_organization",
      modelTier: MANAGED_MODEL_TIER.standard,
      dataClass: "public_corpus",
      analytics,
      feature: "chat.stream",
      orgAIConfig: createOpenAIOrgAIConfig(),
      traceId: "trace_error",
    });
    const error = new Error("provider failed");
    const send = openTestSend();

    await callbacks
      .middlewareFor(send.attempt)
      .onError?.(createMiddlewareContext(), {
        duration: 50,
        error,
      });
    await send.end({ type: "threw", error });
    callbacks.captureError(error);

    // One standard failure record plus one internal event; the catch-path
    // repeat must add neither.
    expect(events).toHaveLength(2);
    expect(
      events.filter(
        (event) => event.event === SERVER_ANALYTICS_EVENTS.aiGeneration,
      ),
    ).toHaveLength(1);
    const failedEvent = events.find(
      (event) => event.event === SERVER_ANALYTICS_EVENTS.aiGenerationFailed,
    );
    expect(failedEvent).toMatchObject({
      event: SERVER_ANALYTICS_EVENTS.aiGenerationFailed,
      properties: {
        failure_reason: "provider",
        failure_kind: "unknown",
        feature: "chat.stream",
        model: "gpt-5.4-mini",
        provider: "openai",
      },
    });
    // No status was carried, so none is invented.
    expect(failedEvent?.properties).not.toHaveProperty("provider_status");
  });

  test("names a provider refusal by kind and status, not by its message", async () => {
    const { createTanStackAIAnalyticsCallbacks } =
      await loadTanStackAIAnalytics();
    const events: Parameters<ServerAnalytics["capture"]>[0][] = [];
    const callbacks = createTanStackAIAnalyticsCallbacks({
      usageMetering: "no_organization",
      modelTier: MANAGED_MODEL_TIER.standard,
      dataClass: "public_corpus",
      analytics: {
        capture: (event) => {
          events.push(event);
        },
        flush: async () => undefined,
        identifyOrganizationGroup: () => undefined,
      },
      feature: "case-law.analysis",
      orgAIConfig: createOpenAIOrgAIConfig(),
      traceId: "trace_refused",
    });
    const SENTINEL = "SENTINEL_PROVIDER_TEXT";
    const error = new Error("stream failed", {
      cause: { statusCode: 401, message: `${SENTINEL} key rejected` },
    });

    callbacks.captureError(error);

    const failedEvent = events.find(
      (event) => event.event === SERVER_ANALYTICS_EVENTS.aiGenerationFailed,
    );
    expect(failedEvent?.properties).toMatchObject({
      failure_kind: "provider_credentials_rejected",
      provider_status: "401",
    });
    expect(JSON.stringify(events)).not.toContain(SENTINEL);
  });

  test("keeps model metadata lookup best-effort", async () => {
    const { createTanStackAIAnalyticsCallbacks } =
      await loadTanStackAIAnalytics();
    const events: Parameters<ServerAnalytics["capture"]>[0][] = [];
    const analytics: ServerAnalytics = {
      capture: (event) => {
        events.push(event);
      },
      flush: async () => undefined,
      identifyOrganizationGroup: () => undefined,
    };

    configState.setConfig("REQUIRE_PERSONAL_AI_KEY", true);

    const callbacks = createTanStackAIAnalyticsCallbacks({
      usageMetering: "no_organization",
      modelTier: MANAGED_MODEL_TIER.standard,
      dataClass: "public_corpus",
      analytics,
      feature: "chat.suggested-prompts",
      traceId: "trace_missing_model",
    });
    const deferred: Promise<unknown>[] = [];
    const error = new Error("provider unavailable");

    callbacks.captureError(error);
    await callbacks
      .middlewareFor(openTestSend().attempt)
      .onUsage?.(createMiddlewareContext({ deferred }), usage);

    expect(deferred).toHaveLength(0);
    // The request failed before any call, so its failure is its one event.
    expect(events).toHaveLength(1);
    const failedEvent = events.find(
      (event) => event.event === SERVER_ANALYTICS_EVENTS.aiGenerationFailed,
    );
    expect(failedEvent).toMatchObject({
      event: SERVER_ANALYTICS_EVENTS.aiGenerationFailed,
      properties: {
        failure_reason: "provider",
        feature: "chat.suggested-prompts",
      },
    });
    expect(failedEvent?.properties).not.toHaveProperty("model");
    expect(failedEvent?.properties).not.toHaveProperty("provider");
    // Without resolved model info the failure still ships, just without
    // model attribution.
    const generation = events.find(
      (event) => event.event === SERVER_ANALYTICS_EVENTS.aiGeneration,
    );
    expect(generation?.properties).not.toHaveProperty("$ai_model");
  });

  test.each(["iteration", "structured_output"] as const)(
    "failure metadata stays with its run across the %s boundary",
    async (boundary) => {
      const { createTanStackAIAnalyticsCallbacks } =
        await loadTanStackAIAnalytics();
      const { logger } = await import("@/api/lib/observability/logger");
      const errorSpy = spyOn(logger, "error");
      const callbacks = createTanStackAIAnalyticsCallbacks({
        usageMetering: "no_organization",
        modelTier: MANAGED_MODEL_TIER.standard,
        dataClass: "public_corpus",
        analytics: {
          capture: () => undefined,
          flush: async () => undefined,
          identifyOrganizationGroup: () => undefined,
        },
        feature: "signals.deadline-scout",
        orgAIConfig: createOpenAIOrgAIConfig(),
        traceId: "trace_failure_metadata",
      });
      const truncated = createMiddlewareContext({ runId: "truncated" });
      const another = createMiddlewareContext({ runId: "another" });
      const nextIteration = createMiddlewareContext({
        runId: "another",
        iteration: 1,
      });
      const truncatedError = new SyntaxError("private model output");
      const anotherError = new SyntaxError("another private model output");

      try {
        await callbacks
          .middlewareFor(openTestSend().attempt)
          .onChunk?.(truncated, {
            type: EventType.RUN_FINISHED,
            runId: truncated.runId,
            threadId: truncated.threadId,
            metadata: { tanstack: { finishReason: "length" } },
          });
        await callbacks
          .middlewareFor(openTestSend().attempt)
          .onUsage?.(truncated, {
            promptTokens: 500,
            completionTokens: 2000,
            totalTokens: 2500,
          });
        await callbacks
          .middlewareFor(openTestSend().attempt)
          .onChunk?.(another, {
            type: EventType.RUN_FINISHED,
            runId: another.runId,
            threadId: another.threadId,
            finishReason: "tool_calls",
          });
        await callbacks
          .middlewareFor(openTestSend().attempt)
          .onUsage?.(another, {
            promptTokens: 100,
            completionTokens: 300,
            totalTokens: 400,
          });
        switch (boundary) {
          case "iteration":
            await callbacks
              .middlewareFor(openTestSend().attempt)
              .onIteration?.(nextIteration, {
                iteration: 1,
                messageId: "next_message",
              });
            break;
          case "structured_output":
            await callbacks
              .middlewareFor(openTestSend().attempt)
              .onStructuredOutputConfig?.(nextIteration, {
                messages: [],
                systemPrompts: [],
                outputSchema: { type: "object" },
              });
            break;
          default: {
            boundary satisfies never;
            throw new Error("Unexpected analytics boundary");
          }
        }
        await callbacks
          .middlewareFor(openTestSend().attempt)
          .onError?.(truncated, {
            duration: 50,
            error: truncatedError,
          });
        callbacks.captureError(truncatedError);
        await callbacks
          .middlewareFor(openTestSend().attempt)
          .onError?.(nextIteration, {
            duration: 60,
            error: anotherError,
          });
        callbacks.captureError(anotherError);

        const failures = errorSpy.mock.calls.filter(
          ([event]) => event === "tanstack_ai.generation.failed",
        );
        expect(failures).toHaveLength(2);
        expect(failures.at(0)?.at(1)).toMatchObject({
          "ai.finish_reason": "length",
          "ai.output_tokens": 2000,
        });
        expect(failures.at(1)?.at(1)).not.toHaveProperty("ai.finish_reason");
        expect(failures.at(1)?.at(1)).not.toHaveProperty("ai.output_tokens");
        expect(JSON.stringify(failures)).not.toContain("private model output");
      } finally {
        errorSpy.mockRestore();
      }
    },
  );

  test("the SDK reports combined structured output cut off at the token limit, with its truncation metadata", async () => {
    const { createTanStackAIAnalyticsCallbacks } =
      await loadTanStackAIAnalytics();
    const { logger } = await import("@/api/lib/observability/logger");
    // A cut-off answer is a named, anticipated outcome: WARN, never ERROR.
    const errorSpy = spyOn(logger, "error");
    const warnSpy = spyOn(logger, "warn");
    const callbacks = createTanStackAIAnalyticsCallbacks({
      usageMetering: "no_organization",
      modelTier: MANAGED_MODEL_TIER.standard,
      dataClass: "public_corpus",
      analytics: {
        capture: () => undefined,
        flush: async () => undefined,
        identifyOrganizationGroup: () => undefined,
      },
      feature: "signals.deadline-scout",
      orgAIConfig: createOpenAIOrgAIConfig(),
      traceId: "trace_sdk_truncation",
    });
    const adapter = {
      kind: "text",
      name: "truncated-json",
      model: "truncated-json",
      "~types": {
        providerOptions: {},
        inputModalities: ["text"],
        messageMetadataByModality: {},
        toolCapabilities: [],
        toolCallMetadata: {},
        systemPromptMetadata: undefined,
      },
      supportsCombinedToolsAndSchema: () => true,
      async *chatStream({ runId, threadId }) {
        const messageId = "truncated-message";
        yield {
          type: EventType.RUN_STARTED,
          runId: runId ?? "truncated-run",
          threadId,
        } satisfies StreamChunk;
        yield {
          type: EventType.TEXT_MESSAGE_START,
          messageId,
          role: "assistant",
        } satisfies StreamChunk;
        yield {
          type: EventType.TEXT_MESSAGE_CONTENT,
          messageId,
          delta: '{"value":"private unfinished output',
        } satisfies StreamChunk;
        yield {
          type: EventType.TEXT_MESSAGE_END,
          messageId,
        } satisfies StreamChunk;
        yield {
          type: EventType.RUN_FINISHED,
          runId: runId ?? "truncated-run",
          threadId,
          finishReason: "length",
          usage: {
            promptTokens: 100,
            completionTokens: 2000,
            totalTokens: 2100,
          },
        } satisfies StreamChunk;
      },
      structuredOutput: () => {
        throw new Error(
          "Combined mode must not issue a separate provider call",
        );
      },
    } satisfies AnyTextAdapter;

    try {
      expect(
        await rejectionOf(
          // Sent within a request scope, as the generation layer sends it:
          // the failure the caller catches names the request.
          withProviderRequest(unrecordedRequestScope(), async (request) => {
            const run = sendThrough(request, adapter);
            return await generateChatObject({
              threadId: "test-thread",
              adapter: run.adapter,
              messages: [{ role: "user", content: "Return JSON" }],
              outputSchema: {
                type: "object",
                properties: { value: { type: "string" } },
                required: ["value"],
              },
              middleware: [callbacks.middlewareFor(run.attempt)],
            });
          }).catch((error: unknown) => {
            callbacks.captureError(error);
            throw error;
          }),
        ),
      ).toHaveProperty(
        "message",
        expect.stringContaining("the maximum token limit was reached"),
      );
      expect(
        errorSpy.mock.calls.filter(
          ([event]) => event === "tanstack_ai.generation.failed",
        ),
      ).toHaveLength(0);
      expect(
        warnSpy.mock.calls.filter(
          ([event]) => event === "tanstack_ai.generation.failed",
        ),
      ).toHaveLength(1);
      expect(warnSpy).toHaveBeenCalledWith(
        "tanstack_ai.generation.failed",
        expect.objectContaining({
          "ai.error_kind": "output_incomplete",
          "ai.finish_reason": "length",
          "ai.output_tokens": 2000,
        }),
      );
      expect(JSON.stringify(warnSpy.mock.calls)).not.toContain(
        "private unfinished output",
      );
    } finally {
      errorSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });

  test("logs anticipated failures at WARN and unknown shapes at ERROR", async () => {
    const { createTanStackAIAnalyticsCallbacks } =
      await loadTanStackAIAnalytics();
    const { logger } = await import("@/api/lib/observability/logger");
    const errorSpy = spyOn(logger, "error");
    const warnSpy = spyOn(logger, "warn");

    try {
      createTanStackAIAnalyticsCallbacks({
        usageMetering: "no_organization",
        modelTier: MANAGED_MODEL_TIER.standard,
        dataClass: "public_corpus",
        analytics: {
          capture: () => undefined,
          flush: async () => undefined,
          identifyOrganizationGroup: () => undefined,
        },
        feature: "chat.suggested_prompts",
        traceId: "trace_provider_unavailable",
      }).captureError({ status: 503 });
      createTanStackAIAnalyticsCallbacks({
        usageMetering: "no_organization",
        modelTier: MANAGED_MODEL_TIER.standard,
        dataClass: "public_corpus",
        analytics: {
          capture: () => undefined,
          flush: async () => undefined,
          identifyOrganizationGroup: () => undefined,
        },
        feature: "chat.suggested_prompts",
        traceId: "trace_unknown",
      }).captureError(new Error("boom"));

      expect(warnSpy).toHaveBeenCalledWith(
        "tanstack_ai.generation.failed",
        expect.objectContaining({
          "ai.error_kind": "provider_unavailable",
        }),
      );
      expect(errorSpy).toHaveBeenCalledWith(
        "tanstack_ai.generation.failed",
        expect.objectContaining({ "ai.error_kind": "unknown" }),
      );
    } finally {
      errorSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });

  test("logs a refusal of the organization's own provider setup at WARN", async () => {
    const { createTanStackAIAnalyticsCallbacks } =
      await loadTanStackAIAnalytics();
    const { logger } = await import("@/api/lib/observability/logger");
    const errorSpy = spyOn(logger, "error");
    const warnSpy = spyOn(logger, "warn");

    try {
      createTanStackAIAnalyticsCallbacks({
        usageMetering: "no_organization",
        modelTier: MANAGED_MODEL_TIER.standard,
        dataClass: "public_corpus",
        analytics: {
          capture: () => undefined,
          flush: async () => undefined,
          identifyOrganizationGroup: () => undefined,
        },
        feature: "subagent",
        orgAIConfig: createOpenAIOrgAIConfig(),
        traceId: "trace_provider_setup",
      }).captureError({
        status: 400,
        error:
          PROVIDER_SETUP_ERROR_FIXTURES[
            PROVIDER_SETUP_ERROR_CODE.openaiProjectOrganizationMismatch
          ].error,
      });

      expect(warnSpy).toHaveBeenCalledWith(
        "tanstack_ai.generation.failed",
        expect.objectContaining({
          "ai.error_kind": "provider_credentials_rejected",
        }),
      );
      expect(errorSpy).not.toHaveBeenCalledWith(
        "tanstack_ai.generation.failed",
        expect.anything(),
      );
    } finally {
      errorSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });

  test.each([
    {
      name: "the run error's raw event",
      chunk: {
        message: "Provider returned error",
        rawEvent: { error: { code: 503, message: "Upstream unavailable" } },
      },
    },
    {
      name: "a provider body in the run error's message",
      chunk: {
        message: JSON.stringify({
          error: { code: 503, message: "Upstream unavailable" },
        }),
      },
    },
  ])("classifies a run error from $name", async ({ chunk }) => {
    const { createTanStackAIAnalyticsCallbacks } =
      await loadTanStackAIAnalytics();
    const { logger } = await import("@/api/lib/observability/logger");
    const errorSpy = spyOn(logger, "error");
    const warnSpy = spyOn(logger, "warn");
    const callbacks = createTanStackAIAnalyticsCallbacks({
      usageMetering: "no_organization",
      dataClass: "public_corpus",
      analytics: {
        capture: () => undefined,
        flush: async () => undefined,
        identifyOrganizationGroup: () => undefined,
      },
      feature: "subagent",
      orgAIConfig: createOpenAIOrgAIConfig(),
      modelTier: MANAGED_MODEL_TIER.standard,
      traceId: "trace_run_error_detail",
    });
    const adapter = {
      kind: "text",
      name: "run-error",
      model: "run-error",
      "~types": {
        providerOptions: {},
        inputModalities: ["text"],
        messageMetadataByModality: {},
        toolCapabilities: [],
        toolCallMetadata: {},
        systemPromptMetadata: undefined,
      },
      async *chatStream({ runId, threadId }) {
        yield {
          type: EventType.RUN_STARTED,
          runId: runId ?? "run-error-run",
          threadId,
        } satisfies StreamChunk;
        yield { type: EventType.RUN_ERROR, ...chunk } satisfies StreamChunk;
      },
      structuredOutput: () => {
        throw new Error("This run streams");
      },
    } satisfies AnyTextAdapter;

    try {
      for await (const _ of streamChatChunks({
        threadId: "test-thread",
        adapter,
        messages: [{ role: "user", content: "Reply." }],
        middleware: [callbacks.middlewareFor(openTestSend().attempt)],
      })) {
        // Drain the stream so the terminal hook runs.
      }

      expect(warnSpy).toHaveBeenCalledWith(
        "tanstack_ai.generation.failed",
        expect.objectContaining({ "ai.error_kind": "provider_unavailable" }),
      );
      expect(errorSpy).not.toHaveBeenCalledWith(
        "tanstack_ai.generation.failed",
        expect.anything(),
      );
    } finally {
      errorSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });

  test.each(["text", "structured"] as const)(
    "a %s model call that fails after reporting usage is metered once, and its run error keeps the usage",
    async (mode) => {
      const { createTanStackAIAnalyticsCallbacks } =
        await loadTanStackAIAnalytics();
      const { insertedRows, safeDb } = recordedUsageLedger();
      const events: Parameters<ServerAnalytics["capture"]>[0][] = [];
      const callbacks = createTanStackAIAnalyticsCallbacks({
        modelTier: MANAGED_MODEL_TIER.standard,
        dataClass: "public_corpus",
        analytics: {
          capture: (event) => {
            events.push(event);
          },
          flush: async () => undefined,
          identifyOrganizationGroup: () => undefined,
        },
        feature: "chat.stream",
        orgAIConfig: createOpenAIOrgAIConfig(),
        traceId: "trace_failed_call",
        usageMetering: {
          actionType: "chat",
          organizationId: orgId,
          safeDb,
          serviceTier: "standard",
          userId,
          workspaceId,
        },
      });
      const reported = {
        promptTokens: 24,
        completionTokens: 2,
        totalTokens: 26,
      } satisfies TokenUsage;
      const adapter = {
        kind: "text",
        name: "cut-off",
        model: "cut-off",
        "~types": {
          providerOptions: {},
          inputModalities: ["text"],
          messageMetadataByModality: {},
          toolCapabilities: [],
          toolCallMetadata: {},
          systemPromptMetadata: undefined,
        },
        async *chatStream({ runId, threadId }) {
          yield {
            type: EventType.RUN_STARTED,
            runId: runId ?? "cut-off-run",
            threadId,
          } satisfies StreamChunk;
          yield {
            type: EventType.RUN_ERROR,
            message: "The provider stream ended with an error.",
            code: "incomplete-stream",
            usage: reported,
          } satisfies StreamChunk;
        },
        structuredOutput: () => {
          throw new Error("This run streams");
        },
        async *structuredOutputStream() {
          yield {
            type: EventType.RUN_ERROR,
            message: "The provider stream ended with an error.",
            code: "incomplete-stream",
            usage: reported,
          } satisfies StreamChunk;
        },
      } satisfies AnyTextAdapter;

      const hookOrder: string[] = [];
      const chunks: StreamChunk[] = [];
      // Sent within a request scope, through the adapter the generation
      // layer hands a run, so the send knows its model call reached it.
      await withProviderRequest(unrecordedRequestScope(), async (request) => {
        const sent = sendThrough(request, adapter);
        const options = {
          threadId: "test-thread",
          adapter: sent.adapter,
          messages: [{ role: "user", content: "Reply." }] satisfies Parameters<
            typeof streamChatChunks
          >[0]["messages"],
          middleware: [
            callbacks.middlewareFor(sent.attempt),
            {
              onChunk: (_ctx: ChatMiddlewareContext, chunk: StreamChunk) => {
                if (chunk.type === EventType.RUN_ERROR) {
                  hookOrder.push("error");
                }
              },
              onUsage: () => {
                hookOrder.push("usage");
              },
            },
          ],
        };
        const stream =
          mode === "text"
            ? streamChatChunks(options)
            : streamChatObject({
                ...options,
                outputSchema: {
                  type: "object",
                  properties: { value: { type: "string" } },
                  required: ["value"],
                },
              });
        for await (const chunk of stream) {
          chunks.push(chunk);
        }
      });
      expect(hookOrder).toEqual(
        mode === "text" ? ["error", "usage"] : ["usage", "error"],
      );

      const runError = chunks.find(
        (chunk) => chunk.type === EventType.RUN_ERROR,
      );
      if (runError?.type !== EventType.RUN_ERROR) {
        throw new TypeError("The run reported no run error");
      }
      expect(tokenUsageFromTerminalChunk(runError)).toMatchObject(reported);
      const generations = events.filter(
        (event) => event.event === SERVER_ANALYTICS_EVENTS.aiGeneration,
      );
      expect(insertedRows).toHaveLength(1);
      // One record for the one model call: the failure, with what it reported.
      expect(generations).toHaveLength(1);
      expect(generations[0]?.properties).toMatchObject({
        $ai_input_tokens: reported.promptTokens,
        $ai_is_error: true,
        $ai_output_tokens: reported.completionTokens,
      });
    },
  );

  test.each(["finish", "error", "error-chunk"] as const)(
    "multiple structured calls in one iteration retain usage through on%s",
    async (terminal) => {
      const { createTanStackAIAnalyticsCallbacks } =
        await loadTanStackAIAnalytics();
      const { insertedRows, safeDb } = recordedUsageLedger();
      const events: Parameters<ServerAnalytics["capture"]>[0][] = [];
      const callbacks = createTanStackAIAnalyticsCallbacks({
        modelTier: MANAGED_MODEL_TIER.standard,
        dataClass: "public_corpus",
        analytics: {
          capture: (event) => {
            events.push(event);
          },
          flush: async () => undefined,
          identifyOrganizationGroup: () => undefined,
        },
        feature: "chat.stream",
        orgAIConfig: createOpenAIOrgAIConfig(),
        traceId: "structured_usage",
        usageMetering: {
          actionType: "chat",
          organizationId: orgId,
          safeDb,
          serviceTier: "standard",
          userId,
          workspaceId,
        },
      });
      const deferred: Promise<unknown>[] = [];
      const ctx = createMiddlewareContext({ deferred });
      ctx.phase = "structuredOutput";
      const first = {
        promptTokens: 1200,
        completionTokens: 200,
        totalTokens: 1400,
      };
      const second = {
        promptTokens: 4300,
        completionTokens: 900,
        totalTokens: 5200,
      };
      await callbacks
        .middlewareFor(openTestSend().attempt)
        .onUsage?.(ctx, first);
      await callbacks
        .middlewareFor(openTestSend().attempt)
        .onUsage?.(ctx, second);
      if (terminal === "finish") {
        await callbacks.middlewareFor(openTestSend().attempt).onFinish?.(ctx, {
          content: "Done",
          duration: 1,
          finishReason: "stop",
          usage: second,
        });
      } else {
        if (terminal === "error-chunk") {
          await callbacks.middlewareFor(openTestSend().attempt).onChunk?.(ctx, {
            type: EventType.RUN_ERROR,
            message: "Structured validation failed after usage was reported.",
          });
        }
        await callbacks.middlewareFor(openTestSend().attempt).onError?.(ctx, {
          duration: 1,
          error: Object.assign(new Error("unavailable"), { status: 503 }),
        });
      }
      await Promise.all(deferred);
      expect(insertedRows).toHaveLength(2);
      const generations = events.filter(
        (event) => event.event === SERVER_ANALYTICS_EVENTS.aiGeneration,
      );
      expect(generations).toHaveLength(2);
      expect(generations.map((event) => event.properties)).toMatchObject([
        {
          $ai_input_tokens: first.promptTokens,
          $ai_output_tokens: first.completionTokens,
        },
        {
          $ai_input_tokens: second.promptTokens,
          $ai_output_tokens: second.completionTokens,
        },
      ]);
      if (terminal !== "finish") {
        expect(generations[1]?.properties).toHaveProperty("$ai_is_error", true);
      } else {
        expect(generations[1]?.properties).not.toHaveProperty("$ai_is_error");
      }
    },
  );

  test("captures one generation per model call and sums the run's usage", async () => {
    const { createTanStackAIAnalyticsCallbacks } =
      await loadTanStackAIAnalytics();
    const events: Parameters<ServerAnalytics["capture"]>[0][] = [];
    const analytics: ServerAnalytics = {
      capture: (event) => {
        events.push(event);
      },
      flush: async () => undefined,
      identifyOrganizationGroup: () => undefined,
    };
    const callbacks = createTanStackAIAnalyticsCallbacks({
      usageMetering: "no_organization",
      modelTier: MANAGED_MODEL_TIER.standard,
      dataClass: "public_corpus",
      analytics,
      feature: "chat.stream",
      orgAIConfig: createOpenAIOrgAIConfig(),
      traceId: "trace_iterations",
    });
    // A tool-calling turn: two model calls, each reporting its own usage;
    // TanStack hands `onFinish` only the second one.
    // Chosen so the run total lands in a different bucket than the last
    // iteration alone: prompt 1200 + 4300 = 5500 (5k_20k, not 1k_5k) and
    // completion 200 + 900 = 1100 (1k_5k, not 0_1k).
    const first = {
      promptTokens: 1200,
      completionTokens: 200,
      totalTokens: 1400,
    } satisfies TokenUsage;
    const second = {
      promptTokens: 4300,
      completionTokens: 900,
      totalTokens: 5200,
    } satisfies TokenUsage;

    const send = openTestSend();
    const middleware = callbacks.middlewareFor(send.attempt);
    const ctx0 = createMiddlewareContext({ iteration: 0 });
    const ctx1 = createMiddlewareContext({ iteration: 1 });
    await middleware.onIteration?.(ctx0, {
      iteration: 0,
      messageId: "msg_1",
    });
    // The engine reports a call's usage after its terminal chunk.
    await middleware.onChunk?.(ctx0, {
      type: EventType.RUN_FINISHED,
      runId: ctx0.runId,
      threadId: ctx0.threadId,
      finishReason: "tool_calls",
    });
    await middleware.onUsage?.(ctx0, first);
    await middleware.onIteration?.(ctx1, {
      iteration: 1,
      messageId: "msg_2",
    });
    await middleware.onChunk?.(ctx1, {
      type: EventType.RUN_FINISHED,
      runId: ctx1.runId,
      threadId: ctx1.threadId,
      finishReason: "stop",
    });
    await middleware.onUsage?.(ctx1, second);
    await middleware.onFinish?.(ctx1, {
      content: "Done",
      duration: 4200,
      finishReason: "stop",
      usage: second,
    });
    await send.end({ type: "returned" });

    const generations = events.filter(
      (event) => event.event === SERVER_ANALYTICS_EVENTS.aiGeneration,
    );
    expect(generations.map((event) => event.properties)).toMatchObject([
      {
        $ai_input_tokens: first.promptTokens,
        $ai_output_tokens: first.completionTokens,
        $ai_span_id: "run_1:0",
        $ai_trace_id: "trace_iterations",
      },
      {
        $ai_input_tokens: second.promptTokens,
        $ai_output_tokens: second.completionTokens,
        $ai_span_id: "run_1:1",
        $ai_trace_id: "trace_iterations",
      },
    ]);
    const completed = events.find(
      (event) => event.event === SERVER_ANALYTICS_EVENTS.aiGenerationCompleted,
    );
    expect(completed?.properties).toMatchObject({
      input_tokens_bucket: "5k_20k",
      output_tokens_bucket: "1k_5k",
    });
  });

  test("reports each model call's prompt-cache hit rate for a measured surface, a parked run's included", async () => {
    const { createTanStackAIAnalyticsCallbacks } =
      await loadTanStackAIAnalytics();
    const { resetMetricLineSinkForTesting, setMetricLineSinkForTesting } =
      await import("@/api/lib/observability/request-metrics");
    const lines: string[] = [];
    setMetricLineSinkForTesting((line) => {
      lines.push(line);
    });
    try {
      const runOn = async (promptCacheSurface: "chat" | undefined) => {
        const callbacks = createTanStackAIAnalyticsCallbacks({
          usageMetering: "no_organization",
          modelTier: MANAGED_MODEL_TIER.standard,
          analytics: {
            capture: () => undefined,
            flush: async () => undefined,
            identifyOrganizationGroup: () => undefined,
          },
          dataClass: "customer",
          feature: "chat.stream",
          orgAIConfig: createAnthropicOrgAIConfig(),
          promptCacheSurface,
          traceId: "trace_prompt_cache",
        });
        // A tool-calling turn on a warm Anthropic cache: the first call
        // writes the prefix, the second reads it. TanStack includes each
        // cache operation in the corresponding input total.
        const ctx0 = createMiddlewareContext({ iteration: 0 });
        const ctx1 = createMiddlewareContext({ iteration: 1 });
        await callbacks.middlewareFor(openTestSend().attempt).onUsage?.(ctx0, {
          completionTokens: 40,
          promptTokens: 1000,
          promptTokensDetails: { cachedTokens: 0, cacheWriteTokens: 900 },
          totalTokens: 1040,
        });
        // The run then parks at an approval: no terminal hook follows.
        await callbacks.middlewareFor(openTestSend().attempt).onUsage?.(ctx1, {
          completionTokens: 60,
          promptTokens: 1100,
          promptTokensDetails: { cachedTokens: 900, cacheWriteTokens: 0 },
          totalTokens: 1160,
        });
      };

      await runOn(undefined);
      expect(lines).toEqual([]);

      await runOn("chat");
      // 100 + 900 written, then 200 + 900 read.
      expect(lines.map((line): unknown => JSON.parse(line))).toMatchObject([
        {
          PromptCacheHitRate: 0,
          PromptCachedInputTokens: 0,
          PromptInputTokens: 1000,
          provider: "anthropic",
          surface: "chat",
        },
        {
          PromptCacheHitRate: 81.82,
          PromptCachedInputTokens: 900,
          PromptInputTokens: 1100,
          provider: "anthropic",
          surface: "chat",
        },
      ]);
    } finally {
      resetMetricLineSinkForTesting();
    }
  });

  test("keeps concurrent runs on one callbacks instance apart", async () => {
    const { createTanStackAIAnalyticsCallbacks } =
      await loadTanStackAIAnalytics();
    const events: Parameters<ServerAnalytics["capture"]>[0][] = [];
    const analytics: ServerAnalytics = {
      capture: (event) => {
        events.push(event);
      },
      flush: async () => undefined,
      identifyOrganizationGroup: () => undefined,
    };
    // Template filling shares one callbacks instance across concurrent
    // field resolutions: each run's totals and tool count must stay its own.
    const callbacks = createTanStackAIAnalyticsCallbacks({
      usageMetering: "no_organization",
      modelTier: MANAGED_MODEL_TIER.standard,
      dataClass: "public_corpus",
      analytics,
      feature: "templates.fill",
      orgAIConfig: createOpenAIOrgAIConfig(),
      traceId: "trace_shared",
    });
    const runA = createMiddlewareContext({ runId: "run_a" });
    const runB = createMiddlewareContext({ runId: "run_b" });
    const small = {
      promptTokens: 300,
      completionTokens: 50,
      totalTokens: 350,
    } satisfies TokenUsage;
    const large = {
      promptTokens: 30_000,
      completionTokens: 2000,
      totalTokens: 32_000,
    } satisfies TokenUsage;
    const toolCall = {
      duration: 1,
      ok: true,
      result: {},
      tool: undefined,
      toolCall: {
        id: "tool_1",
        type: "function" as const,
        function: { name: "search", arguments: "{}" },
      },
      toolCallId: "tool_1",
      toolName: "search",
    };

    // Interleaved: A reports usage, B reports usage and calls two tools, A
    // finishes, B finishes.
    const sendA = openTestSend();
    const sendB = openTestSend();
    const middlewareA = callbacks.middlewareFor(sendA.attempt);
    const middlewareB = callbacks.middlewareFor(sendB.attempt);
    await middlewareA.onUsage?.(runA, small);
    await middlewareB.onUsage?.(runB, large);
    await middlewareB.onAfterToolCall?.(runB, toolCall);
    await middlewareB.onAfterToolCall?.(runB, toolCall);
    await middlewareA.onFinish?.(runA, {
      content: "",
      duration: 100,
      finishReason: "stop",
      usage: small,
    });
    await middlewareB.onFinish?.(runB, {
      content: "",
      duration: 100,
      finishReason: "stop",
      usage: large,
    });
    await sendA.end({ type: "returned" });
    await sendB.end({ type: "returned" });

    const completedProperties = () =>
      events
        .filter(
          (event) =>
            event.event === SERVER_ANALYTICS_EVENTS.aiGenerationCompleted,
        )
        .map((event) => event.properties);
    expect(completedProperties()).toMatchObject([
      { input_tokens_bucket: "0_1k", tool_count_bucket: "0" },
      { input_tokens_bucket: "20k_plus", tool_count_bucket: "2_3" },
    ]);

    // A finished run leaves no state behind: a later run under the same id
    // starts from zero rather than inheriting the earlier totals.
    const laterSend = openTestSend();
    const laterMiddleware = callbacks.middlewareFor(laterSend.attempt);
    await laterMiddleware.onUsage?.(runA, small);
    await laterMiddleware.onFinish?.(runA, {
      content: "",
      duration: 100,
      finishReason: "stop",
      usage: small,
    });
    await laterSend.end({ type: "returned" });
    expect(completedProperties().at(-1)).toMatchObject({
      input_tokens_bucket: "0_1k",
      tool_count_bucket: "0",
    });
  });

  test("an interrupted run still reports its generation", async () => {
    const { createTanStackAIAnalyticsCallbacks } =
      await loadTanStackAIAnalytics();
    const events: Parameters<ServerAnalytics["capture"]>[0][] = [];
    const analytics: ServerAnalytics = {
      capture: (event) => {
        events.push(event);
      },
      flush: async () => undefined,
      identifyOrganizationGroup: () => undefined,
    };
    const callbacks = createTanStackAIAnalyticsCallbacks({
      usageMetering: "no_organization",
      modelTier: MANAGED_MODEL_TIER.standard,
      dataClass: "public_corpus",
      analytics,
      feature: "chat.stream",
      orgAIConfig: createOpenAIOrgAIConfig(),
      traceId: "trace_interrupted",
    });
    const ctx = createMiddlewareContext();

    // A run that pauses at a client-tool or approval interrupt reports usage
    // for the model call and then reaches no terminal hook at all
    // (onFinish/onAbort/onError never fire; see the TanStack chat engine's
    // `toolPhase !== "wait"` guard).
    await callbacks.middlewareFor(openTestSend().attempt).onIteration?.(ctx, {
      iteration: 0,
      messageId: "msg_1",
    });
    await callbacks.middlewareFor(openTestSend().attempt).onUsage?.(ctx, usage);

    expect(events.map((event) => event.event)).toEqual([
      SERVER_ANALYTICS_EVENTS.aiGeneration,
    ]);
  });

  test("logs a configuration refusal at WARN with its status", async () => {
    const { createTanStackAIAnalyticsCallbacks } =
      await loadTanStackAIAnalytics();
    const { classifyAIError } = await import("@/api/lib/ai-error");
    const { logger } = await import("@/api/lib/observability/logger");
    const { HandlerError } = await import("@/api/lib/errors/tagged-errors");
    const events: Parameters<ServerAnalytics["capture"]>[0][] = [];
    // What the model resolver raises when the role has no key configured.
    const error = new HandlerError({
      status: 403,
      message: 'AI is not available for the "fast" role on this deployment.',
    });

    // The classifier names failures by provider status, so it cannot name
    // this one; severity must not follow from that alone.
    expect(classifyAIError(error)).toBe("unknown");

    const errorSpy = spyOn(logger, "error");
    const warnSpy = spyOn(logger, "warn");

    try {
      createTanStackAIAnalyticsCallbacks({
        usageMetering: "no_organization",
        modelTier: MANAGED_MODEL_TIER.standard,
        dataClass: "public_corpus",
        analytics: {
          capture: (event) => {
            events.push(event);
          },
          flush: async () => undefined,
          identifyOrganizationGroup: () => undefined,
        },
        feature: "templates.suggestFields",
        traceId: "trace_byok_role",
      }).captureError(error);

      expect(events).toMatchObject([
        {
          event: SERVER_ANALYTICS_EVENTS.aiGenerationFailed,
          properties: {
            failure_reason: "validation",
            failure_origin: "outside_run",
          },
        },
      ]);
      expect(errorSpy).not.toHaveBeenCalledWith(
        "tanstack_ai.generation.failed",
        expect.anything(),
      );
      expect(warnSpy).toHaveBeenCalledWith(
        "tanstack_ai.generation.failed",
        expect.objectContaining({
          "ai.error_kind": "unknown",
          "error.status_code": 403,
        }),
      );
      expect(warnSpy).not.toHaveBeenCalledWith(
        "tanstack_ai.generation.failed",
        expect.objectContaining({
          "error.provider.status": expect.any(String),
        }),
      );
    } finally {
      errorSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });

  test("reports only an unanticipated shape to the exception sink", async () => {
    const { createTanStackAIAnalyticsCallbacks } =
      await loadTanStackAIAnalytics();
    const { HandlerError } = await import("@/api/lib/errors/tagged-errors");
    const { installRecordingAnalytics } =
      await import("@/api/tests/helpers/recording-telemetry");
    const silentAnalytics = {
      capture: () => undefined,
      flush: async () => await Promise.resolve(),
      identifyOrganizationGroup: () => undefined,
    };
    // A role with no key configured is a configuration state the caller can
    // act on, and a provider 503 is an upstream account state. Both are
    // answered outcomes the AI stack models, so neither is a defect.
    const anticipated = [
      new HandlerError({
        status: 403,
        message: 'AI is not available for the "fast" role on this deployment.',
      }),
      { status: 503 },
    ];
    const recording = installRecordingAnalytics();

    try {
      for (const error of anticipated) {
        createTanStackAIAnalyticsCallbacks({
          usageMetering: "no_organization",
          modelTier: MANAGED_MODEL_TIER.standard,
          dataClass: "public_corpus",
          analytics: silentAnalytics,
          feature: "templates.suggestFields",
          traceId: "trace_anticipated",
        }).captureError(error);
      }

      expect(recording.exceptions()).toEqual([]);

      createTanStackAIAnalyticsCallbacks({
        usageMetering: "no_organization",
        modelTier: MANAGED_MODEL_TIER.standard,
        dataClass: "public_corpus",
        analytics: silentAnalytics,
        feature: "templates.suggestFields",
        traceId: "trace_defect",
      }).captureError(new Error("boom"));

      expect(
        recording.exceptions().map((event) => event.properties),
      ).toMatchObject([
        { "error.class": "Error", feature: "templates.suggestFields" },
      ]);
    } finally {
      recording.restore();
    }
  });

  test("carries the provider status of an unmapped failure", async () => {
    const { createTanStackAIAnalyticsCallbacks } =
      await loadTanStackAIAnalytics();
    const { classifyAIError } = await import("@/api/lib/ai-error");
    const { logger } = await import("@/api/lib/observability/logger");
    // A provider 403 is ambiguous (permission, region, or account state), so
    // the classifier leaves it unmapped and the sink logs it at ERROR. The
    // status is then the only thing separating it from a failure that carried
    // no status anywhere in its cause chain.
    const error = Object.assign(new Error("request failed"), { status: 403 });

    expect(classifyAIError(error)).toBe("unknown");

    const errorSpy = spyOn(logger, "error");

    try {
      createTanStackAIAnalyticsCallbacks({
        usageMetering: "no_organization",
        modelTier: MANAGED_MODEL_TIER.standard,
        dataClass: "public_corpus",
        analytics: {
          capture: () => undefined,
          flush: async () => undefined,
          identifyOrganizationGroup: () => undefined,
        },
        feature: "search.refine",
        traceId: "trace_provider_status",
      }).captureError(error);

      expect(errorSpy).toHaveBeenCalledWith(
        "tanstack_ai.generation.failed",
        expect.objectContaining({
          "ai.error_kind": "unknown",
          "error.provider.status": "403",
        }),
      );
    } finally {
      errorSpy.mockRestore();
    }
  });

  test("reports no provider status when the failure carries none", async () => {
    const { createTanStackAIAnalyticsCallbacks } =
      await loadTanStackAIAnalytics();
    const { logger } = await import("@/api/lib/observability/logger");
    const error = new Error("request failed");

    const errorSpy = spyOn(logger, "error");

    try {
      createTanStackAIAnalyticsCallbacks({
        usageMetering: "no_organization",
        modelTier: MANAGED_MODEL_TIER.standard,
        dataClass: "public_corpus",
        analytics: {
          capture: () => undefined,
          flush: async () => undefined,
          identifyOrganizationGroup: () => undefined,
        },
        feature: "search.refine",
        traceId: "trace_no_provider_status",
      }).captureError(error);

      // Assert the sink ran before asserting a key is absent from it, so a
      // sink that never fired cannot satisfy the absence vacuously.
      expect(errorSpy).toHaveBeenCalledWith(
        "tanstack_ai.generation.failed",
        expect.objectContaining({ "ai.error_kind": "unknown" }),
      );
      const attributes = errorSpy.mock.calls.at(0)?.[1];
      expect(attributes).not.toHaveProperty("error.provider.status");
    } finally {
      errorSpy.mockRestore();
    }
  });

  test("grades an anticipated provider failure by the kind it was named", async () => {
    const { createTanStackAIAnalyticsCallbacks } =
      await loadTanStackAIAnalytics();
    const { logger } = await import("@/api/lib/observability/logger");
    const error = Object.assign(new Error("rate limited"), {
      statusCode: 429,
    });

    const warnSpy = spyOn(logger, "warn");

    try {
      createTanStackAIAnalyticsCallbacks({
        usageMetering: "no_organization",
        modelTier: MANAGED_MODEL_TIER.standard,
        dataClass: "public_corpus",
        analytics: {
          capture: () => undefined,
          flush: async () => undefined,
          identifyOrganizationGroup: () => undefined,
        },
        feature: "search.refine",
        traceId: "trace_shadow_grade",
      }).captureError(error);

      expect(warnSpy).toHaveBeenCalledWith(
        "tanstack_ai.generation.failed",
        expect.objectContaining({
          "ai.error_kind": "quota_exhausted",
          "failure.shadow_grade": "transient",
          "failure.shadow_reason": "quota_exhausted",
        }),
      );
    } finally {
      warnSpy.mockRestore();
    }
  });
});

describe("a model call's record belongs to an adapter call", () => {
  // The run's first call answers with a tool call; the next iteration fails
  // before it calls the provider (a middleware's config rejects it). Only
  // the call that reached the adapter has a record.
  test("an iteration that fails before its model call records no call", async () => {
    const { createTanStackAIAnalyticsCallbacks } =
      await loadTanStackAIAnalytics();
    const events: Parameters<ServerAnalytics["capture"]>[0][] = [];
    const callbacks = createTanStackAIAnalyticsCallbacks({
      usageMetering: "no_organization",
      modelTier: MANAGED_MODEL_TIER.standard,
      dataClass: "public_corpus",
      analytics: {
        capture: (event) => {
          events.push(event);
        },
        flush: async () => undefined,
        identifyOrganizationGroup: () => undefined,
      },
      feature: "chat.stream",
      orgAIConfig: createOpenAIOrgAIConfig(),
      traceId: "trace_iteration_before_call",
    });
    const adapter = {
      kind: "text",
      name: "tool-loop",
      model: "tool-loop",
      "~types": {
        providerOptions: {},
        inputModalities: ["text"],
        messageMetadataByModality: {},
        toolCapabilities: [],
        toolCallMetadata: {},
        systemPromptMetadata: undefined,
      },
      async *chatStream({ runId, threadId }) {
        const run = runId ?? "tool-loop-run";
        yield { type: EventType.RUN_STARTED, runId: run, threadId };
        yield {
          type: EventType.TOOL_CALL_START,
          toolCallId: "call_lookup",
          toolCallName: "lookup",
        };
        yield {
          type: EventType.TOOL_CALL_ARGS,
          toolCallId: "call_lookup",
          delta: "{}",
        };
        yield { type: EventType.TOOL_CALL_END, toolCallId: "call_lookup" };
        yield {
          type: EventType.RUN_FINISHED,
          runId: run,
          threadId,
          finishReason: "tool_calls",
          usage: { promptTokens: 10, completionTokens: 2, totalTokens: 12 },
        };
      },
      structuredOutput: () => {
        throw new Error("This run streams");
      },
    } satisfies AnyTextAdapter;
    const configRejected = new Error("The next call's config was rejected");

    const outcome = await rejectionOf(
      withProviderRequest(unrecordedRequestScope(), async (request) => {
        const sent = sendThrough(request, adapter);
        for await (const _ of streamChatChunks({
          threadId: "test-thread",
          adapter: sent.adapter,
          messages: [{ role: "user", content: "Look it up." }],
          tools: [
            toolDefinition({
              name: "lookup",
              description: "Look it up",
            }).server(() => ({ found: false })),
          ],
          middleware: [
            callbacks.middlewareFor(sent.attempt),
            {
              name: "second-call-config-rejected",
              onConfig: (ctx, config) => {
                if (ctx.phase === "beforeModel" && ctx.iteration > 0) {
                  throw configRejected;
                }
                return config;
              },
            },
          ],
        })) {
          // Drain the run so its hooks run.
        }
      }),
    );

    expect(outcome).toBe(configRejected);
    expect(
      events.flatMap((event) =>
        event.event === SERVER_ANALYTICS_EVENTS.aiGeneration
          ? [event.properties["$ai_is_error"] === true]
          : [],
      ),
    ).toEqual([false]);
  });
});

describe("a failed generation is recorded once per callbacks family", () => {
  // An anticipated failure keeps these tests off the exception sink; the
  // ledger is the same for every kind.
  const providerFailure = () =>
    Object.assign(new Error("rate limited"), { statusCode: 429 });

  // Each recorded failure also logs at WARN; the events are what is asserted.
  beforeEach(async () => {
    const { logger } = await import("@/api/lib/observability/logger");
    spyOn(logger, "warn").mockImplementation(() => undefined);
  });
  afterEach(() => {
    mock.restore();
  });

  const boundModel = (modelId: string) => ({
    keySource: "instance" as const,
    modelId,
    provider: "openai" as const,
  });

  const createFamilyRoot = async () => {
    const { createTanStackAIAnalyticsCallbacks } =
      await loadTanStackAIAnalytics();
    const events: Parameters<ServerAnalytics["capture"]>[0][] = [];
    const root = createTanStackAIAnalyticsCallbacks({
      usageMetering: "no_organization",
      modelTier: MANAGED_MODEL_TIER.standard,
      dataClass: "public_corpus",
      analytics: {
        capture: (event) => {
          events.push(event);
        },
        flush: async () => undefined,
        identifyOrganizationGroup: () => undefined,
      },
      feature: "case-law.analysis.significance",
      orgAIConfig: createOpenAIOrgAIConfig(),
      traceId: "trace_failure_family",
    });
    const recorded = () => ({
      failed: events.filter(
        (event) => event.event === SERVER_ANALYTICS_EVENTS.aiGenerationFailed,
      ).length,
      generationErrors: events.filter(
        (event) =>
          event.event === SERVER_ANALYTICS_EVENTS.aiGeneration &&
          event.properties["$ai_is_error"] === true,
      ).length,
    });
    return { recorded, root };
  };

  // One request whose run failed at the provider: its middleware hook runs,
  // and the failure leaves the request scope for the caller's catch.
  const failRun = async (
    member: TanStackAIAnalyticsCallbacks,
    runId: string,
  ): Promise<unknown> =>
    await rejectionOf(
      withProviderRequest(unrecordedRequestScope(), async (request) => {
        const failure = providerFailure();
        const send = request.send();
        send.dispatch();
        await member
          .middlewareFor(send.attempt)
          .onError?.(createMiddlewareContext({ runId }), {
            duration: 50,
            error: failure,
          });
        throw failure;
      }),
    );

  test("a run that failed on a bound model and is caught by the caller records once", async () => {
    const { recorded, root } = await createFamilyRoot();
    const bound = root.forModel(boundModel("gpt-5.4-mini"));

    root.captureError(await failRun(bound, "run_bound"));

    expect(recorded()).toEqual({ failed: 1, generationErrors: 1 });
  });

  test("a failure before any model call records once from the catch path", async () => {
    const { recorded, root } = await createFamilyRoot();
    root.forModel(boundModel("gpt-5.4-mini"));
    const failure = providerFailure();

    root.captureError(failure);
    root.captureError(failure);

    // No call reached the model, so no call is recorded.
    expect(recorded()).toEqual({ failed: 1, generationErrors: 0 });
  });

  test("two concurrent runs that both fail record twice", async () => {
    const { recorded, root } = await createFamilyRoot();
    const first = root.forModel(boundModel("gpt-5.4-mini"));
    const second = root.forModel(boundModel("gpt-5.4"));

    const failures = await Promise.all([
      failRun(first, "run_a"),
      failRun(second, "run_b"),
    ]);
    for (const failure of failures) {
      root.captureError(failure);
    }

    expect(recorded()).toEqual({ failed: 2, generationErrors: 2 });
  });

  // Concurrent requests share the family: one request's failure, reported
  // before any send, settles nothing of another.
  test("two failures before any model call record twice", async () => {
    const { recorded, root } = await createFamilyRoot();

    root.captureError(providerFailure());
    root.captureError(providerFailure());

    expect(recorded()).toEqual({ failed: 2, generationErrors: 0 });
  });

  test("a nested binding shares the root's ledger", async () => {
    const { recorded, root } = await createFamilyRoot();
    const child = root.forModel(boundModel("gpt-5.4-mini"));
    const grandchild = child.forModel(boundModel("gpt-5.4"));

    const failure = await failRun(grandchild, "run_nested");
    child.captureError(failure);
    root.captureError(failure);

    expect(recorded()).toEqual({ failed: 1, generationErrors: 1 });
  });

  test("every interleaving of run failures and catch-path reports records each request once", async () => {
    // The root, two bound children, and two grandchildren.
    const memberCount = 5;
    const step = fc.record({
      kind: fc.constantFrom(
        "run" as const,
        "catch-run" as const,
        "catch-unsent" as const,
      ),
      member: fc.nat({ max: memberCount - 1 }),
      pick: fc.nat(),
    });
    await assertProperty(
      "every interleaving of run failures and catch-path reports records each request once",
      fc.property(
        fc.array(step, { minLength: 1, maxLength: 12 }),
        async (steps) => {
          const { recorded, root } = await createFamilyRoot();
          const child = root.forModel(boundModel("gpt-5.4-mini"));
          const members = [
            root,
            child,
            root.forModel(boundModel("gpt-5.4")),
            child.forModel(boundModel("gpt-6-luna")),
            child.forModel(boundModel("gpt-5.4")),
          ];

          // Each "run" is a distinct request whose run failed; a
          // "catch-run" is a caller reporting one of those failures again,
          // and a "catch-unsent" a distinct request that failed before it
          // sent, reported once or again.
          const runFailures: unknown[] = [];
          const unsentFailures: unknown[] = [];
          for (const [index, { kind, member, pick }] of steps.entries()) {
            const target = members.at(member) ?? root;
            switch (kind) {
              case "run":
                runFailures.push(await failRun(target, `run_${String(index)}`));
                break;
              case "catch-run": {
                const failure = runFailures.at(pick % runFailures.length);
                if (failure !== undefined) {
                  target.captureError(failure);
                }
                break;
              }
              case "catch-unsent": {
                const again = unsentFailures.at(pick % unsentFailures.length);
                const failure =
                  pick % 2 === 0 || again === undefined
                    ? providerFailure()
                    : again;
                if (failure !== again) {
                  unsentFailures.push(failure);
                }
                target.captureError(failure);
                break;
              }
              default:
                kind satisfies never;
                panic("Unhandled step");
            }
          }

          // Each request records one end; only a run's call is recorded.
          expect(recorded()).toEqual({
            failed: runFailures.length + unsentFailures.length,
            generationErrors: runFailures.length,
          });
        },
      ),
    );
  });
});
