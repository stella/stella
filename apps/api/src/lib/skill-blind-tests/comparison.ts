import { panic } from "better-result";
import * as v from "valibot";

import {
  SKILL_BLIND_TEST_LIMITS,
  SKILL_BLIND_TEST_POINT_KINDS,
} from "@stll/api-contract/skill-blind-test";
import type {
  SkillBlindTestCause,
  SkillBlindTestComparison,
  SkillBlindTestMatch,
  SkillBlindTestPoint,
  SkillBlindTestResult,
} from "@stll/api-contract/skill-blind-test";

import { quoteOccursInText } from "@/api/lib/scouts/document-deadlines.logic";

/**
 * What code decides about a comparison. A model reads the texts and quotes
 * them; a verdict stands only on quotes found in the text they are said to
 * come from, and what cannot be shown stays undecided.
 */

const boundedText = (maxLength: number) =>
  v.pipe(v.string(), v.trim(), v.maxLength(maxLength));
const quoteSchema = v.nullable(boundedText(SKILL_BLIND_TEST_LIMITS.quoteChars));

export const listedPointsSchema = v.strictObject({
  points: v.pipe(
    v.array(
      v.strictObject({
        kind: v.picklist(SKILL_BLIND_TEST_POINT_KINDS),
        text: boundedText(SKILL_BLIND_TEST_LIMITS.pointChars),
        quote: boundedText(SKILL_BLIND_TEST_LIMITS.quoteChars),
      }),
    ),
    v.maxLength(SKILL_BLIND_TEST_LIMITS.points),
  ),
});

/** The listed points whose quote the outcome really contains. */
export const settlePoints = (
  { points }: v.InferOutput<typeof listedPointsSchema>,
  outcome: string,
): SkillBlindTestPoint[] =>
  points
    .filter(
      ({ quote, text }) => text.length > 0 && quoteOccursInText(quote, outcome),
    )
    .map((point, index) => ({ id: `p${String(index + 1)}`, ...point }));

const readingSchema = v.strictObject({
  reading: v.picklist(["same", "different", "absent", "unclear"]),
  /** The outcome's words the reading rests on. */
  outcomeQuote: quoteSchema,
  /** The answer's words the reading rests on. */
  answerQuote: quoteSchema,
});
type Reading = v.InferOutput<typeof readingSchema>;

export const matchingSchema = v.strictObject({
  points: v.pipe(
    v.array(
      v.strictObject({
        id: v.string(),
        answers: v.pipe(
          v.array(
            v.strictObject({ answer: v.string(), ...readingSchema.entries }),
          ),
          v.maxLength(2),
        ),
      }),
    ),
    v.maxLength(SKILL_BLIND_TEST_LIMITS.points),
  ),
  extras: v.pipe(
    v.array(
      v.strictObject({
        answer: v.string(),
        text: boundedText(SKILL_BLIND_TEST_LIMITS.pointChars),
        quote: boundedText(SKILL_BLIND_TEST_LIMITS.quoteChars),
      }),
    ),
    v.maxLength(SKILL_BLIND_TEST_LIMITS.extras * 2),
  ),
});
type Matching = v.InferOutput<typeof matchingSchema>;

type AnswerName = "withSkill" | "withoutSkill";
export type LabelledAnswer = {
  label: "A" | "B";
  name: AnswerName;
  text: string;
};

/**
 * The answers under neutral labels, in an order that says nothing about which
 * had the skill.
 */
export const labelAnswers = (
  {
    withSkill,
    withoutSkill,
  }: { withSkill: string; withoutSkill: string | null },
  random: () => number,
): LabelledAnswer[] => {
  if (withoutSkill === null) {
    return [{ label: "A", name: "withSkill", text: withSkill }];
  }
  const skillFirst = random() < 0.5;
  return [
    skillFirst
      ? { label: "A", name: "withSkill", text: withSkill }
      : { label: "A", name: "withoutSkill", text: withoutSkill },
    skillFirst
      ? { label: "B", name: "withoutSkill", text: withoutSkill }
      : { label: "B", name: "withSkill", text: withSkill },
  ];
};

const UNDECIDED: SkillBlindTestMatch = { verdict: "undecided", quote: null };

/**
 * Found and different need the words of both sides. The author's own point
 * has no quote in the outcome, so the author's text stands for it.
 */
const settleReading = ({
  answer,
  outcome,
  point,
  reading,
}: {
  answer: string;
  outcome: string;
  point: SkillBlindTestPoint;
  reading: Reading | undefined;
}): SkillBlindTestMatch => {
  if (reading === undefined || reading.reading === "unclear") {
    return UNDECIDED;
  }
  if (reading.reading === "absent") {
    return { verdict: "missed", quote: null };
  }
  const { answerQuote, outcomeQuote } = reading;
  const outcomeShown =
    point.quote === null ||
    (outcomeQuote !== null && quoteOccursInText(outcomeQuote, outcome));
  if (
    !outcomeShown ||
    answerQuote === null ||
    !quoteOccursInText(answerQuote, answer)
  ) {
    return UNDECIDED;
  }
  return {
    verdict: reading.reading === "same" ? "found" : "different",
    quote: answerQuote,
  };
};

const RESULT_ORDER = {
  missed: 0,
  different: 1,
  undecided: 2,
  found: 3,
} as const satisfies Record<SkillBlindTestMatch["verdict"], number>;

