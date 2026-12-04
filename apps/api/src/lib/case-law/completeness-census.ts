import { panic } from "better-result";
import {
  and,
  count,
  eq,
  exists,
  gte,
  inArray,
  lt,
  lte,
  notExists,
  sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import {
  ADAPTER_KEYS,
  CASE_LAW_SOURCE_ROWS_BOUND,
} from "@stll/case-law-ingestion-core/ingestion-constants";
import type { SourceSliceWalk } from "@stll/case-law-ingestion-core/ingestion-types";

import {
  caseLawCompletenessCensus as censusTable,
  caseLawCoverageSlices,
} from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";
import type { CaseLawPublicReadTransaction } from "@/api/lib/case-law-public-read-db";
import { censusCapabilityFor } from "@/api/lib/case-law/completeness-census-capabilities";
import {
  CENSUS_WORST_SLICES_LIMIT,
  CENSUS_YEAR_SUMMARIES_LIMIT,
  censusVerdictFromSummary,
} from "@/api/lib/case-law/completeness-census-contract";
import type {
  CensusSlice,
  SourceCensus,
} from "@/api/lib/case-law/completeness-census-contract";
import {
  CENSUS_AGGREGATE_UNIT,
  CENSUS_MEASURED_OUTCOMES,
} from "@/api/lib/case-law/completeness-census-values";
import {
  movePublicationMonth,
  PUBLICATION_OPEN_MARKERS,
  PUBLICATION_RANGE_FAILURE,
  PUBLICATION_RANGE_PREFIX,
  publicationMonthWalk,
  publicationRangeLabel,
} from "@/api/lib/case-law/publication-ranges";
import { readBounded } from "@/api/lib/db/read-bounded";

const CENSUS_SCOPE_SLICE_LIMIT = 100_000;

type CensusScope = { first: string; last: string; expectedSlices: number };
// Reconstructed from the adapter walk: this cache only avoids repeating a historical coordinate walk per unit.
const scopeCache = new WeakMap<SourceSliceWalk, CensusScope>();

/** Enumerate coordinates in memory only; use the adapter's original, unfloored walk. */
export const censusScope = (walk: SourceSliceWalk, now: Date) => {
  const last = walk.sliceOf(now);
  const cached = scopeCache.get(walk);
  if (cached?.first === walk.firstSlice && cached.last === last) {
    return cached;
  }
  let current: string | null = last;
  let expectedSlices = 0;
  while (current !== null && current >= walk.firstSlice) {
    expectedSlices += 1;
    if (expectedSlices > CENSUS_SCOPE_SLICE_LIMIT) {
      panic("Census scope exceeds its slice bound");
    }
    if (current === walk.firstSlice) {
      const scope = { first: walk.firstSlice, last, expectedSlices };
      scopeCache.set(walk, scope);
      return scope;
    }
    const previous = walk.previousSlice(current);
    if (previous !== null && previous >= current) {
      panic("Census slice walk must decrease");
    }
    current = previous;
  }
  return panic("Census slice walk does not reach its first slice");
};

type CensusSource = { id: SafeId<"caseLawSource">; adapterKey: string };
export type CurrentCensusSourceScope = {
  id: SafeId<"caseLawSource">;
  scope: CensusScope | null;
};

type CurrentCensusSourceScopesOptions = {
  sources: readonly CensusSource[];
  now: Date;
  loadAdapter: (
    key: string,
  ) => Promise<{ reconciliation: SourceSliceWalk } | undefined>;
};

/** Resolve the current publisher universe before opening the read transaction; no publisher calls. */
export const currentCensusSourceScopes = async ({
  sources,
  now,
  loadAdapter,
}: CurrentCensusSourceScopesOptions): Promise<CurrentCensusSourceScope[]> =>
  await Promise.all(
    sources.map(async ({ id, adapterKey }) => {
      const adapter = await loadAdapter(adapterKey);
      return {
        id,
        scope:
          adapter === undefined
            ? null
            : censusScope(
                adapterKey === ADAPTER_KEYS.CZ_US
                  ? publicationMonthWalk(now)
                  : adapter.reconciliation,
                now,
              ),
      };
    }),
  );

export const unmeasuredSourceCensus = (adapterKey: string): SourceCensus => {
  const capability =
    censusCapabilityFor(adapterKey) ?? panic("Unregistered census adapter");
  return {
    aggregateUnit: CENSUS_AGGREGATE_UNIT,
    verdict: "unmeasured",
    scopeStatus: "partial-publisher",
    outcome: capability.type,
    evidenceRef: capability.evidenceRef,
    measuredSlices: 0,
    expectedSlices: null,
    shortSlices: 0,
    publisher: null,
    stored: 0,
    withText: 0,
    observedAt: null,
    years: [],
    worstSlices: [],
  };
};

type CensusOutcomeSummary = {
  noneExposed: number;
  unproven: number;
  stated: number;
  measured: number;
};
const censusOutcomeFromSummary = ({
  noneExposed,
  unproven,
  stated,
  measured,
}: CensusOutcomeSummary): SourceCensus["outcome"] => {
  if (unproven > 0) {
    return "identity-unproven";
  }
  if (noneExposed > 0) {
    return "none-exposed";
  }
  return stated === measured ? "publisher-count" : "listing-enumerated";
};

/** Count a split month once, after all of its disjoint leaves have proof. */
const publicationMonthObservations = (
  tx: CaseLawPublicReadTransaction,
  id: SafeId<"caseLawSource">,
  scope: CensusScope,
) => {
  const splits = alias(caseLawCoverageSlices, "census_publication_splits");
  const rechecks = alias(caseLawCoverageSlices, "census_publication_rechecks");
  const marker = `:${PUBLICATION_RANGE_FAILURE.split}`;
  const markerKeys = Object.values(PUBLICATION_OPEN_MARKERS).map(
    ({ suffix }) => sql`${censusTable.slice} || ${`:${suffix}`}`,
  );
  const root = sql<string>`left(${censusTable.slice}, ${scope.first.length})`;
  const incompleteRecheck = exists(
    tx
      .select({ slice: rechecks.slice })
      .from(rechecks)
      .where(
        and(
          eq(rechecks.sourceId, censusTable.sourceId),
          inArray(sql`${rechecks.slice}`, markerKeys),
          gte(rechecks.checkedAt, sql`${censusTable.observedAt}::timestamptz`),
        ),
      ),
  );
  const leaves = tx
    .select({
      sourceId: censusTable.sourceId,
      month: root.as("publication_month"),
      year: censusTable.year,
      outcome: censusTable.outcome,
      scopeExtent: censusTable.scopeExtent,
      publisherCount: censusTable.publisherCount,
      storedCount: censusTable.storedCount,
      textCount: censusTable.textCount,
      observedAt: censusTable.observedAt,
      evidenceRef: censusTable.evidenceRef,
      incompleteRecheck: sql<boolean>`${incompleteRecheck}`.as(
        "incomplete_recheck",
      ),
    })
    .from(censusTable)
    .where(
      and(
        eq(censusTable.sourceId, id),
        gte(censusTable.slice, scope.first),
        lt(censusTable.slice, movePublicationMonth(scope.last, 1)),
        notExists(
          tx
            .select({ slice: splits.slice })
            .from(splits)
            .where(
              and(
                eq(splits.sourceId, id),
                eq(splits.slice, sql`${censusTable.slice} || ${marker}`),
              ),
            ),
        ),
      ),
    )
    .as("publication_census_leaves");
  const hasSplit = (suffix: string) => sql`exists (
    select 1 from ${caseLawCoverageSlices}
    where ${caseLawCoverageSlices.sourceId} = ${id}
      and ${caseLawCoverageSlices.slice} = ${leaves.month} || ${suffix + marker}
  )`;
  const days = sql`extract(day from (to_date(right(${leaves.month}, 7) || '-01', 'YYYY-MM-DD') + interval '1 month - 1 day'))`;
  const expected = sql`case when ${hasSplit("")} then
    2 + case when ${hasSplit("-first")} then 14 else 0 end
      + case when ${hasSplit("-last")} then ${days} - 16 else 0 end
    else 1 end`;
  type CensusRow = typeof censusTable.$inferSelect;
  return tx
    .select({
      sourceId: leaves.sourceId,
      slice: leaves.month,
      year: sql<number | null>`min(${leaves.year})`.as("year"),
      outcome: sql<CensusRow["outcome"]>`case
      when bool_or(${leaves.outcome} = 'identity-unproven') then 'identity-unproven'
      when bool_and(${leaves.outcome} = 'publisher-count') then 'publisher-count'
      else 'listing-enumerated' end`.as("outcome"),
      scopeExtent: sql<CensusRow["scopeExtent"]>`case
      when bool_or(${leaves.scopeExtent} = 'partial-publisher') then 'partial-publisher'
      else 'full-publisher' end`.as("scope_status"),
      publisherCount: sql<number | null>`sum(${leaves.publisherCount})::int`.as(
        "publisher_count",
      ),
      storedCount: sql<number>`sum(${leaves.storedCount})::int`.as(
        "stored_count",
      ),
      textCount: sql<number>`sum(${leaves.textCount})::int`.as("text_count"),
      observedAt: sql<Date>`min(${leaves.observedAt})`.as("observed_at"),
      evidenceRef: sql<string>`min(${leaves.evidenceRef})`.as("evidence_ref"),
      incompleteRecheck: sql<boolean>`bool_or(${leaves.incompleteRecheck})`.as(
        "incomplete_recheck",
      ),
    })
    .from(leaves)
    .groupBy(leaves.sourceId, leaves.month)
    .having(sql`count(*) = ${expected}`);
};

/** Three indexed aggregates, bounded by the registry and response summary limits. */
export const readCompletenessCensusQuery = async (
  tx: CaseLawPublicReadTransaction,
  sources: readonly CurrentCensusSourceScope[],
): Promise<ReadonlyMap<string, SourceCensus>> => {
  if (sources.length === 0) {
    return new Map();
  }
  const scopes = new Map(sources.map(({ id, scope }) => [String(id), scope]));
  const [first, ...remainingSources] = sources.map(({ id, scope }) =>
    scope?.first.startsWith(PUBLICATION_RANGE_PREFIX) === true
      ? publicationMonthObservations(tx, id, scope)
      : tx
          .select({
            sourceId: censusTable.sourceId,
            slice: censusTable.slice,
            year: censusTable.year,
            outcome: censusTable.outcome,
            scopeExtent: censusTable.scopeExtent,
            publisherCount: censusTable.publisherCount,
            storedCount: censusTable.storedCount,
            textCount: censusTable.textCount,
            observedAt: censusTable.observedAt,
            evidenceRef: censusTable.evidenceRef,
            incompleteRecheck: sql<boolean>`false`.as("incomplete_recheck"),
          })
          .from(censusTable)
          .where(
            scope === null
              ? eq(censusTable.sourceId, id)
              : and(
                  eq(censusTable.sourceId, id),
                  gte(censusTable.slice, scope.first),
                  lte(censusTable.slice, scope.last),
                ),
          ),
  );
  if (first === undefined) {
    return panic("A census read requires at least one source");
  }
  // Keep each source range independently indexable, including on a fresh census.
  const scoped = first.$dynamic();
  for (const branch of remainingSources) {
    scoped.unionAll(branch);
  }
  const census = scoped.as("scoped_census");
  const measuredOutcome = inArray(
    sql`${census.outcome}`,
    CENSUS_MEASURED_OUTCOMES,
  );
  const short = sql`${measuredOutcome} AND ${census.publisherCount} IS NOT NULL AND (${census.storedCount} < ${census.publisherCount} OR ${census.textCount}::bigint * 1000 < ${census.storedCount}::bigint * 999)`;

  const totalsRead = await readBounded(
    tx
      .select({
        sourceId: census.sourceId,
        measured: count(),
        unknown: sql<number>`count(*) FILTER (WHERE NOT (${measuredOutcome}) OR ${census.scopeExtent} = 'partial-publisher' OR ${census.incompleteRecheck})::int`,
        unproven: sql<number>`count(*) FILTER (WHERE ${census.outcome} = 'identity-unproven')::int`,
        noneExposed: sql<number>`count(*) FILTER (WHERE ${census.outcome} = 'none-exposed')::int`,
        partial: sql<number>`count(*) FILTER (WHERE ${census.scopeExtent} = 'partial-publisher')::int`,
        stated: sql<number>`count(*) FILTER (WHERE ${census.outcome} = 'publisher-count')::int`,
        short: sql<number>`count(*) FILTER (WHERE ${short})::int`,
        publisher: sql<
          number | null
        >`sum(${census.publisherCount})::bigint`.mapWith(Number),
        stored: sql<number>`sum(${census.storedCount})::bigint`.mapWith(Number),
        withText: sql<number>`sum(${census.textCount})::bigint`.mapWith(Number),
        observedAt: sql<string>`min(${census.observedAt})::text`,
        evidenceRef: sql<string>`min(${census.evidenceRef})`,
      })
      .from(census)
      .groupBy(census.sourceId),
    CASE_LAW_SOURCE_ROWS_BOUND,
  );
  if (totalsRead.type === "overflow") {
    return panic("Census source aggregates exceed the registered source bound");
  }
  const totals = totalsRead.rows;
  const yearsRead = await readBounded(
    tx
      .select({
        sourceId: census.sourceId,
        year: census.year,
        slices: count(),
        publisher:
          sql<number>`coalesce(sum(${census.publisherCount}), 0)::bigint`.mapWith(
            Number,
          ),
        stored: sql<number>`sum(${census.storedCount})::bigint`.mapWith(Number),
        withText: sql<number>`sum(${census.textCount})::bigint`.mapWith(Number),
      })
      .from(census)
      .groupBy(census.sourceId, census.year)
      .orderBy(census.sourceId, census.year),
    CASE_LAW_SOURCE_ROWS_BOUND * CENSUS_YEAR_SUMMARIES_LIMIT,
  );
  if (yearsRead.type === "overflow") {
    return panic("Census year aggregates exceed the response summary bound");
  }
  const years = yearsRead.rows;
  const ranked = tx
    .select({
      sourceId: census.sourceId,
      slice: census.slice,
      year: census.year,
      outcome: census.outcome,
      publisher: census.publisherCount,
      stored: census.storedCount,
      withText: census.textCount,
      observedAt: sql<string>`(${census.observedAt})::text`.as("observed_at"),
      evidenceRef: census.evidenceRef,
      rank: sql<number>`row_number() over (partition by ${census.sourceId} order by (${census.publisherCount} - ${census.storedCount}) desc nulls first, (${census.storedCount} - ${census.textCount}) desc, ${census.slice})`.as(
        "rank",
      ),
    })
    .from(census)
    .where(sql`(${short} OR NOT (${measuredOutcome}))`)
    .as("ranked_census");
  const worstRead = await readBounded(
    tx
      .select()
      .from(ranked)
      .where(sql`${ranked.rank} <= ${CENSUS_WORST_SLICES_LIMIT}`),
    CASE_LAW_SOURCE_ROWS_BOUND * CENSUS_WORST_SLICES_LIMIT,
  );
  if (worstRead.type === "overflow") {
    return panic("Census worst slices exceed the response summary bound");
  }
  const worst = worstRead.rows;
  return new Map(
    totals.map((row) => {
      const scope = scopes.get(String(row.sourceId));
      if (scope === undefined) {
        return panic("Census aggregate has no current source scope");
      }
      const expectedSlices = scope?.expectedSlices ?? null;
      const basis =
        scope?.first.startsWith(PUBLICATION_RANGE_PREFIX) === true
          ? "publication"
          : "decision";
      return [
        String(row.sourceId),
        {
          aggregateUnit: CENSUS_AGGREGATE_UNIT,
          verdict: censusVerdictFromSummary({
            measuredSlices: row.measured,
            expectedSlices,
            unmeasuredSlices: row.unknown,
            shortSlices: row.short,
          }),
          scopeStatus: row.partial > 0 ? "partial-publisher" : "full-publisher",
          outcome: censusOutcomeFromSummary(row),
          evidenceRef: row.evidenceRef,
          measuredSlices: row.measured,
          expectedSlices,
          shortSlices: row.short,
          publisher: row.noneExposed > 0 ? null : row.publisher,
          stored: row.stored,
          withText: row.withText,
          observedAt: new Date(row.observedAt).toISOString(),
          years: years
            .filter(
              ({ sourceId, year }) =>
                sourceId === row.sourceId && year !== null,
            )
            .flatMap<SourceCensus["years"][number]>(
              ({ year, sourceId: _, ...rest }) =>
                year === null ? [] : [{ year, basis, ...rest }],
            )
            .slice(0, CENSUS_YEAR_SUMMARIES_LIMIT),
          worstSlices: worst
            .filter(({ sourceId }) => sourceId === row.sourceId)
            .map<CensusSlice>(
              ({ sourceId: _, rank: __, observedAt, slice, ...rest }) => ({
                ...rest,
                slice: publicationRangeLabel(slice),
                basis,
                observedAt: new Date(observedAt).toISOString(),
              }),
            ),
        } satisfies SourceCensus,
      ] as const;
    }),
  );
};
