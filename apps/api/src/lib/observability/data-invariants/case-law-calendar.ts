import { sql } from "drizzle-orm";
import { isDeepStrictEqual } from "node:util";
import * as v from "valibot";

import {
  isCalendarReady,
  readCalendarLevel,
} from "@/api/handlers/case-law/decisions/browse-hubs";
import type {
  CaseLawPublicReadDb,
  CaseLawPublicReadTransaction,
} from "@/api/lib/case-law-public-read-db";
import { executedRows } from "@/api/lib/db/executed-rows";
import {
  DATA_INVARIANT_ID,
  type DataInvariant,
  type DataInvariantFinding,
  judgeDataInvariant,
} from "@/api/lib/observability/data-invariants/invariant";

/** Courts compared per ready country and run: a probe, not a recount. */
const COURTS_PER_COUNTRY = 3;

type CalendarReason = "calendar-mismatch";

type CaseLawCalendarCountsOptions = {
  caseLawDb: CaseLawPublicReadDb;
  countries: readonly string[];
};

/**
 * A few of the country's courts, a different few each hour: every court is
 * compared in turn without any run reading more than these.
 */
const sampledCourts = async (
  tx: CaseLawPublicReadTransaction,
  country: string,
  rotation: string,
): Promise<string[]> =>
  v
    .parse(
      v.array(v.object({ court: v.string() })),
      executedRows(
        await tx.execute(sql`
        SELECT court FROM (
          SELECT DISTINCT population.value AS court
          FROM case_law_population_counts population
          WHERE population.kind = 'court' AND population.country = ${country}
        ) courts
        ORDER BY md5(courts.court || ${rotation})
        LIMIT ${COURTS_PER_COUNTRY}
      `),
      ),
    )
    .map(({ court }) => court);

/**
 * The levels of one court where the counts and the walk disagree: its years,
 * the months of its latest year and the days of that year's latest month.
 */
const mismatchedLevels = async (
  tx: CaseLawPublicReadTransaction,
  country: string,
  court: string,
): Promise<number> => {
  let mismatches = 0;
  const compare = async (level: {
    court: string;
    year?: number;
    month?: number;
  }) => {
    // Counts with the pending queue: a request may lag by one fold, the
    // counts and their queue together may not.
    const counts = await readCalendarLevel(
      tx,
      country,
      level,
      "counts-pending",
    );
    const walk = await readCalendarLevel(tx, country, level, "walk");
    if (!isDeepStrictEqual(counts, walk)) {
      mismatches += 1;
    }
    return walk;
  };
  const years = await compare({ court });
  const year = years.periods.at(-1)?.value;
  if (year === undefined) {
    return mismatches;
  }
  const months = await compare({ court, year });
  const month = months.periods.at(-1)?.value;
  if (month !== undefined) {
    await compare({ court, year, month });
  }
  return mismatches;
};

type CountryComparison = {
  checked: number;
  findings: DataInvariantFinding<CalendarReason>[];
};

/** The sampled courts of one country, when the counts answer for it. */
const compareCountry = async ({
  caseLawDb,
  country,
  rotation,
  signal,
}: {
  caseLawDb: CaseLawPublicReadDb;
  country: string;
  rotation: string;
  signal: AbortSignal;
}): Promise<CountryComparison> =>
  await caseLawDb(async (tx) => {
    if (!(await isCalendarReady(tx, country))) {
      return { checked: 0, findings: [] };
    }
    const courts = await sampledCourts(tx, country, rotation);
    const findings: DataInvariantFinding<CalendarReason>[] = [];
    for (const court of courts) {
      signal.throwIfAborted();
      // db-await-in-loop: the sampled courts are compared one at a time.
      const mismatches = await mismatchedLevels(tx, country, court);
      if (mismatches > 0) {
        findings.push({
          target: `${country}:${court}`,
          reason: "calendar-mismatch",
          observed: mismatches,
          expected: "every compared level equal to the walk",
        });
      }
    }
    return { checked: courts.length, findings };
  });

/**
 * The browse calendar's maintained counts equal the walk over the published
 * decisions they replace, for sampled courts of every country the counts
 * answer for. A mismatch means a reader is shown a wrong calendar now.
 *
 * Both sides are read as the public-law reader, in one transaction, so the
 * same source policy and the same snapshot apply to each.
 */
export const caseLawCalendarCountsInvariant = ({
  caseLawDb,
  countries,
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
      // db-await-in-loop: one bounded reader transaction per country.
      const comparison = await compareCountry({
        caseLawDb,
        country,
        rotation,
        signal,
      });
      checked += comparison.checked;
      findings.push(...comparison.findings);
    }
    return judgeDataInvariant(checked, findings);
  },
});
