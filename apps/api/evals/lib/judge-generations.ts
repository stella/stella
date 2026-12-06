/**
 * What the model requests behind one judge answer reported: the tokens they
 * spent and the models that answered. The shared generation path may send a
 * call to another model when the first gives no valid answer, so the judge
 * reads which models answered instead of assuming one.
 */
import type { TokenUsage } from "@tanstack/ai";

import { SERVER_ANALYTICS_EVENTS } from "@/api/lib/analytics/server-analytics";
import type { ServerAnalytics } from "@/api/lib/analytics/server-analytics";

const readTokenCount = (value: unknown): number =>
  typeof value === "number" ? value : 0;

type JudgeGenerations = {
  capture: ServerAnalytics["capture"];
  usage: () => TokenUsage | null;
  modelIds: () => readonly string[];
};

// A model request reports its tokens and its model through analytics, so they
// are read where production reads them.
export const collectJudgeGenerations = (): JudgeGenerations => {
  let usage: TokenUsage | null = null;
  const modelIds = new Set<string>();
  return {
    capture: ({ event, properties }) => {
      if (event !== SERVER_ANALYTICS_EVENTS.aiGeneration) {
        return;
      }
      const modelId = properties["$ai_model"];
      if (typeof modelId === "string") {
        modelIds.add(modelId);
      }
      const promptTokens =
        (usage?.promptTokens ?? 0) +
        readTokenCount(properties["$ai_input_tokens"]);
      const completionTokens =
        (usage?.completionTokens ?? 0) +
        readTokenCount(properties["$ai_output_tokens"]);
      usage = {
        promptTokens,
        completionTokens,
        totalTokens: promptTokens + completionTokens,
      };
    },
    usage: () => usage,
    modelIds: () => [...modelIds],
  };
};
