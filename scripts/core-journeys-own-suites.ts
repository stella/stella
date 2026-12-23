// Browser suites that run in a workflow of their own and count in the night's
// verdict. The night reads their result for its own commit and never runs them.

import * as v from "valibot";

import type { Temporal } from "@stll/time";

import {
  expiredGaps,
  harnessTag,
  type ScenarioGap,
} from "../apps/web/e2e/local-run/scenarios";

export const LOCAL_RUN_SUITE = "Local run suite";

const runsSchema = v.object({
  workflow_runs: v.array(
    v.object({
      run_number: v.number(),
      event: v.string(),
      head_branch: v.nullable(v.string()),
      head_sha: v.string(),
      status: v.nullable(v.string()),
      conclusion: v.nullable(v.string()),
      html_url: v.string(),
    }),
  ),
});

type OwnSuiteResultOptions = {
  name: string;
  /** GitHub's list of the suite's workflow runs; undefined if unreadable. */
  runs: unknown;
  /** The commit the night tests. */
  commit: string;
};

export type OwnSuiteResult = {
  name: string;
  passed: boolean;
  detail: string;
};

/**
 * Only the newest run of the night's own commit decides, and only a success
 * passes. Without one the result is unknown, whatever another commit had.
 */
export const ownSuiteResult = ({
  name,
  runs,
  commit,
}: OwnSuiteResultOptions): OwnSuiteResult => {
  const parsed = v.safeParse(runsSchema, runs);
  if (!parsed.success) {
    return {
      name,
      passed: false,
      detail: "unknown, its runs could not be read",
    };
  }
  // A fork's pull request can come from a branch that is also named main.
  const newest = parsed.output.workflow_runs
    .filter(
      (run) =>
        run.event === "push" &&
        run.head_branch === "main" &&
        run.head_sha === commit,
    )
    .toSorted((a, b) => b.run_number - a.run_number)
    .at(0);
  if (newest === undefined) {
    return {
      name,
      passed: false,
      detail: "unknown, no run for the night's commit",
    };
  }
  const { conclusion, html_url: url, status } = newest;
  if (conclusion === null) {
    return {
      name,
      passed: false,
      detail: `unknown, ${status ?? "no status"} (${url})`,
    };
  }
  switch (conclusion) {
    case "success":
      return { name, passed: true, detail: `passed (${url})` };
    case "failure":
    case "timed_out":
      return { name, passed: false, detail: `${conclusion} (${url})` };
    default:
      return { name, passed: false, detail: `unknown, ${conclusion} (${url})` };
  }
};

/**
 * The scenarios the local run suite has no test for yet: open ones only count,
 * one past its last day fails the night.
 */
export const localRunGapResult = (
  gaps: readonly ScenarioGap[],
  today: Temporal.PlainDate,
): OwnSuiteResult => {
  const expired = expiredGaps(gaps, today);
  return {
    name: "Local run scenarios",
    passed: expired.length === 0,
    detail:
      expired.length === 0
        ? `${String(gaps.length)} open gaps, none past its last day`
        : `gaps past their last day: ${expired
            .map(
              ({ group, scenario, harness, until }) =>
                `${group} ${scenario} ${harnessTag(harness)} (${until})`,
            )
            .join(", ")}`,
  };
};
