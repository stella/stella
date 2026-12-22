import { Result } from "better-result";
import { sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import { SEARCH_PAGINATION_COMPLETE } from "@stll/api-contract/search";

import { publishedCaseLawDecisions } from "@/api/db/schema";
import {
  caseLawPublicReadDb,
  type CaseLawPublicReadTransaction,
} from "@/api/lib/case-law-public-read-db";
import {
  type CourtWeightMap,
  decisionCourtStandingSql,
  decisionInstanceSql,
} from "@/api/lib/case-law/court-weights";
import { servedCitationCount } from "@/api/lib/case-law/decision-citation-tracking";
import { decisionIdentifierProjection } from "@/api/lib/case-law/decision-identifiers";
import { decisionTextShownSql } from "@/api/lib/case-law/decision-text-availability";
import { decisionTypeFilterSql } from "@/api/lib/case-law/decision-type-filter-sql";
import {
  loadPublicCourtWeights,
  loadPublicFtsSearchConfigs,
} from "@/api/lib/case-law/public-case-law-config";
import {
  bodyPreviewJoin,
  publicCaseLawDecisionJoin,
} from "@/api/lib/case-law/search-sql";
import { blendedRankSql } from "@/api/lib/legal-search/authority-sql";
import { primaryReferenceTypeFromStored } from "@/api/lib/legal-search/decision-primary-reference";
import type { FtsSearchConfig } from "@/api/lib/legal-search/fts-config";
import { pgFtsBrowseFacets } from "@/api/lib/legal-search/pg-fts-browse-facets";
import { buildPgFtsSearchSql } from "@/api/lib/legal-search/pg-fts-query";
import {
  InvalidLegalSearchCursorError,
  LegalSearchUnavailableError,
} from "@/api/lib/legal-search/search-error";
import type {
  LegalSearchHit,
  LegalSearchProvider,
  LegalSearchQuery,
  LegalSearchResult,
} from "@/api/lib/legal-search/types";
import { LIMITS } from "@/api/lib/limits";
import {
  definePublicLawSharedQuery,
  PUBLIC_LAW_SHARED_QUERY,
} from "@/api/lib/public-law-shared-query";
import { decodeCursor, encodeCursor } from "@/api/lib/search/cursor";
import {
  escapeAndHighlight,
  TS_HEADLINE_CONFIG,
} from "@/api/lib/search/highlight";

/**
 * Postgres FTS legal-search provider — the shipped case-law search,
 * adapted to read the materialized `citation_authority` column instead
 * of recomputing the citation-graph LATERAL per query. This is the
 * cutover-safe default while corpus index is validated.
 */

type RawRow = Record<string, unknown>;
type RawRows = RawRow[];

/** The query's decision row, as `d`, for predicates over its columns. */
const searchDecision = alias(publishedCaseLawDecisions, "d");

const toNullableString = (x: unknown): string | null =>
  x === null ? null : JSON.stringify(x);

const headlineRegconfig = sql`'public.stella_unaccent'::regconfig`;

type ProviderSearchFacet = "court" | "country" | "language";

type ProviderSearchPlanOptions = {
  configs: readonly FtsSearchConfig[];
  courtWeights: CourtWeightMap;
  parsedCursor: ReturnType<typeof decodeCursor>;
  query: LegalSearchQuery;
};

/** The statements one search runs: a page of hits and each facet. */
type ProviderSearchPlan = {
  hits: SQL;
  facets: Record<ProviderSearchFacet, SQL>;
};

export const PROVIDER_SEARCH_FACETS = [
  "court",
  "country",
  "language",
] as const satisfies readonly ProviderSearchFacet[];

/**
 * Every statement a search runs, built once. Exported so the reader-role
 * suite executes these exact statements under SET ROLE.
 */
export const providerSearchPlan = ({
  configs,
  courtWeights,
  parsedCursor,
  query,
}: ProviderSearchPlanOptions): ProviderSearchPlan => {
  const limit = query.limit;
  const ftsSearch = buildPgFtsSearchSql({
    configs,
    query: query.query,
    refs: {
      language: sql`sd.language`,
      regconfig: sql`sd.regconfig`,
      vector: sql`sd.tsv`,
    },
  });

  // Filters. jurisdiction -> country, documentType -> decision_type.
  const courtFilter = query.court ? sql`AND d.court = ${query.court}` : sql``;
  const countryFilter = query.jurisdiction
    ? sql`AND d.country = ${query.jurisdiction}`
    : sql``;
  const dateFromFilter = query.dateFrom
    ? sql`AND d.decision_date >= ${query.dateFrom}`
    : sql``;
  const dateToFilter = query.dateTo
    ? sql`AND d.decision_date <= ${query.dateTo}`
    : sql``;
  // The country facet omits the jurisdiction predicate and classifies each row by its country.
  const countryFacetTypeFilter = query.documentType
    ? sql`AND ${decisionTypeFilterSql(sql`d.decision_type`, query.documentType, sql`d.country`)}`
    : sql``;
  const typeFilter =
    query.documentType && query.jurisdiction !== undefined
      ? sql`AND ${decisionTypeFilterSql(sql`d.decision_type`, query.documentType, query.jurisdiction)}`
      : countryFacetTypeFilter;
  const sourceFilter = query.source
    ? sql`AND d.source_id = ${query.source}`
    : sql``;
  const languageFilter = query.language
    ? sql`AND d.language = ${query.language}`
    : sql``;

  // One fragment for the ORDER BY and the cursor predicate alike: keyset
  // pagination is only stable while the two are the same expression.
  const scoreExpr = blendedRankSql({
    authority: sql`d.citation_authority`,
    courtStanding: decisionCourtStandingSql({
      countryColumn: "d.country",
      courtColumn: "d.court",
      courtIdColumn: "d.court_id",
      // Read only inside an instance-scoped branch, after its court matched.
      instanceColumn: decisionInstanceSql("d"),
      map: courtWeights,
    }),
    lexicalRank: ftsSearch.rank,
  });

  const cursorFilter = parsedCursor
    ? sql`AND (${scoreExpr}, sd.decision_id) < (${parsedCursor.score}::float8, ${parsedCursor.id})`
    : sql``;

  const allFilters = sql`
    ${courtFilter}
    ${countryFilter}
    ${dateFromFilter}
    ${dateToFilter}
    ${typeFilter}
    ${sourceFilter}
    ${languageFilter}
  `;

  const hitsQuery = sql`
    SELECT
      sd.decision_id,
      d.case_number,
      d.case_number_type,
      d.ecli,
      (
        SELECT coalesce(
          jsonb_agg(
            jsonb_build_object('type', identifier.type, 'value', identifier.value)
            ORDER BY identifier.type, identifier.value
          ),
          '[]'::jsonb
        )
        FROM case_law_decision_identifiers identifier
        WHERE identifier.decision_id = d.id
      ) AS identifiers,
      d.court,
      d.country,
      d.language,
      d.decision_date,
      d.decision_type,
      d.source_url,
      -- Read from the text: none of it is served while the text is not shown.
      CASE WHEN ${decisionTextShownSql(searchDecision)}
        THEN ts_headline(
          ${headlineRegconfig},
          left(
            -- Whitespace-only previews are still excerpt input.
            coalesce(nullif(body_preview.text, ''), d.fulltext, sd.searchable_text),
            ${LIMITS.searchHeadlineDocumentMaxChars}
          ),
          ${ftsSearch.headlineQuery},
          ${TS_HEADLINE_CONFIG}
        )
      END AS headline,
      ${scoreExpr} AS score,
      d.citation_count,
      d.citation_authority,
      d.created_at
    FROM case_law_search_documents sd
    JOIN case_law_published_decisions d
      ON d.id = sd.decision_id
    ${publicCaseLawDecisionJoin}
    ${bodyPreviewJoin}
    WHERE ${ftsSearch.predicate}
      ${allFilters}
      ${cursorFilter}
    ORDER BY score DESC, sd.decision_id DESC
    LIMIT ${limit + 1}
  `;

  const facetQuery = (
    omit: "court" | "country" | "language",
    column: "court" | "country" | "language",
  ) => sql`
    SELECT d.${sql.raw(column)} AS value, count(*)::int AS count
    FROM case_law_search_documents sd
    JOIN case_law_published_decisions d ON d.id = sd.decision_id
    ${publicCaseLawDecisionJoin}
    WHERE ${ftsSearch.predicate}
      ${omit === "court" ? sql`` : courtFilter}
      ${omit === "country" ? sql`` : countryFilter}
      ${omit === "language" ? sql`` : languageFilter}
      ${dateFromFilter}
      ${dateToFilter}
      ${omit === "country" ? countryFacetTypeFilter : typeFilter}
      ${sourceFilter}
    GROUP BY d.${sql.raw(column)}
    ORDER BY count DESC
    LIMIT ${LIMITS.caseLawFacetLimit}
  `;

  return {
    hits: hitsQuery,
    facets: {
      court: facetQuery("court", "court"),
      country: facetQuery("country", "country"),
      language: facetQuery("language", "language"),
    },
  };
};

export const readProviderSearchHits = definePublicLawSharedQuery(
  PUBLIC_LAW_SHARED_QUERY.caseLawProviderSearchHits,
  async (
    tx: CaseLawPublicReadTransaction,
    plan: ProviderSearchPlan,
  ): Promise<RawRows> => await tx.execute(plan.hits),
);

export const readProviderSearchFacet = definePublicLawSharedQuery(
  PUBLIC_LAW_SHARED_QUERY.caseLawProviderSearchFacet,
  async (
    tx: CaseLawPublicReadTransaction,
    plan: ProviderSearchPlan,
    facet: ProviderSearchFacet,
  ): Promise<RawRows> => await tx.execute(plan.facets[facet]),
);

const searchResult = async (
  query: LegalSearchQuery,
  parsedCursor: ReturnType<typeof decodeCursor>,
): Promise<LegalSearchResult> => {
  const limit = query.limit;
  const configs = await loadPublicFtsSearchConfigs();
  const plan = providerSearchPlan({
    configs,
    courtWeights: await loadPublicCourtWeights(),
    parsedCursor,
    query,
  });

  // Facets don't change between pages; skip them on cursor requests.
  const facetRows = async (facet: ProviderSearchFacet): Promise<RawRows> =>
    parsedCursor
      ? []
      : await caseLawPublicReadDb(
          async (tx) => await readProviderSearchFacet(tx, plan, facet),
        );
  const [hitsRaw, courtRaw, countryRaw, languageRaw] = await Promise.all([
    caseLawPublicReadDb(async (tx) => await readProviderSearchHits(tx, plan)),
    facetRows("court"),
    facetRows("country"),
    facetRows("language"),
  ]);

  const hitsResult: RawRows = hitsRaw;
  const hasMore = hitsResult.length > limit;
  const resultRows = hasMore ? hitsResult.slice(0, limit) : hitsResult;

  const lastRaw = resultRows.at(-1);
  const nextCursor =
    hasMore && lastRaw
      ? encodeCursor(Number(lastRaw["score"]), String(lastRaw["decision_id"]))
      : null;

  const hits: LegalSearchHit[] = resultRows.map((row) => ({
    decisionId: String(row["decision_id"]),
    caseNumber: String(row["case_number"]),
    ecli: toNullableString(row["ecli"]),
    identifiers: decisionIdentifierProjection(row["identifiers"], {
      caseNumber: String(row["case_number"]),
      caseNumberType: primaryReferenceTypeFromStored(row["case_number_type"]),
      ecli: toNullableString(row["ecli"]),
    }),
    court: String(row["court"]),
    country: String(row["country"]),
    language: String(row["language"]),
    decisionDate: toNullableString(row["decision_date"]),
    decisionType: toNullableString(row["decision_type"]),
    sourceUrl: toNullableString(row["source_url"]),
    headline:
      typeof row["headline"] === "string" && row["headline"].length > 0
        ? escapeAndHighlight(JSON.stringify(row["headline"]))
        : null,
    // Postgres FTS scores whole decisions: the headline is cut from the
    // document, not from an anchored block.
    anchorId: null,
    matchingPassages: 1,
    citationCount: servedCitationCount({
      country: String(row["country"]),
      count: Number(row["citation_count"]) || 0,
    }),
    citationAuthority: Number(row["citation_authority"]) || 0,
    score: Number(row["score"]) || 0,
    createdAt:
      row["created_at"] instanceof Date
        ? row["created_at"].toISOString()
        : String(row["created_at"]),
  }));

  const mapFacet = (rows: RawRows) =>
    rows.map((row) => ({
      value: String(row["value"]),
      count: Number(row["count"]),
    }));

  const facets = parsedCursor
    ? null
    : {
        court: mapFacet(courtRaw),
        country: mapFacet(countryRaw),
        language: mapFacet(languageRaw),
      };

  return {
    hits,
    facets,
    nextCursor,
    paginationOutcome: SEARCH_PAGINATION_COMPLETE,
    limit,
  };
};

const search = async (query: LegalSearchQuery) => {
  const parsedCursor = query.cursor ? decodeCursor(query.cursor) : null;
  if (query.cursor !== undefined && parsedCursor === null) {
    return Result.err(
      new InvalidLegalSearchCursorError({
        message: "Search cursor did not decode.",
        reason: "undecodable",
      }),
    );
  }

  return await Result.tryPromise({
    try: async () => await searchResult(query, parsedCursor),
    catch: (cause) =>
      new LegalSearchUnavailableError({
        message: "Postgres legal search failed.",
        cause,
      }),
  });
};

export const pgFtsLegalProvider: LegalSearchProvider = {
  search,
  browseFacets: async (query) =>
    await pgFtsBrowseFacets(query, caseLawPublicReadDb),
};
