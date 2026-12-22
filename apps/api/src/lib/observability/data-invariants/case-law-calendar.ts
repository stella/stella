import { type SQL, sql } from "drizzle-orm";
import { isDeepStrictEqual } from "node:util";
import * as v from "valibot";

import { PUBLIC_CASE_LAW_PAGE_COUNTRIES } from "@stll/api-contract/case-law-launch-readiness";
import { compareCodeUnit } from "@stll/collation";
import { pushEach } from "@stll/collections";
import { sha256Hex } from "@stll/sha256/bun";

import { withAggregateTransaction } from "@/api/lib/db/aggregate-lock";
import { executedRows } from "@/api/lib/db/executed-rows";
import {
  DATA_INVARIANT_ID,
  type DataInvariant,
  type DataInvariantFinding,
  judgeDataInvariant,
} from "@/api/lib/observability/data-invariants/invariant";

/** Courts compared per seeded country and run: a probe, not a recount. */
const COURTS_PER_COUNTRY = 3;

/**
 * The census reads both sides in one snapshot: a write committing between
 * them would otherwise read as drift. Read only, so it can hold no lock.
 */
const CALENDAR_CENSUS_SNAPSHOT = sql`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY`;

type CensusTransaction = {
  execute: (statement: ReturnType<typeof sql>) => PromiseLike<unknown>;
};

/**
 * The owner's connection: it sees every source, the withheld ones included,
 * so drift in a source readers cannot see yet is found before a
 * redistribution change shows it. It reads counts and decision dates only.
 */
type CalendarCensusDb = {
  transaction: <T>(run: (tx: CensusTransaction) => Promise<T>) => Promise<T>;
};

type CalendarReason = "calendar-mismatch";

type CaseLawCalendarCountsOptions = {
  db: CalendarCensusDb;
  /** The countries whose calendar the pages serve; tests name their own. */
  countries?: readonly string[];
};

const rowsOf = <T>(schema: v.GenericSchema<unknown, T>, result: unknown) =>
  v.parse(v.array(schema), executedRows(result));

/** One of `values`, a different one each rotation, the same within it. */
const HEX_DIGITS = "0123456789abcdef";

const rotated = <T>(values: readonly T[], key: string): T | undefined =>
  values.at(
    sha256Hex(key)
      .slice(0, 8)
      .split("")
      .reduce((index, digit) => index * 16 + HEX_DIGITS.indexOf(digit), 0) %
      values.length,
  );

const countRow = v.object({
  source: v.string(),
  granularity: v.string(),
  period: v.string(),
  total: v.number(),
});

type CountRow = v.InferOutput<typeof countRow>;

const sortedRows = (rows: readonly CountRow[]) =>
  rows.toSorted((left, right) =>
    compareCodeUnit(
      `${left.source}|${left.granularity}|${left.period}`,
      `${right.source}|${right.granularity}|${right.period}`,
    ),
  );

type CourtScope = { country: string; court: string };

type Granularity = "year" | "month" | "day" | "undated";

/** A range of a court's calendar: dated periods in `[from, until)`, or undated. */
type CensusRange = {
  granularities: readonly Granularity[];
  dates: { from: string; until: string } | null;
};

const granularityList = (granularities: readonly Granularity[]) =>
  sql.join(
    granularities.map((granularity) => sql`${granularity}`),
    sql`, `,
  );

const datesWithin = (column: SQL, dates: { from: string; until: string }) =>
  sql`${column} >= ${dates.from}::date AND ${column} < ${dates.until}::date`;

const rangeRow = v.object({ range: v.number(), ...countRow.entries });

/**
 * How many of a court's ranges differ, per source: the counts with their
 * whole pending queue on one side, the published decisions bucketed the way
 * the counts bucket them on the other. Each side is one statement with one
 * bounded branch per range, tagged with the range's place.
 */
