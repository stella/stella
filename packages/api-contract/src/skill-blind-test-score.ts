import type {
  SkillBlindTestDecision,
  SkillBlindTestResult,
  SkillBlindTestVerdict,
} from "./skill-blind-test";

/**
 * What a point adds to the score of the answer with the skill. A point that
 * says nothing about the skill is `not_counted`, for either answer.
 */
export type SkillBlindTestStanding = "found" | "not_found" | "not_counted";

const VERDICT_STANDING = {
  found: "found",
  different: "not_found",
  missed: "not_found",
  undecided: "not_found",
} as const satisfies Record<SkillBlindTestVerdict, SkillBlindTestStanding>;

/** The author's word replaces the verdict it was said about. */
const DECIDED_STANDING = {
  found: {
    found: "found",
    different: "found",
    missed: "found",
    undecided: "found",
  },
  missed: {
    found: "not_found",
    different: "not_found",
    missed: "not_found",
    undecided: "not_found",
  },
  // A wrong outcome turns the comparison round: the answer that agrees with it
  // is wrong, the one that does not is right. Where stella could not tell
  // whether the answer agrees, nothing is left to hold it against.
  outcome_wrong: {
    found: "not_found",
    different: "found",
    missed: "found",
    undecided: "not_counted",
  },
  only_this_case: {
    found: "not_counted",
    different: "not_counted",
    missed: "not_counted",
    undecided: "not_counted",
  },
} as const satisfies Record<
  SkillBlindTestDecision,
  Record<SkillBlindTestVerdict, SkillBlindTestStanding>
>;

type StandingInput = Pick<SkillBlindTestResult, "cause" | "withSkill">;

/**
 * How one point stands, from the verdict and the author's decision on it. No
 * answer can hold a fact the documents lack, so such a point counts only once
 * the author says the answer has it.
 */
export const blindTestStanding = (
  { cause, withSkill: { verdict } }: StandingInput,
  decision: SkillBlindTestDecision | null,
): SkillBlindTestStanding => {
  if (cause?.type === "fact_not_in_documents" && decision !== "found") {
    return "not_counted";
  }
  return decision === null
    ? VERDICT_STANDING[verdict]
    : DECIDED_STANDING[decision][verdict];
};

export type SkillBlindTestDecisions = Readonly<
  Partial<Record<string, SkillBlindTestDecision>>
>;

export const blindTestDecisionOn = (
  { point }: Pick<SkillBlindTestResult, "point">,
  decisions: SkillBlindTestDecisions,
): SkillBlindTestDecision | null => decisions[point.id] ?? null;

export type SkillBlindTestScore = {
  total: number;
  withSkill: number;
  /** Null when the test had no run without the skill. */
  withoutSkill: number | null;
};

/**
 * The score of a test. It is always worked out here from the verdicts and the
 * decisions and never stored, so the page and the list cannot disagree. A
 * decision speaks of the answer with the skill; the other keeps its verdict.
 */
export const blindTestScore = (
  results: readonly SkillBlindTestResult[],
  decisions: SkillBlindTestDecisions,
): SkillBlindTestScore => {
  const counted = results.flatMap((result) => {
    const standing = blindTestStanding(
      result,
      blindTestDecisionOn(result, decisions),
    );
    return standing === "not_counted" ? [] : [{ result, standing }];
  });
  const hasPlainRun = results.some(({ withoutSkill }) => withoutSkill !== null);
  return {
    total: counted.length,
    withSkill: counted.filter(({ standing }) => standing === "found").length,
    withoutSkill: hasPlainRun
      ? counted.filter(
          ({ result: { withoutSkill } }) => withoutSkill?.verdict === "found",
        ).length
      : null,
  };
};
