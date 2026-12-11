import { Result } from "better-result";

import type { HolidayCalendar, PublicHoliday } from "./deadline-calendar";
import { DeadlineError } from "./deadline-error";
import {
  HOLIDAY_DATA_BY_JURISDICTION,
  HOLIDAY_NAMES_TEXT,
  HOLIDAY_SNAPSHOT_COVERAGE,
  type HolidaySnapshotCoverageEntry,
  type HolidaySnapshotJurisdiction,
} from "./holidays.generated";

// Explicitly reviewed statutory-oracle verification bounds. Extend only after
// checking the exported snapshot against primary legislation; see README.
export const VERIFIED_HOLIDAY_COVERAGE = {
  AT: { firstYear: 2020, lastYear: 2030 },
  CZ: { firstYear: 2016, lastYear: 2027 },
  DE: { firstYear: 2020, lastYear: 2030 },
  SK: { firstYear: 2019, lastYear: 2027 },
} as const satisfies Record<string, { firstYear: number; lastYear: number }>;

export type HolidayCoverageTier = "verified" | "upstream";

export type HolidayJurisdictionCoverage = HolidaySnapshotCoverageEntry;

export const HOLIDAY_COVERAGE: Readonly<
  Record<HolidaySnapshotJurisdiction, HolidayJurisdictionCoverage>
> = HOLIDAY_SNAPSHOT_COVERAGE;

const hasHolidayCoverage = (
  jurisdiction: string,
): jurisdiction is HolidaySnapshotJurisdiction =>
  Object.hasOwn(HOLIDAY_COVERAGE, jurisdiction);

const hasVerifiedCoverage = (
  jurisdiction: string,
): jurisdiction is keyof typeof VERIFIED_HOLIDAY_COVERAGE =>
  Object.hasOwn(VERIFIED_HOLIDAY_COVERAGE, jurisdiction);

export const getHolidayCoverageTier = (
  jurisdiction: string,
  year: number,
): HolidayCoverageTier | null => {
  if (!hasHolidayCoverage(jurisdiction)) {
    return null;
  }
  const coverage = HOLIDAY_COVERAGE[jurisdiction];
  if (year < coverage.firstYear || year > coverage.lastYear) {
    return null;
  }
  if (hasVerifiedCoverage(jurisdiction)) {
    const verified = VERIFIED_HOLIDAY_COVERAGE[jurisdiction];
    if (year >= verified.firstYear && year <= verified.lastYear) {
      return "verified";
    }
  }
  return "upstream";
};

export type HolidayCalendarData = {
  readonly namesText: string;
  readonly dataByJurisdiction: Readonly<
    Partial<Record<HolidaySnapshotJurisdiction, string | undefined>>
  >;
};

const DEFAULT_HOLIDAY_DATA: HolidayCalendarData = {
  namesText: HOLIDAY_NAMES_TEXT,
  dataByJurisdiction: HOLIDAY_DATA_BY_JURISDICTION,
};

type ParsedSubdivisionDelta = {
  readonly add: ReadonlyMap<string, readonly string[]>;
  readonly remove: ReadonlySet<string>;
};

type ParsedCountryData = {
  readonly national: ReadonlyMap<
    string,
    ReadonlyMap<string, readonly string[]>
  >;
  readonly subdivisions: ReadonlyMap<
    string,
    ReadonlyMap<string, ParsedSubdivisionDelta>
  >;
};

const YEAR_KEY = /^\d{4}$/u;

const parseNonNegativeInt = (text: string): number | null => {
  if (text.length === 0) {
    return null;
  }
  let value = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.codePointAt(i);
    if (code === undefined || code < 48 || code > 57) {
      return null;
    }
    value = value * 10 + (code - 48);
  }
  return value;
};

const resolveNames = (
  indexList: string,
  names: readonly string[],
): readonly string[] | null => {
  const parts = indexList.split(",");
  const resolved: string[] = [];
  for (const part of parts) {
    const idx = parseNonNegativeInt(part);
    const name = idx === null ? undefined : names.at(idx);
    if (name === undefined) {
      return null;
    }
    resolved.push(name);
  }
  return Object.freeze(resolved);
};

