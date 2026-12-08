/**
 * Token counts for evals that call product code which returns no usage. Every
 * model call reports its tokens through analytics, so the eval reads them
 * where production does. Runs execute one at a time, so the difference between
 * two readings is one run's usage.
 */
import type { TokenUsage } from "@tanstack/ai";

import {
  getServerAnalytics,
  setAnalyticsForTesting,
} from "@/api/lib/analytics/client";
import { SERVER_ANALYTICS_EVENTS } from "@/api/lib/analytics/server-analytics";

export type GenerationUsage = {
  requests: number;
  inputTokens: number;
  outputTokens: number;
};

const totals: GenerationUsage = {
  requests: 0,
  inputTokens: 0,
  outputTokens: 0,
};

const readTokenCount = (value: unknown): number =>
  typeof value === "number" ? value : 0;

/** Call once, before the eval's first run. */
export const countGenerationUsage = (): void => {
  setAnalyticsForTesting({
    ...getServerAnalytics(),
    capture: ({ event, properties }) => {
      if (event !== SERVER_ANALYTICS_EVENTS.aiGeneration) {
        return;
      }
      totals.requests += 1;
      totals.inputTokens += readTokenCount(properties["$ai_input_tokens"]);
      totals.outputTokens += readTokenCount(properties["$ai_output_tokens"]);
    },
  });
};

export const generationUsageNow = (): GenerationUsage => ({ ...totals });

export const generationUsageSince = (
  before: GenerationUsage,
): GenerationUsage => ({
  requests: totals.requests - before.requests,
  inputTokens: totals.inputTokens - before.inputTokens,
  outputTokens: totals.outputTokens - before.outputTokens,
});

/** Null when no model call reported in, so the cost reads as unknown. */
export const toTokenUsage = ({
  requests,
  inputTokens,
  outputTokens,
}: GenerationUsage): TokenUsage | null =>
  requests === 0
    ? null
    : {
        promptTokens: inputTokens,
        completionTokens: outputTokens,
        totalTokens: inputTokens + outputTokens,
      };