const mismatchedRangeCount = async (
  tx: CensusTransaction,
  { country, court }: CourtScope,
  ranges: readonly CensusRange[],
): Promise<number> => {
  const counts = rowsOf(
    rangeRow,
    await tx.execute(
      sql.join(
        ranges.map(
          ({ granularities, dates }, range) => sql`
            SELECT ${range}::integer AS range, source_id::text AS source,
              granularity, period::text AS period, total
            FROM case_law_calendar_counts_live
            WHERE country = ${country} AND court = ${court}
              AND granularity IN (${granularityList(granularities)})
              AND ${dates === null ? sql`true` : datesWithin(sql`period`, dates)}
          `,
        ),
        sql` UNION ALL `,
      ),
    ),
  );
  const date = sql`nullif(decision.decision_date, '-infinity'::date)`;
  // The court-date indexes key on this expression: each range is read from
  // them, never from the whole court.
  const indexedDate = sql`coalesce(decision.decision_date, '-infinity'::date)`;
  const walk = rowsOf(
    rangeRow,
    await tx.execute(
      sql.join(
        ranges.map(
          ({ granularities, dates }, range) => sql`
            SELECT ${range}::integer AS range, bucket.source, bucket.granularity,
              bucket.period::text AS period, count(*)::integer AS total
            FROM case_law_published_decisions decision
            CROSS JOIN LATERAL (
              SELECT decision.source_id::text AS source, 'year' AS granularity,
                date_trunc('year', ${date})::date AS period
              WHERE ${date} IS NOT NULL
              UNION ALL SELECT decision.source_id::text, 'month', date_trunc('month', ${date})::date
              WHERE ${date} IS NOT NULL
              UNION ALL SELECT decision.source_id::text, 'day', ${date}
              WHERE ${date} IS NOT NULL
              UNION ALL SELECT decision.source_id::text, 'undated', '-infinity'::date
              WHERE ${date} IS NULL
            ) bucket
            WHERE decision.country = ${country} AND decision.court = ${court}
              AND ${dates === null ? sql`${indexedDate} = '-infinity'::date` : datesWithin(indexedDate, dates)}
              AND bucket.granularity IN (${granularityList(granularities)})
            GROUP BY bucket.source, bucket.granularity, bucket.period
          `,
        ),
        sql` UNION ALL `,
      ),
    ),
  );
  const inRange = (
    rows: readonly v.InferOutput<typeof rangeRow>[],
    range: number,
  ) =>
    sortedRows(
      rows
        .filter((row) => row.range === range)
        .map(({ source, granularity, period, total }) => ({
          source,
          granularity,
          period,
          total,
        })),
    );
  return ranges.filter(
    (_, range) =>
      !isDeepStrictEqual(inRange(counts, range), inRange(walk, range)),
  ).length;
};

type Period = { from: string; until: string };

const periodRow = v.object({ from: v.string(), until: v.string() });

/** The years the counts hold for a court, oldest first, each with its end. */
const yearsOf = async (
  tx: CensusTransaction,
  { country, court }: CourtScope,
): Promise<Period[]> =>
  rowsOf(
    periodRow,
    await tx.execute(sql`
      SELECT DISTINCT period::text AS "from",
        (period + interval '1 year')::date::text AS until
      FROM case_law_calendar_counts_live
      WHERE country = ${country} AND court = ${court} AND granularity = 'year'
      ORDER BY 1
    `),
  );

/** The months the counts hold within each of `years`, oldest first, in one read. */
const monthsOf = async (
  tx: CensusTransaction,
  { country, court }: CourtScope,
  years: readonly Period[],
): Promise<Map<string, Period[]>> => {
  const months = new Map<string, Period[]>(years.map(({ from }) => [from, []]));
  if (years.length === 0) {
    return months;
  }
  const rows = rowsOf(
    v.object({ year: v.string(), ...periodRow.entries }),
    await tx.execute(sql`
      SELECT DISTINCT date_trunc('year', period)::date::text AS year,
        period::text AS "from",
        (period + interval '1 month')::date::text AS until
      FROM case_law_calendar_counts_live
      WHERE country = ${country} AND court = ${court} AND granularity = 'month'
        AND (${sql.join(
          years.map((year) => datesWithin(sql`period`, year)),
          sql` OR `,
        )})
      ORDER BY 2
    `),
  );
  for (const { year, from, until } of rows) {
    months.get(year)?.push({ from, until });
  }
  return months;
};

/**
 * The ranges of one court a run compares: its undated decisions, its latest
 * year and one rotated year (each year's total and months), the latest month
 * of the first and one rotated month of the second (their days). Over the
 * hours every year and month a court holds is reached in turn.
 */
