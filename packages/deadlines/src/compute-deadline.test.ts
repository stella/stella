import { Result } from "better-result";
import { expect, test } from "bun:test";

import { Temporal } from "@stll/time";

import {
  computeDeadline,
  createDeadlineCalculator,
  createHolidayCalendar,
  DEADLINE_RULES,
  DEADLINE_UNIT,
  DeadlineError,
  type DeadlinePeriod,
  type HolidayCalendar,
} from "./compute-deadline";

const date = (value: string) => Temporal.PlainDate.from(value);

const examples = [
  {
    trigger: "2026-01-02",
    unit: DEADLINE_UNIT.DAY,
    nominal: "2026-01-03",
    end: "2026-01-05",
  },
  {
    trigger: "2026-01-02",
    unit: DEADLINE_UNIT.WEEK,
    nominal: "2026-01-09",
    end: "2026-01-09",
  },
  {
    trigger: "2026-01-31",
    unit: DEADLINE_UNIT.MONTH,
    nominal: "2026-02-28",
    end: "2026-03-02",
  },
  {
    trigger: "2024-02-29",
    unit: DEADLINE_UNIT.YEAR,
    nominal: "2025-02-28",
    end: "2025-02-28",
  },
  {
    trigger: "2026-04-02",
    unit: DEADLINE_UNIT.DAY,
    nominal: "2026-04-03",
    end: "2026-04-07",
  },
  {
    trigger: "2023-12-22",
    unit: DEADLINE_UNIT.DAY,
    nominal: "2023-12-23",
    end: "2023-12-27",
  },
] as const satisfies readonly {
  trigger: string;
  unit: DeadlinePeriod["unit"];
  nominal: string;
  end: string;
}[];

for (const jurisdiction of ["CZ", "SK"] as const) {
  test.each(examples)(
    `${jurisdiction} adjusts $trigger plus one $unit to the first working day`,
    ({ trigger, unit, nominal, end }) => {
      const value = computeDeadline({
        jurisdiction,
        trigger: date(trigger),
        period: { amount: 1, unit },
      }).unwrap();
      expect(value.nominalEnd.toString()).toBe(nominal);
      expect(value.end.toString()).toBe(end);
      expect(value.shifts.map((shift) => shift.date.toString())).toEqual(
        Array.from({ length: date(end).since(date(nominal)).days }, (_, days) =>
          date(nominal).add({ days }).toString(),
        ),
      );
      expect(value.rule.jurisdiction).toBe(jurisdiction);
      expect(value.rule.source.length).toBeGreaterThan(0);
    },
  );
}

test("CZ skips Good Friday, the weekend and Easter Monday in 2027", () => {
  const value = computeDeadline({
    jurisdiction: "CZ",
    trigger: date("2027-03-25"),
    period: { amount: 1, unit: DEADLINE_UNIT.DAY },
  }).unwrap();
  expect(value.nominalEnd.toString()).toBe("2027-03-26");
  expect(value.end.toString()).toBe("2027-03-30");
  expect(value.shifts.map((shift) => shift.reason.type)).toEqual([
    "public-holiday",
    "weekend",
    "weekend",
    "public-holiday",
  ]);
});

test("public holidays take precedence over weekends in the explanation", () => {
  const value = computeDeadline({
    jurisdiction: "SK",
    trigger: date("2023-12-23"),
    period: { amount: 1, unit: DEADLINE_UNIT.DAY },
  }).unwrap();
  const first = value.shifts.at(0);
  expect(first?.date.dayOfWeek).toBe(7);
  expect(first?.reason.type).toBe("public-holiday");
  if (first?.reason.type === "public-holiday") {
    expect(first.reason.names.length).toBeGreaterThan(0);
  }
});

test.each([
  { jurisdiction: "SK", day: "2026-09-15", holiday: false },
  { jurisdiction: "CZ", day: "2026-09-28", holiday: true },
  { jurisdiction: "SK", day: "2024-11-17", holiday: true },
  { jurisdiction: "SK", day: "2025-11-17", holiday: false },
  { jurisdiction: "SK", day: "2023-09-01", holiday: true },
  { jurisdiction: "SK", day: "2024-09-01", holiday: false },
  { jurisdiction: "SK", day: "2025-05-08", holiday: true },
  { jurisdiction: "SK", day: "2026-05-08", holiday: false },
] as const)(
  "$jurisdiction classifies $day using the rules effective that year",
  ({ jurisdiction, day, holiday }) => {
    const classification = createHolidayCalendar()
      .getPublicHoliday({ jurisdiction, date: date(day) })
      .unwrap();
    expect(classification !== null).toBe(holiday);
  },
);

test.each([
  { jurisdiction: "CZ", trigger: "2015-12-31", amount: 1 },
  { jurisdiction: "SK", trigger: "2018-12-31", amount: 1 },
  { jurisdiction: "CZ", trigger: "2030-12-31", amount: 1 },
  { jurisdiction: "SK", trigger: "2030-12-31", amount: 1 },
  { jurisdiction: "US", trigger: "2019-12-31", amount: 1 },
  { jurisdiction: "DE", trigger: "2030-12-31", amount: 1 },
] as const)(
  "$jurisdiction refuses unsupported trigger or nominal dates from $trigger",
  ({ jurisdiction, trigger, amount }) => {
    const result = computeDeadline({
      jurisdiction,
      trigger: date(trigger),
      period: { amount, unit: DEADLINE_UNIT.DAY },
    });
    expect(result.isErr()).toBe(true);
    if (result.isErr()) {
      expect(result.error.reason).toBe("unsupported_date");
    }
  },
);

