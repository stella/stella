import { panic } from "better-result";

import type {
  SkillBlindTestAnswerDecision,
  SkillBlindTestDecision,
  SkillBlindTestDecisionChange,
  SkillBlindTestResult,
  SkillBlindTestVerdict,
} from "./skill-blind-test";

/**
 * What a point adds to the score of an answer. A point that says nothing about
 * the skill is `not_counted`, and then for both answers.
 */
export type SkillBlindTestStanding = "found" | "not_found" | "not_counted";

type StandingByVerdict = Record<SkillBlindTestVerdict, SkillBlindTestStanding>;

const VERDICT_STANDING = {
  found: "found",
  different: "not_found",
  missed: "not_found",
  undecided: "not_found",
} as const satisfies StandingByVerdict;

const FOUND = {
  found: "found",
  different: "found",
  missed: "found",
  undecided: "found",
} as const satisfies StandingByVerdict;

const NOT_FOUND = {
  found: "not_found",
  different: "not_found",
  missed: "not_found",
  undecided: "not_found",
} as const satisfies StandingByVerdict;

// A wrong outcome turns the comparison round: the answer that agrees with it
// is wrong, the one that does not is right. Where stella could not tell
// whether an answer agrees, nothing is left to hold it against.
const OUTCOME_WRONG = {
  found: "not_found",
  different: "found",
  missed: "found",
  undecided: "not_counted",
} as const satisfies StandingByVerdict;

const NOT_COUNTED = {
  found: "not_counted",
  different: "not_counted",
  missed: "not_counted",
  undecided: "not_counted",
} as const satisfies StandingByVerdict;

/**
 * How the author's word turns each answer's verdict. What is said about the
 * answer with the skill leaves the other answer as it was; what is said about
 * the point itself holds for both.
 */
const DECIDED_STANDING = {
  found: { withSkill: FOUND, withoutSkill: VERDICT_STANDING },
  missed: { withSkill: NOT_FOUND, withoutSkill: VERDICT_STANDING },
  outcome_wrong: { withSkill: OUTCOME_WRONG, withoutSkill: OUTCOME_WRONG },
  only_this_case: { withSkill: NOT_COUNTED, withoutSkill: NOT_COUNTED },
} as const satisfies Record<
  SkillBlindTestDecision,
  { withSkill: StandingByVerdict; withoutSkill: StandingByVerdict }
>;

const UNDECIDED_STANDING = {
  withSkill: VERDICT_STANDING,
  withoutSkill: VERDICT_STANDING,
} as const;

type StandingInput = Pick<
  SkillBlindTestResult,
  "cause" | "withSkill" | "withoutSkill"
>;

export type SkillBlindTestStandings = {
  withSkill: SkillBlindTestStanding;
  /** Null when the test had no run without the skill. */
  withoutSkill: SkillBlindTestStanding | null;
};

/** The author's word on one point, for each answer it was given on. */
export type SkillBlindTestPointDecisions = {
  withSkill: SkillBlindTestDecision | null;
  withoutSkill: SkillBlindTestAnswerDecision | null;
};

/**
 * How one point stands for each answer, from the verdicts and the author's
 * decisions on it. A correction of the answer without the skill stands in the
 * place of its verdict, so a view of the point turns the corrected one. Both scores are out of the same points, so a point that
 * cannot count for one answer counts for neither. No answer can hold a fact
 * the documents lack, so such a point counts only once the author says an
 * answer has it.
 */
export const blindTestStandings = (
  { cause, withSkill, withoutSkill }: StandingInput,
  decisions: SkillBlindTestPointDecisions,
): SkillBlindTestStandings => {
  const table =
    decisions.withSkill === null
      ? UNDECIDED_STANDING
      : DECIDED_STANDING[decisions.withSkill];
  const standings = {
    withSkill: table.withSkill[withSkill.verdict],
    withoutSkill:
      withoutSkill === null
        ? null
        : table.withoutSkill[decisions.withoutSkill ?? withoutSkill.verdict],
  };
  const isCounted =
    standings.withSkill !== "not_counted" &&
    standings.withoutSkill !== "not_counted" &&
    (cause?.type !== "fact_not_in_documents" ||
      decisions.withSkill === "found" ||
      (withoutSkill !== null && decisions.withoutSkill === "found"));
  return isCounted
    ? standings
    : {
        withSkill: "not_counted",
        withoutSkill: withoutSkill === null ? null : "not_counted",
      };
};

/**
 * The author's decisions of a test: the one on the answer with the skill under
 * the point's id, the one on the other answer under `blindTestDecisionKey`.
 */
export type SkillBlindTestDecisions = Readonly<
  Partial<Record<string, SkillBlindTestDecision>>
>;

/** Where a decision is kept. One key each, so no write takes away another. */
export const blindTestDecisionKey = ({
  answer,
  pointId,
}: Pick<SkillBlindTestDecisionChange, "answer" | "pointId">): string =>
  answer === "withSkill" ? pointId : `${pointId}:withoutSkill`;

const answerDecision = (
  decision: SkillBlindTestDecision,
): SkillBlindTestAnswerDecision => {
  switch (decision) {
    case "found":
    case "missed":
      return decision;
    case "outcome_wrong":
    case "only_this_case":
      return panic("A view of a point is kept on the answer with the skill");
    default:
      decision satisfies never;
      return panic("Unknown decision of a blind test");
  }
};

export const blindTestDecisionsOn = (
  { point: { id: pointId } }: Pick<SkillBlindTestResult, "point">,
  decisions: SkillBlindTestDecisions,
): SkillBlindTestPointDecisions => {
  const plain =
    decisions[blindTestDecisionKey({ answer: "withoutSkill", pointId })];
  return {
    withSkill:
      decisions[blindTestDecisionKey({ answer: "withSkill", pointId })] ?? null,
    withoutSkill: plain === undefined ? null : answerDecision(plain),
  };
};

export type SkillBlindTestScore = {
  total: number;
  withSkill: number;
  /** Null when the test had no run without the skill. */
  withoutSkill: number | null;
};

/**
 * The score of a test. It is always worked out here from the verdicts and the
 * decisions and never stored, so the page and the list cannot disagree.
 */
export const blindTestScore = (
  results: readonly SkillBlindTestResult[],
  decisions: SkillBlindTestDecisions,
): SkillBlindTestScore => {
  const counted = results
    .map((result) =>
      blindTestStandings(result, blindTestDecisionsOn(result, decisions)),
    )
    .filter(({ withSkill }) => withSkill !== "not_counted");
  const hasPlainRun = results.some(({ withoutSkill }) => withoutSkill !== null);
  return {
    total: counted.length,
    withSkill: counted.filter(({ withSkill }) => withSkill === "found").length,
    withoutSkill: hasPlainRun
      ? counted.filter(({ withoutSkill }) => withoutSkill === "found").length
      : null,
  };
};
