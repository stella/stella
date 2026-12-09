import { describe, expect, test } from "bun:test";

import { MATTER_DEADLINE_JURISDICTIONS } from "@stll/api-contract/matter-deadlines";
import { HOLIDAY_COVERAGE } from "@stll/deadlines";

import { computeMatterDeadline } from "./compute";

const compute = (
  jurisdiction: "CZ" | "SK",
  triggerDate: string,
  amount: number,
  unit: "day" | "week" | "month" | "year",
) =>
  computeMatterDeadline({
    jurisdiction,
    triggerDate,
    period: { amount, unit },
  });

describe("computeMatterDeadline over the real engine", () => {
  test("a period ending on a working day ends there, the trigger day excluded", () => {
    // 2 March 2026 is a Monday; fifteen days later is Tuesday 17 March.
    const result = compute("CZ", "2026-03-02", 15, "day").unwrap();
    expect(result).toEqual({
      jurisdiction: "CZ",
      triggerDate: "2026-03-02",
      period: { amount: 15, unit: "day" },
      nominalEndDate: "2026-03-17",
      computedDate: "2026-03-17",
      shifts: [],
      ruleSource: "§ 57 zákona č. 99/1963 Sb.; § 40 zákona č. 500/2004 Sb.",
      holidayCoverage: "verified",
    });
  });

  test.each(MATTER_DEADLINE_JURISDICTIONS)(
    "%s moves an end on the Christmas holidays to the next working day and names each day skipped",
    (jurisdiction) => {
      // 24 to 26 December 2026 are public holidays (Thursday to Saturday) in
      // both jurisdictions, and 27 December is a Sunday.
      const result = compute(jurisdiction, "2026-12-09", 15, "day").unwrap();
      expect(result.nominalEndDate).toBe("2026-12-24");
      expect(result.computedDate).toBe("2026-12-28");
      expect(result.shifts).toEqual([
        {
          date: "2026-12-24",
          reason: { type: "public_holiday", names: ["Christmas Eve"] },
        },
        {
          date: "2026-12-25",
          reason: { type: "public_holiday", names: ["Christmas Day"] },
        },
        {
          date: "2026-12-26",
          reason: {
            type: "public_holiday",
            names: ["Second Day of Christmas"],
          },
        },
        { date: "2026-12-27", reason: { type: "weekend" } },
      ]);
    },
  );

  test("each jurisdiction states its own counting rule", () => {
    expect(compute("SK", "2026-03-02", 1, "day").unwrap().ruleSource).toBe(
      "§ 121 zákona č. 160/2015 Z. z.; § 27 zákona č. 71/1967 Zb.",
    );
  });

  test("a month from the 31st ends on the month's last day, then moves past the weekend", () => {
    // February 2027 has 28 days, and 28 February 2027 is a Sunday.
    const result = compute("CZ", "2027-01-31", 1, "month").unwrap();
    expect(result.nominalEndDate).toBe("2027-02-28");
    expect(result.computedDate).toBe("2027-03-01");
    expect(result.shifts).toEqual([
      { date: "2027-02-28", reason: { type: "weekend" } },
    ]);
  });

  test("coverage is verified only while every year the period touches is", () => {
    expect(
      compute("CZ", "2026-03-02", 2, "week").unwrap().holidayCoverage,
    ).toBe("verified");
    expect(
      compute("CZ", "2028-03-01", 2, "week").unwrap().holidayCoverage,
    ).toBe("upstream");
  });

  test("a period past the holiday calendar is refused with the years it covers", () => {
    const { lastYear } = HOLIDAY_COVERAGE.CZ;
    const result = compute("CZ", `${String(lastYear)}-12-20`, 1, "month");
    expect(result.isErr() && result.error.code).toBe("date_outside_calendar");
    expect(result.isErr() && result.error.hint).toContain(String(lastYear));
  });

  test("a day that does not exist is refused, naming the expected form", () => {
    const result = compute("SK", "2026-02-30", 1, "day");
    expect(result.isErr() && result.error.code).toBe("invalid_trigger_date");
    expect(result.isErr() && result.error.hint).toContain("YYYY-MM-DD");
  });
});
