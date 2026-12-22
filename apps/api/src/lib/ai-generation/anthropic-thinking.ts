import type {
  BetaOutputConfig,
  BetaThinkingConfigParam,
} from "@anthropic-ai/sdk/resources/beta/messages/messages";
import { panic } from "better-result";

import {
  getAnthropicThinkingSupport,
  type ReasoningEffort,
  type ResolvedReasoningEffort,
  resolveReasoningEffort,
} from "@stll/ai-catalog";

import { ceilingWithin } from "@/api/lib/ai-generation/reasoning-ceiling";

/**
 * Every decision about a Claude model's thinking on the Messages API: what a
 * request sends, whether a continued tool-use turn may turn thinking off, and
 * the output room reasoning needs. Models differ in what they accept, so other
 * modules pass these results on and never build a `thinking` value.
 */
export type AnthropicThinkingOptions = {
  thinking?: BetaThinkingConfigParam | undefined;
  output_config?: BetaOutputConfig | undefined;
};

const THINKING_OFF = { type: "disabled" } as const;
const THINKING_BUDGET_TOKENS = 10_000;

/**
 * The largest `max_tokens` the Anthropic SDK sends without streaming. A
 * reservation stops there, since a deployment may answer unstreamed; a reply
 * that asks for more keeps its whole allowance.
 */
const NON_STREAMING_OUTPUT_TOKENS = 21_333;

/**
 * The effort assumed when a request sends none: the highest default Anthropic
 * publishes, so the reservation is never too small.
 */
const UNSENT_EFFORT = "high" satisfies ReasoningEffort;

type AnthropicEffort = NonNullable<BetaOutputConfig["effort"]>;

const isAnthropicEffort = (
  effort: ResolvedReasoningEffort,
): effort is ResolvedReasoningEffort & AnthropicEffort =>
  effort !== "none" && effort !== "minimal";

/** Thinking turned on in the form the model takes; off for an unknown model. */
export const anthropicThinkingOn = (
  modelId: string,
): BetaThinkingConfigParam => {
  const support = getAnthropicThinkingSupport(modelId);
  if (support === null) {
    return THINKING_OFF;
  }
  switch (support.form) {
    case "adaptive":
      return { type: "adaptive" };
    case "budget":
      return { type: "enabled", budget_tokens: THINKING_BUDGET_TOKENS };
    default:
      support satisfies never;
      return panic("Unhandled Claude thinking form");
  }
};

type AnthropicEffortOptionsInput = {
  modelId: string;
  requested: ReasoningEffort;
};

/**
 * The options for an effort, clamped to what the model accepts. Null when the
 * model takes no effort, which leaves the task's default in place.
 */
export const anthropicEffortOptions = ({
  modelId,
  requested,
}: AnthropicEffortOptionsInput): AnthropicThinkingOptions | null => {
  const effort = resolveReasoningEffort({ modelId, requested });
  if (effort === "none") {
    return { thinking: THINKING_OFF };
  }
  return effort !== null && isAnthropicEffort(effort)
    ? { thinking: anthropicThinkingOn(modelId), output_config: { effort } }
    : null;
};

/**
 * What a request that continues a tool-use turn sends when that turn's
 * thinking cannot be replayed. Null leaves the request as it is: a model that
 * always thinks refuses `disabled` and accepts the turn without its blocks.
 */
export const anthropicContinuationThinking = (
  modelId: string | undefined,
): typeof THINKING_OFF | null =>
  modelId !== undefined &&
  getAnthropicThinkingSupport(modelId)?.canTurnOff === true
    ? THINKING_OFF
    : null;

/** The tokens a declared thinking budget takes out of `max_tokens`. */
export const anthropicThinkingBudget = (
  thinking: BetaThinkingConfigParam | undefined,
): number => (thinking?.type === "enabled" ? thinking.budget_tokens : 0);

type AnthropicOutputCeilingInput = {
  /** The model behind the request, when stella knows it. */
  modelId: string | undefined;
  limit: number | undefined;
  maxOutputTokens: number;
  options: AnthropicThinkingOptions;
};

const reasonsWithoutBudget = (
  modelId: string | undefined,
  thinking: BetaThinkingConfigParam | undefined,
): boolean => {
  if (thinking !== undefined) {
    return thinking.type === "adaptive";
  }
  // Newer models think unasked, and an unnamed deployment may serve one. A
  // model that thinks only when asked gets room it leaves unused.
  return (
    modelId === undefined ||
    getAnthropicThinkingSupport(modelId)?.form === "adaptive"
  );
};

/**
 * The `max_tokens` of a request whose reply is sized `maxOutputTokens`.
 * Thinking counts inside `max_tokens`, so its room is added on top: the
 * declared budget, or the reservation of the effort the model runs at.
 */
export const anthropicOutputCeiling = ({
  limit = NON_STREAMING_OUTPUT_TOKENS,
  maxOutputTokens,
  modelId,
  options: { output_config: outputConfig, thinking },
}: AnthropicOutputCeilingInput): number =>
  reasonsWithoutBudget(modelId, thinking)
    ? ceilingWithin({
        effort: outputConfig?.effort ?? UNSENT_EFFORT,
        limit: Math.min(limit, NON_STREAMING_OUTPUT_TOKENS),
        maxOutputTokens,
      })
    : maxOutputTokens + anthropicThinkingBudget(thinking);
