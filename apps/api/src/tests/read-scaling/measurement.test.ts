import { describe, expect, test } from "bun:test";

import { readScalingViolations, writeScalingViolations } from "./measurement";

describe("fixed-page read scaling", () => {
  const small = {
    statements: 5,
    transactionRoundTrips: 2,
    responseBytes: 1000,
    rows: 10,
  };

  test("budgets statements, transaction round trips, and bytes independently", () => {
    expect(readScalingViolations({ small, large: small })).toEqual([]);
    for (const [metric, value] of [
      ["statements", 6],
      ["transactionRoundTrips", 4],
      ["responseBytes", 1201],
    ] as const) {
      expect(
        readScalingViolations({ small, large: { ...small, [metric]: value } }),
      ).toHaveLength(1);
    }
    expect(
      readScalingViolations({
        small,
        large: { ...small, responseBytes: 1200 },
      }),
    ).toEqual([]);
  });

  test("normalizes response bytes by returned rows and rejects empty fixture reads", () => {
    const measurementWithRows = { ...small, entities: ["row"] };
    expect(
      readScalingViolations({
        small: measurementWithRows,
        large: measurementWithRows,
      }),
    ).toEqual([]);
    expect(
      readScalingViolations({
        small,
        large: { ...small, rows: 5, responseBytes: 600 },
      }),
    ).toEqual([]);
    expect(() =>
      readScalingViolations({ small, large: { ...small, rows: 0 } }),
    ).toThrow("nonempty pages");
  });
  test("catches constant statement and transaction regressions against absolute ceilings", () => {
    const regressed = { ...small, statements: 7, transactionRoundTrips: 3 };
    expect(
      readScalingViolations({
        small: regressed,
        large: regressed,
        budget: { maxStatements: 5, maxTransactionRoundTrips: 2 },
      }),
    ).toEqual([
      "statements budget exceeded: 7 > 5",
      "transaction round trips budget exceeded: 3 > 2",
    ]);
    expect(
      readScalingViolations({
        small,
        large: small,
        budget: { maxStatements: 5, maxTransactionRoundTrips: 2 },
      }),
    ).toEqual([]);
    expect(() =>
      readScalingViolations({
        small,
        large: small,
        budget: { maxStatements: -1, maxTransactionRoundTrips: 2 },
      }),
    ).toThrow("nonnegative integer ceilings");
    expect(() =>
      readScalingViolations({
        small,
        large: small,
        budget: { maxStatements: 5, maxTransactionRoundTrips: 1.5 },
      }),
    ).toThrow("nonnegative integer ceilings");
  });
});

describe("write scaling", () => {
  const small = { statements: 4, transactionRoundTrips: 1, responseBytes: 40 };

  test("budgets statements, transaction round trips, and response bytes", () => {
    expect(writeScalingViolations({ small, large: small })).toEqual([]);
    expect(
      writeScalingViolations({ small, large: { ...small, statements: 5 } }),
    ).toEqual(["statements: 4 -> 5"]);
    expect(
      writeScalingViolations({
        small,
        large: { ...small, transactionRoundTrips: 2 },
      }),
    ).toEqual(["transaction round trips: 1 -> 2"]);
    expect(
      writeScalingViolations({ small, large: { ...small, responseBytes: 49 } }),
    ).toEqual(["response bytes: 40 -> 49"]);
  });

  test("refuses a write that executed no statement", () => {
    expect(() =>
      writeScalingViolations({
        small: { ...small, statements: 0 },
        large: small,
      }),
    ).toThrow("executed statements");
  });
});
