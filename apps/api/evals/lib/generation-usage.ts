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
  /** Calls that reported no token counts, so their cost is unknown. */
  unreportedRequests: number;
  inputTokens: number;
  outputTokens: number;
};

const totals: GenerationUsage = {
  requests: 0,
  unreportedRequests: 0,
  inputTokens: 0,
  outputTokens: 0,
};

/** Call once, before the eval's first run. */
export const countGenerationUsage = (): void => {
  setAnalyticsForTesting({
    ...getServerAnalytics(),
    capture: ({ event, properties }) => {
      if (event !== SERVER_ANALYTICS_EVENTS.aiGeneration) {
        return;
      }
      totals.requests += 1;
      // A call recorded without counts is unreported, never free.
      const input = properties["$ai_input_tokens"];
      const output = properties["$ai_output_tokens"];
      if (typeof input === "number" && typeof output === "number") {
        totals.inputTokens += input;
        totals.outputTokens += output;
      } else {
        totals.unreportedRequests += 1;
      }
    },
  });
};

export const generationUsageNow = (): GenerationUsage => ({ ...totals });

export const generationUsageSince = (
  before: GenerationUsage,
): GenerationUsage => ({
  requests: totals.requests - before.requests,
  unreportedRequests: totals.unreportedRequests - before.unreportedRequests,
  inputTokens: totals.inputTokens - before.inputTokens,
  outputTokens: totals.outputTokens - before.outputTokens,
});

/** Null when no model call reported in, or one reported no counts, so the
 *  cost reads as unknown. */
export const toTokenUsage = ({
  requests,
  unreportedRequests,
  inputTokens,
  outputTokens,
}: GenerationUsage): TokenUsage | null =>
  requests === 0 || unreportedRequests > 0
    ? null
    : {
        promptTokens: inputTokens,
        completionTokens: outputTokens,
        totalTokens: inputTokens + outputTokens,
      };
