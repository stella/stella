import {
  ANSWER_OUTPUT_TOKENS,
  COMPARISON_OUTPUT_TOKENS,
  tokensForChars,
  UNLISTED_MODEL_OUTPUT_TOKENS,
} from "@/api/lib/skill-blind-tests/contract";
import type { BlindInput } from "@/api/lib/skill-blind-tests/contract";
import {
  answerSystemPrompt,
  documentsText,
} from "@/api/lib/skill-blind-tests/prompts";
import type { OutputTokenBudget } from "@/api/lib/tanstack-ai-generate";

/** What a request carries beside its texts: tools, a schema, the wrapping. */
const REQUEST_OVERHEAD_TOKENS = 1000;

/** Everything an answer may be given: the packet and the whole skill. */
export const answerPromptChars = ({ documents, skill }: BlindInput): number =>
  answerSystemPrompt(skill).length +
  documentsText(documents).length +
  (skill?.files.reduce((total, { content }) => total + content.length, 0) ?? 0);

/** What an answer asks a model for. One limit holds for all its steps, so it
 *  leaves room for every file the run may open. */
export const answerOutputBudget = (input: BlindInput): OutputTokenBudget => {
  const promptTokens =
    tokensForChars(answerPromptChars(input)) + REQUEST_OVERHEAD_TOKENS;
  return {
    tokens: ANSWER_OUTPUT_TOKENS,
    ifUnlistedModel: UNLISTED_MODEL_OUTPUT_TOKENS,
    promptTokens: () => promptTokens,
  };
};

/** What a comparison asks a model for. Its prompt grows when it is repaired,
 *  so its size is asked for before every request. */
export const comparisonOutputBudget = (
  promptTokens: () => number,
): OutputTokenBudget => ({
  tokens: COMPARISON_OUTPUT_TOKENS,
  ifUnlistedModel: UNLISTED_MODEL_OUTPUT_TOKENS,
  promptTokens: () => promptTokens() + REQUEST_OVERHEAD_TOKENS,
});
