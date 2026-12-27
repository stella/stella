import { describe, expect, test } from "bun:test";

import type { usageEvents } from "@/api/db/schema";
import { toSafeId } from "@/api/lib/branded-types";
import { decisionUsageUnitsFromTokens } from "@/api/lib/usage/unit-model";
import { noMatter } from "@/api/lib/usage/usage-attribution";
import { decideMany } from "@/api/lib/workflow/decisions/decide";
import type { DecisionModel } from "@/api/lib/workflow/decisions/decision-model";
import { createOpenAIDecisionsClient } from "@/api/lib/workflow/decisions/openai-decisions";
import {
  createSystemOneClient,
  noul,
} from "@/api/lib/workflow/decisions/system-one";
import { failingDecisionGenerator } from "@/api/tests/helpers/decision-generator";
import { installRecordingAnalytics } from "@/api/tests/helpers/recording-telemetry";
import { createScopedDbMock } from "@/api/tests/scoped-db-mock";

const setup = (keySource: DecisionModel["keySource"]) => {
  const rows: (typeof usageEvents.$inferInsert)[] = [];
  const { safeDb } = createScopedDbMock({
    select: () => ({
      from: () => ({ where: () => ({ limit: async () => [] }) }),
    }),
    insert: () => ({
      values: (row: typeof usageEvents.$inferInsert) => ({
        onConflictDoNothing: () => ({
          returning: async () => {
            if (
              rows.some(
                (existing) => existing.idempotencyKey === row.idempotencyKey,
              )
            ) {
              return [];
            }
            rows.push(row);
            return [{ id: "event" }];
          },
        }),
      }),
    }),
  });
  let calls = 0;
  const client = {
    ...createSystemOneClient({
      apiKey: "test",
      fetcher: async () => {
        calls += 1;
        return new Response(
          JSON.stringify({
            model: "jev-test",
            answers: { eligible: { type: "noul", noul: 0.99 } },
            usage: { input_tokens: 1_000_000, output_tokens: 400 },
          }),
        );
      },
    }),
    keySource,
  };
  const usageMetering = {
    actionType: "chat",
    organizationId: toSafeId<"organization">("org_decision"),
    safeDb,
    serviceTier: "standard",
    userId: toSafeId<"user">("user_decision"),
    workspaceId: noMatter("unscoped_request"),
    callId: "decision-call-1",
  } as const;
  return { client, rows, usageMetering, calls: () => calls };
};

const questions = { eligible: noul("Is the applicant eligible?") };

