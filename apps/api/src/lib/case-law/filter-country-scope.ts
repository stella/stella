import { panic, Result } from "better-result";
import { and, desc, eq, inArray, lte, or, sql } from "drizzle-orm";
import { unionAll } from "drizzle-orm/pg-core";
import * as v from "valibot";

import {
  type CaseLawScopedFilterField,
  type CaseLawScopedFilters,
  normalizeCaseLawCountryFilters,
} from "@stll/api-contract/case-law-filter-scope";
import { PUBLIC_CASE_LAW_COUNTRIES } from "@stll/api-contract/case-law-launch-readiness";

import {
  type CASE_LAW_POPULATION_KINDS,
  caseLawSources,
  publishedCaseLawDecisions,
} from "@/api/db/schema";
import type {
  CaseLawPublicReadDb,
  CaseLawPublicReadTransaction,
} from "@/api/lib/case-law-public-read-db";
import { decisionDateBandOrderBySql } from "@/api/lib/case-law/decision-date-order";
import {
  isCaseLawPopulationBuilding,
  populationCountsFreshness,
  populationCountsFreshnessSchema,
} from "@/api/lib/case-law/population-count-freshness";
import { caseLawPopulationRows } from "@/api/lib/case-law/population-counts";
import { redistributableCaseLawSource } from "@/api/lib/case-law/redistribution";
import type { DecisionSourceRedistribution } from "@/api/lib/case-law/redistribution-sql";
import { executedRows } from "@/api/lib/db/executed-rows";
import { logger } from "@/api/lib/observability/logger";

type MembershipField = Exclude<CaseLawScopedFilterField, "type">;

const MEMBERSHIP_FIELDS = [
  "court",
  "lang",
  "sourceId",
] as const satisfies readonly MembershipField[];

type PopulationKind = (typeof CASE_LAW_POPULATION_KINDS)[number];

/** The population bucket that answers each counted membership. */
const MEMBERSHIP_KIND = {
  court: "court",
  sourceId: "country",
} as const satisfies Record<Exclude<MembershipField, "lang">, PopulationKind>;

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
const caseLawFilterPopulationQuery = ({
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
          sql<MembershipField>`(CASE WHEN ${population.kind} = ${MEMBERSHIP_KIND.court} THEN ${"court" satisfies MembershipField} ELSE ${"sourceId" satisfies MembershipField} END)`.as(
            "facet_key",
          ),
        value:
          sql<string>`(CASE WHEN ${population.kind} = ${MEMBERSHIP_KIND.court} THEN ${population.value}::text ELSE ${population.sourceId}::text END)`.as(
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
                eq(population.kind, MEMBERSHIP_KIND.court),
                inArray(population.value, [...courts]),
                inArray(population.country, [...PUBLIC_CASE_LAW_COUNTRIES]),
              ),
          sourceId === undefined
            ? undefined
            : and(
                eq(population.kind, MEMBERSHIP_KIND.sourceId),
                eq(population.country, country),
                sql`${population.sourceId} = ${sourceId}::uuid`,
              ),
        ),
      )
      // One row per holding country, however many sources hold the court.
      .groupBy(sql`1, 2, 3`)
  );
};

const redistributableCaseLawSourceIds = (tx: CaseLawPublicReadTransaction) =>
  tx
    .select({ id: caseLawSources.id })
    .from(caseLawSources)
    .where(redistributableCaseLawSource);

/**
 * The mark a listed decision carries. Written into the statement, never bound:
 * a reused plan proves a listing index's predicate from constants alone.
 */
const LISTED_MARK = "allowed" satisfies DecisionSourceRedistribution;

type CaseLawLanguageMembershipQueryOptions = {
  tx: CaseLawPublicReadTransaction;
  language: string;
  country: string;
};

/**
 * The one membership no population bucket holds: whether the requested
 * country, never another one, lists a decision in the language.
 *
 * Reads one entry of the country's language ranges: the newest listed
 * decision of the last language at or before the requested one, which is the
 * requested one exactly when the country lists it. The order starts at the
 * language, so only an index on country and language keeps it, and a language
 * the country lacks costs the same entry as one it holds. Asked for an equal language
 * instead, the planner expects a language common elsewhere to turn up soon,
 * and may look for it through the whole country or source by source. The
 * source policy is read once beside the ranges rather than joined to them,
 * so it cannot start the read.
 */
