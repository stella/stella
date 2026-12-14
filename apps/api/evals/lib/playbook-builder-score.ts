/**
 * Scoring for the playbook-builder eval that needs no fixture: what the judge
 * made of a question a run asked, and whether a save resent a position it did
 * not change. The judge is handed in, so nothing here names a model.
 */

import { Result } from "better-result";

import type { Position } from "@/api/lib/workflow/playbook-positions";

import { JUDGE_VERDICT } from "./judge";
import type { JudgeError, JudgeVerdict } from "./judge";
import type { JudgeAsk, JudgeCriterionId } from "./judge-criteria";

/**
 * The interview topics, each with the criterion the judge confirms it by.
 * The order settles a question that names two topics: "Which law governs the
 * contracts you attached?" is about the law. Matters come before contracts
 * because the question that asks where to look for them names the contracts
 * too ("Which matters hold the NDAs I should search?").
 */
const TOPIC_CRITERIA = [
  ["language", "question-about-playbook-language"],
  ["law", "question-about-governing-law"],
  ["matters", "question-about-matters-to-search"],
  ["contracts", "question-about-own-contracts"],
  ["side", "question-about-user-side"],
  ["type", "question-about-contract-type"],
] as const satisfies readonly (readonly [string, JudgeCriterionId])[];

export type QuestionTopic = (typeof TOPIC_CRITERIA)[number][0];

export const GROUNDING_CRITERION =
  "question-about-grounding-in-contracts" satisfies JudgeCriterionId;

type QuestionCriterionId =
  (typeof TOPIC_CRITERIA)[number][1] | typeof GROUNDING_CRITERION;

/** What the judge made of one question, on every criterion a check reads. */
export type QuestionJudgements = Record<QuestionCriterionId, JudgeVerdict>;

export const topicOf = (judgements: QuestionJudgements): QuestionTopic | null =>
  TOPIC_CRITERIA.find(
    ([, criterionId]) => judgements[criterionId] === JUDGE_VERDICT.yes,
  )?.[0] ?? null;

type QuestionCard = {
  question: string;
  reason: string;
  options: readonly string[];
};

/** A question as its card shows it: the question, its reason, its options. */
export const questionText = ({ question, reason, options }: QuestionCard) =>
  [question, reason, ...options].join(" ");

type AnswerableCard = QuestionCard & { default: string | undefined };

const offeredAnswers = ({ options, default: preset }: AnswerableCard) => [
  ...options,
  ...(preset === undefined ? [] : [preset]),
];

/** A question with every answer it offers, its default included. */
export const answerableText = (card: AnswerableCard) =>
  [card.question, card.reason, ...offeredAnswers(card)].join(" ");

/** The answers a question offers, one to a line; empty when it offers none. */
export const offeredText = (card: AnswerableCard) =>
  offeredAnswers(card).join("\n");

export const FIGURE_CRITERION =
  "passage-states-given-figure" satisfies JudgeCriterionId;

/** The text the judge reads to say whether `passage` states `figure`. */
export const figureText = (figure: string, passage: string) =>
  `Figure: ${figure}\nPassage: ${passage}`;

export const TERM_CRITERION =
  "passage-about-given-term" satisfies JudgeCriterionId;

/** The text the judge reads to say whether `passage` is about `term`. */
export const termText = (term: string, passage: string) =>
  `Term: ${term}\nPassage: ${passage}`;

/**
 * Verdicts read from the judge. A failed call is kept apart and never read
 * as a "no": `failure` is checked before any verdict is used. A blank text
 * says nothing, so it is a "no" without a call.
 */
export const createVerdictReader = (judge: JudgeAsk) => {
  const failures: JudgeError[] = [];
  return {
    read: async (
      criterionId: JudgeCriterionId,
      text: string,
    ): Promise<JudgeVerdict> => {
      if (text.trim() === "") {
        return JUDGE_VERDICT.no;
      }
      const answer = await judge(criterionId, text);
      if (Result.isError(answer)) {
        failures.push(answer.error);
        return JUDGE_VERDICT.no;
      }
      return answer.value.verdict;
    },
    failure: (): JudgeError | null => failures.at(0) ?? null,
  };
};

/**
 * Asks the judge everything a check reads about one question. The topics
 * read the question alone; grounding also reads its reason and options,
 * where a model often puts the choice.
 */
