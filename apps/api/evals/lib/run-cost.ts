import { getModelRate, MODEL_RATE_UNITS_PER_USD } from "@stll/ai-catalog";

import { computeRawUsageMicroUnits } from "@/api/lib/usage/unit-model";

import type { EvalRunPricer } from "./harness";

/**
 * Prices a run at the catalog's public rate for the model a `--models` entry
 * names. A model the catalog has no rate for gets no price, so a spending
 * limit refuses it instead of metering it at a guessed rate.
 */
export const usdPriceFor: EvalRunPricer = (spec) => {
  const separator = spec.indexOf("::");
  const modelId = separator === -1 ? spec : spec.slice(separator + 2);
  if (getModelRate(modelId) === undefined) {
    return null;
  }
  return ({ promptTokens, completionTokens, promptTokensDetails }) => {
    const cacheReadTokens = promptTokensDetails?.cachedTokens ?? 0;
    const cacheWriteTokens = promptTokensDetails?.cacheWriteTokens ?? 0;
    return (
      computeRawUsageMicroUnits({
        modelId,
        // `promptTokens` is the whole input, cache reads and writes included.
        uncachedInputTokens: Math.max(
          0,
          promptTokens - cacheReadTokens - cacheWriteTokens,
        ),
        outputTokens: completionTokens,
        cacheReadTokens,
        cacheWriteTokens,
      }) / MODEL_RATE_UNITS_PER_USD
    );
  };
};
