import { describe, expect, test } from "bun:test";

import {
  formatMinorUnits,
  parseMinorUnits,
} from "@/api/lib/calculators/amounts";
import { PUBLISHED_FEE_TABLES } from "@/api/lib/calculators/german-fees/published-tables.test-helpers";
import {
  COURT_FEE_SCHEDULES,
  feeAtValue,
  LAWYER_FEE_SCHEDULES,
  scheduleOn,
} from "@/api/lib/calculators/german-fees/schedules";

const COLUMNS = {
  lawyer2025: LAWYER_FEE_SCHEDULES[0],
  lawyer2021: LAWYER_FEE_SCHEDULES[1],
  court2025: COURT_FEE_SCHEDULES[0],
  court2021: COURT_FEE_SCHEDULES[1],
} as const;

describe.each(["lawyer2025", "lawyer2021", "court2025", "court2021"] as const)(
  "the %s schedule against the printed table",
  (column) => {
    const fee = (cents: bigint) =>
      formatMinorUnits(feeAtValue(COLUMNS[column], cents));

    test("every printed value has its printed fee, up to the last cent of its row", () => {
      for (const [index, row] of PUBLISHED_FEE_TABLES.entries()) {
        const upTo = BigInt(row.value) * 100n;
        const above = (PUBLISHED_FEE_TABLES[index - 1]?.value ?? 0) * 100;
        expect([row.value, fee(upTo)]).toEqual([row.value, row[column]]);
        expect([row.value, fee(BigInt(above) + 1n)]).toEqual([
          row.value,
          row[column],
        ]);
      }
    });
  },
);

test("above EUR 500 000 every started 50 000 adds the last increase", () => {
  const above = (schedule: (typeof COLUMNS)[keyof typeof COLUMNS]) =>
    feeAtValue(schedule, parseMinorUnits("550000.01") ?? 0n) -
    feeAtValue(schedule, parseMinorUnits("500000") ?? 0n);
  expect(above(COLUMNS.lawyer2025)).toBe(35_000n);
  expect(above(COLUMNS.lawyer2021)).toBe(33_000n);
  expect(above(COLUMNS.court2025)).toBe(42_000n);
  expect(above(COLUMNS.court2021)).toBe(39_600n);
});

test("the schedule changes on its first day", () => {
  const from = (date: string) => scheduleOn(LAWYER_FEE_SCHEDULES, date)?.from;
  expect(from("2025-06-01")).toBe("2025-06-01");
  expect(from("2025-05-31")).toBe("2021-01-01");
  expect(from("2020-12-31")).toBeUndefined();
});
