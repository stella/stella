import { panic, Result } from "better-result";
import { and, eq, inArray, or, sql } from "drizzle-orm";
import { unionAll } from "drizzle-orm/pg-core";

import {
  type CaseLawScopedFilterField,
  type CaseLawScopedFilters,
  normalizeCaseLawCountryFilters,
} from "@stll/api-contract/case-law-filter-scope";
import { PUBLIC_CASE_LAW_COUNTRIES } from "@stll/api-contract/case-law-launch-readiness";

import { caseLawSources, publishedCaseLawDecisions } from "@/api/db/schema";
import type {
  CaseLawPublicReadDb,
  CaseLawPublicReadTransaction,
} from "@/api/lib/case-law-public-read-db";
import { isCaseLawPopulationBuilding } from "@/api/lib/case-law/population-count-freshness";
import { caseLawPopulationRows } from "@/api/lib/case-law/population-counts";
import { redistributableCaseLawSource } from "@/api/lib/case-law/redistribution";
import { logger } from "@/api/lib/observability/logger";

type MembershipField = Exclude<CaseLawScopedFilterField, "type">;

type CaseLawFilterPopulationQueryOptions = {
  tx: CaseLawPublicReadTransaction;
  country: string;
  courts: readonly string[];
  sourceId: string | undefined;
};

/**
 * Court and source membership from the maintained population counts, never
 * from decision rows. A `court` bucket exists exactly while a published
 * decision of a redistributable source is filed under that court in that
 * country, and a `country` bucket per source exactly while that source holds
 * one there (`case_law_population_buckets` applies the published view's
 * predicate). The live view adds the pending deltas to the folded counts, so
 * a write is visible once it commits while the delta backlog is inside its
 * window, and at the next fold beyond it. Courts resolve across every public
 * country, so a foreign court names where it is held; the read is bounded by
 * the court vocabulary, not by the corpus.
 */
export const caseLawFilterPopulationQuery = ({
  tx,
  country,
  courts,
  sourceId,
}: CaseLawFilterPopulationQueryOptions) => {
  const population = caseLawPopulationRows(tx, []);
  return (
    tx
      .select({
        field:
          sql<MembershipField>`(CASE WHEN ${population.kind} = 'court' THEN 'court' ELSE 'sourceId' END)`.as(
            "facet_key",
          ),
        value:
          sql<string>`(CASE WHEN ${population.kind} = 'court' THEN ${population.value}::text ELSE ${population.sourceId}::text END)`.as(
            "value",
          ),
        country: sql<string>`${population.country}::text`.as("country"),
      })
      .from(population)
      .where(
        or(
          courts.length === 0
            ? undefined
            : and(
                eq(population.kind, "court"),
                inArray(population.value, [...courts]),
                inArray(population.country, [...PUBLIC_CASE_LAW_COUNTRIES]),
              ),
          sourceId === undefined
            ? undefined
            : and(
                eq(population.kind, "country"),
                eq(population.country, country),
                sql`${population.sourceId} = ${sourceId}::uuid`,
              ),
        ),
      )
      // One row per holding country, however many sources hold the court.
      .groupBy(sql`1, 2, 3`)
  );
};

type CaseLawLanguageMembershipQueryOptions = {
  tx: CaseLawPublicReadTransaction;
  language: string;
  country: string;
};

/**
 * The one membership no population bucket holds: a point probe of the
 * requested country's language index, never of another country.
 */
export const caseLawLanguageMembershipQuery = ({
  tx,
  language,
  country,
}: CaseLawLanguageMembershipQueryOptions) =>
  tx
    .select({
      field: sql<MembershipField>`'lang'::text`.as("facet_key"),
      value: sql<string>`${language}::text`.as("value"),
      country: sql<string>`${country}::text`.as("country"),
    })
    .from(publishedCaseLawDecisions)
    .innerJoin(
      caseLawSources,
      eq(caseLawSources.id, publishedCaseLawDecisions.sourceId),
    )
    .where(
      and(
        eq(publishedCaseLawDecisions.country, country),
        eq(publishedCaseLawDecisions.language, language),
        redistributableCaseLawSource,
      ),
    )
    .limit(1);

type CaseLawFilterScope = ReturnType<typeof normalizeCaseLawCountryFilters>;

type ScopeFromHoldersOptions = {
  country: string;
  filters: CaseLawScopedFilters;
  courts: readonly string[];
  /** The public countries holding `value` for `field`, in declared order. */
  holders: (field: MembershipField, value: string) => readonly string[];
};

