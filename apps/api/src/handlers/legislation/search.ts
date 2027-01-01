import { panic, Result } from "better-result";
import { eq, getColumns, inArray, sql } from "drizzle-orm";
import type { SQL, SQLWrapper } from "drizzle-orm";
import * as v from "valibot";

import { LEGISLATION_WINDOW_DISPOSITION_BASIS_VALUES } from "@stll/api-contract/legislation-expression";
import {
  allowsClaimCutoff,
  CLAIM_CUTOFF_COUNTRIES,
  isPublicLegislationCountry,
} from "@stll/api-contract/legislation-publication";
import { legalToday } from "@stll/api-contract/public-country-legal-day";
import {
  isRepeatableSearchOutcome,
  SEARCH_PAGE_END,
  SEARCH_PAGE_REACH,
  SEARCH_PAGINATION_COMPLETE,
  SEARCH_TOTAL_NOT_COUNTED,
  searchPageEnd,
  searchPageOutcome,
  type SearchPageReach,
  type SearchPaginationOutcome,
} from "@stll/api-contract/search";
import type { RegistryRequestObservation } from "@stll/business-registries/shared/request-observer";
import { NO_EXPANSION_DICTIONARY_IDENTITY } from "@stll/legal-morphology/dictionary";
import { sha256Hex as hashSha256Hex } from "@stll/sha256/bun";
import { Temporal } from "@stll/time";
import { isUuid } from "@stll/uuid-codec";

