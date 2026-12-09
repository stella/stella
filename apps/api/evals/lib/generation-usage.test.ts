import { afterAll, expect, test } from "bun:test";

import {
  getServerAnalytics,
  resetAnalyticsForTesting,
} from "@/api/lib/analytics/client";
import { SERVER_ANALYTICS_EVENTS } from "@/api/lib/analytics/server-analytics";

import {
  countGenerationUsage,
  generationUsageNow,
  generationUsageSince,
  runUsage,
  toTokenUsage,
} from "./generation-usage";

afterAll(() => {
  resetAnalyticsForTesting();
});

countGenerationUsage();

const generation = (properties: Record<string, unknown>): void => {
  getServerAnalytics().capture({
    distinctId: "eval",
    event: SERVER_ANALYTICS_EVENTS.aiGeneration,
    properties,
  });
};

test("a run whose calls all report counts has their sum", () => {
  const before = generationUsageNow();
  generation({ $ai_input_tokens: 120, $ai_output_tokens: 30 });
  generation({ $ai_input_tokens: 0, $ai_output_tokens: 0 });

  expect(toTokenUsage(generationUsageSince(before))).toEqual({
    promptTokens: 120,
    completionTokens: 30,
    totalTokens: 150,
  });
});

test("a run with a call that reported no counts has unknown usage, not a free one", () => {
  const before = generationUsageNow();
  generation({ $ai_input_tokens: 120, $ai_output_tokens: 30 });
  generation({ $ai_latency: 1.5 });

  const usage = generationUsageSince(before);
  expect(usage).toMatchObject({ requests: 2, unreportedRequests: 1 });
  expect(toTokenUsage(usage)).toBeNull();
});

test("a run that made no call has unknown usage", () => {
  const before = generationUsageNow();

  expect(toTokenUsage(generationUsageSince(before))).toBeNull();
});

test("the recorded usage tells a call without counts from no call at all", () => {
  const before = generationUsageNow();
  expect(runUsage(generationUsageSince(before))).toEqual({ usage: null });

  generation({ $ai_input_tokens: 120, $ai_output_tokens: 30 });
  generation({ $ai_is_error: true });
  expect(runUsage(generationUsageSince(before))).toEqual({
    usage: null,
    usageUnknown: true,
  });
});