const scopeFromHolders = ({
  country,
  filters,
  courts,
  holders,
}: ScopeFromHoldersOptions): CaseLawFilterScope => {
  const countriesOf = (field: MembershipField) => {
    const value = filters[field];
    return value === undefined || value === "" ? [] : holders(field, value);
  };
  const normalized = normalizeCaseLawCountryFilters({
    country,
    filters,
    countriesByField: {
      court: countriesOf("court"),
      lang: countriesOf("lang"),
      // There is no bounded type vocabulary yet. Its boundary schema validates
      // syntax; corpus membership awaits post-promote online index work.
      type: filters.type === undefined ? [] : [country],
      sourceId: countriesOf("sourceId"),
    },
  });
  for (const value of courts) {
    const countries = holders("court", value);
    if (!countries.includes(country)) {
      normalized.removed.push({
        field: "court",
        value,
        countries: [...countries],
      });
    }
  }
  return normalized;
};

const PUBLIC_COUNTRY_RANK: ReadonlyMap<string, number> = new Map(
  PUBLIC_CASE_LAW_COUNTRIES.map((country, rank) => [country, rank]),
);

/** Holders are public countries only: the read bounds courts to them, and callers scope to one. */
const publicCountryRank = (country: string) =>
  PUBLIC_COUNTRY_RANK.get(country) ??
  panic(`Filter scope named a country no public surface admits: ${country}`);

type ReadCaseLawFilterScopeOptions = {
  country: string;
  filters: CaseLawScopedFilters;
  caseLawDb: CaseLawPublicReadDb;
  courts?: readonly string[] | undefined;
};

/**
 * Each facet is checked independently: an empty intersection does not
 * invalidate it. At most one statement, whatever the number of courts, and
 * none over decision rows unless a language is filtered.
 */
export const readCaseLawFilterScope = async ({
  country,
  filters,
  caseLawDb,
  courts = [],
}: ReadCaseLawFilterScopeOptions): Promise<CaseLawFilterScope> => {
  const present = (value: string | undefined) =>
    value === undefined || value === "" ? undefined : value;
  const court = present(filters.court);
  const language = present(filters.lang);
  const sourceId = present(filters.sourceId);
  const requestedCourts = [
    ...new Set([...(court === undefined ? [] : [court]), ...courts]),
  ];
  if (
    requestedCourts.length === 0 &&
    language === undefined &&
    sourceId === undefined
  ) {
    return scopeFromHolders({
      country,
      filters,
      courts,
      holders: () => [],
    });
  }
  const read = await Result.tryPromise({
    try: async () =>
      await caseLawDb(async (tx) => {
        const population =
          requestedCourts.length === 0 && sourceId === undefined
            ? undefined
            : caseLawFilterPopulationQuery({
                tx,
                country,
                courts: requestedCourts,
                sourceId,
              });
        const languageProbe =
          language === undefined
            ? undefined
            : caseLawLanguageMembershipQuery({ tx, language, country });
        if (population !== undefined && languageProbe !== undefined) {
          return await unionAll(population, languageProbe);
        }
        return await (population ?? languageProbe ?? []);
      }),
    catch: (cause) => cause,
  });
  if (Result.isError(read)) {
    if (!isCaseLawPopulationBuilding(read.error)) {
      return await Promise.reject(read.error);
    }
    // While the population seed is pending no membership can be stated, so
    // every filter is kept as sent: a filter only narrows, and a value the
    // corpus does not hold then matches nothing instead of failing the read.
    logger.info("case_law.filter_scope.building");
    return scopeFromHolders({
      country,
      filters,
      courts,
      holders: () => [country],
    });
  }
  const held = new Map<string, Set<string>>();
  for (const row of read.value) {
    const key = JSON.stringify([row.field, row.value]);
    held.set(key, (held.get(key) ?? new Set<string>()).add(row.country));
  }
  return scopeFromHolders({
    country,
    filters,
    courts,
    holders: (field, value) =>
      [...(held.get(JSON.stringify([field, value])) ?? [])].toSorted(
        (left, right) => publicCountryRank(left) - publicCountryRank(right),
      ),
  });
};

/**
 * A scope reader for one call that runs several searches over the same
 * filters (an agent search's phrasings): each distinct scope is read once and
 * every search shares it. Created per call, so nothing outlives the call.
 */
export const callScopedCaseLawFilterScopeReader =
  (): typeof readCaseLawFilterScope => {
    const reads = new Map<string, Promise<CaseLawFilterScope>>();
    return async (options) => {
      const key = JSON.stringify([
        options.country,
        options.filters,
        options.courts ?? [],
      ]);
      const pending = reads.get(key) ?? readCaseLawFilterScope(options);
      reads.set(key, pending);
      return await pending;
    };
  };
