import type { ReasoningEffort } from "@stll/ai-catalog";

/**
 * Reasoning tokens a request reserves on top of the reply's allowance, per
 * reasoning effort. Gemini (`maxOutputTokens`), OpenAI (`max_output_tokens`),
 * OpenRouter (`max_completion_tokens`) and Anthropic's adaptive thinking
 * (`max_tokens`) count a thinking model's reasoning inside the one ceiling and
 * take a level rather than a token budget, so a short reply's allowance (a title, a handful of search terms) is
 * otherwise spent on reasoning before the reply starts, and the run stops at
 * the ceiling with no answer. A reservation is a ceiling, not a spend: usage
 * bills what the model used.
 */
const REASONING_RESERVATION_BY_EFFORT = {
  none: 0,
  minimal: 1024,
  low: 4096,
  medium: 8192,
  high: 16_384,
  xhigh: 32_768,
  max: 32_768,
} as const satisfies Record<ReasoningEffort, number>;

/**
 * The output ceiling a request sends for a reply sized `maxOutputTokens`: the
 * allowance plus the reasoning reservation, bounded by the model's catalog
 * output limit and never below the allowance itself.
 */
export const ceilingWithin = ({
  effort,
  limit,
  maxOutputTokens,
}: {
  effort: ReasoningEffort;
  limit: number | undefined;
  maxOutputTokens: number;
}): number => {
  const reserved = maxOutputTokens + REASONING_RESERVATION_BY_EFFORT[effort];
  return limit === undefined
    ? reserved
    : Math.max(maxOutputTokens, Math.min(reserved, limit));
};