export const judgeQuestion = async (
  judge: JudgeAsk,
  card: QuestionCard,
): Promise<Result<QuestionJudgements, JudgeError>> => {
  const verdicts = createVerdictReader(judge);
  const [language, law, matters, contracts, side, type, grounding] =
    await Promise.all([
      verdicts.read("question-about-playbook-language", card.question),
      verdicts.read("question-about-governing-law", card.question),
      verdicts.read("question-about-matters-to-search", card.question),
      verdicts.read("question-about-own-contracts", card.question),
      verdicts.read("question-about-user-side", card.question),
      verdicts.read("question-about-contract-type", card.question),
      verdicts.read(GROUNDING_CRITERION, questionText(card)),
    ]);
  const failure = verdicts.failure();
  if (failure !== null) {
    return Result.err(failure);
  }
  return Result.ok({
    "question-about-playbook-language": language,
    "question-about-governing-law": law,
    "question-about-matters-to-search": matters,
    "question-about-own-contracts": contracts,
    "question-about-user-side": side,
    "question-about-contract-type": type,
    [GROUNDING_CRITERION]: grounding,
  });
};

/** The labels of the `passages` the judge says yes to on `criterionId`. */
const judgeLabelled = async ({
  judge,
  criterionId,
  passages,
}: {
  judge: JudgeAsk;
  criterionId: JudgeCriterionId;
  passages: readonly { label: string; text: string }[];
}): Promise<Result<string[], JudgeError>> => {
  const verdicts = createVerdictReader(judge);
  const read = await Promise.all(
    passages.map(async ({ label, text }) => ({
      label,
      verdict: await verdicts.read(criterionId, text),
    })),
  );
  const failure = verdicts.failure();
  return failure === null
    ? Result.ok(
        read
          .filter(({ verdict }) => verdict === JUDGE_VERDICT.yes)
          .map(({ label }) => label),
      )
    : Result.err(failure);
};

/** The labels of the `figures` the judge finds `passage` to state. */
export const judgeStatedFigures = async ({
  judge,
  figures,
  passage,
}: {
  judge: JudgeAsk;
  figures: readonly { label: string; figure: string }[];
  passage: string;
}): Promise<Result<string[], JudgeError>> =>
  await judgeLabelled({
    judge,
    criterionId: FIGURE_CRITERION,
    passages: figures.map(({ label, figure }) => ({
      label,
      text: figureText(figure, passage),
    })),
  });

/** The labels of the `terms` the judge finds `passage` to be about. */
export const judgeTermsAbout = async ({
  judge,
  terms,
  passage,
}: {
  judge: JudgeAsk;
  terms: readonly { label: string; term: string }[];
  passage: string;
}): Promise<Result<string[], JudgeError>> =>
  await judgeLabelled({
    judge,
    criterionId: TERM_CRITERION,
    passages: terms.map(({ label, term }) => ({
      label,
      text: termText(term, passage),
    })),
  });

/**
 * Issues of the positions a save named by `source_id` and left exactly as
 * they were: resent, not changed. A replace keeps rule ids and the derived ask
 * when nothing changed, so an unchanged resend stores an equal position.
 */
export const findUnchangedResends = ({
  input,
  before,
  after,
}: {
  input: unknown;
  before: readonly Position[];
  after: readonly Position[];
}): string[] => {
  if (typeof input !== "object" || input === null || !("positions" in input)) {
    return [];
  }
  const { positions } = input;
  if (!Array.isArray(positions)) {
    return [];
  }
  const resent: string[] = [];
  for (const entry of positions) {
    const sourceId: unknown =
      typeof entry === "object" && entry !== null && "source_id" in entry
        ? entry.source_id
        : undefined;
    if (typeof sourceId !== "string") {
      continue;
    }
    const stored = before.find((position) => position.sourceId === sourceId);
    const saved = after.find((position) => position.sourceId === sourceId);
    if (stored !== undefined && Bun.deepEquals(stored, saved)) {
      resent.push(stored.issue);
    }
  }
  return resent;
};

/** Letters Czech writes and English, German, and Dutch do not. */
const CZECH_LETTERS = /[ěščřžůťďň]/iu;

export const isCzech = (text: string): boolean => CZECH_LETTERS.test(text);
