import { Result } from "better-result";

import type { HolidayCalendar, PublicHoliday } from "./deadline-calendar";
import { DeadlineError } from "./deadline-error";
import { HOLIDAY_SNAPSHOT } from "./holidays.generated";
import type { HolidaySnapshotYear } from "./holidays.generated";
import type { DeadlineJurisdiction } from "./rules";

// These are verification bounds, not holiday overrides. Extend them only after
// checking the exported snapshot against the official legislation; see README.
export const HOLIDAY_COVERAGE = {
  CZ: { firstYear: 2016, lastYear: 2027 },
  SK: { firstYear: 2019, lastYear: 2027 },
} as const satisfies Record<
  DeadlineJurisdiction,
  { firstYear: number; lastYear: number }
>;

const hasHolidayCoverage = (
  jurisdiction: string,
): jurisdiction is DeadlineJurisdiction =>
  Object.hasOwn(HOLIDAY_COVERAGE, jurisdiction);

export type HolidayTable = Readonly<
  Record<
    DeadlineJurisdiction,
    Readonly<Record<number, HolidaySnapshotYear | undefined>>
  >
>;

// The table is generated data; the optional parameter lets tests supply a
// table with a missing year. Nothing is read or built at module import.
export const createHolidayCalendar = (
  table: HolidayTable = HOLIDAY_SNAPSHOT,
): HolidayCalendar => {
  // The coverage bounds cap this cache at 21 jurisdiction-years. Each instance
  // belongs to its caller.
  const years = new Map<string, ReadonlyMap<string, PublicHoliday>>();

  return {
    courtHolidays: { type: "unsupported" },
    getPublicHoliday: ({ jurisdiction, date }) => {
      if (!hasHolidayCoverage(jurisdiction)) {
        return Result.err(
          new DeadlineError({
            message: "The jurisdiction has no supported holiday calendar.",
            reason: "unsupported_jurisdiction",
            jurisdiction,
          }),
        );
      }
      const coverage = HOLIDAY_COVERAGE[jurisdiction];
      if (
        date.calendarId !== "iso8601" ||
        date.year < coverage.firstYear ||
        date.year > coverage.lastYear
      ) {
        return Result.err(
          new DeadlineError({
            message:
              "The date is outside the verified holiday calendar coverage.",
            reason: "unsupported_date",
            jurisdiction,
            date: date.toString(),
          }),
        );
      }

      const cacheKey = `${jurisdiction}:${date.year}`;
      let holidays = years.get(cacheKey);
      if (!holidays) {
        const snapshotYear = table[jurisdiction][date.year];
        // A covered year without data must never read as a year with no
        // holidays.
        if (!snapshotYear) {
          return Result.err(
            new DeadlineError({
              message: "The holiday table has no data for a covered year.",
              reason: "calendar_failure",
              jurisdiction,
              date: date.toString(),
            }),
          );
        }
        holidays = new Map(
          Object.entries(snapshotYear).map(([isoDate, names]) => [
            isoDate,
            { names: Object.freeze([...names]) },
          ]),
        );
        years.set(cacheKey, holidays);
      }
      return Result.ok(holidays.get(date.toString()) ?? null);
    },
  };
};
