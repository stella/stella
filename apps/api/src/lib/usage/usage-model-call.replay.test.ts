import { panic, Result } from "better-result";
import { afterEach, describe, expect, test } from "bun:test";
import * as v from "valibot";

import { createTestState } from "@stll/test-state";

import type { usageEvents } from "@/api/db/schema";
import { env } from "@/api/env";
import { createTanStackAIAnalyticsCallbacks } from "@/api/lib/analytics/tanstack-ai";
import { toSafeId } from "@/api/lib/branded-types";
import {
  generateTanStackObjectForTask,
  generateTanStackTextForTask,
  streamTanStackTextForTask,
} from "@/api/lib/tanstack-ai-generate";
import { clearByokAdapterCache } from "@/api/lib/tanstack-ai-models";
import { MANAGED_MODEL_TIER } from "@/api/lib/usage/managed-model-tier";
import { noMatter } from "@/api/lib/usage/usage-attribution";
import { testModelAdmission } from "@/api/tests/helpers/model-dispatch-admission";
import { streamCarrying } from "@/api/tests/helpers/provider-wire-answer";
import {
  cassetteFor,
  loadProviderWireCassettes,
  PROVIDER_WIRE_PROVIDERS,
} from "@/api/tests/helpers/provider-wire-cassette";
import type {
  ProviderWireCassette,
  ProviderWireProvider,
} from "@/api/tests/helpers/provider-wire-cassette";
import { wireOrgAIConfig } from "@/api/tests/helpers/provider-wire-contract";
import { registerProviderWireReplay } from "@/api/tests/helpers/provider-wire-replay";
import type { ProviderWireReplay } from "@/api/tests/helpers/provider-wire-replay";
import { createScopedDbMock } from "@/api/tests/scoped-db-mock";

// What a call's usage event keeps of its model and tokens, for every provider
// adapter: the real adapter, SDK and engine over a recorded answer, with only
// `fetch` and the database replaced.

const ANSWERED_MODEL = "answered-model-2026-12-01";
const ANSWER = "The lease puts repairs on the landlord.";
const PROMPT = "Summarize the lease negotiation so far.";

const cassettes = loadProviderWireCassettes();
const state = createTestState({ file: import.meta.path, config: env });
let installed: ProviderWireReplay | undefined;

registerProviderWireReplay({
  onInstall: (active) => {
    installed = active;
  },
  options: () => ({ retryAfterMs: 1 }),
});

state.beforeAll(() => {
  // Real adapters, not the local mock model.
  state.setConfig("USE_MOCK_AI", false);
  // Were a Bedrock request ever to bypass `fetch`, it would go to a host
  // that does not resolve rather than to AWS.
  state.setEnv(
    "AWS_ENDPOINT_URL_BEDROCK_RUNTIME",
    "https://bedrock-runtime.us-east-1.amazonaws.com.cassette.invalid",
  );
});

afterEach(clearByokAdapterCache);

type UsageRow = typeof usageEvents.$inferInsert;

/** The columns this record adds, as the event was inserted. */
const modelColumns = (row: UsageRow) => ({
  modelProvider: row.modelProvider,
  modelId: row.modelId,
  requestedModelId: row.requestedModelId,
  inputTokens: row.inputTokens,
  outputTokens: row.outputTokens,
  cacheReadTokens: row.cacheReadTokens,
  cacheWriteTokens: row.cacheWriteTokens,
  reasoningTokens: row.reasoningTokens,
});

const organizationId = toSafeId<"organization">("org_model_call");
const userId = toSafeId<"user">("user_model_call");

const recording = () => {
  const rows: UsageRow[] = [];
  const { safeDb } = createScopedDbMock({
    select: () => ({
      from: () => ({ where: () => ({ limit: async () => [] }) }),
    }),
    insert: () => ({
      values: (row: UsageRow) => ({
        onConflictDoNothing: () => ({
          returning: async () => {
            rows.push(row);
            return [{ id: "event" }];
          },
        }),
      }),
    }),
  });
  const analytics = createTanStackAIAnalyticsCallbacks({
    modelTier: MANAGED_MODEL_TIER.standard,
    dataClass: "customer",
    analytics: {
      capture: () => undefined,
      flush: async () => undefined,
      identifyOrganizationGroup: () => undefined,
    },
    feature: "chat.stream",
    traceId: "trace_model_call",
    usageMetering: {
      actionType: "chat",
      organizationId,
      safeDb,
      serviceTier: "standard",
      userId,
      workspaceId: noMatter("unscoped_request"),
    },
  });
  return { analytics, rows };
};

