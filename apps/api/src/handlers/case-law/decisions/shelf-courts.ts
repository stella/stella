import { panic, Result } from "better-result";
import { and, eq, gt, ne, type SQL, sql } from "drizzle-orm";
import * as v from "valibot";

import { caseLawPopulationCounts, caseLawSources } from "@/api/db/schema";
import type { CaseLawPublicReadDb } from "@/api/lib/case-law-public-read-db";
import {
  COURT_TIER_INSTANCE,
  type CourtWeightEntry,
  courtWeightEntryMatches,
  directoryCourtRankByName,
} from "@/api/lib/case-law/court-weights";
import { isCourtDirectoryJurisdiction } from "@/api/lib/case-law/decision-court-id-sql";
import {
  isCaseLawPopulationBuilding,
  populationCountsFreshness,
  populationCountsFreshnessSchema,
} from "@/api/lib/case-law/population-count-freshness";
import { caseLawPopulationRows } from "@/api/lib/case-law/population-counts";
import { loadPublicCourtWeightsForCountry } from "@/api/lib/case-law/public-case-law-config";
import { redistributableCaseLawSourceFor } from "@/api/lib/case-law/redistribution-sql";
import { executedRows } from "@/api/lib/db/executed-rows";
import type { LegalBrowseFacets } from "@/api/lib/legal-search/types";
import { LIMITS } from "@/api/lib/limits";
import { logger } from "@/api/lib/observability/logger";
import { typedPgArray } from "@/api/lib/search/sql";
import type { FacetBucket } from "@/api/lib/search/types";

/**
 * Which courts the entry shelf shows: the jurisdiction's apex courts by
 * declared rank, never its busiest courts by volume. Rank comes from the
 * seeded court weights, or a directory jurisdiction's court directory
 * (`constitutional` above `supreme` above `regional`);
 * the shelf keeps the top two labels, so a first-instance court with the
 * largest docket cannot own the page.
 */

export const SHELF_TIER_LABEL_VALUES = ["constitutional", "supreme"] as const;

type ShelfTierLabel = (typeof SHELF_TIER_LABEL_VALUES)[number];

const SHELF_TIER_LABELS: ReadonlySet<string> = new Set(SHELF_TIER_LABEL_VALUES);

const isShelfTierLabel = (label: string): label is ShelfTierLabel =>
  SHELF_TIER_LABELS.has(label);

/** How many stored spellings of one apex court the candidate bound allows for. */
const SHELF_SPELLINGS_PER_COURT = 3;

/**
 * A court of the jurisdiction with the docket size the browse facets report
 * for it. The count orders courts within a tier and nothing else: it never
 * decides which courts exist. The facets hold only the jurisdiction's largest
 * `LIMITS.caseLawFacetLimit` courts, so a court with no bucket counts as zero
 * and orders after its tier's bucketed courts, then by name.
 */
export type CourtCount = {
  court: string;
  count: number;
};

