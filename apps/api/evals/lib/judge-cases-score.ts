/**
 * Scoring of the judge's own test cases: how many right replies the judge
 * accepted and how many wrong ones it rejected, against the bar a judge model
 * must reach in both groups before the evals rely on it.
 */
import { JUDGE_VERDICT } from "./judge";
import type { JudgeVerdict } from "./judge";

/** The share of each group a judge model must get right. */
const JUDGE_BAR = 0.95;

export const JUDGE_CASE_KIND = {
  right: "right",
  wrong: "wrong",
  nearMiss: "nearMiss",
} as const;
type JudgeCaseKind = (typeof JUDGE_CASE_KIND)[keyof typeof JUDGE_CASE_KIND];

export const EXPECTED_VERDICT = {
  right: JUDGE_VERDICT.yes,
  wrong: JUDGE_VERDICT.no,
  nearMiss: JUDGE_VERDICT.no,
} as const satisfies Record<JudgeCaseKind, JudgeVerdict>;

export type JudgedCase = {
  kind: JudgeCaseKind;
  text: string;
  verdict: JudgeVerdict;
  rationale: string;
};

type GroupTally = { correct: number; total: number };

export type JudgeCaseTotals = {
  /** Right replies the judge accepted. */
  accepted: GroupTally;
  /** Wrong and near-miss replies the judge rejected. */
  rejected: GroupTally;
};

export const tallyJudgedCases = (
  cases: readonly JudgedCase[],
): JudgeCaseTotals => {
  const tally = (expected: JudgeVerdict): GroupTally => {
    const group = cases.filter(
      ({ kind }) => EXPECTED_VERDICT[kind] === expected,
    );
    return {
      correct: group.filter(({ verdict }) => verdict === expected).length,
      total: group.length,
    };
  };
  return {
    accepted: tally(JUDGE_VERDICT.yes),
    rejected: tally(JUDGE_VERDICT.no),
  };
};

/** A group with no case in it proves nothing, so it does not meet the bar. */
const meetsBar = ({ correct, total }: GroupTally): boolean =>
  total > 0 && correct / total >= JUDGE_BAR;

const share = ({ correct, total }: GroupTally): string =>
  total === 0
    ? "0/0"
    : `${String(correct)}/${String(total)} (${((correct / total) * 100).toFixed(1)}%)`;

const barVerdict = (
  { accepted, rejected }: JudgeCaseTotals,
  failedCalls: number,
): string => {
  // The totals leave out a case whose judge call failed, so they cannot show
  // that the bar is met.
  if (failedCalls > 0) {
    return `NOT established, ${String(failedCalls)} judge call(s) failed`;
  }
  return meetsBar(accepted) && meetsBar(rejected) ? "met" : "NOT met";
};

/** `failedCalls`: cases the judge gave no answer for; they are in no total. */
export const summarizeJudgedCases = (
  cases: readonly JudgedCase[],
  failedCalls: number,
): string => {
  const totals = tallyJudgedCases(cases);
  return [
    `right replies accepted ${share(totals.accepted)}`,
    `wrong replies rejected ${share(totals.rejected)}`,
    `bar ${String(JUDGE_BAR * 100)}% in both: ${barVerdict(totals, failedCalls)}`,
  ].join(", ");
};