export const caseLawLanguageMembershipQuery = ({
  tx,
  language,
  country,
}: CaseLawLanguageMembershipQueryOptions) => {
  const nearest = tx
    .select({ language: publishedCaseLawDecisions.language })
    .from(publishedCaseLawDecisions)
    .where(
      and(
        eq(publishedCaseLawDecisions.country, country),
        lte(publishedCaseLawDecisions.language, language),
        // As in the listing: the mirror narrows the read to the listing
        // index, and the source's own policy decides beside it.
        sql`${publishedCaseLawDecisions.sourceRedistribution} = ${sql.raw(`'${LISTED_MARK}'`)}`,
        sql`${publishedCaseLawDecisions.sourceId} = ANY(ARRAY(${redistributableCaseLawSourceIds(tx)}))`,
      ),
    )
    .orderBy(() => [
      desc(publishedCaseLawDecisions.language),
      ...decisionDateBandOrderBySql("newest", {
        decisionDate: publishedCaseLawDecisions.decisionDate,
        id: publishedCaseLawDecisions.id,
      }),
    ])
    .limit(1)
    .as("nearest_language");
  return tx
    .select({
      field: sql<MembershipField>`${"lang" satisfies MembershipField}::text`.as(
        "facet_key",
      ),
      value: sql<string>`${language}::text`.as("value"),
      country: sql<string>`${country}::text`.as("country"),
    })
    .from(nearest)
    .where(eq(nearest.language, language));
};

type CaseLawFilterScope = ReturnType<typeof normalizeCaseLawCountryFilters>;

/** How far the scope's counted memberships can be trusted. */
export const CASE_LAW_FILTER_SCOPE_BASIS = {
  /** Counts current to the read's snapshot, or no count read at all. */
  fresh: "fresh",
  /** Folded counts only: the pending backlog is beyond the live window. */
  stale: "stale",
  /** The population seed is pending: no count can be read. */
  building: "building",
} as const;

type LanguageRemoval = {
  field: "lang";
  value: string;
  countries: string[];
};

/**
 * A court or source is refused only on fresh counts. Otherwise a value the
 * counts miss may exist, so it is kept as sent; only a language, read from
 * the published decisions themselves, can still be refused.
 */
export type CaseLawFilterScopeRead =
  | ({ basis: typeof CASE_LAW_FILTER_SCOPE_BASIS.fresh } & CaseLawFilterScope)
  | {
      basis:
        | typeof CASE_LAW_FILTER_SCOPE_BASIS.stale
        | typeof CASE_LAW_FILTER_SCOPE_BASIS.building;
      filters: CaseLawFilterScope["filters"];
      removed: LanguageRemoval[];
    };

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

const inPublicOrder = (countries: Iterable<string>) =>
  [...new Set(countries)].toSorted(
    (left, right) => publicCountryRank(left) - publicCountryRank(right),
  );

type KeptMembershipOptions = Omit<ScopeFromHoldersOptions, "holders"> & {
  basis:
    | typeof CASE_LAW_FILTER_SCOPE_BASIS.stale
    | typeof CASE_LAW_FILTER_SCOPE_BASIS.building;
  holders: (field: MembershipField, value: string) => readonly string[];
};

/** Counted memberships kept as sent: the requested country holds them. */
const keptMembershipScope = ({
  basis,
  country,
  holders,
  ...options
}: KeptMembershipOptions): CaseLawFilterScopeRead => {
  const scope = scopeFromHolders({
    ...options,
    country,
    holders: (field, value) =>
      field === "lang"
        ? holders(field, value)
        : inPublicOrder([country, ...holders(field, value)]),
  });
  return {
    basis,
    filters: scope.filters,
    removed: scope.removed.map((entry) =>
      entry.field === "lang"
        ? { field: entry.field, value: entry.value, countries: entry.countries }
        : panic("A scope not read fresh refused a counted membership"),
    ),
  };
};

const scopeReadRowSchema = v.object({
  freshness: v.nullable(populationCountsFreshnessSchema),
  memberships: v.array(
    v.tuple([v.picklist(MEMBERSHIP_FIELDS), v.string(), v.string()]),
  ),
});

type ReadCaseLawFilterScopeOptions = {
  country: string;
  filters: CaseLawScopedFilters;
  caseLawDb: CaseLawPublicReadDb;
  courts?: readonly string[] | undefined;
};

/**
 * Each facet is checked independently: an empty intersection does not
 * invalidate it. At most one statement, whatever the number of courts, and
 * none over decision rows unless a language is filtered. The counts'
 * freshness is read in the same statement.
 */
