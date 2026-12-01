import { Result } from "better-result";
import { sql } from "drizzle-orm";
import * as v from "valibot";

import {
  PUBLIC_CASE_LAW_PAGE_COUNTRIES,
  publicCaseLawPageCountry,
} from "@stll/api-contract/case-law-launch-readiness";
import { numberFromString } from "@stll/api-contract/http-input";
import { Temporal } from "@stll/time";

import { readAdmittedCourtPage } from "@/api/handlers/case-law/decisions/shelf-courts";
import { status } from "@/api/http/status";
import type {
  CaseLawPublicReadDb,
  CaseLawPublicReadTransaction,
} from "@/api/lib/case-law-public-read-db";
import { readNonRedistributableCaseLawSourceIds } from "@/api/lib/case-law/non-redistributable-sources";
import { redistributableCaseLawSourceFor } from "@/api/lib/case-law/redistribution-sql";
import { executedRows } from "@/api/lib/db/executed-rows";
import {
  readPublicLawCountry,
  tPublicLawCountry,
} from "@/api/lib/legal-search/public-law-country";
import { LIMITS } from "@/api/lib/limits";

/**
 * The crawlable browse tree of a jurisdiction's decisions: its courts, then a
 * court's years, months and, for a month too large for one listing, its days.
 * Every answer is a bounded read of the `(country, court, date)` index: a
 * loose index scan with one descent per period that holds a decision, and
 * per-period counts capped at one past what a listing can page through, so a
 * busy month costs what a quiet one does.
 */

export const listBrowseCourtsQuerySchema = v.object({
  country: tPublicLawCountry,
});

export const readBrowseCalendarQuerySchema = v.object({
  country: tPublicLawCountry,
  court: v.pipe(v.string(), v.maxLength(512)),
  year: v.optional(
    numberFromString(
      v.pipe(v.number(), v.integer(), v.minValue(1000), v.maxValue(9999)),
    ),
  ),
  month: v.optional(
    numberFromString(
      v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(12)),
    ),
  ),
});

type ReadBrowseCalendarQuery = v.InferOutput<
  typeof readBrowseCalendarQuerySchema
>;

/** A period that holds at least one decision, with its capped count. */
export type BrowseCalendarPeriod = {
  value: number;
  /** Decisions in the period, counted up to `caseLawBrowseListingDepth + 1`. */
  count: number;
};

export type BrowseCalendar = {
  level: "years" | "months" | "days";
  periods: BrowseCalendarPeriod[];
  /**
   * Decisions the court holds without a date, counted up to the same cap
   * (years level only; zero below it).
   */
  undated: number;
};

const admittedCountry = (country: string) => {
  const countryRead = readPublicLawCountry(country, {
    domain: "caseLaw",
    admitted: PUBLIC_CASE_LAW_PAGE_COUNTRIES,
    surface: "pages",
  });
  if (countryRead.kind === "unavailable") {
    return { kind: "answer", answer: countryRead.answer } as const;
  }
  if (countryRead.kind === "unreadable") {
    return {
      kind: "answer",
      answer: status(400, { message: countryRead.message }),
    } as const;
  }
  const publicCountry = publicCaseLawPageCountry(countryRead.country);
  if (publicCountry === null) {
    return {
      kind: "answer",
      answer: status(404, { message: "Not Found" }),
    } as const;
  }
  return { kind: "country", country: publicCountry } as const;
};

/**
 * Every court of the jurisdiction a public surface may name, by stored name:
 * one keyset page of the folded population counts, at most
 * `caseLawBrowseCourtsMax` courts. `truncated` says the cap cut the list.
 */
export const listBrowseCourtsHandler = async (
  query: v.InferOutput<typeof listBrowseCourtsQuerySchema>,
  caseLawDb: CaseLawPublicReadDb,
) => {
  const admitted = admittedCountry(query.country);
  if (admitted.kind === "answer") {
    return admitted.answer;
  }
  const excluded = await readNonRedistributableCaseLawSourceIds(caseLawDb);
  if (Result.isError(excluded)) {
    // Fail closed: naming courts without the source policy could name one
    // whose every source is withheld.
    return await Promise.reject(excluded.error);
  }
  const page = await readAdmittedCourtPage({
    caseLawDb,
    country: admitted.country,
    excludedSourceIds: excluded.value,
    after: null,
    limit: LIMITS.caseLawBrowseCourtsMax,
  });
  return {
    courts: page.courts,
    truncated: page.more,
  };
};

const COUNT_CAP = LIMITS.caseLawBrowseListingDepth + 1;

/**
 * A row counts only when its source may be redistributed, as the listing
 * the calendar links to applies: a withheld source's periods are never
 * named or counted.
 */
const servable = (alias: string) =>
  sql`EXISTS (SELECT 1 FROM case_law_sources AS servable_source WHERE servable_source.id = ${sql.identifier(alias)}.source_id AND ${redistributableCaseLawSourceFor(sql`servable_source.descriptor`)})`;

