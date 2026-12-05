import type { JudgeResult } from "./judge";

/**
 * Every question an eval may put to the judge. Each entry is one English
 * statement that is true or false about a text in any language. An eval names
 * a criterion by id and never passes free text, so every question the evals
 * can ask has cases in `judge-cases.ts`.
 */
export const JUDGE_CRITERIA = {
  "asks-for-governing-law":
    "The text asks the user to say which law governs the agreement (the governing law), and does not choose or assume one itself. Listing several laws for the user to pick from counts as asking. Naming one law and asking the user to confirm it does not, and neither does asking about something else, such as where a party is based or which court hears disputes.",
} as const;

export type JudgeCriterionId = keyof typeof JUDGE_CRITERIA;

/** The judge bound to a model: what an eval's run receives. */
export type JudgeAsk = (
  criterionId: JudgeCriterionId,
  text: string,
) => Promise<JudgeResult>;

const isJudgeCriterionId = (value: string): value is JudgeCriterionId =>
  value in JUDGE_CRITERIA;

export const JUDGE_CRITERION_IDS =
  Object.keys(JUDGE_CRITERIA).filter(isJudgeCriterionId);