export const readCaseLawFilterScope = async ({
  country,
  filters,
  caseLawDb,
  courts = [],
}: ReadCaseLawFilterScopeOptions): Promise<CaseLawFilterScopeRead> => {
  const present = (value: string | undefined) =>
    value === undefined || value === "" ? undefined : value;
  const court = present(filters.court);
  const language = present(filters.lang);
  const sourceId = present(filters.sourceId);
  const requestedCourts = [
    ...new Set([...(court === undefined ? [] : [court]), ...courts]),
  ];
  const counted = requestedCourts.length > 0 || sourceId !== undefined;
  if (!counted && language === undefined) {
    return {
      basis: CASE_LAW_FILTER_SCOPE_BASIS.fresh,
      ...scopeFromHolders({ country, filters, courts, holders: () => [] }),
    };
  }
  const read = await Result.tryPromise({
    try: async () =>
      await caseLawDb(async (tx) => {
        const population = counted
          ? caseLawFilterPopulationQuery({
              tx,
              country,
              courts: requestedCourts,
              sourceId,
            })
          : undefined;
        const languageProbe =
          language === undefined
            ? undefined
            : caseLawLanguageMembershipQuery({ tx, language, country });
        const membership =
          population !== undefined && languageProbe !== undefined
            ? unionAll(population, languageProbe)
            : (population ??
              languageProbe ??
              panic("A filter scope read requires a membership"));
        return executedRows(
          await tx.execute(sql`
            SELECT
              ${counted ? populationCountsFreshness : sql`NULL::jsonb`} AS freshness,
              coalesce(
                (SELECT jsonb_agg(jsonb_build_array(held.facet_key, held.value, held.country))
                 FROM (${membership}) AS held),
                '[]'::jsonb
              ) AS memberships
          `),
        );
      }),
    catch: (cause) => cause,
  });
  if (Result.isError(read)) {
    if (!(read.error instanceof Error)) {
      return panic("A filter scope read rejected with a non-error value");
    }
    // The driver error keeps its identity, so callers classify a statement
    // timeout as before.
    if (!isCaseLawPopulationBuilding(read.error)) {
      return await Promise.reject(read.error);
    }
    logger.info("case_law.filter_scope.building");
    // The language needs no count: it is read on its own, so a language
    // filter is judged alike with or without a court or source beside it.
    const languageHolders =
      language === undefined
        ? []
        : (
            await caseLawDb(
              async (tx) =>
                await caseLawLanguageMembershipQuery({ tx, language, country }),
            )
          ).map((row) => row.country);
    return keptMembershipScope({
      basis: CASE_LAW_FILTER_SCOPE_BASIS.building,
      country,
      filters,
      courts,
      holders: (field) => (field === "lang" ? languageHolders : []),
    });
  }
  const parsed = v.safeParse(scopeReadRowSchema, read.value.at(0));
  if (!parsed.success) {
    return panic("Invalid case-law filter scope row");
  }
  const held = new Map<string, Set<string>>();
  for (const [field, value, holder] of parsed.output.memberships) {
    const key = JSON.stringify([field, value]);
    held.set(key, (held.get(key) ?? new Set<string>()).add(holder));
  }
  const holders = (field: MembershipField, value: string) => {
    const holding = held.get(JSON.stringify([field, value]));
    // No row: no public country holds the value.
    return holding === undefined ? [] : inPublicOrder(holding);
  };
  const { freshness } = parsed.output;
  if (freshness?.status === "stale") {
    logger.info("case_law.filter_scope.stale", {
      fold: freshness.fold,
      foldedAt: freshness.foldedAt,
    });
    return keptMembershipScope({
      basis: CASE_LAW_FILTER_SCOPE_BASIS.stale,
      country,
      filters,
      courts,
      holders,
    });
  }
  return {
    basis: CASE_LAW_FILTER_SCOPE_BASIS.fresh,
    ...scopeFromHolders({ country, filters, courts, holders }),
  };
};

/**
 * A scope reader for one call that runs several searches over the same
 * filters (an agent search's phrasings): each distinct scope is read once and
 * every search shares it. Created per call, so nothing outlives the call.
 */
export const callScopedCaseLawFilterScopeReader =
  (): typeof readCaseLawFilterScope => {
    // oxlint-disable-next-line no-retained-promise/no-retained-promise -- created per call: one call's phrasings share a read under its deadline
    const reads = new Map<string, Promise<CaseLawFilterScopeRead>>();
    return async (options) => {
      const key = JSON.stringify([
        options.country,
        options.filters,
        options.courts,
      ]);
      const pending = reads.get(key) ?? readCaseLawFilterScope(options);
      reads.set(key, pending);
      return await pending;
    };
  };
