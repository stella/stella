// Chats on the member's own computer in the night's verdict: what the merged
// reports of the suite's parts prove, and the gaps its list still has.

import * as v from "valibot";

import { FIRST_ATTEMPT } from "../apps/web/e2e/core/workflows";
import {
  expectedTests,
  expiredGaps,
  harnessTag,
  type ScenarioGap,
} from "../apps/web/e2e/local-run/scenarios";
import { verdictLine } from "../apps/web/e2e/local-run/verdict";
import type { ReportPart } from "./core-journeys-parts";

export const LOCAL_RUN_SUITE = "Local run suite";

export type LocalRunResult = {
  name: string;
  passed: boolean;
  detail: string;
  /** What is wrong, one line each. */
  lines: readonly string[];
};

const reportSchema = v.object({
  status: v.string(),
  verdicts: v.array(
    v.object({
      tag: v.string(),
      harness: v.string(),
      result: v.picklist(Object.values(FIRST_ATTEMPT)),
      missingEvidence: v.array(v.string()),
    }),
  ),
  unlisted: v.array(v.string()),
});

const scenarioKey = ({ tag, harness }: { tag: string; harness: string }) =>
  `${tag} ${harness}`;

/** The suite's report, if it judges every scenario of the list once. */
const parseReport = (value: unknown) => {
  const parsed = v.safeParse(reportSchema, value);
  if (!parsed.success) {
    return undefined;
  }
  const expected = expectedTests().map(scenarioKey);
  const judged = new Set(parsed.output.verdicts.map(scenarioKey));
  return parsed.output.verdicts.length === expected.length &&
    expected.every((key) => judged.has(key))
    ? parsed.output
    : undefined;
};

type LocalRunSuiteOptions = {
  /** What the suite's reporter left; undefined if there is nothing to read. */
  report: unknown;
  /** Where its parts stand; undefined if that cannot be read either. */
  parts: readonly ReportPart[] | undefined;
};

/**
 * Passes only when every listed scenario passed in the night's own run.
 * Without a complete report of it, the result is unknown and fails.
 */
export const localRunSuiteResult = ({
  report,
  parts = [],
}: LocalRunSuiteOptions): LocalRunResult => {
  const lostParts = parts
    .filter((part) => part.report === "missing")
    .map(
      ({ part, attempt }) =>
        `part ${String(part)} left no report in attempt ${String(attempt)}`,
    );
  const judged = parts.length === 0 ? undefined : parseReport(report);
  if (judged === undefined) {
    return {
      name: LOCAL_RUN_SUITE,
      passed: false,
      detail: "unknown, it left no complete report",
      lines: lostParts,
    };
  }
  const { status, unlisted, verdicts } = judged;
  const unproven = verdicts.filter(
    ({ result }) => result !== FIRST_ATTEMPT.passed,
  );
  const lines = [...lostParts, ...unproven.map(verdictLine), ...unlisted];
  // An error outside a scenario, such as in teardown, still fails the run.
  if (lines.length === 0 && status !== "passed") {
    lines.push(`the run ended as ${status}`);
  }
  return {
    name: LOCAL_RUN_SUITE,
    passed: lines.length === 0,
    detail: `${String(verdicts.length - unproven.length)} of ${String(verdicts.length)} scenarios passed`,
    lines,
  };
};

/**
 * The scenarios the local run suite has no test for yet: open ones only count,
 * one past its last day fails the night.
 */
export const localRunGapResult = (
  gaps: readonly ScenarioGap[],
  today: string,
): LocalRunResult => {
  const expired = expiredGaps(gaps, today);
  return {
    name: "Local run scenarios",
    passed: expired.length === 0,
    detail:
      expired.length === 0
        ? `${String(gaps.length)} open gaps, none past its last day`
        : `${String(expired.length)} gaps past their last day`,
    lines: expired.map(
      ({ group, scenario, harness, until }) =>
        `${group} ${scenario} ${harnessTag(harness)} (${until})`,
    ),
  };
};
