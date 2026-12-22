import {
  ANSWER_OUTPUT_TOKENS,
  BLIND_TEST_USAGE_ACTION,
  COMPARISON_OUTPUT_TOKENS,
  SKILL_ANSWER_MAX_STEPS,
  SKILL_READING_CHARS,
  tokensForChars,
} from "@/api/lib/skill-blind-tests/contract";
import type { FrozenSkill } from "@/api/lib/skill-blind-tests/contract";
import { estimatePromptRunUnits } from "@/api/lib/usage/run-estimate";

/** Model steps besides one per file: the first load and the answer. */
const BASE_SKILL_STEPS = 2;

type EstimateBlindTestUnitsArgs = {
  modelId: string;
  outcomeChars: number;
  packetChars: number;
  skill: Pick<FrozenSkill, "files">;
};

/** The usage units a whole test may take, on the high side. */
export const estimateBlindTestUnits = ({
  modelId,
  outcomeChars,
  packetChars,
  skill,
}: EstimateBlindTestUnitsArgs): number => {
  const skillChars = Math.min(
    SKILL_READING_CHARS,
    skill.files.reduce((total, { content }) => total + content.length, 0),
  );
  const callUnits = (
    plannedCalls: number,
    inputChars: number,
    outputTokensPerCall: number,
  ) =>
    estimatePromptRunUnits({
      modelId,
      actionType: BLIND_TEST_USAGE_ACTION,
      plannedCalls,
      inputTokensPerCall: tokensForChars(inputChars),
      outputTokensPerCall,
      serviceTier: "standard",
    });
  return (
    // The points of the outcome, then the comparison and the causes.
    callUnits(2, outcomeChars, COMPARISON_OUTPUT_TOKENS) +
    callUnits(1, packetChars + skillChars, COMPARISON_OUTPUT_TOKENS) +
    // The answer with the skill reads its files over several steps.
    callUnits(
      Math.min(SKILL_ANSWER_MAX_STEPS, BASE_SKILL_STEPS + skill.files.length),
      packetChars + skillChars,
      ANSWER_OUTPUT_TOKENS,
    ) +
    callUnits(1, packetChars, ANSWER_OUTPUT_TOKENS)
  );
};