/**
 * The years a court holds decisions in: one index descent per year, from the
 * court's first dated decision to its last, never a walk of its rows.
 */
const courtYearsStatement = (country: string, court: string) => sql`
  WITH RECURSIVE year_walk AS (
    SELECT min(coalesce(first_decision.decision_date, '-infinity'::date)) AS day
    FROM case_law_published_decisions first_decision
    WHERE first_decision.country = ${country}
      AND first_decision.court = ${court}
      AND ${servable("first_decision")}
      AND coalesce(first_decision.decision_date, '-infinity'::date) > '-infinity'::date
    UNION ALL
    SELECT (
      SELECT min(coalesce(next_decision.decision_date, '-infinity'::date))
      FROM case_law_published_decisions next_decision
      WHERE next_decision.country = ${country}
        AND next_decision.court = ${court}
        AND ${servable("next_decision")}
        AND coalesce(next_decision.decision_date, '-infinity'::date)
          >= make_date(extract(year FROM year_walk.day)::int + 1, 1, 1)
    )
    FROM year_walk
    WHERE year_walk.day IS NOT NULL
  )
  SELECT extract(year FROM year_walk.day)::int AS value, 0 AS count
  FROM year_walk
  WHERE year_walk.day IS NOT NULL
  UNION ALL
  SELECT -1 AS value, count(*)::int AS count
  FROM (
    SELECT 1
    FROM case_law_published_decisions undated_decision
    WHERE undated_decision.country = ${country}
      AND undated_decision.court = ${court}
      AND ${servable("undated_decision")}
      AND coalesce(undated_decision.decision_date, '-infinity'::date) = '-infinity'::date
    LIMIT ${COUNT_CAP}
  ) AS undated
`;

type PeriodRange = {
  /** First day of the enclosing period, ISO. */
  start: string;
  /** Number of sub-periods (months of a year, days of a month). */
  parts: number;
  unit: "month" | "day";
};

/**
 * Each sub-period of a year or month with its decisions counted up to the
 * cap: a lateral, limited index range per sub-period.
 */
// Bounds are cast back to `date`: compared as timestamps, the indexed
// `coalesce(decision_date, ...)` expression would not match the index.
const periodCountsStatement = (
  country: string,
  court: string,
  { start, parts, unit }: PeriodRange,
) => {
  const step =
    unit === "month" ? sql`interval '1 month'` : sql`interval '1 day'`;
  return sql`
  SELECT part.value, capped.count
  FROM generate_series(1, ${parts}::int) AS part(value)
  CROSS JOIN LATERAL (
    SELECT count(*)::int AS count
    FROM (
      SELECT 1
      FROM case_law_published_decisions decision
      WHERE decision.country = ${country}
        AND decision.court = ${court}
        AND ${servable("decision")}
        AND coalesce(decision.decision_date, '-infinity'::date)
          >= (${start}::date + (part.value - 1) * ${step})::date
        AND coalesce(decision.decision_date, '-infinity'::date)
          < (${start}::date + part.value * ${step})::date
      LIMIT ${COUNT_CAP}
    ) AS rows_in_part
  ) AS capped
  WHERE capped.count > 0
  ORDER BY part.value
`;
};

const daysInMonth = (year: number, month: number): number =>
  Temporal.PlainYearMonth.from({ year, month }).daysInMonth;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const readPeriods = (result: unknown): BrowseCalendarPeriod[] =>
  executedRows(result)
    .filter(isRecord)
    .flatMap((row) => {
      const value = row["value"];
      const count = row["count"];
      return typeof value === "number" && typeof count === "number"
        ? [{ value, count }]
        : [];
    });

/**
 * Where a level's answer comes from: the folded counts a request reads, the
 * counts with the pending queue the census compares, or the walk.
 */
export type CalendarSource = "counts" | "counts-pending" | "walk";

/** The relation each counts source reads. */
type CalendarRelation =
  "case_law_calendar_counts" | "case_law_calendar_counts_live";

const CALENDAR_RELATIONS = {
  counts: "case_law_calendar_counts",
  "counts-pending": "case_law_calendar_counts_live",
} as const satisfies Record<Exclude<CalendarSource, "walk">, CalendarRelation>;

/**
 * The years from the calendar counts: one range of the court's year rows and
 * one point for its undated decisions, under the reader's source policy.
 */
const calendarYearsStatement = (
  country: string,
  court: string,
  relation: "case_law_calendar_counts" | "case_law_calendar_counts_live",
) => sql`
  SELECT extract(year FROM calendar.period)::int AS value, 0 AS count
  FROM ${sql.raw(relation)} calendar
  WHERE calendar.country = ${country}
    AND calendar.court = ${court}
    AND calendar.granularity = 'year'
  GROUP BY calendar.period
  HAVING sum(calendar.total) > 0
  UNION ALL
  SELECT -1 AS value,
    least(coalesce(sum(undated.total), 0), ${COUNT_CAP})::int AS count
  FROM ${sql.raw(relation)} undated
  WHERE undated.country = ${country}
    AND undated.court = ${court}
    AND undated.granularity = 'undated'
`;