describe("decision usage accounting", () => {
  test("records an uncounted decision without settling plan units", async () => {
    const { client, rows, usageMetering } = setup("instance");
    const result = await decideMany({
      generator: failingDecisionGenerator,
      id: "test.usage",
      dataClass: "public_corpus",
      orgAIConfig: null,
      state: "eligible",
      questions,
      client,
      usageMetering: { ...usageMetering, lane: "uncounted" },
    });
    expect(result.decisions.eligible.state).toBe("decided");
    expect(rows).toHaveLength(1);
    expect(rows.at(0)).toMatchObject({
      lane: "pool",
      unitsConsumed: 0,
      rawUsageMicroUnits: 4200,
      workspaceId: null,
      inputTokens: 1_000_000,
    });
  });

  test.each(["byok", "instance"] as const)(
    "records %s usage at the decision rate",
    async (keySource) => {
      const { client, rows, usageMetering } = setup(keySource);
      const result = await decideMany({
        generator: failingDecisionGenerator,
        id: "test.usage",
        dataClass: "public_corpus",
        orgAIConfig: null,
        state: "eligible",
        questions,
        client,
        usageMetering,
      });
      expect(result.decisions.eligible.state).toBe("decided");
      expect(rows).toHaveLength(1);
      expect(rows.at(0)).toMatchObject({
        organizationId: usageMetering.organizationId,
        userId: usageMetering.userId,
        modelRole: "decision",
        idempotencyKey: "decision:decision-call-1",
        rawUsageMicroUnits: 4200,
        unitsConsumed: keySource === "byok" ? 0 : 63,
        isByok: keySource === "byok",
        modelProvider: "typesafe",
        modelId: "jev-test",
        requestedModelId: client.model,
        inputTokens: 1_000_000,
        outputTokens: 400,
        cacheReadTokens: null,
        cacheWriteTokens: null,
        reasoningTokens: null,
      });
    },
  );

  test("keeps the normal action floor for tiny platform calls", () => {
    expect(
      decisionUsageUnitsFromTokens({
        provider: "typesafe",
        inputTokens: 1,
        actionType: "case_law",
        isByok: false,
      }),
    ).toEqual({ rawUsageMicroUnits: 1, unitsConsumed: 12 });
    expect(
      decisionUsageUnitsFromTokens({
        provider: "typesafe",
        inputTokens: 1,
        actionType: "case_law",
        isByok: true,
      }),
    ).toEqual({ rawUsageMicroUnits: 1, unitsConsumed: 0 });
  });

  test("does not spend instance funds behind a generative BYOK preflight", async () => {
    const { client, rows, usageMetering, calls } = setup("instance");
    const result = await decideMany({
      generator: failingDecisionGenerator,
      id: "test.byok-preflight",
      dataClass: "public_corpus",
      orgAIConfig: {
        providers: [{ provider: "openai", apiKey: "org-key" }],
        overrideModels: {
          chat: { provider: "openai", modelId: "gpt-5" },
          fast: { provider: "openai", modelId: "gpt-5-mini" },
          reasoning: { provider: "openai", modelId: "gpt-5" },
          pdf: { provider: "openai", modelId: "gpt-5-mini" },
        },
        decision: null,
      },
      state: "eligible",
      questions,
      client,
      usageMetering,
    });
    expect(result.decisions.eligible).toMatchObject({
      state: "undecided",
      reason: "failed",
      source: "generative",
    });
    expect(calls()).toBe(0);
    expect(rows).toEqual([]);
  });

  test("captures ledger failure while preserving the successful answer", async () => {
    const recording = installRecordingAnalytics();
    try {
      const { client, usageMetering } = setup("byok");
      const { safeDb } = createScopedDbMock({
        select: () => {
          throw new Error("ledger unavailable");
        },
      });
      const result = await decideMany({
        generator: failingDecisionGenerator,
        id: "test.ledger-failure",
        dataClass: "public_corpus",
        orgAIConfig: null,
        state: "eligible",
        questions,
        client,
        usageMetering: { ...usageMetering, safeDb },
      });
      expect(result.decisions.eligible.state).toBe("decided");
      expect(recording.exceptions()).toHaveLength(1);
    } finally {
      recording.restore();
    }
  });
});

test.each(["eu", "global"] as const)(
  "meters refused OpenAI decisions in %s as BYOK decision usage",
  async (region) => {
    const { rows, usageMetering } = setup("byok");
    const client = createOpenAIDecisionsClient({
      apiKey: "fixture",
      region,
      fetcher: async () =>
        Response.json({
          model: "gpt-6-luna",
          answers: [{ type: "refusal", name: "eligible" }],
          usage: { input_tokens: 1_000_000, output_tokens: 0 },
        }),
    });
    const result = await decideMany({
      generator: failingDecisionGenerator,
      id: "test.refused-usage",
      dataClass: "customer",
      orgAIConfig: null,
      state: "eligible",
      questions,
      client: { ...client, keySource: "byok" },
      usageMetering,
    });
    expect(result.decisions.eligible).toEqual({
      state: "undecided",
      reason: "failed",
      failureReason: "tagged_failure",
      confidence: null,
      source: "generative",
      model: null,
    });
    expect(rows).toHaveLength(1);
    expect(rows.at(0)).toMatchObject({
      modelRole: "decision",
      rawUsageMicroUnits: region === "eu" ? 11_000 : 10_000,
      unitsConsumed: 0,
      isByok: true,
    });
  },
);
