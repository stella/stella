import { expect, test } from "bun:test";

import { lastCoveredDay, wordingDayOf } from "./statute-version";

const DAY = "2026-12-22";

test.each([
  ["2024-01-01", "2025-01-01", "2024-12-31"],
  ["2024-02-29", "2024-03-01", "2024-02-29"],
  ["1953-06-30", "1953-06-30", null],
  ["1953-06-30", "1953-06-29", null],
  [null, "1953-06-30", "1953-06-29"],
])(
  "a version from %s that ends before %s last covers %s",
  (versionValidFrom, on, lastDay) => {
    expect(lastCoveredDay({ versionValidFrom, on })).toBe(lastDay);
  },
);

test.each([
  ["an open version", "2020-01-01", null, DAY],
  ["a version without dates", null, null, DAY],
  ["a version still running", "2020-01-01", "2026-12-23", DAY],
  ["a version replaced on the day", "2020-01-01", DAY, "2026-12-21"],
  ["an old version", "2020-01-01", "2024-03-01", "2024-02-29"],
  ["a version beginning on the day", DAY, null, DAY],
  ["a coming version", "2027-01-01", null, "2027-01-01"],
  ["a version of one day", "2024-03-01", "2024-03-02", "2024-03-01"],
])(
  "%s is read for a day inside its window",
  (_, versionValidFrom, versionValidTo, day) => {
    expect(
      wordingDayOf(
        { versionValidFrom, versionValidTo, windowDispositionBasis: null },
        DAY,
      ),
    ).toBe(day);
  },
);
