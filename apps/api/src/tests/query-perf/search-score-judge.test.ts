import { describe, expect, test } from "bun:test";

import {
  isFailingRow,
  judgeSearchScore,
  rankBiasedOverlap,
  SEARCH_SCORE_VERDICT,
  type SearchScoreMeasurement,
  searchScoreTable,
} from "./search-score-judge";

const measurement = (
  overrides: {
    work?: Partial<SearchScoreMeasurement["work"]>;
    quality?: Partial<SearchScoreMeasurement["quality"]>;
    page?: string[];
  } = {},
): SearchScoreMeasurement => ({
  work: {
    pgSharedBlocks: 100,
    pgStatements: 10,
    candidatesHydrated: 20,
    candidatesRanked: 300,
    candidatesProbed: 40,
    pageRowsRead: 20,
    engineRequests: 4,
    engineSearchRounds: 2,
    engineAggregations: 2,
    engineRequestedHits: 300,
    engineMaxStartOffset: 0,
    engineOrLeaves: 20,
    engineDepth: 3,
    ...overrides.work,
  },
  quality: {
    missedAnswers: 2,
    top1Misses: 0,
    unreachablePages: 0,
    ...overrides.quality,
  },
  answers: 4,
  page: overrides.page ?? ["a", "b", "c", "d"],
});

const judged = (
  branch: SearchScoreMeasurement,
  base: SearchScoreMeasurement = measurement(),
) =>
  judgeSearchScore({
    measured: new Map([["term/none/1/first", branch]]),
    baseline: { version: 1, shapes: { "term/none/1/first": base } },
  });

const verdictOf = (
  rows: ReturnType<typeof judged>,
  stage: string,
): string | undefined => rows.find((row) => row.stage === stage)?.verdict;

describe("the scorecard verdict", () => {
  test("an unchanged run passes", () => {
    expect(judged(measurement()).filter(isFailingRow)).toEqual([]);
  });

  test("work that rose by one page fails: there is no tolerance", () => {
    const rows = judged(measurement({ work: { pgSharedBlocks: 101 } }));
    expect(verdictOf(rows, "pgSharedBlocks")).toBe(SEARCH_SCORE_VERDICT.rose);
    expect(rows.filter(isFailingRow)).toHaveLength(1);
  });

  test("a missed planted answer fails, and quality is judged first", () => {
    const rows = judged(
      measurement({
        quality: { missedAnswers: 3 },
        work: { engineRequests: 5 },
      }),
    );
    expect(rows.filter(isFailingRow).map(({ stage }) => stage)).toEqual([
      "missedAnswers",
      "engineRequests",
    ]);
  });

  test("a win larger than five percent fails until the baseline is lowered", () => {
    const small = judged(measurement({ work: { pgSharedBlocks: 96 } }));
    expect(verdictOf(small, "pgSharedBlocks")).toBe(
      SEARCH_SCORE_VERDICT.improved,
    );
    expect(small.filter(isFailingRow)).toEqual([]);

    const large = judged(measurement({ work: { pgSharedBlocks: 90 } }));
    expect(verdictOf(large, "pgSharedBlocks")).toBe(
      SEARCH_SCORE_VERDICT.lockIn,
    );
    const answered = judged(measurement({ quality: { missedAnswers: 0 } }));
    expect(verdictOf(answered, "missedAnswers")).toBe(
      SEARCH_SCORE_VERDICT.lockIn,
    );
  });

  test.each([
    { change: "reordered", page: ["b", "a", "c", "d"] },
    { change: "swapped", page: ["a", "b", "c", "e"] },
    { change: "shortened", page: ["a", "b", "c"] },
    { change: "extended", page: ["a", "b", "c", "d", "e"] },
  ])("a $change page fails, however good its work", ({ page }) => {
    const rows = judged(
      measurement({ page: [...page], work: { pgSharedBlocks: 99 } }),
    );
    expect(rows.filter(isFailingRow).map(({ stage }) => stage)).toEqual([
      "results",
    ]);
    expect(verdictOf(rows, "results")).toBe(
      SEARCH_SCORE_VERDICT.resultsChanged,
    );
  });

  test("a shape without a baseline and a baseline without a shape both fail", () => {
    const rows = judgeSearchScore({
      measured: new Map([["term/none/1/first", measurement()]]),
      baseline: { version: 1, shapes: { "term/none/1/deep": measurement() } },
    });
    expect(
      rows.filter(isFailingRow).map(({ shape, verdict }) => [shape, verdict]),
    ).toEqual([
      ["term/none/1/first", SEARCH_SCORE_VERDICT.noBaseline],
      ["term/none/1/deep", SEARCH_SCORE_VERDICT.staleBaseline],
    ]);
  });

  test("the table lists every changed row and counts the rest", () => {
    const table = searchScoreTable(
      judged(measurement({ work: { pgStatements: 11 } })),
    );
    expect(table).toContain(
      "| shape | stage | base | branch | delta | verdict |",
    );
    expect(table).toContain(
      `| term/none/1/first | pgStatements | 10 | 11 | +1 | ${SEARCH_SCORE_VERDICT.rose} |`,
    );
    expect(table).toContain("16 of 17 rows unchanged.");
  });
});

describe("rank-biased overlap", () => {
  test("is one for the same ranking and zero for disjoint ones", () => {
    expect(rankBiasedOverlap(["a", "b", "c"], ["a", "b", "c"])).toBeCloseTo(1);
    expect(rankBiasedOverlap(["a", "b"], ["c", "d"])).toBe(0);
    expect(rankBiasedOverlap([], [])).toBe(1);
  });

  test("weighs a swap at the top more than one at the bottom", () => {
    const ranking = ["a", "b", "c", "d", "e", "f"];
    const top = rankBiasedOverlap(ranking, ["b", "a", "c", "d", "e", "f"]);
    const bottom = rankBiasedOverlap(ranking, ["a", "b", "c", "d", "f", "e"]);
    expect(top).toBeLessThan(bottom);
    expect(bottom).toBeLessThan(1);
  });
});
