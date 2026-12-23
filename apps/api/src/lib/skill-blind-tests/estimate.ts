import { panic } from "better-result";

import { SKILL_BLIND_TEST_LIMITS } from "@stll/api-contract/skill-blind-test";

import {
  BLIND_TEST_USAGE_ACTION,
  MIN_OUTPUT_TOKENS,
  SKILL_ANSWER_MAX_STEPS,
  SKILL_READING_CHARS,
  tokensForChars,
} from "@/api/lib/skill-blind-tests/contract";
import type {
  BlindInput,
  FrozenSkill,
} from "@/api/lib/skill-blind-tests/contract";
import {
  answerOutputBudget,
  answerPromptChars,
  comparisonOutputBudget,
} from "@/api/lib/skill-blind-tests/output-budget";
import {
  CAUSES_PROMPT,
  causesText,
  LIST_POINTS_PROMPT,
  MATCHING_PROMPT,
  matchingText,
  outcomeText,
} from "@/api/lib/skill-blind-tests/prompts";
import { plannedOutputCeiling } from "@/api/lib/tanstack-ai-generate";
import type { ResolvedTanStackTextModel } from "@/api/lib/tanstack-ai-models";
import { estimatePromptRunUnits } from "@/api/lib/usage/run-estimate";

/** Model steps besides one per file: the first load and the answer. */
const BASE_SKILL_STEPS = 2;

/** As many points as a test may have, each as long as it may be. */
const LONGEST_POINTS = Array.from(
  { length: SKILL_BLIND_TEST_LIMITS.points },
  (_, index) => ({
    id: `p${String(index + 1)}`,
    kind: "conclusion" as const,
    text: "x".repeat(SKILL_BLIND_TEST_LIMITS.pointChars),
    quote: "x".repeat(SKILL_BLIND_TEST_LIMITS.quoteChars),
  }),
);

type PlanBlindTestCallsArgs = {
  /** The model both answers are asked of. */
  answering: ResolvedTanStackTextModel;
  /** The model that lists the points and compares the answers. */
  comparing: ResolvedTanStackTextModel;
  documents: readonly string[];
  outcome: string;
  skill: FrozenSkill;
};

type PlannedCalls = {
  modelId: string;
  plannedCalls: number;
  inputTokensPerCall: number;
  outputTokensPerCall: number;
};

const outputLimit = (
  ...planned: Parameters<typeof plannedOutputCeiling>
): number =>
  plannedOutputCeiling(...planned) ??
  panic("A blind test request carries no output limit");

/**
 * The calls of a whole test at the output limit each is sent with, which is
 * also what the run sets aside for them. A call sent again is not planned.
 */
export const planBlindTestCalls = ({
  answering,
  comparing,
  documents,
  outcome,
  skill,
}: PlanBlindTestCallsArgs): PlannedCalls[] => {
  const answerLimitOf = (input: BlindInput) =>
    outputLimit(answering, answerOutputBudget(input));
  const skillChars = skill.files.reduce(
    (total, { content }) => total + content.length,
    0,
  );
  const compared = (inputTokensPerCall: number): PlannedCalls => ({
    modelId: comparing.modelId,
    plannedCalls: 1,
    inputTokensPerCall,
    outputTokensPerCall: outputLimit(
      comparing,
      comparisonOutputBudget(() => inputTokensPerCall),
    ),
  });
  const answered = (plannedCalls: number, input: BlindInput): PlannedCalls => ({
    modelId: answering.modelId,
    plannedCalls,
    inputTokensPerCall: tokensForChars(answerPromptChars(input)),
    outputTokensPerCall: answerLimitOf(input),
  });
  return [
    compared(
      tokensForChars(LIST_POINTS_PROMPT.length + outcomeText(outcome).length),
    ),
    // The answer with the skill reads its files over several steps.
    answered(
      Math.min(SKILL_ANSWER_MAX_STEPS, BASE_SKILL_STEPS + skill.files.length),
      { documents, skill },
    ),
    answered(1, { documents, skill: null }),
    // Both answers are part of what is compared.
    compared(
      tokensForChars(
        MATCHING_PROMPT.length +
          matchingText({ answers: [], outcome, points: LONGEST_POINTS }).length,
      ) +
        answerLimitOf({ documents, skill }) +
        answerLimitOf({ documents, skill: null }),
    ),
    compared(
      tokensForChars(
        CAUSES_PROMPT.length +
          causesText({ documents, files: [], points: LONGEST_POINTS }).length +
          Math.min(SKILL_READING_CHARS, skillChars),
      ),
    ),
  ];
};

/**
 * Whether the models can take what the test is sure to send them and still
 * have room to answer. How much the comparison grows with the points and the
 * answers is not known yet; the search for the causes can be left out.
 */
export const blindTestFitsModels = ({
  answering,
  comparing,
  documents,
  outcome,
  skill,
}: PlanBlindTestCallsArgs): boolean => {
  const comparisonLimit = (promptChars: number, answerTokens: number) =>
    outputLimit(
      comparing,
      comparisonOutputBudget(() => tokensForChars(promptChars) + answerTokens),
    );
  return [
    comparisonLimit(LIST_POINTS_PROMPT.length + outcomeText(outcome).length, 0),
    outputLimit(answering, answerOutputBudget({ documents, skill })),
    outputLimit(answering, answerOutputBudget({ documents, skill: null })),
    comparisonLimit(
      MATCHING_PROMPT.length +
        matchingText({ answers: [], outcome, points: [] }).length,
      2 * MIN_OUTPUT_TOKENS,
    ),
  ].every((limit) => limit >= MIN_OUTPUT_TOKENS);
};

/** The usage units a whole test may take, on the high side. */
export const estimateBlindTestUnits = (args: PlanBlindTestCallsArgs): number =>
  planBlindTestCalls(args).reduce(
    (total, calls) =>
      total +
      estimatePromptRunUnits({
        ...calls,
        actionType: BLIND_TEST_USAGE_ACTION,
        serviceTier: "standard",
      }),
    0,
  );