test("an unsupported shifted date returns an error instead of a partial calculation", () => {
  const calendar: HolidayCalendar = {
    courtHolidays: { type: "unsupported" },
    getPublicHoliday: ({ jurisdiction, date: current }) =>
      current.toString() === "2026-01-04"
        ? Result.err(
            new DeadlineError({
              message: "Coverage ended",
              reason: "unsupported_date",
              jurisdiction,
              date: current.toString(),
            }),
          )
        : Result.ok(null),
  };
  const result = computeDeadline({
    jurisdiction: "CZ",
    trigger: date("2026-01-02"),
    period: { amount: 1, unit: DEADLINE_UNIT.DAY },
    calendar,
  });
  expect(result.isErr()).toBe(true);
  if (result.isErr()) {
    expect(result.error.reason).toBe("unsupported_date");
  }
});

test("invalid periods preserve the nominal validation error", () => {
  const result = computeDeadline({
    jurisdiction: "CZ",
    trigger: date("2026-01-02"),
    period: { amount: 0, unit: DEADLINE_UNIT.DAY },
  });
  expect(result.isErr()).toBe(true);
  if (result.isErr()) {
    expect(result.error.reason).toBe("invalid_period_amount");
  }
});

test("subnational subdivisions apply regional public holidays to deadlines", () => {
  // Germany: Jan 6 (Epiphany) is a holiday in Bavaria (BY) but not nationally.
  const national = computeDeadline({
    jurisdiction: "DE",
    trigger: date("2026-01-05"),
    period: { amount: 1, unit: DEADLINE_UNIT.DAY },
  }).unwrap();
  expect(national.end.toString()).toBe("2026-01-06");
  expect(national.shifts).toEqual([]);
  expect(national.rule).toEqual({
    jurisdiction: "DE",
    source: DEADLINE_RULES.DE.source,
  });

  const bavaria = computeDeadline({
    jurisdiction: "DE",
    subdivision: "BY",
    trigger: date("2026-01-05"),
    period: { amount: 1, unit: DEADLINE_UNIT.DAY },
  }).unwrap();
  expect(bavaria.nominalEnd.toString()).toBe("2026-01-06");
  expect(bavaria.end.toString()).toBe("2026-01-07");
  expect(bavaria.shifts).toEqual([
    {
      date: date("2026-01-06"),
      reason: { type: "public-holiday", names: ["Epiphany"] },
    },
  ]);
  expect(bavaria.rule).toEqual({
    jurisdiction: "DE",
    subdivision: "BY",
    source: DEADLINE_RULES.DE.source,
  });

  // US California: Cesar Chavez Day (2026-03-31) shifts in CA, not federally.
  const usFederal = computeDeadline({
    jurisdiction: "US",
    trigger: date("2026-03-30"),
    period: { amount: 1, unit: DEADLINE_UNIT.DAY },
  }).unwrap();
  expect(usFederal.end.toString()).toBe("2026-03-31");

  const usCalifornia = computeDeadline({
    jurisdiction: "US",
    subdivision: "CA",
    trigger: date("2026-03-30"),
    period: { amount: 1, unit: DEADLINE_UNIT.DAY },
  }).unwrap();
  expect(usCalifornia.end.toString()).toBe("2026-04-01");
  expect(usCalifornia.shifts.map((shift) => shift.date.toString())).toEqual([
    "2026-03-31",
  ]);
});

test("Israel observes Friday-Saturday weekends and shifts to Sunday", () => {
  // 2026-01-09 is Friday; 2026-01-10 is Saturday; 2026-01-11 is Sunday (working day).
  const result = computeDeadline({
    jurisdiction: "IL",
    trigger: date("2026-01-08"),
    period: { amount: 1, unit: DEADLINE_UNIT.DAY },
  }).unwrap();
  expect(result.nominalEnd.toString()).toBe("2026-01-09");
  expect(result.end.toString()).toBe("2026-01-11");
  expect(result.shifts).toEqual([
    { date: date("2026-01-09"), reason: { type: "weekend", dayOfWeek: 5 } },
    { date: date("2026-01-10"), reason: { type: "weekend", dayOfWeek: 6 } },
  ]);
});

test("unsupported subdivisions fail explicitly rather than falling back to national", () => {
  const result = computeDeadline({
    jurisdiction: "US",
    subdivision: "ZZ",
    trigger: date("2026-03-30"),
    period: { amount: 1, unit: DEADLINE_UNIT.DAY },
  });
  expect(result.isErr()).toBe(true);
  if (result.isErr()) {
    expect(result.error.reason).toBe("unsupported_subdivision");
  }
});

test("global holiday calendar pairs with custom rules for any supported country and subdivision", () => {
  const calculate = createDeadlineCalculator({
    rules: {
      BR: {
        triggerDay: "exclude",
        dayCounting: "calendar",
        monthEnd: "constrain",
        endAdjustment: "next-working-day",
        courtHolidays: "ignore",
        weekendDays: [6, 7],
        limits: { maxCountingDays: 36_600, maxShiftDays: 31 },
        source: "Art. 132 Código Civil (Brazil)",
      },
    },
    calendar: createHolidayCalendar(),
  });
  // Brazil: Tiradentes Day (2026-04-21, Tuesday) shifts to Wednesday 2026-04-22.
  const result = calculate({
    jurisdiction: "BR",
    subdivision: "SP",
    trigger: date("2026-04-20"),
    period: { amount: 1, unit: DEADLINE_UNIT.DAY },
  }).unwrap();
  expect(result.nominalEnd.toString()).toBe("2026-04-21");
  expect(result.end.toString()).toBe("2026-04-22");
  expect(result.rule.subdivision).toBe("SP");
});