import { allOf } from "@/api/db/predicates";
import { legislationDocuments, legislationSources } from "@/api/db/schema";
import { envBase } from "@/api/env-base";
import { projectLegislationSearchHit } from "@/api/handlers/legislation/search-response";
import {
  PUBLIC_JURISDICTIONS_DESCRIPTION,
  type SearchLegislationBody,
  searchLegislationBodySchema,
  searchLegislationResponseSchema,
  type searchLegislationSuccessResponseSchema,
} from "@/api/handlers/legislation/search-schema";
import { status } from "@/api/http/status";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
// oxlint-disable-next-line no-restricted-imports -- search boundary: brands document ids returned by the corpus index before re-hydrating from Postgres
import { toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { loadPublicFtsSearchConfigs } from "@/api/lib/case-law/public-case-law-config";
import { executedRows } from "@/api/lib/db/executed-rows";
import {
  blendedRankSql,
  noCourtStandingSql,
} from "@/api/lib/legal-search/authority-sql";
import { canonicalCorpusJson } from "@/api/lib/legal-search/corpus-aggregate-cache";
import {
  type CorpusHitDispositionCounter,
  createCorpusHitDispositionCounter,
  reportCorpusHitDispositions,
} from "@/api/lib/legal-search/corpus-hit-telemetry";
import { readServingCorpusIndexGenerationTx } from "@/api/lib/legal-search/corpus-index-generation-store";
import type {
  CorpusServingGenerationAbsentError,
  ServingCorpusIndexGeneration,
} from "@/api/lib/legal-search/corpus-index-generation-store";
import {
  corpusIndexHitSplitFields,
  requireCorpusIndexManifest,
} from "@/api/lib/legal-search/corpus-index-manifest";
import {
  type CorpusCandidateRankingInput,
  type CorpusScannedUpperScores,
  readCorpusIndexSearchPage,
  SCORED_SCAN_TRANSPORT,
  type SearchCursor,
} from "@/api/lib/legal-search/corpus-index-pagination";
import {
  type CorpusAppliedProjection,
  corpusAppliedProjection,
} from "@/api/lib/legal-search/corpus-index-revision-clause";
import {
  admitLazily,
  type CorpusRankingDemand,
} from "@/api/lib/legal-search/corpus-lazy-admission";
import {
  partitionCorpusRehydration,
  recordCorpusRehydrationDispositions,
} from "@/api/lib/legal-search/corpus-rehydration-disposition";
import type {
  CorpusSearchCursor,
  CorpusSearchPhase,
} from "@/api/lib/legal-search/corpus-search-cursor";
import {
  corpusSearchGroupToken,
  decodeCorpusSearchCursor,
  encodeCorpusSearchCursor,
  isStaleCorpusSearchCursor,
} from "@/api/lib/legal-search/corpus-search-cursor";
import {
  DEFAULT_SEARCH_SORT,
  RELEVANCE_ORDER,
} from "@/api/lib/legal-search/corpus-search-order";
import type { FtsSearchConfig } from "@/api/lib/legal-search/fts-config";
import {
  corpusIndexId,
  corpusIndexPattern,
  isCorpusIndexJurisdiction,
} from "@/api/lib/legal-search/index-naming";
import {
  legislationCorpusAppliedRevision,
  legislationCorpusWorkCanRecur,
  servedLegislationCorpusProjection,
} from "@/api/lib/legal-search/legislation-corpus-projection";
import { isCurrentVersionOfWork } from "@/api/lib/legal-search/legislation-current-version";
import { legislationCorpusQuery } from "@/api/lib/legal-search/legislation-query";
import {
  publishedLegislationCountryFor,
  publishedLegislationDocumentFor,
  redistributableLegislationSource,
} from "@/api/lib/legal-search/legislation-redistribution";
import {
  eligibleExpression,
  inForceOn,
  legalDayAt,
  legislationStatusToday,
  type LegislationVersionRow,
  legislationVersionRow,
  legislationVersionRowAt,
  notWithdrawn,
  openedBy,
  statedInForceOn,
  versionSortKey,
  winnerClaimEnded,
} from "@/api/lib/legal-search/legislation-validity-window";
import {
  collapseLegislationHitsByWork,
  pinnedLegislationWorks,
  pinnedLegislationWorkScore,
  shownLegislationVersionId,
} from "@/api/lib/legal-search/legislation-work-collapse";
import type { LegislationWorkRepresentative } from "@/api/lib/legal-search/legislation-work-collapse";
import {
  legislationWorkRefKey,
  readNamedLegislationWorks,
} from "@/api/lib/legal-search/legislation-work-names";
import type {
  LegislationWorkRef,
  NamedLegislationWork,
} from "@/api/lib/legal-search/legislation-work-names";
import { buildPgFtsSearchSql } from "@/api/lib/legal-search/pg-fts-query";
import { publicLawCountryUnavailable } from "@/api/lib/legal-search/public-law-country";
import { runPublicRead } from "@/api/lib/legal-search/public-read-timeout";
import { createPublicSearchAnswers } from "@/api/lib/legal-search/public-search-answers";
import {
  blendStableCitationAuthority,
  stableBlendUpperBound,
} from "@/api/lib/legal-search/rerank";
import { searchIndexUnavailableResponse } from "@/api/lib/legal-search/search-index-unavailable";
import {
  type LegalSearchDefaultProjection,
  type LegalSearchProjection,
  legalSearchProjectionOf,
  legalSearchReads,
  type LegalSearchUnreadAbsent,
  type LegalSearchUnreadFields,
  namedLegalSearchProjection,
} from "@/api/lib/legal-search/search-projection";
import {
  legislationPublicReadDb,
  type LegislationReadDb,
  type LegislationReadTransaction,
} from "@/api/lib/legislation-public-read-db";
import { LIMITS } from "@/api/lib/limits";
import { emitRequestStage } from "@/api/lib/observability/request-metrics";
import type {
  RequestStage,
  RequestStageOutcome,
} from "@/api/lib/observability/request-metrics";
import {
  definePublicLawSharedQuery,
  PUBLIC_LAW_SHARED_QUERY,
} from "@/api/lib/public-law-shared-query";
import { normalizeTenantPageLimit } from "@/api/lib/rate-limit/action-size-limits";
import {
  escapeAndHighlight,
  TS_HEADLINE_CONFIG,
} from "@/api/lib/search/highlight";
import { isRecord } from "@/api/lib/type-guards";
import { PUBLIC_CORPUS_ROUTE_POLICY } from "@/api/public-corpus-policy";

type LegislationHit = Parameters<typeof projectLegislationSearchHit>[0];

type RawRow = Record<string, unknown>;

type CorpusLegislationReadDependencies = {
  readPage: typeof readCorpusIndexSearchPage;
  readCandidateRows: typeof readLegislationCandidateRows;
  readNamedWorks: typeof readNamedLegislationWorks;
};

type SearchLegislationDependencies = {
  provider?: typeof envBase.LEGAL_SEARCH_PROVIDER;
  loadSearchConfigs?: () => Promise<readonly FtsSearchConfig[]>;
  countryAdmission?: {
    unavailable: typeof publicLawCountryUnavailable;
    isAdmitted: typeof isPublicLegislationCountry;
  };
  readServingGeneration?: typeof readServingCorpusIndexGenerationTx;
  /** The serving generation already read for this request's coalescing key. */
  servingGeneration?: Awaited<
    ReturnType<typeof readLegislationServingGeneration>
  >;
  /** The call's cancellation, which its engine reads stop on. */
  signal?: AbortSignal;
  now?: () => number;
  emitStage?: typeof emitRequestStage;
  stageTool?: string;
  corpusSearch?: typeof corpusIndexSearch;
  corpusReads?: CorpusLegislationReadDependencies;
  projectHit?: typeof projectLegislationSearchHit;
};

type ObserveLegislationStage = <T>(
  stage: Extract<RequestStage, "candidate_hydration" | "work_collapse_ranking">,
  operation: () => Promise<T> | T,
  counts: (value: T | undefined) => {
    candidateCount?: number;
    resultCount?: number;
  },
) => Promise<T>;

const toNullableString = (x: unknown): string | null => {
  if (x === null || x === undefined) {
    return null;
  }

  if (typeof x === "string") {
    return x;
  }

  if (typeof x === "number" || typeof x === "boolean") {
    return x.toString();
  }

  if (x instanceof Date) {
    return x.toISOString();
  }

  return JSON.stringify(x);
};

const headlineRegconfig = sql`'public.stella_unaccent'::regconfig`;

const searchClaims = ({ jurisdiction }: SearchLegislationBody) =>
  jurisdiction === undefined || allowsClaimCutoff(jurisdiction)
    ? "stored"
    : "none";

/** The engine query for this request, under this process's clock. */
const corpusQueryNow = (
  request: SearchLegislationBody,
  generation: string,
  match: "strict" | "relaxed",
) =>
  legislationCorpusQuery({
    request,
    generation,
    match,
    now: () => Temporal.Now.instant(),
  });

const extractCorpusDocumentId = (hit: Record<string, unknown>) => {
  const id = hit["document_id"];
  return typeof id === "string" && isUuid(id) ? id : null;
};

const extractCorpusSnippet = (
  snippet: Record<string, unknown> | undefined,
): string | null => {
  const text = snippet?.["text"];
  const raw = Array.isArray(text) ? text.join(" … ") : text;
  if (typeof raw !== "string" || raw.length === 0) {
    return null;
  }
  return raw.replaceAll("<b>", "<mark>").replaceAll("</b>", "</mark>");
};

type RehydrateLegislationCandidatesOptions = CorpusCandidateRankingInput & {
  body: SearchLegislationBody;
  /** The generation the hits were read from; it decides row currency. */
  generation: string;
  legislationDb: LegislationReadDb;
  /**
   * The document the page cursor names. Its Work was shown on an earlier
   * page, so it is not shown again.
   */
  cursorId?: string | undefined;
  observeStage?: ObserveLegislationStage | undefined;
  /**
   * The Works the query names, read once per request by the caller; read
   * here when absent.
   */
  namedWorks?: readonly NamedLegislationWork[] | undefined;
  /**
   * Tokens of Works earlier scan windows showed (the cursor's
   * `excludedGroups`), not shown again.
   */
  excludedWorkTokens?: readonly string[] | undefined;
  ranking?: "authority" | "lexical" | undefined;
  /**
   * Present when the scan reads only a settled prefix of the ranking: the
   * candidates' rows are read in order of their upper score until that
   * prefix is settled (`admitLazily`), and the ranking may be partial.
   * Absent: every candidate's row is read.
   */
  lazy?:
    | {
        demand: CorpusRankingDemand;
        scannedUpperScores: CorpusScannedUpperScores;
      }
    | undefined;
  hitDispositions?: CorpusHitDispositionCounter | undefined;
  readCandidateRows?: typeof readLegislationCandidateRows | undefined;
  /**
   * What this request already read. A scan ranks every candidate it has
   * gathered after each engine round, so without it each round re-reads every
   * earlier candidate and Work.
   */
  hydration?: LegislationHydrationMemo | undefined;
};

/** Undated search keeps historical wording discoverable; an explicit date
 * restricts matches to the consolidation actually in force on that date, so a
 * version whose publisher states no window status never matches one. */
const legislationSearchWindow = (
  ref: LegislationVersionRow,
  body: SearchLegislationBody,
): SQL => {
  const { asOf, jurisdiction, status: filter } = body;
  const today = legalDayAt(ref.country);
  const day = asOf === undefined ? today : sql`${asOf}::date`;
  if (searchClaims(body) === "none") {
    return asOf === undefined
      ? openedBy(ref, today)
      : statedInForceOn(ref, day);
  }
  // CASE keeps the correlated winner probe out of other countries' plans
  // at execution time, even when the planner reorders WHERE conjuncts.
  const ended = (on: SQLWrapper) => {
    const winner = winnerClaimEnded(ref, on);
    return jurisdiction === undefined
      ? sql`(CASE WHEN ${inArray(sql`${ref.country}`, CLAIM_CUTOFF_COUNTRIES)} THEN ${winner} ELSE false END)`
      : sql`(SELECT ${winner})`;
  };
  const window =
    asOf === undefined
      ? openedBy(ref, today)
      : sql`(${inForceOn(ref, day)} AND NOT ${ended(day)})`;
  return filter === "current"
    ? sql`(${window} AND NOT ${ended(today)})`
    : window;
};

/** The request filters a stored version must satisfy to stand for a hit. */
const legislationRequestFilters = (body: SearchLegislationBody): SQL[] => {
  const filters: SQL[] = [
    publishedLegislationDocumentFor("search"),
    // A withdrawn version stays openable by id, never found by a search,
    // including while its index entry still waits to be erased.
    notWithdrawn(documentRef),
    legislationSearchWindow(documentRef, body),
  ];
  if (body.jurisdiction) {
    filters.push(eq(legislationDocuments.country, body.jurisdiction));
  }
  if (body.documentType) {
    filters.push(eq(legislationDocuments.documentType, body.documentType));
  }
  if (body.status) {
    filters.push(
      sql`${legislationStatusToday(documentRef, searchClaims(body))} = ${body.status}`,
    );
  }
  if (body.source) {
    filters.push(eq(legislationDocuments.sourceId, body.source));
  }
  if (body.language) {
    filters.push(eq(legislationDocuments.language, body.language));
  }
  if (body.dateFrom) {
    filters.push(
      sql`${legislationDocuments.effectiveDate} >= ${body.dateFrom}`,
    );
  }
  if (body.dateTo) {
    filters.push(sql`${legislationDocuments.effectiveDate} <= ${body.dateTo}`);
  }
  return filters;
};

/** The columns a hit is rendered from, for a matched and a shown version alike. */
type LegislationSearchRow = {
  id: SafeId<"legislationDocument">;
  sourceId: SafeId<"legislationSource">;
  eli: string;
  slug: string | null;
  title: string;
  country: string;
  language: string;
  documentType: string | null;
  statusValue: string;
  effectiveDate: string | null;
  versionValidFrom: string | null;
  claimCutoff?: string | null;
  windowDispositionBasis?: LegislationHit["windowDispositionBasis"];
  versionValidTo: string | null;
  sourceUrl: string | null;
  citationAuthority: number;
};

const documentRef = legislationVersionRow(legislationDocuments);

type LegislationWorkRepresentativesQueryOptions = {
  works: readonly LegislationWorkRef[];
  body: SearchLegislationBody;
};

/**
 * Per Work, the version a hit shows: the current version when the Work has
 * one (`statedInForceOn` and `isCurrentVersionOfWork`, the definition the
 * listing uses), else its latest eligible version, else its latest version.
 * Only versions the request filters admit are considered.
 *
 * One seek per Work on its `(source, eli, …, language)` index through a
 * lateral join, so the read is bounded by the page's Works. Exported so the
 * plan test EXPLAINs the statement search runs.
 */
export const legislationWorkRepresentativesQuery = ({
  works,
  body,
}: LegislationWorkRepresentativesQueryOptions): SQL => {
  const claims = searchClaims(body);
  const workPayload = JSON.stringify(
    works.map((work) => ({
      source_id: work.sourceId,
      eli: work.eli,
      language: work.language,
    })),
  );
  return sql`
    SELECT
      r.id,
      r.source_id,
      r.eli,
      r.slug,
      r.title,
      r.country,
      r.language,
      r.document_type,
      r.status,
      r.effective_date,
      r.version_valid_from,
      r.version_valid_to,${claims === "none" ? sql`` : sql` r.claim_cutoff, r.window_disposition_basis,`}
      r.source_url,
      r.citation_authority,
      r.is_current
    FROM jsonb_to_recordset(${workPayload}::text::jsonb) AS work(source_id uuid, eli varchar, language varchar)
    CROSS JOIN LATERAL (
      SELECT
        ${legislationDocuments.id} AS id,
        ${legislationDocuments.sourceId} AS source_id,
        ${legislationDocuments.eli} AS eli,
        ${legislationDocuments.slug} AS slug,
        ${legislationDocuments.title} AS title,
        ${legislationDocuments.country} AS country,
        ${legislationDocuments.language} AS language,
        ${legislationDocuments.documentType} AS document_type,
        ${legislationStatusToday(documentRef, claims)} AS status,
        ${legislationDocuments.effectiveDate}::text AS effective_date,
        ${legislationDocuments.versionValidFrom}::text AS version_valid_from,
        ${legislationDocuments.versionValidTo}::text AS version_valid_to,${
          claims === "none"
            ? sql``
            : sql`
        ${legislationDocuments.claimCutoff}::text AS claim_cutoff,
        ${legislationDocuments.windowDispositionBasis} AS window_disposition_basis,`
        }
        ${legislationDocuments.sourceUrl} AS source_url,
        ${legislationDocuments.citationAuthority} AS citation_authority,
        (${statedInForceOn(documentRef, legalDayAt(documentRef.country))} AND ${isCurrentVersionOfWork}) AS is_current,
        ${eligibleExpression(documentRef)} AS eligible,
        ${versionSortKey(legislationDocuments.versionValidFrom)} AS sort_key
      FROM ${legislationDocuments}
      JOIN ${legislationSources}
        ON ${legislationSources.id} = ${legislationDocuments.sourceId}
      WHERE ${legislationDocuments.sourceId} = work.source_id
        AND ${legislationDocuments.eli} = work.eli
        AND ${legislationDocuments.language} = work.language
        AND ${allOf(legislationRequestFilters(body))}
      ORDER BY is_current DESC, eligible DESC, sort_key DESC, id DESC
      LIMIT 1
    ) AS r
  `;
};

const requireString = (row: RawRow, column: string): string => {
  const value = row[column];
  return typeof value === "string"
    ? value
    : panic(`Representative row has no ${column}`);
};

const dispositionBasis = v.nullable(
  v.picklist(LEGISLATION_WINDOW_DISPOSITION_BASIS_VALUES),
);

type RepresentativeRow = LegislationSearchRow & { isCurrent: boolean };

const searchRow = (row: RawRow, id: SafeId<"legislationDocument">) => ({
  id,
  sourceId: toSafeId<"legislationSource">(requireString(row, "source_id")),
  eli: requireString(row, "eli"),
  slug: toNullableString(row["slug"]),
  title: requireString(row, "title"),
  country: requireString(row, "country"),
  language: requireString(row, "language"),
  documentType: toNullableString(row["document_type"]),
  statusValue: requireString(row, "status"),
  effectiveDate: toNullableString(row["effective_date"]),
  versionValidFrom: toNullableString(row["version_valid_from"]),
  versionValidTo: toNullableString(row["version_valid_to"]),
  claimCutoff: toNullableString(row["claim_cutoff"]),
  windowDispositionBasis: v.parse(
    dispositionBasis,
    row["window_disposition_basis"] ?? null,
  ),
  sourceUrl: toNullableString(row["source_url"]),
  citationAuthority: Number(row["citation_authority"]) || 0,
});

const representativeRow = (row: RawRow): RepresentativeRow => ({
  ...searchRow(row, toSafeId<"legislationDocument">(requireString(row, "id"))),
  isCurrent: row["is_current"] === true,
});

type LegislationCandidateRow = Awaited<
  ReturnType<typeof readLegislationCandidateRows>
>["rows"][number];

type LegislationCursorWork = Pick<
  LegislationSearchRow,
  "sourceId" | "eli" | "language"
>;

/**
 * The rows one search request has read, keyed like the reads themselves: a
 * candidate by id (null when the read returned no row), a Work's
 * representative by Work key (null when the Work has none), and the cursor's
 * Work by the cursor id. The request filters, generation and body are fixed
 * for the request, so a row read once stands for every later round and phase.
 */
export type LegislationHydrationMemo = {
  rows: Map<string, LegislationCandidateRow | null>;
  representatives: Map<string, RepresentativeRow | null>;
  cursorWork: Map<string, LegislationCursorWork | null>;
};

/**
 * What a ranking is computed from: the candidates' rows the request has read,
 * the Works the query names, the cursor's Work and each read Work's
 * representative.
 */
type HydratedLegislationCandidates = {
  rows: LegislationCandidateRow[];
  named: readonly NamedLegislationWork[];
  cursorWork: LegislationCursorWork | undefined;
  representatives: RepresentativeRow[];
};

export const createLegislationHydrationMemo = (): LegislationHydrationMemo => ({
  rows: new Map(),
  representatives: new Map(),
  cursorWork: new Map(),
});

/** `legislationWorkRepresentativesQuery` read, one row per Work that has one. */
const readLegislationWorkRepresentatives = async (
  tx: LegislationReadTransaction,
  works: readonly LegislationWorkRef[],
  body: SearchLegislationBody,
): Promise<RepresentativeRow[]> => {
  const unique = new Map(
    works.map((work) => [
      legislationWorkRefKey(work),
      { sourceId: work.sourceId, eli: work.eli, language: work.language },
    ]),
  );
  if (unique.size === 0) {
    return [];
  }
  return executedRows(
    await tx.execute(
      legislationWorkRepresentativesQuery({
        works: [...unique.values()],
        body,
      }),
    ),
  ).flatMap((row) => (isRecord(row) ? [representativeRow(row)] : []));
};

/**
 * Above every blended score a scanned version can reach: a lexical score is
 * at most 1, so a named Work placed here outranks every hit the scan finds.
 */
const NAMED_WORK_SCORE_FLOOR = stableBlendUpperBound(1) + 1;

type LegislationCandidateRowsOptions = {
  ids: SafeId<"legislationDocument">[];
  generation: string;
  body: SearchLegislationBody;
};

export const legislationCandidateRowsStatement = (
  tx: LegislationReadTransaction,
  { ids, generation, body }: LegislationCandidateRowsOptions,
) => {
  const fields = {
    id: legislationDocuments.id,
    sourceId: legislationDocuments.sourceId,
    eli: legislationDocuments.eli,
    slug: legislationDocuments.slug,
    title: legislationDocuments.title,
    country: legislationDocuments.country,
    language: legislationDocuments.language,
    documentType: legislationDocuments.documentType,
    statusValue: legislationStatusToday(documentRef, searchClaims(body)).as(
      "status_value",
    ),
    effectiveDate: legislationDocuments.effectiveDate,
    versionValidFrom: legislationDocuments.versionValidFrom,
    versionValidTo: legislationDocuments.versionValidTo,
    sourceUrl: legislationDocuments.sourceUrl,
    citationAuthority: legislationDocuments.citationAuthority,
    canRecur: legislationCorpusWorkCanRecur(generation).as("can_recur"),
    // The copy a page's snippet is read from.
    appliedRevision:
      legislationCorpusAppliedRevision(generation).as("applied_revision"),
  };
  const withClaims = {
    ...fields,
    claimCutoff: legislationDocuments.claimCutoff,
    windowDispositionBasis: legislationDocuments.windowDispositionBasis,
  };
  const eligibleRows = tx
    .select(searchClaims(body) === "none" ? fields : withClaims)
    .from(legislationDocuments)
    .innerJoin(
      legislationSources,
      eq(legislationSources.id, legislationDocuments.sourceId),
    )
    .where(
      allOf([
        inArray(legislationDocuments.id, ids),
        ...legislationRequestFilters(body),
        servedLegislationCorpusProjection(generation, ids),
      ]),
    )
    // Bounds the content branch and keeps its subplans behind eligibility.
    .limit(ids.length)
    .as("eligible_legislation");
  return tx
    .select({ id: legislationDocuments.id, row: getColumns(eligibleRows) })
    .from(legislationDocuments)
    .leftJoin(eligibleRows, eq(legislationDocuments.id, eligibleRows.id))
    .where(inArray(legislationDocuments.id, ids))
    .limit(ids.length);
};

export const readLegislationCandidateRows = async (
  tx: LegislationReadTransaction,
  options: LegislationCandidateRowsOptions,
) =>
  partitionCorpusRehydration({
    ids: options.ids,
    records: await legislationCandidateRowsStatement(tx, options),
  });

const readCursorWork = async (
  tx: LegislationReadTransaction,
  cursorId: string,
  hydration: LegislationHydrationMemo,
): Promise<LegislationCursorWork | undefined> => {
  const known = hydration.cursorWork.get(cursorId);
  if (known !== undefined) {
    return known ?? undefined;
  }
  const [work] = await tx
    .select({
      sourceId: legislationDocuments.sourceId,
      eli: legislationDocuments.eli,
      language: legislationDocuments.language,
    })
    .from(legislationDocuments)
    .where(
      eq(legislationDocuments.id, toSafeId<"legislationDocument">(cursorId)),
    );
  hydration.cursorWork.set(cursorId, work ?? null);
  return work;
};

/** Reads the representatives of the `works` this request has not read yet. */
const readMemoizedWorkRepresentatives = async (
  tx: LegislationReadTransaction,
  works: readonly LegislationWorkRef[],
  body: SearchLegislationBody,
  hydration: LegislationHydrationMemo,
): Promise<void> => {
  const unread = works.filter(
    (work) => !hydration.representatives.has(legislationWorkRefKey(work)),
  );
  if (unread.length > 0) {
    const read = await readLegislationWorkRepresentatives(tx, unread, body);
    for (const work of unread) {
      hydration.representatives.set(legislationWorkRefKey(work), null);
    }
    for (const row of read) {
      hydration.representatives.set(legislationWorkRefKey(row), row);
    }
  }
};

/** The representatives of `works` the request has read, one per Work. */
const memoizedWorkRepresentatives = (
  works: readonly LegislationWorkRef[],
  hydration: LegislationHydrationMemo,
): RepresentativeRow[] =>
  [...new Set(works.map((work) => legislationWorkRefKey(work)))].flatMap(
    (key) => {
      const row = hydration.representatives.get(key);
      return row === null || row === undefined ? [] : [row];
    },
  );

type RankHydratedLegislationOptions = {
  read: HydratedLegislationCandidates;
  generation: string;
  ranking: "authority" | "lexical";
  excludedWorkTokens: readonly string[] | undefined;
  /** The candidates ranked by their applied copy (`selectAppliedCandidates`). */
  selectApplied: (
    appliedById: ReadonlyMap<string, CorpusAppliedProjection>,
  ) => readonly { id: string; score: number }[];
};

/** The ranking of what `read` holds: rows, named Works, cursor Work. */
const rankHydratedLegislation = ({
  read,
  generation,
  ranking,
  excludedWorkTokens,
  selectApplied,
}: RankHydratedLegislationOptions) => {
  const byId = new Map<string, LegislationSearchRow>(
    read.rows.map((row) => [String(row.id), row]),
  );
  const authorityById = new Map(
    read.rows.map((row) => [String(row.id), row.citationAuthority]),
  );
  const appliedById = new Map<string, CorpusAppliedProjection>();
  const manifest = requireCorpusIndexManifest("legislation", generation);
  for (const { id, appliedRevision } of read.rows) {
    if (appliedRevision !== null) {
      appliedById.set(
        String(id),
        corpusAppliedProjection(manifest, appliedRevision),
      );
    }
  }
  const revisionById = new Map(
    [...appliedById].map(([id, { revision }]) => [id, revision]),
  );
  const appliedCandidates = selectApplied(appliedById);
  const rankedCandidates =
    ranking === "authority"
      ? blendStableCitationAuthority({
          candidates: appliedCandidates,
          authorityById,
        })
      : appliedCandidates.map(({ id, score }) => ({
          id,
          score,
          lexicalScore: score,
          citationAuthority: 0,
        }));
  const ranked = rankedCandidates.flatMap((hit) => {
    const row = byId.get(hit.id);
    return row === undefined
      ? []
      : [{ ...hit, work: legislationWorkRefKey(row) }];
  });
  const representatives = new Map<string, LegislationWorkRepresentative>();
  for (const { isCurrent, ...row } of read.representatives) {
    byId.set(String(row.id), row);
    representatives.set(legislationWorkRefKey(row), {
      id: String(row.id),
      isCurrent,
    });
  }

  const collapsed = collapseLegislationHitsByWork({
    ranked,
    representatives,
    // Named Works that apply today are placed first; a name only repealed or
    // not-yet-effective acts carry still places those.
    namedWorks: pinnedLegislationWorks(
      read.named.map((work) => legislationWorkRefKey(work)),
      representatives,
    ),
    namedScoreFloor: NAMED_WORK_SCORE_FLOOR,
    excludedWork:
      read.cursorWork === undefined
        ? null
        : legislationWorkRefKey(read.cursorWork),
    excludedWorkTokens: new Set(excludedWorkTokens),
  });

  const recurringTokens = new Set([
    ...read.rows
      .filter((row) => row.canRecur)
      .map((row) => corpusSearchGroupToken(legislationWorkRefKey(row))),
    // Named Works are inserted independently of physical matches on every page.
    ...read.named.map((work) =>
      corpusSearchGroupToken(legislationWorkRefKey(work)),
    ),
    ...(read.cursorWork === undefined
      ? []
      : [corpusSearchGroupToken(legislationWorkRefKey(read.cursorWork))]),
  ]);

  // A work is shown as its representative version, and a named work is
  // placed outright: neither stands on a scanned copy, and neither shows
  // an excerpt.
  const selectedIds = new Set(appliedCandidates.map(({ id }) => id));
  return {
    context: { byId },
    revisionById,
    ranked: collapsed.ranked,
    placedWithoutCopy: new Set(
      collapsed.ranked.flatMap(({ id }) => (selectedIds.has(id) ? [] : [id])),
    ),
    groups: collapsed.workTokens.filter((token) => recurringTokens.has(token)),
  };
};

/**
 * The production corpus-index rehydration query, exported so the reader-role
 * suite executes this exact query surface under SET ROLE.
 *
 * The matched versions are read back and blended, then folded to one hit per
 * Work (`collapseLegislationHitsByWork`), each shown as the version that
 * applies today, with the Works the query names first.
 */
export const rehydrateLegislationCandidates = async ({
  body,
  candidates,
  selectAppliedCandidates,
  generation,
  legislationDb,
  cursorId,
  namedWorks,
  excludedWorkTokens,
  ranking = "authority",
  lazy,
  hitDispositions = createCorpusHitDispositionCounter(),
  readCandidateRows = readLegislationCandidateRows,
  observeStage = async (_stage, operation) => await operation(),
  hydration = createLegislationHydrationMemo(),
}: RehydrateLegislationCandidatesOptions) => {
  const ids = [
    ...new Set(
      candidates.map((candidate) =>
        toSafeId<"legislationDocument">(candidate.id),
      ),
    ),
  ];
  /** The candidates' rows this request has read, in candidate order. */
  const knownRows = () =>
    ids.flatMap((id) => {
      const row = hydration.rows.get(id);
      return row === null || row === undefined ? [] : [row];
    });

  const rankRead = (read: HydratedLegislationCandidates) =>
    rankHydratedLegislation({
      read,
      generation,
      ranking,
      excludedWorkTokens,
      selectApplied: (appliedById) =>
        selectAppliedCandidates === undefined
          ? candidates
          : selectAppliedCandidates(appliedById),
    });

  const read = await observeStage(
    "candidate_hydration",
    async () =>
      await legislationDb(async (tx) => {
        const readRows = async (
          rowIds: readonly SafeId<"legislationDocument">[],
        ) => {
          const unreadIds = rowIds.filter((id) => !hydration.rows.has(id));
          if (unreadIds.length === 0) {
            return;
          }
          const candidateRead = await readCandidateRows(tx, {
            ids: unreadIds,
            generation,
            body,
          });
          recordCorpusRehydrationDispositions(
            candidateRead.dispositions,
            hitDispositions,
          );
          for (const id of unreadIds) {
            hydration.rows.set(id, null);
          }
          for (const row of candidateRead.rows) {
            hydration.rows.set(String(row.id), row);
          }
        };
        const named =
          namedWorks ??
          (await readNamedLegislationWorks(tx, {
            query: body.query,
            country: body.jurisdiction,
          }));
        const cursorWork =
          cursorId === undefined || !isUuid(cursorId)
            ? undefined
            : await readCursorWork(tx, cursorId, hydration);
        const readKnownRepresentatives = async () => {
          await readMemoizedWorkRepresentatives(
            tx,
            [...knownRows(), ...named],
            body,
            hydration,
          );
        };
        const hydrated = (): HydratedLegislationCandidates => {
          const rows = knownRows();
          return {
            rows,
            named,
            cursorWork,
            representatives: memoizedWorkRepresentatives(
              [...rows, ...named],
              hydration,
            ),
          };
        };
        if (lazy === undefined) {
          await readRows(ids);
          await readKnownRepresentatives();
          return { ...hydrated(), settled: undefined };
        }
        // Rows earlier rounds read rank without a read; the rest are read in
        // order of their upper score until the page is settled.
        await readKnownRepresentatives();
        const admitted = await admitLazily({
          candidateIds: ids,
          upperScoreById: lazy.scannedUpperScores((_fields, lexicalScore) =>
            ranking === "authority"
              ? stableBlendUpperBound(lexicalScore)
              : lexicalScore,
          ),
          isKnown: (id) => hydration.rows.has(id),
          probe: async (probeIds) => {
            const probed = new Set(probeIds);
            await readRows(ids.filter((id) => probed.has(id)));
            await readKnownRepresentatives();
          },
          rankKnown: () => rankRead(hydrated()).ranked,
          demand: lazy.demand,
          // A Work is shown as its representative, not as a candidate.
          folds: true,
        });
        if (admitted.exhausted) {
          // A probe reads every id it is given, so the last one leaves none.
          return panic("Lazy statute admission left candidates unread");
        }
        if (admitted.complete) {
          return { ...hydrated(), settled: undefined };
        }
        // A Work is shown as its representative. When that version is a
        // candidate of this round, its row is read as the eager read reads
        // it: the page's excerpt comes from its applied copy. Unread, it
        // ranks below every settled entry, so it joins its Work without
        // moving one.
        const shown = new Set(admitted.ranked.map(({ id }) => id));
        await readRows(ids.filter((id) => shown.has(id)));
        await readKnownRepresentatives();
        return {
          ...hydrated(),
          settled: { entries: admitted.ranked.length, units: admitted.units },
        };
      }),
    () => ({ candidateCount: candidates.length }),
  );

  return await observeStage(
    "work_collapse_ranking",
    () => {
      const ranked = rankRead(read);
      // The ranking over the same known rows the settled prefix was cut from.
      return read.settled === undefined
        ? ranked
        : {
            ...ranked,
            ranked: ranked.ranked.slice(0, read.settled.entries),
            partial: { units: read.settled.units },
          };
    },
    (value) =>
      value === undefined ? {} : { resultCount: value.ranked.length },
  );
};

/** A named Work placed first on the Postgres path, with its keyset key. */
type PinnedLegislationWork = LegislationWorkRef & {
  /** The version the Work is shown as; also its keyset id. */
  keyId: SafeId<"legislationDocument">;
  score: number;
};

/**
 * Above every score the Postgres ranking gives a matched version (a text
 * rank plus a bounded authority term), so a named Work placed here comes
 * first on the Postgres path as it does on the corpus path.
 */
const PG_NAMED_WORK_SCORE_FLOOR = 1_000_000;

type LegislationSearchHitsOptions = {
  body: SearchLegislationBody;
  configs: readonly FtsSearchConfig[];
  limit: number;
  parsedCursor: SearchCursor | null;
  /** Named Works, placed by their pinned scores instead of their matches. */
  pinned: readonly PinnedLegislationWork[];
};

/**
 * The Postgres search's one statement: a page of acts plus one row that says
 * whether another page follows. Exported so the reader-role suite executes
 * this exact statement under SET ROLE.
 *
 * One row per Work: every matching version is scored, and each Work keeps its
 * best-scoring version (`DISTINCT ON` the Work key), which is the row's
 * keyset key. A named Work is placed by its pinned score and keyed by the
 * version it is shown as, and none of its matched versions stands for it
 * again. The list the keyset walks therefore holds each Work once, in an
 * order that depends on the stored rows and the query alone, so no page can
 * repeat an act another page showed.
 */
export const readLegislationSearchHits = definePublicLawSharedQuery(
  PUBLIC_LAW_SHARED_QUERY.legislationSearchHits,
  async (
    tx: LegislationReadTransaction,
    {
      body,
      configs,
      limit,
      parsedCursor,
      pinned,
    }: LegislationSearchHitsOptions,
  ): Promise<RawRow[]> => {
    const ftsSearch = buildPgFtsSearchSql({
      configs,
      query: body.query,
      refs: {
        language: sql`sd.language`,
        regconfig: sql`sd.regconfig`,
        vector: sql`sd.tsv`,
      },
    });

    const claims = searchClaims(body);
    const statusTodayAtD = legislationStatusToday(
      legislationVersionRowAt("d"),
      claims,
    );
    const filters = sql`
    ${body.jurisdiction ? sql`AND d.country = ${body.jurisdiction}` : sql``}
    ${body.documentType ? sql`AND d.document_type = ${body.documentType}` : sql``}
    ${body.status ? sql`AND ${statusTodayAtD} = ${body.status}` : sql``}
    ${body.source ? sql`AND d.source_id = ${body.source}` : sql``}
    ${body.language ? sql`AND d.language = ${body.language}` : sql``}
    ${body.dateFrom ? sql`AND d.effective_date >= ${body.dateFrom}` : sql``}
    ${body.dateTo ? sql`AND d.effective_date <= ${body.dateTo}` : sql``}
  `;

    const scoreExpr = blendedRankSql({
      authority: sql`d.citation_authority`,
      courtStanding: noCourtStandingSql(),
      lexicalRank: ftsSearch.rank,
    });
    // One key for the ORDER BY and the cursor predicate alike: keyset
    // pagination is only stable while the two are the same expression.
    const cursorFilter = parsedCursor
      ? sql`WHERE (works.score, works.key_id) < (${parsedCursor.score}::float8, ${parsedCursor.id}::uuid)`
      : sql``;

    const pinnedPayload =
      pinned.length === 0
        ? null
        : JSON.stringify(
            pinned.map((work) => ({
              source_id: work.sourceId,
              eli: work.eli,
              language: work.language,
              key_id: work.keyId,
              score: work.score,
            })),
          );
    const pinnedWorks =
      pinnedPayload === null
        ? sql``
        : sql`
      UNION ALL
      SELECT pinned.key_id, pinned.source_id, pinned.eli, pinned.language,
        pinned.score, false AS matched
      FROM jsonb_to_recordset(${pinnedPayload}::text::jsonb)
        AS pinned(source_id uuid, eli varchar, language varchar, key_id uuid, score float8)`;
    const notPinned =
      pinnedPayload === null
        ? sql``
        : sql`WHERE NOT EXISTS (
          SELECT 1
          FROM jsonb_to_recordset(${pinnedPayload}::text::jsonb)
            AS pinned(source_id uuid, eli varchar, language varchar, key_id uuid, score float8)
          WHERE pinned.source_id = best.source_id
            AND pinned.eli = best.eli
            AND pinned.language = best.language
        )`;

    const result = await tx.execute(sql`
    WITH matched AS (
      SELECT sd.document_id, d.source_id, d.eli, d.language,
        ${scoreExpr} AS score
      FROM legislation_search_documents sd
      JOIN legislation_documents d ON d.id = sd.document_id
      JOIN legislation_sources
        ON legislation_sources.id = d.source_id
       AND ${redistributableLegislationSource}
      WHERE ${ftsSearch.predicate}
        AND ${publishedLegislationCountryFor(sql`d.country`, "search")}
        AND sd.retry_after IS NULL
        AND ${notWithdrawn(legislationVersionRowAt("d"))}
        AND ${legislationSearchWindow(legislationVersionRowAt("d"), body)}
        ${filters}
    ),
    best AS (
      SELECT DISTINCT ON (source_id, eli, language)
        document_id, source_id, eli, language, score
      FROM matched
      ORDER BY source_id, eli, language, score DESC, document_id DESC
    ),
    works AS (
      SELECT best.document_id AS key_id, best.source_id, best.eli,
        best.language, best.score, true AS matched
      FROM best
      ${notPinned}
      ${pinnedWorks}
    ),
    page AS (
      SELECT
        works.*,
        ROW_NUMBER() OVER (ORDER BY works.score DESC, works.key_id DESC) AS page_row
      FROM works
      ${cursorFilter}
      ORDER BY works.score DESC, works.key_id DESC
      LIMIT ${limit + 1}
    )
    SELECT
      page.key_id AS document_id,
      page.source_id,
      page.score,
      page.matched,
      d.eli,
      d.slug,
      d.title,
      d.country,
      d.language,
      d.document_type,
      ${statusTodayAtD} AS status,
      d.effective_date::text AS effective_date,
      d.version_valid_from::text AS version_valid_from,
      d.version_valid_to::text AS version_valid_to,${claims === "none" ? sql`` : sql` d.claim_cutoff::text AS claim_cutoff, d.window_disposition_basis,`}
      d.source_url,
      CASE WHEN page.matched AND page.page_row <= ${limit} THEN ts_headline(
        ${headlineRegconfig},
        left(
          coalesce(nullif(d.fulltext, ''), sd.searchable_text),
          ${LIMITS.searchHeadlineDocumentMaxChars}
        ),
        ${ftsSearch.headlineQuery},
        ${TS_HEADLINE_CONFIG}
      ) END AS headline
    FROM page
    JOIN legislation_documents d ON d.id = page.key_id
    LEFT JOIN legislation_search_documents sd ON sd.document_id = page.key_id
    ORDER BY page.score DESC, page.key_id DESC
  `);
    return executedRows(result).flatMap((row) => (isRecord(row) ? [row] : []));
  },
);

/** A Postgres page row: the Work's keyset key and its matched version. */
type PgWorkRow = {
  keyId: SafeId<"legislationDocument">;
  work: LegislationWorkRef;
  score: number;
  matched: boolean;
  version: LegislationSearchRow;
  headline: string | null;
};

const pgWorkRow = (row: RawRow): PgWorkRow => {
  const keyId = toSafeId<"legislationDocument">(
    requireString(row, "document_id"),
  );
  const version = searchRow(row, keyId);
  const { sourceId, eli, language } = version;
  return {
    keyId,
    work: { sourceId, eli, language },
    score: Number(row["score"]) || 0,
    matched: row["matched"] === true,
    version,
    headline: toNullableString(row["headline"]),
  };
};

/**
 * The Postgres path of the same contract the corpus path keeps: one hit per
 * act, shown as the version that applies today, the acts the query names
 * first, and pages that never repeat an act. The collapse is in SQL
 * (`readLegislationSearchHits`); the named Works, the version each act is
 * shown as and the pin order come from the helpers the corpus path uses.
 */
const pgSearch = async (
  body: SearchLegislationBody,
  parsedCursor: SearchCursor | null,
  legislationDb: LegislationReadDb,
  dependencies: SearchLegislationDependencies,
): Promise<{
  hits: LegislationHit[];
  nextCursor: string | null;
  paginationOutcome: SearchPaginationOutcome;
  reach: SearchPageReach;
}> => {
  const limit = normalizeTenantPageLimit(
    body.limit ?? LIMITS.caseLawSearchPageSizeDefault,
  );
  const configs = await (
    dependencies.loadSearchConfigs ?? loadPublicFtsSearchConfigs
  )();

  const read = await legislationDb(async (tx) => {
    const named = await readNamedLegislationWorks(tx, {
      query: body.query,
      country: body.jurisdiction,
    });
    const namedRepresentatives = await readLegislationWorkRepresentatives(
      tx,
      named,
      body,
    );
    const namedByKey = new Map(
      namedRepresentatives.map((row) => [legislationWorkRefKey(row), row]),
    );
    const pinnedKeys = pinnedLegislationWorks(
      named.map((work) => legislationWorkRefKey(work)),
      new Map(
        namedRepresentatives.map((row) => [
          legislationWorkRefKey(row),
          { id: String(row.id), isCurrent: row.isCurrent },
        ]),
      ),
    );
    const pinned = pinnedKeys.flatMap((key, index): PinnedLegislationWork[] => {
      const representative = namedByKey.get(key);
      return representative === undefined
        ? []
        : [
            {
              sourceId: representative.sourceId,
              eli: representative.eli,
              language: representative.language,
              keyId: representative.id,
              score: pinnedLegislationWorkScore(
                PG_NAMED_WORK_SCORE_FLOOR,
                index,
                pinnedKeys.length,
              ),
            },
          ];
    });
    const rows = (
      await readLegislationSearchHits(tx, {
        body,
        configs,
        limit,
        parsedCursor,
        pinned,
      })
    ).map((row) => pgWorkRow(row));
    const pageRows = rows.slice(0, limit);
    const representatives = await readLegislationWorkRepresentatives(
      tx,
      pageRows.filter((row) => row.matched).map((row) => row.work),
      body,
    );
    return {
      hasMore: rows.length > limit,
      pageRows,
      representatives: [...namedRepresentatives, ...representatives],
    };
  });

  const representativeByWork = new Map<
    string,
    (typeof read.representatives)[number]
  >();
  for (const row of read.representatives) {
    representativeByWork.set(legislationWorkRefKey(row), row);
  }
  const lastRow = read.pageRows.at(-1);
  const nextCursor =
    read.hasMore && lastRow
      ? encodeCorpusSearchCursor({
          score: lastRow.score,
          id: lastRow.keyId,
          windowStart: 0,
          dictionary: NO_EXPANSION_DICTIONARY_IDENTITY,
          sort: DEFAULT_SEARCH_SORT,
          target: null,
          phase: {
            type: "strict",
            fingerprint: legislationQueryFingerprint(body),
            generation: null,
          },
        })
      : null;

  const hits = read.pageRows.map((row): LegislationHit => {
    const representative = representativeByWork.get(
      legislationWorkRefKey(row.work),
    );
    const shownId = row.matched
      ? shownLegislationVersionId(
          row.keyId,
          representative === undefined
            ? undefined
            : {
                id: String(representative.id),
                isCurrent: representative.isCurrent,
              },
        )
      : row.keyId;
    const shown =
      shownId === row.keyId || representative === undefined
        ? row.version
        : representative;
    // The matched version's excerpt is shown only under that version: another
    // version's wording may not contain it.
    const headline = shown.id === row.keyId ? row.headline : null;
    return projectSearchRow({
      row: shown,
      matchType: "strict",
      headline: headline ? escapeAndHighlight(headline) : null,
      score: row.score,
    });
  });
  return {
    hits,
    nextCursor,
    paginationOutcome: SEARCH_PAGINATION_COMPLETE,
    reach: SEARCH_PAGE_REACH.REACHED,
  };
};

export const legislationQueryFingerprint = (
  body: SearchLegislationBody,
): string =>
  hashSha256Hex(
    JSON.stringify([
      "legislation",
      body.query,
      body.jurisdiction ?? null,
      body.documentType ?? null,
      body.status ?? null,
      body.source ?? null,
      body.language ?? null,
      body.dateFrom ?? null,
      body.dateTo ?? null,
      body.asOf ?? null,
    ]),
  );

type ProjectSearchRowOptions = {
  row: LegislationSearchRow;
  matchType: CorpusSearchPhase["type"];
  headline: string | null;
  score: number;
};

const projectSearchRow = ({
  row,
  matchType,
  headline,
  score,
}: ProjectSearchRowOptions): LegislationHit => ({
  match: { type: matchType },
  documentId: row.id,
  eli: row.eli,
  slug: row.slug,
  title: row.title,
  country: row.country,
  language: row.language,
  documentType: toNullableString(row.documentType),
  status: row.statusValue,
  effectiveDate: toNullableString(row.effectiveDate),
  versionValidFrom: toNullableString(row.versionValidFrom),
  claimCutoff: row.claimCutoff ?? null,
  windowDispositionBasis: row.windowDispositionBasis ?? null,
  versionValidTo: toNullableString(row.versionValidTo),
  sourceUrl: toNullableString(row.sourceUrl),
  headline,
  score,
});

/**
 * A search as the handler takes it: the public body, and what the caller
 * shows of each hit (`legalSearchReads`). The public search names none and
 * answers every field; the order and the cursors are the same under every
 * projection.
 */
export type SearchLegislationRequest = SearchLegislationBody & {
  projection?: LegalSearchProjection;
};

type CorpusLegislationSearchOptions = {
  body: SearchLegislationRequest;
  parsedCursor: CorpusSearchCursor | null;
  legislationDb: LegislationReadDb;
  observer: RegistryRequestObservation;
  serving: ServingCorpusIndexGeneration;
  hitDispositions: CorpusHitDispositionCounter;
  observeStage: ObserveLegislationStage;
  now: () => number;
  recordIndexScan: (
    scan: IndexScanTiming,
    outcome: RequestStageOutcome,
  ) => void;
  reads: CorpusLegislationReadDependencies;
  signal: AbortSignal | undefined;
};

type CorpusLegislationSearchResult = {
  hits: LegislationHit[];
  nextCursor: string | null;
  paginationOutcome: SearchPaginationOutcome;
  reach: SearchPageReach;
};

/** A query with no word to search for, which nothing can match. */
const emptyCorpusSearchResult = (): CorpusLegislationSearchResult => ({
  hits: [],
  nextCursor: null,
  paginationOutcome: SEARCH_PAGINATION_COMPLETE,
  reach: SEARCH_PAGE_REACH.REACHED,
});

type IndexScanTiming = {
  durationMs: number;
  candidateCount: number;
  rounds: number;
};

// Index time is everything the page read spends outside the ranking callback,
// so it pauses while candidates hydrate and rank, and the open interval is
// closed when the read settles, including a read that fails mid-round.
const createIndexRecorder = ({
  now,
  emit,
}: {
  now: () => number;
  emit: (scan: IndexScanTiming, outcome: RequestStageOutcome) => void;
}) => {
  const scan: IndexScanTiming = { durationMs: 0, candidateCount: 0, rounds: 0 };
  let rejectionAttribution:
    { type: "page_read" } | { type: "ranking_callback" } = {
    type: "page_read",
  };
  let openedAt: number | undefined = now();
  const closeInterval = () => {
    if (openedAt !== undefined) {
      scan.durationMs += now() - openedAt;
      openedAt = undefined;
    }
  };
  return {
    pause: (candidateCount: number) => {
      closeInterval();
      scan.candidateCount += candidateCount;
      scan.rounds += 1;
      return () => {
        openedAt = now();
      };
    },
    recordRankingCallbackRejection: () => {
      rejectionAttribution = { type: "ranking_callback" };
    },
    settle: (outcome: RequestStageOutcome) => {
      closeInterval();
      emit(
        scan,
        outcome === "failed" && rejectionAttribution.type === "ranking_callback"
          ? "completed"
          : outcome,
      );
    },
  };
};

// The outcome is read from the same promise without re-throwing, so the
// caller's await still receives the original rejection unchanged.
const settleIndexRead = async <T>(
  pending: Promise<T>,
  recorder: ReturnType<typeof createIndexRecorder>,
) => {
  const [settlement] = await Promise.allSettled([pending]);
  recorder.settle(settlement.status === "fulfilled" ? "completed" : "failed");
  return await pending;
};

const attributeRankingCallbackRejection = async <T>(
  pending: Promise<T>,
  recorder: ReturnType<typeof createIndexRecorder>,
) => {
  const [settlement] = await Promise.allSettled([pending]);
  if (settlement.status === "rejected") {
    recorder.recordRankingCallbackRejection();
  }
  return await pending;
};

type ReadCorpusPhaseOptions = {
  active: CorpusSearchPhase;
  pageLimit: number;
  cursor: SearchCursor | null;
};

/**
 * The relaxed read fills the last places of a page from one round, ranked by
 * the engine alone: its rows are read only until those places are settled,
 * not one per candidate of the round.
 */
const lazyRankingOf = (
  phase: CorpusSearchPhase,
  {
    demand,
    scannedUpperScores,
  }: {
    demand?: CorpusRankingDemand | undefined;
    scannedUpperScores: CorpusScannedUpperScores;
  },
) =>
  phase.type === "relaxed" && demand !== undefined
    ? { demand, scannedUpperScores }
    : undefined;

/** Where the relaxed phase starts behind a strict page: before every hit. */
const RELAXED_PHASE_START: SearchCursor = {
  score: Number.MAX_VALUE,
  id: "00000000-0000-0000-0000-000000000000",
  sort: DEFAULT_SEARCH_SORT,
  windowStart: 0,
};

/** The Works the query names, read once per request for the strict phase. */
const readRequestNamedWorks = async (
  legislationDb: LegislationReadDb,
  reads: CorpusLegislationReadDependencies,
  body: SearchLegislationBody,
) =>
  await legislationDb(
    async (tx) =>
      await reads.readNamedWorks(tx, {
        query: body.query,
        country: body.jurisdiction,
      }),
  );

const corpusIndexSearch = async ({
  body,
  parsedCursor,
  legislationDb,
  observer,
  serving,
  hitDispositions,
  observeStage,
  now,
  recordIndexScan,
  reads,
  signal,
}: CorpusLegislationSearchOptions): Promise<CorpusLegislationSearchResult> => {
  const limit = normalizeTenantPageLimit(
    body.limit ?? LIMITS.caseLawSearchPageSizeDefault,
  );
  const { generation, cluster } = serving;
  const indexId = body.jurisdiction
    ? corpusIndexId(generation, body.jurisdiction)
    : corpusIndexPattern(generation);
  const fingerprint = legislationQueryFingerprint(body);
  const phase: CorpusSearchPhase = parsedCursor?.phase ?? {
    type: "strict",
    fingerprint,
    generation,
  };
  // Shared by both phases: a relaxed pass rescans the strict pass's Works.
  const hydration = createLegislationHydrationMemo();
  const namedWorks =
    phase.type === "relaxed"
      ? []
      : await readRequestNamedWorks(legislationDb, reads, body);

  const readPhase = async ({
    active,
    pageLimit,
    cursor,
  }: ReadCorpusPhaseOptions) => {
    const query = corpusQueryNow(body, generation, active.type);
    if (query === null) {
      return null;
    }
    const strictWorkTokens =
      active.type === "relaxed" ? active.strictWorkTokens : [];
    const indexTiming = createIndexRecorder({ now, emit: recordIndexScan });
    const pending = reads.readPage({
      hitDispositions,
      observer,
      signal,
      cluster,
      indexId,
      query,
      limit: pageLimit,
      order: RELEVANCE_ORDER,
      // Avoid returning full stored text for up to 300 whole-statute hits a round.
      scanTransport: SCORED_SCAN_TRANSPORT,
      parsedCursor: cursor,
      ...(active.type === "relaxed"
        ? {
            maxRounds: 1,
          }
        : {}),
      // No excerpt, no highlight request: the page's order and cursor are
      // the scan's either way.
      snippetFields: legalSearchReads(body.projection).excerpts ? ["text"] : [],
      projectionRevisionField: requireCorpusIndexManifest(
        "legislation",
        generation,
      ).projection.projectionRevisionField,
      hitSplitFields: corpusIndexHitSplitFields(
        requireCorpusIndexManifest("legislation", generation),
      ),
      extractId: extractCorpusDocumentId,
      extractSnippet: extractCorpusSnippet,
      unseenScoreUpperBound:
        active.type === "strict" ? stableBlendUpperBound : (score) => score,
      // The scan names what earlier windows showed: a page may read past
      // windows the request's own cursor never named.
      rankCandidates: async (candidates, scope) => {
        const { excludedGroups, selectAppliedCandidates, shownHitId } = scope;
        const resumeIndexTiming = indexTiming.pause(candidates.length);
        const pendingRanking = rehydrateLegislationCandidates({
          hitDispositions,
          body,
          candidates,
          selectAppliedCandidates,
          generation,
          legislationDb,
          cursorId: shownHitId,
          namedWorks: active.type === "strict" ? namedWorks : [],
          excludedWorkTokens: [...strictWorkTokens, ...excludedGroups],
          ranking: active.type === "strict" ? "authority" : "lexical",
          lazy: lazyRankingOf(active, scope),
          observeStage,
          readCandidateRows: reads.readCandidateRows,
          hydration,
        });
        const ranked = await attributeRankingCallbackRejection(
          pendingRanking,
          indexTiming,
        );
        resumeIndexTiming();
        return ranked;
      },
    });
    return await settleIndexRead(pending, indexTiming);
  };

  type PhasePage = NonNullable<Awaited<ReturnType<typeof readPhase>>>;
  const hitsOf = (
    page: PhasePage,
    active: CorpusSearchPhase,
  ): LegislationHit[] =>
    page.pageRanked.flatMap((hit) => {
      const row = page.context.byId.get(hit.id);
      if (row === undefined) {
        return panic("Ranked legislation hit has no hydrated row");
      }
      return [
        projectSearchRow({
          row,
          matchType: active.type,
          headline: page.snippetById.get(hit.id) ?? null,
          score: hit.score,
        }),
      ];
    });
  const cursorOf = (
    page: PhasePage,
    active: CorpusSearchPhase,
  ): string | null =>
    page.nextCursor === null
      ? null
      : encodeCorpusSearchCursor({
          ...page.nextCursor,
          dictionary: NO_EXPANSION_DICTIONARY_IDENTITY,
          target: null,
          phase: active,
        });
  const page = await readPhase({
    active: phase,
    pageLimit: limit,
    cursor: parsedCursor,
  });
  if (page === null) {
    return emptyCorpusSearchResult();
  }
  const hits = hitsOf(page, phase);
  // Only a strict scan that read every match lets partial ones follow: after
  // a stop, an act holding every word could be appended as a partial match,
  // and the stop itself would be lost behind the second pass's own end.
  if (
    phase.type === "relaxed" ||
    parsedCursor !== null ||
    hits.length >= limit ||
    searchPageEnd(page) !== SEARCH_PAGE_END.COMPLETE
  ) {
    return {
      hits,
      nextCursor: cursorOf(page, phase),
      paginationOutcome: page.paginationOutcome,
      reach: page.reach,
    };
  }
  const strictWorkTokens = [
    ...new Set(
      hits.map((hit) => {
        const row = page.context.byId.get(hit.documentId);
        return row === undefined
          ? panic("Strict legislation hit has no Work")
          : corpusSearchGroupToken(legislationWorkRefKey(row));
      }),
    ),
  ];
  const relaxed: CorpusSearchPhase = {
    type: "relaxed",
    fingerprint,
    generation,
    strictWorkTokens,
  };
  const extra = await readPhase({
    active: relaxed,
    pageLimit: limit - hits.length,
    cursor: RELAXED_PHASE_START,
  });
  if (extra === null) {
    return {
      hits,
      nextCursor: null,
      paginationOutcome: page.paginationOutcome,
      reach: page.reach,
    };
  }
  const pageHits = [...hits, ...hitsOf(extra, relaxed)];
  const nextCursor = cursorOf(extra, relaxed);
  return {
    hits: pageHits,
    nextCursor,
    paginationOutcome: searchPageOutcome({
      hitCount: pageHits.length,
      nextCursor,
      outcome: extra.paginationOutcome,
    }),
    reach: extra.reach,
  };
};

const runCorpusIndexSearch = async (
  options: CorpusLegislationSearchOptions,
  dependencies: SearchLegislationDependencies,
) => await (dependencies.corpusSearch ?? corpusIndexSearch)(options);

const defaultCorpusLegislationReads: CorpusLegislationReadDependencies = {
  readPage: readCorpusIndexSearchPage,
  readCandidateRows: readLegislationCandidateRows,
  readNamedWorks: readNamedLegislationWorks,
};

const corpusLegislationReadsOf = (
  dependencies: SearchLegislationDependencies,
): CorpusLegislationReadDependencies =>
  dependencies.corpusReads ?? defaultCorpusLegislationReads;

const projectSearchHits = (
  hits: LegislationHit[],
  dependencies: SearchLegislationDependencies,
  asOf: string | undefined,
) =>
  hits.map((hit) =>
    (dependencies.projectHit ?? projectLegislationSearchHit)(hit, asOf ?? null),
  );

/**
 * The serving legislation generation, or null under the pg-fts provider. No
 * serving generation is an error the handler answers with the retryable
 * search_index_unavailable 503.
 */
const readLegislationServingGeneration = async (
  legislationDb: LegislationReadDb,
  dependencies: SearchLegislationDependencies,
): Promise<
  Result<
    ServingCorpusIndexGeneration | null,
    CorpusServingGenerationAbsentError
  >
> => {
  if (
    (dependencies.provider ?? envBase.LEGAL_SEARCH_PROVIDER) !== "corpus-index"
  ) {
    return Result.ok(null);
  }
  return await legislationDb(
    async (tx) =>
      await (
        dependencies.readServingGeneration ?? readServingCorpusIndexGenerationTx
      )(tx, "legislation"),
  );
};

type AggregatedSearchStage = Extract<
  RequestStage,
  "index_scan" | "candidate_hydration" | "work_collapse_ranking"
>;

type AggregatedSearchStageCounts = {
  rounds: number;
  candidateCount: number;
  resultCount: number;
};

type EmitAggregatedSearchStage = (record: {
  stage: AggregatedSearchStage;
  durationMs: number;
  counts: AggregatedSearchStageCounts;
  outcome: RequestStageOutcome;
}) => void;

const createSearchStageAccumulator = (
  now: () => number,
  emit: EmitAggregatedSearchStage,
) => {
  const stages = new Map<
    AggregatedSearchStage,
    AggregatedSearchStageCounts & {
      durationMs: number;
      outcome: RequestStageOutcome;
    }
  >();
  const failedStages = new Set<RequestStage>();
  const valueFor = (stage: AggregatedSearchStage) =>
    stages.get(stage) ?? {
      durationMs: 0,
      rounds: 0,
      candidateCount: 0,
      resultCount: 0,
      outcome: "completed",
    };
  const observeStage: ObserveLegislationStage = async (
    stage,
    operation,
    counts,
  ) => {
    const startedAt = now();
    const pending = Promise.resolve().then(operation);
    const [settlement] = await Promise.allSettled([pending]);
    const fulfilled = settlement.status === "fulfilled";
    if (!fulfilled) {
      failedStages.add(stage);
    }
    const count = counts(fulfilled ? settlement.value : undefined);
    const accumulated = valueFor(stage);
    accumulated.durationMs += now() - startedAt;
    accumulated.rounds += 1;
    accumulated.candidateCount += count.candidateCount ?? 0;
    accumulated.resultCount += count.resultCount ?? 0;
    if (!fulfilled) {
      accumulated.outcome = "failed";
    }
    stages.set(stage, accumulated);
    const value = await pending;
    return value;
  };
  const recordIndexScan = (
    scan: IndexScanTiming,
    outcome: RequestStageOutcome,
  ) => {
    const stage = "index_scan";
    const accumulated = valueFor(stage);
    accumulated.durationMs += scan.durationMs;
    accumulated.rounds += scan.rounds;
    accumulated.candidateCount += scan.candidateCount;
    if (outcome === "failed") {
      accumulated.outcome = outcome;
    }
    stages.set(stage, accumulated);
  };
  const settle = () => {
    for (const stage of [
      "index_scan",
      "candidate_hydration",
      "work_collapse_ranking",
    ] as const) {
      const accumulated = stages.get(stage);
      if (accumulated !== undefined) {
        emit({
          stage,
          durationMs: accumulated.durationMs,
          counts: accumulated,
          outcome: accumulated.outcome,
        });
      }
      if (failedStages.has(stage)) {
        break;
      }
    }
    stages.clear();
  };
  return { observeStage, recordIndexScan, settle };
};

type LegislationSearchAnswer = Awaited<ReturnType<typeof runSearchLegislation>>;

/** Answers kept per process; a burst's length, as for case-law search. */
const LEGISLATION_SEARCH_ANSWERS_TTL_MS = 30 * 1000;
const LEGISLATION_SEARCH_ANSWERS_MAX_ENTRIES = 256;
const LEGISLATION_SEARCH_ANSWERS_MAX_BYTES = 16 * 1024 * 1024;

const legislationSearchAnswers =
  createPublicSearchAnswers<LegislationSearchAnswer>({
    limits: {
      maxEntries: LEGISLATION_SEARCH_ANSWERS_MAX_ENTRIES,
      maxBytes: LEGISLATION_SEARCH_ANSWERS_MAX_BYTES,
      ttlMs: LEGISLATION_SEARCH_ANSWERS_TTL_MS,
    },
    now: () => Temporal.Now.instant().epochMilliseconds,
  });

/**
 * The identity of a legislation search's answer: the request as normalized
 * for the caller's page limit and the generation it reads. As for case-law
 * search, no caller identity enters it, because the corpus is public.
 */
export const legislationSearchCoalescingKey = (
  { projection, ...body }: SearchLegislationRequest,
  serving: ServingCorpusIndexGeneration,
): string =>
  hashSha256Hex(
    canonicalCorpusJson({
      family: "legislation",
      ...(searchClaims(body) === "none"
        ? {}
        : {
            legalDay:
              body.jurisdiction === undefined
                ? CLAIM_CUTOFF_COUNTRIES.map(legalToday)
                : legalToday(body.jurisdiction),
          }),
      serving,
      request: {
        ...body,
        limit: normalizeTenantPageLimit(
          body.limit ?? LIMITS.caseLawSearchPageSizeDefault,
        ),
        // Answers of two projections differ in what they read, so neither is
        // kept for the other; naming the default is the default.
        projection: legalSearchProjectionOf(projection),
      },
    }),
  );

type SearchLegislationSuccess = v.InferOutput<
  typeof searchLegislationSuccessResponseSchema
>;

/** A statute hit's fields by the read that fills them; it states no words. */
type LegislationHitFieldsByRead = { excerpt: "headline"; words: never };

/** A statute search hit as a caller that named `Projection` receives it. */
export type LegislationSearchItem<
  Projection extends LegalSearchProjection = LegalSearchDefaultProjection,
> = {
  // One mapped object, not an intersection: the default projection's item is
  // then exactly the schema's.
  [
    Key in keyof SearchLegislationSuccess["items"][number] as Key extends LegalSearchUnreadFields<
      Projection,
      LegislationHitFieldsByRead
    >
      ? never
      : Key
  ]: SearchLegislationSuccess["items"][number][Key];
};

/**
 * A statute search's answer as a caller that named `Projection` receives it:
 * a field that projection did not read is absent, never a null that would
 * read as no excerpt found.
 */
export type LegislationSearchResult<
  Projection extends LegalSearchProjection = LegalSearchDefaultProjection,
> = {
  [Key in keyof SearchLegislationSuccess]: Key extends "items"
    ? LegislationSearchItem<Projection>[]
    : SearchLegislationSuccess[Key];
};

const LEGISLATION_RESULT_PROJECTIONS: {
  [Projection in LegalSearchProjection]: (
    response: SearchLegislationSuccess,
  ) => LegislationSearchResult<Projection> & {
    items: LegalSearchUnreadAbsent<Projection, LegislationHitFieldsByRead>[];
  };
} = {
  reading: (response) => response,
  preview: (response) => response,
  citation: ({ items, ...response }) => ({
    ...response,
    items: items.map(({ headline: _headline, ...item }) => item),
  }),
};

/**
 * A statute search, answered with what the caller's projection reads
 * (`body.projection`; the public search names none and receives every field).
 * The fields a projection did not read are absent from its answer and from
 * its type, so a caller that would read one does not compile.
 */
export const searchLegislationHandler = async <
  Projection extends LegalSearchProjection = LegalSearchDefaultProjection,
>(
  body: SearchLegislationRequest & { projection?: Projection },
  legislationDb: LegislationReadDb,
  observer: RegistryRequestObservation,
  dependencies: SearchLegislationDependencies = {},
): Promise<LegislationSearchHandlerAnswer<Projection>> => {
  const answer = await answerLegislationSearch(
    body,
    legislationDb,
    observer,
    dependencies,
  );
  return "items" in answer
    ? LEGISLATION_RESULT_PROJECTIONS[
        namedLegalSearchProjection(body.projection)
      ](answer)
    : answer;
};

/** Every answer a statute search gives before its projection. */
type UnprojectedLegislationSearchAnswer = Awaited<
  ReturnType<typeof answerLegislationSearch>
>;

/** What a caller that named `Projection` receives: its page, or a status. */
export type LegislationSearchHandlerAnswer<
  Projection extends LegalSearchProjection = LegalSearchDefaultProjection,
> =
  | Exclude<UnprojectedLegislationSearchAnswer, { items: unknown }>
  | LegislationSearchResult<Projection>;

const answerLegislationSearch = async (
  body: SearchLegislationRequest,
  legislationDb: LegislationReadDb,
  observer: RegistryRequestObservation,
  dependencies: SearchLegislationDependencies,
) => {
  // A continuation page is validated before any read, and an injected engine
  // or generation is a test's or script's own corpus: neither has an answer
  // to share.
  if (
    body.cursor !== undefined ||
    dependencies.corpusSearch !== undefined ||
    dependencies.readServingGeneration !== undefined
  ) {
    return await runSearchLegislation(
      body,
      legislationDb,
      observer,
      dependencies,
    );
  }
  const servingRead = await readLegislationServingGeneration(
    legislationDb,
    dependencies,
  );
  const run = async () =>
    await runSearchLegislation(body, legislationDb, observer, {
      ...dependencies,
      servingGeneration: servingRead,
    });
  if (Result.isError(servingRead) || servingRead.value === null) {
    return await run();
  }
  return await legislationSearchAnswers.search({
    key: legislationSearchCoalescingKey(body, servingRead.value),
    signal: dependencies.signal,
    cacheable: (answer) =>
      "items" in answer && isRepeatableSearchOutcome(answer.paginationOutcome),
    run,
  });
};

const attachExcerptScriptVersions = async (
  items: LegislationHit[],
  legislationDb: LegislationReadDb,
  projection: SearchLegislationRequest["projection"],
) => {
  // Both search backends can rank many more versions than they show.
  // Read the mark only for the final page's displayed excerpts.
  const excerptIds = legalSearchReads(projection).excerpts
    ? items.flatMap((hit) =>
        hit.headline ? [toSafeId<"legislationDocument">(hit.documentId)] : [],
      )
    : [];
  if (excerptIds.length > 0) {
    const versions = await legislationDb(
      async (tx) =>
        await tx
          .select({
            id: legislationDocuments.id,
            version: legislationDocuments.inlineScriptVersion,
          })
          .from(legislationDocuments)
          .innerJoin(
            legislationSources,
            eq(legislationSources.id, legislationDocuments.sourceId),
          )
          .where(
            allOf([
              inArray(legislationDocuments.id, excerptIds),
              publishedLegislationDocumentFor("search"),
            ]),
          ),
    );
    const byId = new Map(
      versions.map(({ id, version }) => [String(id), version]),
    );
    for (const hit of items) {
      const version = byId.get(hit.documentId);
      if (version) {
        hit.inlineScriptVersion = version;
      }
    }
  }
};

const runSearchLegislation = async (
  body: SearchLegislationRequest,
  legislationDb: LegislationReadDb,
  observer: RegistryRequestObservation,
  dependencies: SearchLegislationDependencies,
) => {
  const now = dependencies.now ?? (() => performance.now());
  const emitStage = dependencies.emitStage ?? emitRequestStage;
  const route = "/v1/law/statutes/search";
  const beginStage = (stage: RequestStage) => ({ stage, startedAt: now() });
  const finishStage = (
    timing: { stage: RequestStage; startedAt: number },
    counts: {
      rounds?: number;
      candidateCount?: number;
      resultCount?: number;
    } = {},
    durationMs = now() - timing.startedAt,
    outcome: RequestStageOutcome = "completed",
  ) => {
    emitStage({
      route,
      ...(dependencies.stageTool === undefined
        ? {}
        : { tool: dependencies.stageTool }),
      stage: timing.stage,
      durationMs,
      ...counts,
      outcome,
    });
  };
  const stageAccumulator = createSearchStageAccumulator(
    now,
    ({ stage, durationMs, counts: accumulated, outcome }) =>
      finishStage(
        { stage, startedAt: 0 },
        {
          rounds: accumulated.rounds,
          ...(accumulated.candidateCount === 0
            ? {}
            : { candidateCount: accumulated.candidateCount }),
          ...(accumulated.resultCount === 0
            ? {}
            : { resultCount: accumulated.resultCount }),
        },
        durationMs,
        outcome,
      ),
  );
  const { observeStage, recordIndexScan } = stageAccumulator;
  const unavailable =
    body.jurisdiction === undefined
      ? null
      : (
          dependencies.countryAdmission?.unavailable ??
          publicLawCountryUnavailable
        )(body.jurisdiction, { domain: "legislation", surface: "search" });
  if (unavailable !== null) {
    return unavailable;
  }
  // source_id and the cursor id reach Postgres as UUID comparisons in the
  // pg-fts path; reject malformed values at the boundary so a bad filter
  // is a 400, not a 500 from an invalid-uuid cast.
  if (body.source !== undefined && !isUuid(body.source)) {
    return status(400, { message: "Invalid source" });
  }

  if (
    body.jurisdiction !== undefined &&
    (!isCorpusIndexJurisdiction(body.jurisdiction) ||
      !(
        dependencies.countryAdmission?.isAdmitted ?? isPublicLegislationCountry
      )(body.jurisdiction))
  ) {
    return status(400, {
      message: `Invalid jurisdiction. ${PUBLIC_JURISDICTIONS_DESCRIPTION}`,
    });
  }

  // One rejection for every way a cursor can fail to name a page of this
  // corpus, checked before either search path reads anything. A cursor that
  // names a dictionary was issued by an expanded case-law search: legislation
  // is never expanded, so its score, id and window describe a ranking of
  // other documents entirely, and applying them here would page a legislation
  // result set from a case-law boundary.
  const parsedCursor = body.cursor
    ? decodeCorpusSearchCursor(body.cursor)
    : null;
  if (
    body.cursor !== undefined &&
    (parsedCursor === null ||
      !isUuid(parsedCursor.id) ||
      parsedCursor.phase?.fingerprint !== legislationQueryFingerprint(body) ||
      isStaleCorpusSearchCursor(parsedCursor, {
        dictionary: NO_EXPANSION_DICTIONARY_IDENTITY,
        target: null,
        sort: DEFAULT_SEARCH_SORT,
        phase: parsedCursor.phase,
      }))
  ) {
    return status(400, { message: "Invalid cursor" });
  }

  const servingRead =
    dependencies.servingGeneration ??
    (await readLegislationServingGeneration(legislationDb, dependencies));
  if (Result.isError(servingRead)) {
    return searchIndexUnavailableResponse(servingRead.error);
  }
  const serving = servingRead.value;
  let expectedPhase: CorpusSearchPhase = {
    type: "strict",
    fingerprint: legislationQueryFingerprint(body),
    generation: null,
  };
  if (serving !== null) {
    const phase = parsedCursor?.phase;
    switch (phase?.type) {
      case "relaxed":
        expectedPhase = {
          type: "relaxed",
          fingerprint: legislationQueryFingerprint(body),
          generation: serving.generation,
          strictWorkTokens: phase.strictWorkTokens,
        };
        break;
      case "strict":
      case undefined:
        expectedPhase = {
          type: "strict",
          fingerprint: legislationQueryFingerprint(body),
          generation: serving.generation,
        };
        break;
      default:
        phase satisfies never;
        return panic("Unhandled legislation cursor phase");
    }
  }
  if (
    body.cursor !== undefined &&
    isStaleCorpusSearchCursor(parsedCursor, {
      dictionary: NO_EXPANSION_DICTIONARY_IDENTITY,
      target: null,
      sort: DEFAULT_SEARCH_SORT,
      phase: expectedPhase,
    })
  ) {
    return status(400, { message: "Invalid cursor" });
  }

  const hitDispositions = createCorpusHitDispositionCounter();
  try {
    const {
      hits: items,
      nextCursor,
      paginationOutcome,
      reach,
    } = serving !== null
      ? await runCorpusIndexSearch(
          {
            body,
            parsedCursor,
            legislationDb,
            observer,
            serving,
            hitDispositions,
            observeStage,
            now,
            recordIndexScan,
            reads: corpusLegislationReadsOf(dependencies),
            signal: dependencies.signal,
          },
          dependencies,
        )
      : await pgSearch(body, parsedCursor, legislationDb, dependencies);

    await attachExcerptScriptVersions(items, legislationDb, body.projection);
    stageAccumulator.settle();
    const serializationTiming = beginStage("response_serialization");
    const response: v.InferOutput<
      typeof searchLegislationSuccessResponseSchema
    > = {
      items: projectSearchHits(items, dependencies, body.asOf),
      nextCursor,
      paginationOutcome,
      pageReach: reach,
      total: SEARCH_TOTAL_NOT_COUNTED,
    };
    finishStage(serializationTiming, { resultCount: response.items.length });
    return response;
  } finally {
    stageAccumulator.settle();
    reportCorpusHitDispositions({
      family: "legislation",
      counts: hitDispositions.snapshot(),
    });
  }
};

const config = {
  effect: "unverified",
  contract: "patch",
  description:
    "Full-text search the stella legislation corpus, returning ranked results " +
    "with strict or relaxed match metadata, a highlighted snippet and each document's ELI, title, country, " +
    "language, type, status, effective date, and the matched version's validity window. " +
    "Use asOf to select stored wording by ISO date. Undated hits carry date_unchecked. Filter by jurisdiction, " +
    "document type, status, source, language, and effective-date range; " +
    `paginate with limit and cursor. ${PUBLIC_JURISDICTIONS_DESCRIPTION} Only admitted jurisdictions and sources cleared for redistribution ` +
    "are searched. Read a hit in full with legislation.read; use " +
    "legislation.boe.search to query the Spanish BOE service directly " +
    "instead.",
  permissions: { workspace: ["read"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: { type: "tool", name: "search_legislation" },
  access: "read",
  body: searchLegislationBodySchema,
  response: searchLegislationResponseSchema,
} satisfies HandlerConfig;

/** The member statute search; `search` is injectable for tests. */
export const createCorpusStatuteSearch = (search = searchLegislationHandler) =>
  createSafeRootHandler(config, async function* ({ body, request }) {
    const response = yield* Result.await(
      Result.tryPromise(
        async () =>
          // The public statute search's work, under its budget.
          await runPublicRead(
            {
              label: "POST /legislation/corpus/search",
              corpusClass:
                PUBLIC_CORPUS_ROUTE_POLICY["POST /law/statutes/search"],
            },
            async () =>
              await search(body, legislationPublicReadDb, "unobserved", {
                signal: request.signal,
              }),
          ),
      ),
    );
    return Result.ok(response);
  });

export default createCorpusStatuteSearch();