const mismatchedRanges = async (
  tx: CensusTransaction,
  scope: CourtScope,
  rotation: string,
): Promise<number> => {
  const years = await yearsOf(tx, scope);
  const picks = [
    { year: years.at(-1), month: (months: Period[]) => months.at(-1) },
    {
      year: rotated(years, `${scope.court}|${rotation}|year`),
      month: (months: Period[]) =>
        rotated(months, `${scope.court}|${rotation}|month`),
    },
  ].flatMap(({ year, month }) => (year === undefined ? [] : [{ year, month }]));
  const months = await monthsOf(
    tx,
    scope,
    picks.map(({ year }) => year),
  );
  const ranges: CensusRange[] = [{ granularities: ["undated"], dates: null }];
  for (const pick of picks) {
    ranges.push({ granularities: ["year", "month"], dates: pick.year });
    const yearMonths = months.get(pick.year.from);
    const month = yearMonths === undefined ? undefined : pick.month(yearMonths);
    if (month !== undefined) {
      ranges.push({ granularities: ["day"], dates: month });
    }
  }
  return await mismatchedRangeCount(tx, scope, ranges);
};

type CountryComparison = {
  checked: number;
  findings: DataInvariantFinding<CalendarReason>[];
};

/** The sampled courts of one country, once the calendar holds all of it. */
const compareCountry = async ({
  db,
  country,
  rotation,
  signal,
}: {
  db: CalendarCensusDb;
  country: string;
  rotation: string;
  signal: AbortSignal;
}): Promise<CountryComparison> =>
  await withAggregateTransaction(db, async (tx) => {
    await tx.execute(CALENDAR_CENSUS_SNAPSHOT);
    const [seeded] = rowsOf(
      v.object({ seeded: v.nullable(v.boolean()) }),
      await tx.execute(
        sql`SELECT public.case_law_calendar_seeded(${country}) AS seeded`,
      ),
    );
    if (seeded?.seeded !== true) {
      return { checked: 0, findings: [] };
    }
    const courts = rowsOf(
      v.object({ court: v.string() }),
      await tx.execute(sql`
        SELECT court FROM (
          SELECT DISTINCT population.value AS court
          FROM case_law_population_counts population
          WHERE population.kind = 'court' AND population.country = ${country}
        ) courts
        ORDER BY md5(courts.court || ${rotation})
        LIMIT ${COURTS_PER_COUNTRY}
      `),
    ).map(({ court }) => court);
    const findings: DataInvariantFinding<CalendarReason>[] = [];
    for (const court of courts) {
      signal.throwIfAborted();
      // db-await-in-loop: the sampled courts are compared one at a time.
      const mismatches = await mismatchedRanges(
        tx,
        { country, court },
        rotation,
      );
      if (mismatches > 0) {
        findings.push({
          target: `${country}:${court}`,
          reason: "calendar-mismatch",
          observed: mismatches,
          expected: "every compared range equal to the published decisions",
        });
      }
    }
    return { checked: courts.length, findings };
  });

/**
 * The browse calendar's counts, with their pending queue, equal the
 * published decisions they count, per source, for sampled courts of every
 * country the calendar holds. A mismatch means a reader is shown a wrong
 * calendar now, or will be once a withheld source may be redistributed.
 */
export const caseLawCalendarCountsInvariant = ({
  db,
  countries = PUBLIC_CASE_LAW_PAGE_COUNTRIES,
}: CaseLawCalendarCountsOptions): DataInvariant<
  CalendarReason,
  typeof DATA_INVARIANT_ID.caseLawCalendarCounts
> => ({
  id: DATA_INVARIANT_ID.caseLawCalendarCounts,
  owner: "legal-search",
  severity: "critical",
  check: async ({ now, signal }) => {
    const rotation = now.toISOString().slice(0, 13);
    let checked = 0;
    const findings: DataInvariantFinding<CalendarReason>[] = [];
    // One country at a time, one court at a time: a probe, not load.
    for (const country of countries) {
      signal.throwIfAborted();
      // db-await-in-loop: one snapshot per country.
      const comparison = await compareCountry({
        db,
        country,
        rotation,
        signal,
      });
      checked += comparison.checked;
      pushEach(findings, comparison.findings);
    }
    return judgeDataInvariant(checked, findings);
  },
});
