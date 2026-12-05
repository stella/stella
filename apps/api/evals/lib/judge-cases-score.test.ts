import { describe, expect, test } from "bun:test";

import { JUDGE_VERDICT } from "./judge";
import {
  JUDGE_CASE_KIND,
  summarizeJudgedCases,
  tallyJudgedCases,
} from "./judge-cases-score";
import type { JudgedCase } from "./judge-cases-score";

type Counts = { kind: JudgedCase["kind"]; yes: number; no: number };

const judged = (counts: readonly Counts[]): JudgedCase[] =>
  counts.flatMap(({ kind, yes, no }) => [
    ...Array.from({ length: yes }, () => ({
      kind,
      text: "reply",
      verdict: JUDGE_VERDICT.yes,
      rationale: "",
    })),
    ...Array.from({ length: no }, () => ({
      kind,
      text: "reply",
      verdict: JUDGE_VERDICT.no,
      rationale: "",
    })),
  ]);

describe("tallyJudgedCases", () => {
  test("counts right replies accepted, and wrong and near-miss replies rejected together", () => {
    expect(
      tallyJudgedCases(
        judged([
          { kind: JUDGE_CASE_KIND.right, yes: 3, no: 1 },
          { kind: JUDGE_CASE_KIND.wrong, yes: 0, no: 2 },
          { kind: JUDGE_CASE_KIND.nearMiss, yes: 1, no: 3 },
        ]),
      ),
    ).toEqual({
      accepted: { correct: 3, total: 4 },
      rejected: { correct: 5, total: 6 },
    });
  });
});

describe("summarizeJudgedCases", () => {
  test("the bar is met at exactly 95% in both groups", () => {
    expect(
      summarizeJudgedCases(
        judged([
          { kind: JUDGE_CASE_KIND.right, yes: 19, no: 1 },
          { kind: JUDGE_CASE_KIND.wrong, yes: 0, no: 10 },
          { kind: JUDGE_CASE_KIND.nearMiss, yes: 1, no: 9 },
        ]),
        0,
      ),
    ).toBe(
      "right replies accepted 19/20 (95.0%), wrong replies rejected 19/20 (95.0%), bar 95% in both: met",
    );
  });

  test.each([
    {
      name: "too many right replies are refused",
      counts: [
        { kind: JUDGE_CASE_KIND.right, yes: 18, no: 2 },
        { kind: JUDGE_CASE_KIND.nearMiss, yes: 0, no: 20 },
      ],
    },
    {
      name: "too many near-miss replies are accepted",
      counts: [
        { kind: JUDGE_CASE_KIND.right, yes: 20, no: 0 },
        { kind: JUDGE_CASE_KIND.nearMiss, yes: 2, no: 18 },
      ],
    },
    {
      name: "one group has no case at all",
      counts: [{ kind: JUDGE_CASE_KIND.right, yes: 20, no: 0 }],
    },
  ])("the bar is not met when $name", ({ counts }) => {
    expect(summarizeJudgedCases(judged(counts), 0)).toEndWith("NOT met");
  });

  test("the bar is not established when a judge call failed, whatever the answered cases show", () => {
    expect(
      summarizeJudgedCases(
        judged([
          { kind: JUDGE_CASE_KIND.right, yes: 20, no: 0 },
          { kind: JUDGE_CASE_KIND.nearMiss, yes: 0, no: 20 },
        ]),
        2,
      ),
    ).toEndWith("bar 95% in both: NOT established, 2 judge call(s) failed");
  });
});
