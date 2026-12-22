import { expect, test } from "bun:test";

import { wordingDayOf } from "@/api/lib/legal-search/legislation-validity-window";

test.each([
  ["an open version", null, "2026-12-22"],
  ["a version still running", "2026-12-23", "2026-12-22"],
  ["a version replaced today", "2026-12-22", "2026-12-21"],
  ["a version replaced on the first of a month", "2024-03-01", "2024-02-29"],
])(
  "%s is read for its own last day at the latest",
  (_, versionValidTo, day) => {
    expect(wordingDayOf({ versionValidTo, today: "2026-12-22" })).toBe(day);
  },
);