export const settleMatching = ({
  answers,
  matching,
  outcome,
  points,
}: {
  answers: readonly LabelledAnswer[];
  matching: Matching;
  outcome: string;
  points: readonly SkillBlindTestPoint[];
}): SkillBlindTestComparison => {
  const readings = new Map(
    matching.points.flatMap(({ answers: read, id }) =>
      read.map((reading) => [`${id}:${reading.answer}`, reading] as const),
    ),
  );
  const matchOf = (
    point: SkillBlindTestPoint,
    name: AnswerName,
  ): SkillBlindTestMatch | null => {
    const answer = answers.find((candidate) => candidate.name === name);
    return answer === undefined
      ? null
      : settleReading({
          answer: answer.text,
          outcome,
          point,
          reading: readings.get(`${point.id}:${answer.label}`),
        });
  };
  const skillAnswer =
    answers.find(({ name }) => name === "withSkill") ??
    panic("A comparison needs the answer with the skill");
  return {
    results: points
      .map((point) => ({
        point,
        withSkill: matchOf(point, "withSkill") ?? UNDECIDED,
        withoutSkill: matchOf(point, "withoutSkill"),
        cause: null,
      }))
      .toSorted(
        (left, right) =>
          RESULT_ORDER[left.withSkill.verdict] -
          RESULT_ORDER[right.withSkill.verdict],
      ),
    extras: matching.extras
      .filter(
        ({ answer, quote, text }) =>
          answer === skillAnswer.label &&
          text.length > 0 &&
          quoteOccursInText(quote, skillAnswer.text),
      )
      .slice(0, SKILL_BLIND_TEST_LIMITS.extras)
      .map(({ quote, text }) => ({ quote, text })),
  };
};

/** Only a miss and a different answer have a cause to look for, and only until
 *  the search has said something about them. */
export const pointsNeedingCause = (comparison: SkillBlindTestComparison) =>
  comparison.results.filter(
    ({ cause, withSkill }) =>
      cause === null &&
      (withSkill.verdict === "missed" || withSkill.verdict === "different"),
  );

export const causesSchema = v.strictObject({
  points: v.pipe(
    v.array(
      v.strictObject({
        id: v.string(),
        /** Where the skill deals with the point; null when it does not. */
        skill: v.nullable(
          v.strictObject({
            path: v.string(),
            quote: boundedText(SKILL_BLIND_TEST_LIMITS.quoteChars),
          }),
        ),
        /** Whether the point rests on a fact of the case, and where it is. */
        fact: v.strictObject({
          needed: v.boolean(),
          quote: quoteSchema,
        }),
      }),
    ),
    v.maxLength(SKILL_BLIND_TEST_LIMITS.points),
  ),
});
type CauseReading = v.InferOutput<typeof causesSchema>["points"][number];

export type SkillFileText = { path: string; content: string };
export type SkillReading = {
  files: readonly SkillFileText[];
  /** False when the skill was too long to be read whole. */
  complete: boolean;
};

const undecidedCause = {
  type: "undecided",
  path: null,
  quote: null,
} as const satisfies NonNullable<SkillBlindTestResult["cause"]>;

const settleCause = ({
  documents,
  filesOpened,
  reading,
  skill,
}: {
  documents: readonly string[];
  filesOpened: ReadonlySet<string>;
  reading: CauseReading | undefined;
  skill: SkillReading;
}): NonNullable<SkillBlindTestResult["cause"]> => {
  if (reading === undefined) {
    return undecidedCause;
  }
  const { fact, skill: claimed } = reading;
  if (
    fact.needed &&
    (fact.quote === null ||
      !documents.some((text) => quoteOccursInText(fact.quote ?? "", text)))
  ) {
    return { type: "fact_not_in_documents", path: null, quote: null };
  }
  if (claimed === null) {
    return skill.complete
      ? { type: "not_in_skill", path: null, quote: null }
      : undecidedCause;
  }
  const file = skill.files.find(({ path }) => path === claimed.path);
  if (file === undefined || !quoteOccursInText(claimed.quote, file.content)) {
    return undecidedCause;
  }
  const type: SkillBlindTestCause = filesOpened.has(file.path)
    ? "opened_not_applied"
    : "file_not_opened";
  return { type, path: file.path, quote: claimed.quote };
};

/** The comparison as it stands where the search for the causes failed. */
export const withoutCauses = (
  comparison: SkillBlindTestComparison,
): SkillBlindTestComparison => {
  const needed = new Set(
    pointsNeedingCause(comparison).map(({ point }) => point.id),
  );
  return {
    ...comparison,
    results: comparison.results.map((result) =>
      needed.has(result.point.id)
        ? {
            ...result,
            cause: { type: "not_examined", path: null, quote: null },
          }
        : result,
    ),
  };
};

export const settleCauses = ({
  causes,
  comparison,
  documents,
  filesOpened,
  skill,
}: {
  causes: v.InferOutput<typeof causesSchema>;
  comparison: SkillBlindTestComparison;
  documents: readonly string[];
  filesOpened: readonly string[];
  skill: SkillReading;
}): SkillBlindTestComparison => {
  const readings = new Map(
    causes.points.map((reading) => [reading.id, reading]),
  );
  const needed = new Set(
    pointsNeedingCause(comparison).map(({ point }) => point.id),
  );
  const opened = new Set(filesOpened);
  return {
    ...comparison,
    results: comparison.results.map((result) => {
      if (!needed.has(result.point.id)) {
        return result;
      }
      const cause = settleCause({
        documents,
        filesOpened: opened,
        reading: readings.get(result.point.id),
        skill,
      });
      // The run without the skill had the same documents, so a point it found
      // is in them.
      const isContradicted =
        cause.type === "fact_not_in_documents" &&
        result.withoutSkill?.verdict === "found";
      return { ...result, cause: isContradicted ? undecidedCause : cause };
    }),
  };
};