export type ShelfCourt = {
  court: string;
  tierLabel: ShelfTierLabel;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

type ReadCourtNamesOptions = {
  caseLawDb: CaseLawPublicReadDb;
  country: string;
};

/** The statement `readCourtNames` sends. Exported for the plan contract. */
export const courtNamesQuery = (country: string): SQL => sql`
  WITH RECURSIVE court_walk AS (
    SELECT min(first_decision.court) AS court
    FROM case_law_published_decisions first_decision
    WHERE first_decision.country = ${country}
    UNION ALL
    SELECT (
      SELECT min(next_decision.court)
      FROM case_law_published_decisions next_decision
      WHERE next_decision.country = ${country}
        AND next_decision.court > court_walk.court
    )
    FROM court_walk
    WHERE court_walk.court IS NOT NULL
  )
  SELECT court_walk.court
  FROM court_walk
  WHERE court_walk.court IS NOT NULL
`;

/**
 * Every court spelling the jurisdiction holds, by loose index scan: one
 * `min(court)` per distinct court, each a descent of the
 * `(country, court, date)` index. 611 buffers and 3.5 ms on the production
 * reader, for a jurisdiction with 116 courts.
 *
 * `GROUP BY court` is what this replaces, and its planner cost said nothing:
 * priced as a cheap parallel index-only scan, it reads every index entry of
 * the country and, where the pages are not all-visible, falls back to the
 * heap — 216k heap fetches, 966,716 shared buffers, 284 ms warm and ~11 s
 * cold, on every five-minute cache miss. The lateral that follows touches
 * 261 buffers, so the count was the whole cold cost, and cold it exceeded the
 * page's 10 s critical-query timeout.
 *
 * Join-free by design: source policy is applied by the shelf statement that
 * follows, which drops a court whose public rows are none; the cap on shown
 * courts is taken after that, so a withheld court cannot hold a slot. The
 * agent court-filter reader uses the same list as its vocabulary: it maps a
 * spelling onto a stored court, and the search it feeds applies the policy.
 */
export const readCourtNames = async ({
  caseLawDb,
  country,
}: ReadCourtNamesOptions): Promise<string[]> => {
  const result: unknown = await caseLawDb(
    async (tx) => await tx.execute(courtNamesQuery(country)),
  );
  return executedRows(result)
    .filter(isRecord)
    .flatMap((row) => {
      const court = row["court"];
      return typeof court === "string" && court.length > 0 ? [court] : [];
    });
};

type AdmittedCourtPageOptions = {
  country: string;
  /** The sources a public surface may not count or serve. */
  excludedSourceIds: readonly string[];
  /** The last court of the previous page; the page starts after it. */
  after: string | null;
  /** Courts to read; one more is read to tell whether a page follows. */
  limit: number;
};

/**
 * One page of the courts holding at least one decision a public surface may
 * serve, by stored name, plus one court that says another page follows.
 *
 * One keyset walk of the folded population counts per admitted source, each
 * stopping at the page's size, then merged and cut to it: a page reads at most
 * its size from each source, however many courts the country holds. Folded
 * counts hold only positive totals, and `readCourtNames` is join-free, so a
 * surface that lists courts to a reader reads these: a court whose every source
 * the redistribution policy withholds is never named. The policy applies when
 * the page is read; the counts follow the corpus at the next fold, so a court's
 * first decision lists it, and its last one's removal unlists it, from then.
 */
export const admittedCourtPageStatement = ({
  country,
  excludedSourceIds,
  after,
  limit,
}: AdmittedCourtPageOptions): SQL => sql`
  SELECT page.court
  FROM (
    SELECT DISTINCT walk.value AS court
    FROM ${caseLawSources} AS source
    CROSS JOIN LATERAL (
      SELECT counted.value
      FROM ${caseLawPopulationCounts} AS counted
      WHERE counted.kind = 'court'
        AND counted.country = ${country}
        AND counted.source_id = source.id
        ${after === null ? sql`` : sql`AND counted.value > ${after}`}
      ORDER BY counted.value
      LIMIT ${limit + 1}
    ) AS walk
    WHERE ${redistributableCaseLawSourceFor(sql`source.descriptor`)}
      AND source.id <> ALL(${typedPgArray(excludedSourceIds, "uuid")})
  ) AS page
  ORDER BY page.court
  LIMIT ${limit + 1}
`;

/** The page's courts and whether more follow. */
export const readAdmittedCourtPage = async ({
  caseLawDb,
  ...options
}: AdmittedCourtPageOptions & { caseLawDb: CaseLawPublicReadDb }): Promise<{
  courts: string[];
  more: boolean;
}> => {
  const result: unknown = await caseLawDb(
    async (tx) => await tx.execute(admittedCourtPageStatement(options)),
  );
  const courts = executedRows(result)
    .filter(isRecord)
    .flatMap((row) => {
      const court = row["court"];
      return typeof court === "string" ? [court] : [];
    });
  return {
    courts: courts.slice(0, options.limit),
    more: courts.length > options.limit,
  };
};

/**
 * The courts a court filter may name, or why the counts cannot say: while the
 * population seed is pending (`building`) or the pending backlog is beyond the
 * live window (`stale`), a court the counts miss may exist, so no answer is
 * given from them, as `readCaseLawFilterScope` refuses no court then.
 */
export type CountedCourtVocabulary =
  | { status: "current"; courts: string[] }
  | { status: "stale" }
  | { status: "building" };

const countedCourtVocabularyRow = v.object({
  freshness: populationCountsFreshnessSchema,
  courts: v.array(v.string()),
});

/**
 * Every court of the country a public surface may name, in court order, from
 * the live population counts (the folded counts and the pending changes
 * inside the window) under the source policy, with their freshness read in
 * the same statement. Bounded by the country's courts and the pending window,
 * never by its decisions or another country's, whatever the planner's
 * statistics say about the decisions table. An empty court name is no court,
 * as the decisions walk reads it.
 */
export const readCountedCourtVocabulary = async ({
  caseLawDb,
  country,
  excludedSourceIds,
}: {
  caseLawDb: CaseLawPublicReadDb;
  country: string;
  excludedSourceIds: readonly string[];
}): Promise<CountedCourtVocabulary> => {
  const reading = caseLawDb(async (tx) => {
    const rows = caseLawPopulationRows(tx, excludedSourceIds);
    const held = tx
      .select({ court: sql<string>`${rows.value}`.as("court") })
      .from(rows)
      .where(
        and(
          eq(rows.kind, "court"),
          eq(rows.country, country),
          gt(rows.total, 0),
          ne(rows.value, ""),
        ),
      )
      // One row per court, however many sources hold it.
      .groupBy(rows.value);
    return executedRows(
      await tx.execute(sql`
        SELECT
          ${populationCountsFreshness} AS freshness,
          coalesce(
            (SELECT jsonb_agg(held.court ORDER BY held.court) FROM (${held}) AS held),
            '[]'::jsonb
          ) AS courts
      `),
    ).at(0);
  });
  const settled = await Result.tryPromise({
    try: async () => await reading,
    catch: (cause) => cause,
  });
  if (Result.isError(settled)) {
    if (isCaseLawPopulationBuilding(settled.error)) {
      return { status: "building" };
    }
    // Rejects with the original failure.
    await reading;
    return panic("A failed court vocabulary read settled");
  }
  const row = v.parse(countedCourtVocabularyRow, settled.value);
  return row.freshness.status === "current"
    ? { status: "current", courts: row.courts }
    : { status: "stale" };
};

type CourtDocketSizesOptions = {
  /** Every court the table holds; presence on the shelf is decided here alone. */
  courts: readonly string[];
  /** The browse facets' `court` buckets: the largest courts, exact counts. */
  buckets: readonly FacetBucket[];
};

/** Each court with its facet count, zero for a court the buckets do not name. */
export const courtDocketSizes = ({
  courts,
  buckets,
}: CourtDocketSizesOptions): CourtCount[] => {
  const countByCourt = new Map(
    buckets.map(({ value, count }) => [value, count]),
  );
  return courts.map((court) => ({
    court,
    count: countByCourt.get(court) ?? 0,
  }));
};

type SelectShelfCourtsOptions = {
  counts: readonly CourtCount[];
  country: string;
  /** Sorted by tier descending, the order the court-weight cache guarantees. */
  entries: readonly CourtWeightEntry[];
  limit: number;
};

/**
 * A directory jurisdiction's court ranks by the directory entry its canonical
 * name names; any other court by the first seeded entry for any instance it
 * matches, since a shelf court is a name and no decision. A name the
 * directory does not carry is reported and, unranked, left off the shelf.
 */
const rankOf = (
  court: string,
  country: string,
  entries: readonly CourtWeightEntry[],
): { tier: number; tierLabel: string } | undefined =>
  isCourtDirectoryJurisdiction(country)
    ? (directoryCourtRankByName(country, court) ?? undefined)
    : entries.find((entry) =>
        courtWeightEntryMatches(entry, court, COURT_TIER_INSTANCE),
      );

/** A deterministic tie-break on the stored name; display order is not linguistic here. */
const byCodePoint = (a: string, b: string): number => {
  if (a === b) {
    return 0;
  }
  return a < b ? -1 : 1;
};

/**
 * Apex courts first by tier, then by docket size within a tier, then by name,
 * capped at `limit`. A court no entry matches, or one whose label is below the
 * shelf, is left out. An uncounted court is ordered last within its tier, never
 * dropped: the count ranks courts, it does not admit them.
 */
export const selectShelfCourts = ({
  counts,
  country,
  entries,
  limit,
}: SelectShelfCourtsOptions): ShelfCourt[] =>
  counts
    .flatMap(({ court, count }) => {
      const rank = rankOf(court, country, entries);
      if (rank === undefined || !isShelfTierLabel(rank.tierLabel)) {
        return [];
      }
      return [{ court, count, tier: rank.tier, tierLabel: rank.tierLabel }];
    })
    .toSorted(
      (a, b) =>
        b.tier - a.tier || b.count - a.count || byCodePoint(a.court, b.court),
    )
    .slice(0, limit)
    .map(({ court, tierLabel }) => ({ court, tierLabel }));

/**
 * The rank entries the shelf ranks a jurisdiction's courts by: the seeded
 * weights, which the seed migration guarantees for every jurisdiction the
 * seed declares. A jurisdiction outside the seed has no rank and therefore
 * no shelf; that is logged, because it means the seed is behind the corpus.
 */
export const loadShelfCourtEntries = async (
  country: string,
): Promise<readonly CourtWeightEntry[]> => {
  const entries = await loadPublicCourtWeightsForCountry(country);
  if (entries.length === 0) {
    logger.warn("case_law.latest_decisions.court_weights_unseeded", {
      country,
    });
  }
  return entries;
};

type ReadShelfCourtsOptions = {
  caseLawDb: CaseLawPublicReadDb;
  country: string;
  entries: readonly CourtWeightEntry[];
  /**
   * The jurisdiction's browse facets, whose `court` buckets order the shelf
   * within a tier. It degrades to empty facets, and the shelf then lists the
   * same courts in name order.
   */
  readFacets: (country: string) => Promise<LegalBrowseFacets>;
};

/** The shelf's courts for a jurisdiction, ranked by the given entries. */
export const readShelfCourts = async ({
  caseLawDb,
  country,
  entries,
  readFacets,
}: ReadShelfCourtsOptions): Promise<ShelfCourt[]> => {
  const [courts, facets] = await Promise.all([
    readCourtNames({ caseLawDb, country }),
    readFacets(country),
  ]);
  const counts = courtDocketSizes({ courts, buckets: facets.court });
  // Candidates, not the shown set: a publisher spells an apex court several
  // ways, and the shelf statement drops the spellings with no public rows
  // before the caller caps what it shows.
  const shelf = selectShelfCourts({
    counts,
    country,
    entries,
    limit: LIMITS.caseLawLatestCourts * SHELF_SPELLINGS_PER_COURT,
  });
  if (shelf.length === 0 && counts.length > 0) {
    // Rows exist but none rank as an apex court: a seed or a court-name
    // spelling has drifted from the corpus. The page shows no shelf rather
    // than a wrong one, and this is the only trace of why.
    logger.warn("case_law.latest_decisions.no_apex_court", {
      country,
      courts: counts.length,
    });
  }
  return shelf;
};