const requestFor = (cassette: ProviderWireCassette) => ({
  admission: testModelAdmission(organizationId),
  caching: { enabled: false, reason: "org-disabled" } as const,
  dataClass: "customer" as const,
  managedAIResidency: "eu" as const,
  orgAIConfig: wireOrgAIConfig({
    apiKey: "cassette-replay-no-credentials",
    chatModel: cassette.model,
    provider: cassette.provider,
  }),
  organizationId,
  prompt: PROMPT,
  serviceTier: "standard" as const,
  task: "chat" as const,
  tenantWorkspaceIds: [],
  userId: null,
});

/** The cassette with every text body passed through `rewrite`. */
const rewritten = (
  cassette: ProviderWireCassette,
  rewrite: (body: string) => string,
): ProviderWireCassette => ({
  ...cassette,
  exchanges: cassette.exchanges.map((exchange) => {
    const { body } = exchange.response;
    return body.encoding === "text"
      ? {
          ...exchange,
          response: {
            ...exchange.response,
            body: { ...body, text: rewrite(body.text) },
          },
        }
      : exchange;
  }),
});

/** The provider's recorded text answer, naming another model than the one
 *  asked where the provider's protocol names one at all. */
const answeredByAnother = (provider: ProviderWireProvider) =>
  rewritten(cassetteFor(cassettes, provider, "text"), (body) =>
    body.replaceAll(
      /"(model|modelVersion)":\s*"[^"]+"/gu,
      (_match, key: string) => `"${key}":"${ANSWERED_MODEL}"`,
    ),
  );

/** The document Mistral answers a structured call with, which its adapter
 *  does not stream, over the text recording's counts. */
const MISTRAL_STRUCTURED_DOCUMENT = {
  choices: [
    {
      finish_reason: "stop",
      index: 0,
      message: {
        content: JSON.stringify({ answer: ANSWER }),
        role: "assistant",
      },
    },
  ],
  created: 1_790_107_367,
  id: "structured-1",
  model: ANSWERED_MODEL,
  object: "chat.completion",
  usage: { completion_tokens: 6, prompt_tokens: 24, total_tokens: 30 },
};

type WireBody = ProviderWireCassette["exchanges"][number]["response"]["body"];

/** Converse streams a structured answer as the input of a forced tool: the
 *  recorded text pieces become that input, whole in the first. */
const asToolInput = (body: WireBody): WireBody => {
  if (body.encoding === "text") {
    return panic("A Converse answer is an event stream");
  }
  let input = JSON.stringify({ answer: ANSWER });
  return {
    ...body,
    messages: body.messages.map((message) => {
      if (message.headers[":event-type"] !== "contentBlockDelta") {
        return message;
      }
      const payload = { contentBlockIndex: 0, delta: { toolUse: { input } } };
      input = "";
      return { ...message, payload };
    }),
  };
};

const withResponse = (
  cassette: ProviderWireCassette,
  change: (
    response: ProviderWireCassette["exchanges"][number]["response"],
  ) => ProviderWireCassette["exchanges"][number]["response"],
): ProviderWireCassette => ({
  ...cassette,
  exchanges: cassette.exchanges.map((exchange) => ({
    ...exchange,
    response: change(exchange.response),
  })),
});

const structuredAnswer = (
  provider: ProviderWireProvider,
): ProviderWireCassette => {
  const cassette = answeredByAnother(provider);
  switch (provider) {
    case "bedrock":
      return withResponse(cassette, (response) => ({
        ...response,
        body: asToolInput(response.body),
      }));
    case "mistral":
      return withResponse(cassette, (response) => ({
        ...response,
        headers: { "content-type": "application/json" },
        body: {
          encoding: "text",
          text: JSON.stringify(MISTRAL_STRUCTURED_DOCUMENT),
        },
      }));
    case "anthropic":
    case "google":
    case "openai":
    case "openrouter":
      return rewritten(cassette, (body) =>
        streamCarrying(body, JSON.stringify({ answer: ANSWER })),
      );
    default:
      provider satisfies never;
      return panic("Unhandled provider");
  }
};