const parseCountryData = (
  raw: string,
  names: readonly string[],
): ParsedCountryData | null => {
  const national = new Map<string, Map<string, readonly string[]>>();
  const subdivisions = new Map<string, Map<string, ParsedSubdivisionDelta>>();
  if (raw === "") {
    return { national, subdivisions };
  }
  for (const line of raw.split("\n")) {
    if (line === "") {
      continue;
    }
    const colon = line.indexOf(":");
    if (colon === -1) {
      return null;
    }
    const header = line.slice(0, colon);
    const body = line.slice(colon + 1);
    if (header.startsWith("@")) {
      const pipe = header.indexOf("|");
      if (pipe === -1) {
        return null;
      }
      const subdivision = header.slice(1, pipe);
      const yearKey = header.slice(pipe + 1);
      if (!YEAR_KEY.test(yearKey)) {
        return null;
      }
      const add = new Map<string, readonly string[]>();
      const remove = new Set<string>();
      if (body !== "") {
        for (const item of body.split(";")) {
          if (item.startsWith("+")) {
            const eq = item.indexOf("=");
            if (eq === -1) {
              return null;
            }
            const mmdd = item.slice(1, eq);
            const resolved = resolveNames(item.slice(eq + 1), names);
            if (!resolved) {
              return null;
            }
            add.set(`${yearKey}-${mmdd}`, resolved);
          } else if (item.startsWith("-")) {
            remove.add(`${yearKey}-${item.slice(1)}`);
          } else {
            return null;
          }
        }
      }
      let subdivYears = subdivisions.get(subdivision);
      if (!subdivYears) {
        subdivYears = new Map();
        subdivisions.set(subdivision, subdivYears);
      }
      subdivYears.set(yearKey, { add, remove });
    } else {
      const yearKey = header;
      if (!YEAR_KEY.test(yearKey)) {
        return null;
      }
      const days = new Map<string, readonly string[]>();
      if (body !== "") {
        for (const item of body.split(";")) {
          const eq = item.indexOf("=");
          if (eq === -1) {
            return null;
          }
          const mmdd = item.slice(0, eq);
          const resolved = resolveNames(item.slice(eq + 1), names);
          if (!resolved) {
            return null;
          }
          days.set(`${yearKey}-${mmdd}`, resolved);
        }
      }
      national.set(yearKey, days);
    }
  }
  return { national, subdivisions };
};

// The data is generated; the optional parameter lets tests supply a snapshot
// with a missing year or corrupted entry. Nothing is parsed at module import.
export const createHolidayCalendar = (
  data: HolidayCalendarData = DEFAULT_HOLIDAY_DATA,
): HolidayCalendar => {
  let cachedNames: readonly string[] | null = null;
  const parsedCountries = new Map<string, ParsedCountryData | null>();
  const resolvedYears = new Map<string, ReadonlyMap<string, PublicHoliday>>();

  const getNames = (): readonly string[] => {
    cachedNames ??= data.namesText === "" ? [] : data.namesText.split("\n");
    return cachedNames;
  };

  const getCountry = (
    jurisdiction: HolidaySnapshotJurisdiction,
  ): ParsedCountryData | null => {
    if (parsedCountries.has(jurisdiction)) {
      return parsedCountries.get(jurisdiction) ?? null;
    }
    const raw = data.dataByJurisdiction[jurisdiction];
    const parsed = raw === undefined ? null : parseCountryData(raw, getNames());
    parsedCountries.set(jurisdiction, parsed);
    return parsed;
  };

  return {
    courtHolidays: { type: "unsupported" },
    getPublicHoliday: ({ jurisdiction, subdivision, date }) => {
      if (!hasHolidayCoverage(jurisdiction)) {
        return Result.err(
          new DeadlineError({
            message: "The jurisdiction has no supported holiday calendar.",
            reason: "unsupported_jurisdiction",
            jurisdiction,
            ...(subdivision !== undefined ? { subdivision } : {}),
          }),
        );
      }
      const coverage = HOLIDAY_COVERAGE[jurisdiction];
      if (
        subdivision !== undefined &&
        !coverage.subdivisions.includes(subdivision)
      ) {
        return Result.err(
          new DeadlineError({
            message:
              "The subdivision is not supported for this jurisdiction's holiday calendar.",
            reason: "unsupported_subdivision",
            jurisdiction,
            subdivision,
          }),
        );
      }
      if (
        date.calendarId !== "iso8601" ||
        date.year < coverage.firstYear ||
        date.year > coverage.lastYear
      ) {
        return Result.err(
          new DeadlineError({
            message:
              "The date is outside the holiday calendar coverage for this jurisdiction.",
            reason: "unsupported_date",
            jurisdiction,
            ...(subdivision !== undefined ? { subdivision } : {}),
            date: date.toString(),
          }),
        );
      }

      const yearKey = String(date.year);
      const cacheKey = `${jurisdiction}:${subdivision ?? ""}:${yearKey}`;
      let holidays = resolvedYears.get(cacheKey);
      if (!holidays) {
        const country = getCountry(jurisdiction);
        const nationalYear = country?.national.get(yearKey);
        // A covered national year without data must never read as a year with
        // no holidays.
        if (!country || !nationalYear) {
          return Result.err(
            new DeadlineError({
              message: "The holiday table has no data for a covered year.",
              reason: "calendar_failure",
              jurisdiction,
              ...(subdivision !== undefined ? { subdivision } : {}),
              date: date.toString(),
            }),
          );
        }
        const merged = new Map<string, PublicHoliday>();
        for (const [isoDate, names] of nationalYear.entries()) {
          merged.set(isoDate, { names: Object.freeze([...names]) });
        }
        if (subdivision !== undefined) {
          const delta = country.subdivisions.get(subdivision)?.get(yearKey);
          if (delta) {
            for (const removedDate of delta.remove) {
              merged.delete(removedDate);
            }
            for (const [isoDate, names] of delta.add.entries()) {
              merged.set(isoDate, { names: Object.freeze([...names]) });
            }
          }
        }
        holidays = merged;
        resolvedYears.set(cacheKey, holidays);
      }
      return Result.ok(holidays.get(date.toString()) ?? null);
    },
  };
};
