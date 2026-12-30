import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import {
  isFailingRow,
  judgeScoreGrowth,
  SCORE_VERDICT,
  scoreGrowthKey,
  type ScoreGrowthOverLimit,
} from "./score-judge";

const STAGES = ["pages"] as const;
const SHAPE = "global|common";
const DIMENSION = "hidden documents";
const LIMIT = 1.1;
const SMALLEST_COUNT = 16;
const KEY = scoreGrowthKey({
  shape: SHAPE,
  dimension: DIMENSION,
  stage: "pages",
});

const verdictOf = ({
  small,
  large,
  overLimit = {},
}: {
  small: number;
  large: number;
  overLimit?: Readonly<Record<string, ScoreGrowthOverLimit>>;
}) => {
  const rows = judgeScoreGrowth({
    pairs: [
      {
        shape: SHAPE,
        dimension: DIMENSION,
        small: { pages: small },
        large: { pages: large },
        maxRatio: { pages: LIMIT },
      },
    ],
    stages: STAGES,
    overLimit,
    smallestCount: { pages: SMALLEST_COUNT },
  });
  expect(rows).toHaveLength(1);
  return rows[0]?.verdict;
};

describe("judgeScoreGrowth", () => {
  test("a cost that is high at both sizes passes; one that grows fails", () => {
    expect(verdictOf({ small: 50_000, large: 50_000 })).toBe(SCORE_VERDICT.ok);
    expect(verdictOf({ small: 100, large: 110 })).toBe(SCORE_VERDICT.ok);
    expect(verdictOf({ small: 100, large: 111 })).toBe(SCORE_VERDICT.grew);
    expect(verdictOf({ small: 10_000, large: 11_001 })).toBe(
      SCORE_VERDICT.grew,
    );
  });

  test("a recorded growth may only shrink, and leaves once within its limit", () => {
    const overLimit = { [KEY]: { ratio: 5, owner: "search index" } };
    expect(verdictOf({ small: 100, large: 500, overLimit })).toBe(
      SCORE_VERDICT.ok,
    );
    expect(verdictOf({ small: 100, large: 501, overLimit })).toBe(
      SCORE_VERDICT.rose,
    );
    expect(verdictOf({ small: 100, large: 300, overLimit })).toBe(
      SCORE_VERDICT.lockIn,
    );
    expect(verdictOf({ small: 100, large: 100, overLimit })).toBe(
      SCORE_VERDICT.staleBaseline,
    );
  });

  test("a growth recorded as the most it may read follows the larger count alone", () => {
    const overLimit = { [KEY]: { most: 5000, owner: "search index" } };
    expect(verdictOf({ small: 1000, large: 5000, overLimit })).toBe(
      SCORE_VERDICT.ok,
    );
    // Cheaper on the small fixture alone: the ratio rises, the cost does not.
    expect(verdictOf({ small: 100, large: 5000, overLimit })).toBe(
      SCORE_VERDICT.ok,
    );
    expect(verdictOf({ small: 1000, large: 5051, overLimit })).toBe(
      SCORE_VERDICT.rose,
    );
    expect(verdictOf({ small: 1000, large: 2000, overLimit })).toBe(
      SCORE_VERDICT.improved,
    );
    expect(verdictOf({ small: 5000, large: 5000, overLimit })).toBe(
      SCORE_VERDICT.staleBaseline,
    );
  });

  test("a recorded growth no pair measures fails", () => {
    const rows = judgeScoreGrowth({
      pairs: [],
      stages: STAGES,
      overLimit: { [KEY]: { ratio: 5, owner: "search index" } },
      smallestCount: { pages: SMALLEST_COUNT },
    });
    expect(rows.map(({ verdict }) => verdict)).toEqual([
      SCORE_VERDICT.staleBaseline,
    ]);
    expect(rows.every(isFailingRow)).toBe(true);
  });

  test("the verdict follows the ratio and never the size", async () => {
    await assertProperty(
      "the verdict follows the ratio and never the size",
      fc.property(
        fc.integer({ min: SMALLEST_COUNT, max: 10_000 }),
        fc.integer({ min: 0, max: 100_000 }),
        fc.integer({ min: 1, max: 50 }),
        (small, large, times) => {
          expect(
            verdictOf({ small: small * times, large: large * times }),
          ).toBe(verdictOf({ small, large }));
        },
      ),
    );
  });
});