const serve = (cassette: ProviderWireCassette) =>
  (installed ?? panic("The replay installs before any test runs")).serve(
    cassette,
  );

/**
 * What each provider's recorded answer reports. A count its adapter leaves
 * out, a reported zero included, is null and never 0; Converse names no
 * model, so its rows keep the one asked for.
 */
const REPORTED = {
  anthropic: { inputTokens: 405, outputTokens: 9, reasoningTokens: 0 },
  bedrock: { inputTokens: 597, outputTokens: 8 },
  google: { inputTokens: 68, outputTokens: 23, reasoningTokens: 19 },
  mistral: { inputTokens: 24, outputTokens: 6 },
  openai: { inputTokens: 75, outputTokens: 8 },
  openrouter: {
    inputTokens: 63,
    outputTokens: 8,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
  },
} as const satisfies Record<ProviderWireProvider, Partial<UsageRow>>;

const expectedColumns = (cassette: ProviderWireCassette) => ({
  modelProvider: cassette.provider,
  ...(cassette.provider === "bedrock"
    ? { modelId: cassette.model, requestedModelId: null }
    : { modelId: ANSWERED_MODEL, requestedModelId: cassette.model }),
  cacheReadTokens: null,
  cacheWriteTokens: null,
  reasoningTokens: null,
  ...REPORTED[cassette.provider],
});

describe("a usage event keeps the model that answered and its reported tokens", () => {
  test.each(PROVIDER_WIRE_PROVIDERS)("%s, a text answer", async (provider) => {
    const cassette = answeredByAnother(provider);
    const { analytics, rows } = recording();
    serve(cassette);
    await generateTanStackTextForTask({
      ...requestFor(cassette),
      analytics,
      finishPolicy: "require-complete",
    });
    expect(rows.map(modelColumns)).toEqual([expectedColumns(cassette)]);
    // Nothing of what was asked or answered is in the row.
    const stored = JSON.stringify(rows);
    expect(stored).not.toContain(PROMPT);
    expect(stored).not.toContain("cassette plays");
  });

  test.each(PROVIDER_WIRE_PROVIDERS)(
    "%s, a structured answer",
    async (provider) => {
      const cassette = structuredAnswer(provider);
      const { analytics, rows } = recording();
      serve(cassette);
      const answered = await generateTanStackObjectForTask({
        ...requestFor(cassette),
        analytics,
        outputSchema: v.strictObject({ answer: v.string() }),
      });
      expect(answered).toEqual({ answer: ANSWER });
      expect(rows.map(modelColumns)).toEqual([expectedColumns(cassette)]);
      expect(JSON.stringify(rows)).not.toContain(ANSWER);
    },
  );

  test("google, an answer cut off at its limit, whose error names only the model asked for", async () => {
    const cassette = rewritten(answeredByAnother("google"), (body) =>
      body.replaceAll('"STOP"', () => '"MAX_TOKENS"'),
    );
    const { analytics, rows } = recording();
    serve(cassette);
    const cut = await Result.tryPromise(
      async () =>
        await generateTanStackTextForTask({
          ...requestFor(cassette),
          analytics,
          finishPolicy: "require-complete",
        }),
    );
    expect(Result.isError(cut)).toBe(true);
    expect(rows.map(modelColumns)).toEqual([expectedColumns(cassette)]);
  });

  test.each(PROVIDER_WIRE_PROVIDERS)(
    "%s, a stream its reader cancels records no invented count",
    async (provider) => {
      const cassette = answeredByAnother(provider);
      const { analytics, rows } = recording();
      const controller = new AbortController();
      serve(cassette);
      await Result.tryPromise(async () => {
        for await (const _delta of streamTanStackTextForTask({
          ...requestFor(cassette),
          abortSignal: controller.signal,
          analytics,
        })) {
          controller.abort();
        }
      });
      expect(controller.signal.aborted).toBe(true);
      expect(rows).toEqual([]);
    },
  );
});
