import { expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";
import { Temporal } from "@stll/time";

import {
  createHolidayCalendar,
  VERIFIED_HOLIDAY_COVERAGE,
} from "./holiday-calendar";

type VerifiedJurisdiction = keyof typeof VERIFIED_HOLIDAY_COVERAGE;

// Easter-related public holidays between 1 March and 30 April: Good Friday
// (not observed in AT) and Easter Monday.
const EASTER_HOLIDAY_COUNT = {
  AT: 1,
  CZ: 2,
  DE: 2,
  SK: 2,
} as const satisfies Record<VerifiedJurisdiction, 1 | 2>;

const jurisdictions = Object.keys(VERIFIED_HOLIDAY_COVERAGE).filter(
  (key): key is VerifiedJurisdiction =>
    Object.hasOwn(VERIFIED_HOLIDAY_COVERAGE, key),
);

const jurisdictionYearArbitrary = fc
  .constantFrom(...jurisdictions)
  .chain((jurisdiction) => {
    const { firstYear, lastYear } = VERIFIED_HOLIDAY_COVERAGE[jurisdiction];
    return fc
      .integer({ min: firstYear, max: lastYear })
      .map((year) => ({ jurisdiction, year }));
  });

const coveredJurisdictionYears = jurisdictions.flatMap((jurisdiction) => {
  const { firstYear, lastYear } = VERIFIED_HOLIDAY_COVERAGE[jurisdiction];
  return Array.from({ length: lastYear - firstYear + 1 }, (_, offset) => ({
    jurisdiction,
    year: firstYear + offset,
  }));
});

const GENERATED_CASE_COUNT = 100;

test("provider Easter Sunday is a Sunday between March 22 and April 25", async () => {
  await assertProperty(
    "provider Easter Sunday is a Sunday between March 22 and April 25",
    fc.property(jurisdictionYearArbitrary, ({ jurisdiction, year }) => {
      const calendar = createHolidayCalendar();
      const holidays: Temporal.PlainDate[] = [];
      const end = Temporal.PlainDate.from({ year, month: 5, day: 1 });
      let date = Temporal.PlainDate.from({ year, month: 3, day: 1 });
      // Only Easter-related holidays fall in March and April for the
      // verified jurisdictions; do not filter by weekday.
      while (Temporal.PlainDate.compare(date, end) < 0) {
        if (calendar.getPublicHoliday({ jurisdiction, date }).unwrap()) {
          holidays.push(date);
        }
        date = date.add({ days: 1 });
      }
      expect(holidays).toHaveLength(EASTER_HOLIDAY_COUNT[jurisdiction]);
      const easterMonday = holidays.at(-1);
      if (!easterMonday) {
        return false;
      }
      if (EASTER_HOLIDAY_COUNT[jurisdiction] === 2) {
        expect(holidays.at(0)?.add({ days: 3 }).equals(easterMonday)).toBe(
          true,
        );
      }
      const sundayFromMonday = easterMonday.subtract({ days: 1 });
      expect(sundayFromMonday.dayOfWeek).toBe(7);
      expect(
        Temporal.PlainDate.compare(sundayFromMonday, `${year}-03-22`),
      ).toBeGreaterThanOrEqual(0);
      expect(
        Temporal.PlainDate.compare(sundayFromMonday, `${year}-04-25`),
      ).toBeLessThanOrEqual(0);
      return true;
    }),
    {
      numRuns: coveredJurisdictionYears.length + GENERATED_CASE_COUNT,
      examples: coveredJurisdictionYears.map(
        (pair) => [pair] satisfies [typeof pair],
      ),
    },
  );
});
