import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import { caseLawCompletenessPercent } from "@/features/case-law/coverage-completeness";

const unreconciled = { knownMissing: null, verdict: "unverified" } as const;

describe("a completeness percentage never overstates the corpus", () => {
  test("a corpus short of the total rounds down, so 99.6 % prints 99", () => {
    expect(
      caseLawCompletenessPercent({
        reported: 1000,
        stored: 996,
        ...unreconciled,
      }),
    ).toBe(99);
  });

  test("the last missing decision in a million still keeps it off 100", () => {
    expect(
      caseLawCompletenessPercent({
        reported: 1_000_000,
        stored: 999_999,
        ...unreconciled,
      }),
    ).toBe(99);
  });

  test("equal totals reach 100 only under a verdict of complete", () => {
    expect(
      caseLawCompletenessPercent({
        reported: 1000,
        stored: 1000,
        knownMissing: 0,
        verdict: "complete",
      }),
    ).toBe(100);
    for (const knownMissing of [null, 0]) {
      expect(
        caseLawCompletenessPercent({
          reported: 1000,
          stored: 1000,
          knownMissing,
          verdict: "unverified",
        }),
      ).toBeNull();
    }
  });

  test("holding more than the total states no percentage", () => {
    expect(
      caseLawCompletenessPercent({
        reported: 1000,
        stored: 1040,
        ...unreconciled,
      }),
    ).toBeNull();
  });

  test("a count past the total with decisions known missing is not complete", () => {
    // The corpus holds rows the total no longer lists, and the source's own
    // reconciliation found listed decisions missing.
    expect(
      caseLawCompletenessPercent({
        reported: 554_000,
        stored: 554_614,
        knownMissing: 2729,
        verdict: "unverified",
      }),
    ).toBe(99);
    expect(
      caseLawCompletenessPercent({
        reported: 1000,
        stored: 1040,
        knownMissing: 300,
        verdict: "unverified",
      }),
    ).toBe(70);
  });

  test("any known missing decision keeps the figure off 100", async () => {
    await assertProperty(
      "any known missing decision keeps the figure off 100",
      fc.property(
        fc.integer({ min: 1, max: 10_000_000 }),
        fc.integer({ min: 0, max: 20_000_000 }),
        fc.integer({ min: 1, max: 10_000_000 }),
        (reported, stored, knownMissing) => {
          const percent = caseLawCompletenessPercent({
            reported,
            stored,
            knownMissing,
            verdict: "incomplete",
          });
          expect(percent).not.toBeNull();
          expect(percent ?? 100).toBeLessThan(100);
          expect(percent ?? -1).toBeGreaterThanOrEqual(0);
        },
      ),
    );
  });

  test("an unmeasured source has no percentage, which is not a zero", () => {
    expect(
      caseLawCompletenessPercent({ reported: 0, stored: 0, ...unreconciled }),
    ).toBeNull();
  });

  test("a measured source holding nothing is a real zero", () => {
    expect(
      caseLawCompletenessPercent({
        reported: 1000,
        stored: 0,
        ...unreconciled,
      }),
    ).toBe(0);
  });
});
