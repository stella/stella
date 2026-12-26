import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import { apportionSplitDurations } from "./split-durations.js";

describe("splitting a time entry's minutes by percentage", () => {
  // Whole minutes first, then one each to the largest fractions, the earlier
  // part winning a tie; a part left without a minute takes one from the
  // largest.
  test.each([
    [60, [50, 30, 20], [30, 18, 12]],
    [60, [33, 33, 34], [20, 20, 20]],
    [17, [10, 20, 70], [2, 3, 12]],
    [7, [50, 50], [4, 3]],
    [10, [25, 25, 50], [3, 2, 5]],
    [100, [91, 1, 1, 1, 1, 1, 1, 1, 1, 1], [91, 1, 1, 1, 1, 1, 1, 1, 1, 1]],
    [7, [99, 1], [6, 1]],
    [5, [90, 5, 5], [3, 1, 1]],
    [10, [5, 5, 90], [1, 1, 8]],
    [9, [1, 1, 98], [1, 1, 7]],
    [6, [1, 49, 50], [1, 2, 3]],
    [6, [50, 49, 1], [2, 3, 1]],
    [10, [91, 1, 1, 1, 1, 1, 1, 1, 1, 1], [1, 1, 1, 1, 1, 1, 1, 1, 1, 1]],
  ])("%p minutes at %p %% are %p", (total, percentages, minutes) => {
    expect(apportionSplitDurations(total, percentages)).toEqual(minutes);
  });

  test("no minute is lost or added, and every part keeps at least one", async () => {
    // Up to ten parts of at least 1 %, from cuts of 100 %.
    const percentages = fc
      .uniqueArray(fc.integer({ min: 1, max: 99 }), {
        minLength: 1,
        maxLength: 9,
      })
      .map((cuts) => {
        const edges = [0, ...cuts.toSorted((a, b) => a - b), 100];
        return edges.slice(1).map((edge, index) => edge - (edges[index] ?? 0));
      });
    await assertProperty(
      "no minute is lost or added, and every part keeps at least one",
      fc.property(
        percentages,
        fc.integer({ min: 0, max: 1440 }),
        (parts, extra) => {
          const total = parts.length + extra;
          const minutes = apportionSplitDurations(total, parts);
          expect(minutes).toHaveLength(parts.length);
          expect(minutes.reduce((sum, value) => sum + value, 0)).toBe(total);
          expect(Math.min(...minutes)).toBeGreaterThanOrEqual(1);
        },
      ),
    );
  });
});
