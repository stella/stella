import type {
  SkillBlindTestDecision,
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

/**
 * How one point stands for each answer, from the verdicts and the author's
 * decision on it. Both scores are out of the same points, so a point that
 * cannot count for one answer counts for neither. No answer can hold a fact
 * the documents lack, so such a point counts only once the author says the
 * answer has it.
 */
export const blindTestStandings = (
  { cause, withSkill, withoutSkill }: StandingInput,
  decision: SkillBlindTestDecision | null,
): SkillBlindTestStandings => {
  const table =
    decision === null ? UNDECIDED_STANDING : DECIDED_STANDING[decision];
  const standings = {
    withSkill: table.withSkill[withSkill.verdict],
    withoutSkill:
      withoutSkill === null ? null : table.withoutSkill[withoutSkill.verdict],
  };
  const isCounted =
    standings.withSkill !== "not_counted" &&
    standings.withoutSkill !== "not_counted" &&
    (cause?.type !== "fact_not_in_documents" || decision === "found");
  return isCounted
    ? standings
    : {
        withSkill: "not_counted",
        withoutSkill: withoutSkill === null ? null : "not_counted",
      };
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
 * decisions and never stored, so the page and the list cannot disagree.
 */
export const blindTestScore = (
  results: readonly SkillBlindTestResult[],
  decisions: SkillBlindTestDecisions,
): SkillBlindTestScore => {
  const counted = results
    .map((result) =>
      blindTestStandings(result, blindTestDecisionOn(result, decisions)),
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