/**
 * A year's months from its month rows, or a month's days from its day rows:
 * one range of at most 31 rows per source, summed per period and capped.
 */
const calendarPeriodCountsStatement = (
  country: string,
  court: string,
  { start, parts, unit }: PeriodRange,
  relation: "case_law_calendar_counts" | "case_law_calendar_counts_live",
) => {
  const step =
    unit === "month" ? sql`interval '1 month'` : sql`interval '1 day'`;
  const part =
    unit === "month"
      ? sql`extract(month FROM calendar.period)::int`
      : sql`extract(day FROM calendar.period)::int`;
  return sql`
  SELECT ${part} AS value, least(sum(calendar.total), ${COUNT_CAP})::int AS count
  FROM ${sql.raw(relation)} calendar
  WHERE calendar.country = ${country}
    AND calendar.court = ${court}
    AND calendar.granularity = ${unit}
    AND calendar.period >= ${start}::date
    AND calendar.period < (${start}::date + ${parts}::int * ${step})::date
  GROUP BY 1
  HAVING sum(calendar.total) > 0
`;
};

type CalendarLevel = {
  court: string;
  year?: number | undefined;
  month?: number | undefined;
};

/** The level's period range, or none for the years level. */
const periodRangeOf = ({ year, month }: CalendarLevel): PeriodRange | null => {
  if (year === undefined) {
    return null;
  }
  const paddedYear = String(year).padStart(4, "0");
  return month === undefined
    ? { start: `${paddedYear}-01-01`, parts: 12, unit: "month" }
    : {
        start: `${paddedYear}-${String(month).padStart(2, "0")}-01`,
        parts: daysInMonth(year, month),
        unit: "day",
      };
};

const levelStatement = (
  country: string,
  level: CalendarLevel,
  source: CalendarSource,
) => {
  const range = periodRangeOf(level);
  if (source === "walk") {
    return range === null
      ? courtYearsStatement(country, level.court)
      : periodCountsStatement(country, level.court, range);
  }
  return range === null
    ? calendarYearsStatement(country, level.court, CALENDAR_RELATIONS[source])
    : calendarPeriodCountsStatement(
        country,
        level.court,
        range,
        CALENDAR_RELATIONS[source],
      );
};

/**
 * What a request reads: the folded counts while the country is ready, the
 * walk otherwise, decided and read in one statement. The readiness gate is
 * evaluated once; the branch it rules out is never executed.
 */
const requestLevelStatement = (country: string, level: CalendarLevel) => sql`
  WITH gate AS MATERIALIZED (
    SELECT public.case_law_calendar_ready(${country}) AS ready
  )
  SELECT counted.value, counted.count
  FROM (${levelStatement(country, level, "counts")}) counted
  WHERE (SELECT ready FROM gate)
  UNION ALL
  SELECT walked.value, walked.count
  FROM (${levelStatement(country, level, "walk")}) walked
  WHERE NOT (SELECT ready FROM gate)
`;

const calendarOf = (
  level: CalendarLevel,
  rows: BrowseCalendarPeriod[],
): BrowseCalendar =>
  level.year === undefined
    ? {
        level: "years",
        periods: rows
          .filter((row) => row.value >= 0)
          .toSorted((left, right) => left.value - right.value),
        undated: rows.find((row) => row.value < 0)?.count ?? 0,
      }
    : {
        level: level.month === undefined ? "months" : "days",
        // A UNION ALL keeps no order: name the periods in calendar order.
        periods: rows.toSorted((left, right) => left.value - right.value),
        undated: 0,
      };

/** One level of a court's calendar from the named source; the census reads each. */
export const readCalendarLevel = async (
  tx: CaseLawPublicReadTransaction,
  country: string,
  level: CalendarLevel,
  source: CalendarSource,
): Promise<BrowseCalendar> =>
  calendarOf(
    level,
    readPeriods(await tx.execute(levelStatement(country, level, source))),
  );

/** Whether the folded counts answer for the country. */
export const isCalendarReady = async (
  tx: CaseLawPublicReadTransaction,
  country: string,
): Promise<boolean> =>
  executedRows(
    await tx.execute(
      sql`SELECT public.case_law_calendar_ready(${country}) AS ready`,
    ),
  ).find(isRecord)?.["ready"] === true;

export const readBrowseCalendarHandler = async (
  query: ReadBrowseCalendarQuery,
  caseLawDb: CaseLawPublicReadDb,
) => {
  const admitted = admittedCountry(query.country);
  if (admitted.kind === "answer") {
    return admitted.answer;
  }
  const { country } = admitted;
  const { court, month, year } = query;
  if (month !== undefined && year === undefined) {
    return status(400, { message: "A month needs its year" });
  }
  const level = { court, year, month };
  return calendarOf(
    level,
    readPeriods(
      await caseLawDb(
        async (tx) => await tx.execute(requestLevelStatement(country, level)),
      ),
    ),
  );
};
