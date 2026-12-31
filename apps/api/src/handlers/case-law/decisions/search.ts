import { panic, Result, TaggedError } from "better-result";
import { and, desc, eq, getColumns, inArray, sql } from "drizzle-orm";
import type { SQL, SQLWrapper } from "drizzle-orm";
import { alias, unionAll } from "drizzle-orm/pg-core";
import type * as v from "valibot";

import {
  PUBLIC_CASE_LAW_COUNTRIES,
  publicCaseLawCountry,
} from "@stll/api-contract/case-law-launch-readiness";
import { DECISION_TEXT_AVAILABILITY } from "@stll/api-contract/case-law-text-field";
import type { DecisionInstance } from "@stll/api-contract/decision-instance";
import {
  type DecisionQueryIntent,
  parseDecisionQuery,
  resolveDecisionIdentity,
} from "@stll/api-contract/decision-query-intent";
import { decisionReporterGrammarForJurisdiction } from "@stll/api-contract/decision-reporter-grammar";
import {
  CASE_LAW_RANKED_HIT_ORDER,
  caseLawHitGroup,
  type CaseLawHitOrder,
  type CaseLawPagePhases,
  countedSearchTotal,
  type DecisionSearchMatch,
  DEFAULT_CASE_LAW_SEARCH_FACETS,
  DEFAULT_SEARCH_EXCERPT,
  FACET_COUNT_TYPE,
  isRepeatableSearchOutcome,
  orderCaseLawHits,
  SEARCH_PAGE_END,
  SEARCH_PAGE_REACH,
  SEARCH_PAGINATION_COMPLETE,
  SEARCH_PHASE_NOT_DUE,
  SEARCH_TOTAL_NOT_COUNTED,
  SEARCH_TOTAL_TYPE,
  searchPageEnd,
  type SearchPhaseCompletion,
  type SearchTotal,
} from "@stll/api-contract/search";
import type { RegistryRequestObservation } from "@stll/business-registries/shared/request-observer";
import { decisionDocketGrammarForCountry } from "@stll/case-law-ingestion-core/adapter-manifest";
import { decisionHeadnoteMaxChars } from "@stll/case-law-ingestion-core/decision-headnote";
import {
  readDecisionHeadnote,
  readDecisionKeywords,
} from "@stll/case-law-ingestion-core/decision-text";
import {
  readUnbatched,
  type TurnBatchedRead,
} from "@stll/concurrency/turn-batched-read";
import { sha256Hex } from "@stll/sha256/bun";
import { Temporal } from "@stll/time";
import { isUuid } from "@stll/uuid-codec";

import { allOf } from "@/api/db/predicates";
import {
  caseLawDecisionIdentifiers,
  caseLawSources,
  publishedCaseLawDecisions,
} from "@/api/db/schema";
import { envBase } from "@/api/env-base";
import {
  type DecisionIdentityHit,
  decisionIdentityLocatorOf,
  decisionScopeValue,
  docketFamilyKeyToRead,
  namedPublishedDecisionsCondition,
  readDecisionIdentityHits,
} from "@/api/handlers/case-law/decisions/lookup-by-identity";
import {
  identityAnswerPage,
  type SearchIdentityRole,
  searchIdentityRole,
  withPinnedDecisions,
} from "@/api/handlers/case-law/decisions/search-identity-role";
import {
  type DecisionQueryInterpretation,
  interpretDecisionQuery,
  searchAnswer,
} from "@/api/handlers/case-law/decisions/search-interpretation";
import type { searchDecisionsBodySchema } from "@/api/handlers/case-law/decisions/search-schema";
import {
  beginPageDetails,
  CASE_LAW_SEARCH_DB_READ,
  CASE_LAW_SEARCH_STAGE,
  caseLawSearchCallPhrasings,
  caseLawSearchTimeAccount,
  type CaseLawSearchTrace,
  createCaseLawSearchTrace,
  decisionQueryClass,
  RANKED_COUNTS_START,
  type RankedCountsStart,
  reportCaseLawFunctionWordsExcluded,
  reportCaseLawSearchCompleted,
  runTracedCaseLawSearch,
  searchCoalescedCaseLawPhrasing,
  timeCaseLawSearchRead,
} from "@/api/handlers/case-law/decisions/search-telemetry";
import { status } from "@/api/http/status";
import { arrayOrEmpty } from "@/api/lib/array";
// oxlint-disable-next-line no-restricted-imports -- search boundary: brands document ids returned by the corpus index before re-hydrating from Postgres
import { type SafeId, toSafeId } from "@/api/lib/branded-types";
import type {
  CaseLawPublicReadDb,
  CaseLawPublicReadTransaction,
} from "@/api/lib/case-law-public-read-db";
import {
  courtWeightSql,
  polarityWeightSql,
} from "@/api/lib/case-law/citation-score";
import { courtPresentation } from "@/api/lib/case-law/court-presentation";
import {
  decisionCourtStanding,
  decisionCourtStandingAtAnyInstance,
  decisionCourtStandingSql,
  decisionInstanceSql,
  flattenCourtWeightEntries,
  scopedDecisionInstanceLookupSql,
  scopedDecisionInstancePatterns,
  scopedDecisionInstanceSql,
} from "@/api/lib/case-law/court-weights";
import type { CourtWeightMap } from "@/api/lib/case-law/court-weights";
import { rowsAbsorbedIntoSql } from "@/api/lib/case-law/decision-absorption";
import { servedCitationCount } from "@/api/lib/case-law/decision-citation-tracking";
import {
  DECISION_DATE_DIRECTIONS,
  type DecisionDatePosition,
  decisionDatePositionOf,
  decisionDateRankAfterSql,
  decisionDateRankSql,
  decodeDecisionDateCursor,
  encodeDecisionDateCursor,
  rawDecisionDate,
} from "@/api/lib/case-law/decision-date-order";
import {
  CORPUS_FRAGMENT_JOIN,
  corpusExcerpt,
  decisionHeadlineConfig,
} from "@/api/lib/case-law/decision-excerpt";
import { decisionIdentifierProjection } from "@/api/lib/case-law/decision-identifiers";
import {
  decisionPagePlacement,
  decisionPageRequestRefusal,
} from "@/api/lib/case-law/decision-page-offset";
import { publicDecisionRowColumns } from "@/api/lib/case-law/decision-row-columns";
import {
  type DecisionSearchCursor,
  decodeDecisionSearchCursor,
  encodeDecisionSearchCursor,
} from "@/api/lib/case-law/decision-search-cursor";
import type {
  DecisionSearchFacets,
  SearchFacetBucket,
} from "@/api/lib/case-law/decision-search-facets";
import {
  cappedSourceFacetBuckets,
  decisionTypeKindBuckets,
  foldStatedDecisionTypeBuckets,
  groupCourtsByTier,
  labelSourceBuckets,
  presentCourtYear,
  readCaseLawSourceNames,
} from "@/api/lib/case-law/decision-search-facets";
import {
  decisionDocketRegisterSql,
  decisionHasLegalSentenceSql,
  decisionSearchCategorySql,
  docketFilterRefusal,
} from "@/api/lib/case-law/decision-search-metadata-sql";
import {
  decisionSearchCursorAfterSql,
  decisionSortKeySql,
} from "@/api/lib/case-law/decision-search-order-sql";
import {
  decisionTextShownSql,
  whileDecisionTextShownSql,
} from "@/api/lib/case-law/decision-text-availability";
import {
  decisionTypeFilterSql,
  decisionTypeKindSql,
} from "@/api/lib/case-law/decision-type-filter-sql";
import { classifiedDecisionTypeKind } from "@/api/lib/case-law/decision-type-kind";
import { isWorkVersionSql } from "@/api/lib/case-law/decision-work";
import {
  CASE_LAW_FILTER_SCOPE_BASIS,
  readCaseLawFilterScope,
} from "@/api/lib/case-law/filter-country-scope";
import {
  reportCaseLawIncompleteAnswer,
  reportCaseLawSearchStops,
} from "@/api/lib/case-law/incomplete-answer-telemetry";
import {
  type DecisionWorkGroups,
  type ReadDecisionWorkGroupsTogether,
  readPublicDecisionLanguageAlternatesByGroup,
  resolveRankingWorkGroups,
} from "@/api/lib/case-law/language-alternates";
import { readCaseLawSourceRegistry } from "@/api/lib/case-law/non-redistributable-sources";
import {
  type CaseLawProvisionFilter,
  type CaseLawProvisionScope,
  provisionLinkMatchSql,
  type ProvisionLinkReadOutcome,
  provisionLinkReadOutcomeSql,
  readCaseLawProvisionScopeWithinBudget,
  readProvisionCitingSentences,
} from "@/api/lib/case-law/provision-filter";
import { CASE_LAW_PROVISION_SEARCH_INDEX } from "@/api/lib/case-law/provision-search-index";
import {
  loadPublicCourtWeights,
  loadPublicFtsSearchConfigs,
} from "@/api/lib/case-law/public-case-law-config";
import {
  publisherHeadnoteMetadataSql,
  publisherKeywordsMetadataSql,
} from "@/api/lib/case-law/publisher-summary";
import {
  redistributableCaseLawSource,
  redistributableCaseLawSourceSqlFor,
} from "@/api/lib/case-law/redistribution";
import {
  bodyPreviewJoin,
  publicCaseLawDecisionJoin,
} from "@/api/lib/case-law/search-sql";
import { collectionCitationUnresolvedWarning } from "@/api/lib/case-law/search-warnings";
import { publicRowHoldsDocumentFor } from "@/api/lib/case-law/stored-payload";
import { readOnlineIndexesReady } from "@/api/lib/db/online-index-readiness";
import type { OnlineIndexName } from "@/api/lib/db/online-index-readiness";
import { POSTGRES_INTEGER_MAX } from "@/api/lib/db/postgres-integer";
import { requestAbortRefusal } from "@/api/lib/errors/request-abort";
import type { HandlerError } from "@/api/lib/errors/tagged-errors";
import { errorTag } from "@/api/lib/errors/utils";
import { blendedRankSql } from "@/api/lib/legal-search/authority-sql";
import type { CaseLawCandidateAdmission } from "@/api/lib/legal-search/case-law-candidate-admission";
import {
  caseLawAppliedProjections,
  caseLawCorpusAppliedRevision,
  caseLawCorpusDocumentCanRecur,
  caseLawCorpusServingGeneration,
  readRoutedCaseLawCopies,
  servedCaseLawCorpusProjection,
} from "@/api/lib/legal-search/case-law-corpus-projection";
import {
  CASE_LAW_RANKING_SCAN_FIELDS,
  caseLawRankingSignalsOf,
  indexedCaseLawCandidateRow,
  type ServableCaseLawCopy,
} from "@/api/lib/legal-search/case-law-indexed-candidates";
import {
  canonicalCorpusJson,
  type CorpusAggregateCacheOutcome,
  createCorpusAggregateCache,
} from "@/api/lib/legal-search/corpus-aggregate-cache";
import { CORPUS_ENGINE_REQUEST_KIND } from "@/api/lib/legal-search/corpus-engine-answer";
import { corpusEngineReads } from "@/api/lib/legal-search/corpus-engine-reads";
import {
  type CorpusHitDispositionCounter,
  createCorpusHitDispositionCounter,
} from "@/api/lib/legal-search/corpus-hit-telemetry";
import { runWithCorpusAdmissionEntrySink } from "@/api/lib/legal-search/corpus-index-admission";
import {
  type CorpusIndexHit,
  corpusSearchHasRoomFor,
} from "@/api/lib/legal-search/corpus-index-client";
import { DECISION_TIMESTAMP_FIELD } from "@/api/lib/legal-search/corpus-index-config";
import type { ServingCorpusIndexGeneration } from "@/api/lib/legal-search/corpus-index-generation-store";
import {
  type CorpusIndexGroupContract,
  courtPartitionsForCourtFilter,
} from "@/api/lib/legal-search/corpus-index-group-contract";
import {
  readServingCorpusIndexTargetTx,
  type ServingCorpusIndexTarget,
  type ServingCorpusIndexTargetError,
} from "@/api/lib/legal-search/corpus-index-group-enrollment-store";
import {
  corpusIndexDecisionTerms,
  corpusIndexHitSplitFields,
  corpusIndexRankingSignals,
  requireCorpusIndexManifest,
} from "@/api/lib/legal-search/corpus-index-manifest";
import type {
  CorpusCandidateRankingInput,
  CorpusIndexScanReport,
  CorpusIndexScanTransport,
} from "@/api/lib/legal-search/corpus-index-pagination";
import {
  emptyCorpusIndexScan,
  NATIVE_SCAN_TRANSPORT,
  readCorpusIndexSearchPage,
  sumCorpusIndexScans,
} from "@/api/lib/legal-search/corpus-index-pagination";
import {
  type CaseLawCorpusQueryFields,
  caseLawCorpusQueryFields,
  requireCaseLawDecisionCountField,
} from "@/api/lib/legal-search/corpus-index-read-contract";
import type {
  CorpusAppliedProjection,
  CorpusProjectionRevision,
} from "@/api/lib/legal-search/corpus-index-revision-clause";
import {
  type CorpusFacetQuery,
  type CorpusSearchFacetName,
  isReadableCorpusAggregation,
  readCorpusSearchFacets,
} from "@/api/lib/legal-search/corpus-index-search-facets";
import {
  admitLazily,
  type CorpusRankingDemand,
} from "@/api/lib/legal-search/corpus-lazy-admission";
import {
  caseLawCorpusFilterClauses,
  type CaseLawCorpusFilters,
  caseLawCorpusQuery,
  corpusExcerptTokens,
  type CorpusQueryWord,
  type CorpusTermExpander,
  corpusWordQuery,
  distinctCorpusQueryWords,
  partitionCorpusFunctionWords,
  readCorpusFreeText,
  readCorpusQueryWords,
  tokenizeCorpusFreeText,
} from "@/api/lib/legal-search/corpus-query";
import {
  type CorpusIndexQueryVariant,
  corpusQueryVariantCursorTarget,
} from "@/api/lib/legal-search/corpus-query-variant-policy";
import type { DecisionRankingArm } from "@/api/lib/legal-search/corpus-ranked-decision-query";
import {
  corpusQueryRankingMode,
  corpusRankingCursorTarget,
} from "@/api/lib/legal-search/corpus-ranking-policy";
import {
  partitionReturnedCorpusRecords,
  recordCorpusRehydrationDispositions,
} from "@/api/lib/legal-search/corpus-rehydration-disposition";
import {
  type CorpusSearchCursor,
  decodeCorpusSearchCursor,
  encodeCorpusSearchCursor,
  isStaleCorpusSearchCursor,
} from "@/api/lib/legal-search/corpus-search-cursor";
import {
  type CorpusSearchOrder,
  DEFAULT_SEARCH_SORT,
  RELEVANCE_ORDER,
  type SearchSort,
} from "@/api/lib/legal-search/corpus-search-order";
import { decisionTextWithheldReason } from "@/api/lib/legal-search/corpus-source";
import { primaryReferenceTypeFromStored } from "@/api/lib/legal-search/decision-primary-reference";
import {
  type CorpusQueryExpansion,
  type ExpandedCorpusQuery,
  resolveExpandedCorpusQuery,
} from "@/api/lib/legal-search/expansion";
import type { FtsSearchConfig } from "@/api/lib/legal-search/fts-config";
import { isCorpusIndexJurisdiction } from "@/api/lib/legal-search/index-naming";
import {
  collapseByLanguageGroup,
  workGroupToken,
} from "@/api/lib/legal-search/language-group-collapse";
import {
  type LegalAlternatives,
  legalAlternativesExpander,
  withLegalAlternativesIdentity,
} from "@/api/lib/legal-search/legal-alternatives";
import { buildPgFtsSearchSql } from "@/api/lib/legal-search/pg-fts-query";
import { readPublicLawCountry } from "@/api/lib/legal-search/public-law-country";
import {
  publicReadTimeoutError,
  publicReadTimeoutResponse,
} from "@/api/lib/legal-search/public-read-timeout";
import { createPublicSearchAnswers } from "@/api/lib/legal-search/public-search-answers";
import {
  blendStableCitationAuthority,
  courtStandingSignal,
  DEFAULT_AUTHORITY_WEIGHT,
  stableBlendUpperBound,
} from "@/api/lib/legal-search/rerank";
import type {
  BlendSignal,
  RankedHit,
  ScoredCandidate,
} from "@/api/lib/legal-search/rerank";
import {
  searchIndexUnavailableError,
  searchIndexUnavailableResponse,
} from "@/api/lib/legal-search/search-index-unavailable";
import {
  LEGAL_SEARCH_HIT_WORDS,
  type LegalSearchDefaultProjection,
  type LegalSearchProjection,
  legalSearchProjectionOf,
  legalSearchReads,
  namedLegalSearchProjection,
} from "@/api/lib/legal-search/search-projection";
import { LIMITS } from "@/api/lib/limits";
import {
  runBoundedRequestStep,
  startBoundedRequestStep,
} from "@/api/lib/load/request-latency-budget";
import { failureSink } from "@/api/lib/observability/failure";
import { logger } from "@/api/lib/observability/logger";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import {
  decodePaginationCursor,
  encodePaginationCursor,
} from "@/api/lib/pagination";
import {
  definePublicLawSharedQuery,
  PUBLIC_LAW_SHARED_QUERY,
} from "@/api/lib/public-law-shared-query";
import { normalizeTenantPageLimit } from "@/api/lib/rate-limit/action-size-limits";
import {
  escapeAndHighlight,
  escapeSearchHtml,
} from "@/api/lib/search/highlight";
import { isRecord } from "@/api/lib/type-guards";

import {
  type CaseLawSearchCallScope,
  createCaseLawSearchCallScope,
} from "./search-call-scope";
import {
  type CaseLawProvisionKeyFilter,
  keyDecidesMembership,
  type KeyJudgedCopies,
  provisionFilterRefusal,
  provisionKeyFilterOf,
  readDecisionsCitingKey,
  showsUnjudgedCopy,
} from "./search-provision-key";
import {
  pageWordsRefusal,
  planRankedSearch,
  rankedCursorTarget,
  rankedHitTerms,
  rankedMatch,
  rankedPageHoldingEveryWord,
  type RankedSearchPlan,
  rankedSearchShape,
  readRankedPageWords,
  readRankedTermDecisionCounts,
} from "./search-ranked";
import {
  allTermsHeld,
  copiesShownSinceRead,
  fewDecisionsHoldEveryWord,
  type HitTerms,
  hitTermsFromCoverage,
  mergeWordsRead,
  NO_HIT_TERMS,
  rankByTermCoverage,
  readTermDecisionCounts,
  readWordsAtCopies,
  type RelaxedExclusions,
  relaxedFetchLimit,
  relaxedPhaseOutcome,
  type RelaxedTopUpOutcome,
  relaxedTopUpOutcome,
  shouldRelaxCaseLawSearch,
  spelledTerm,
  type TermDecisionCounts,
  wordsHeldAt,
  type WordsRead,
} from "./search-relaxed";
import {
  type CaseLawSearchResult,
  projectCaseLawSearchResponse,
  projectCaseLawSearchResult,
} from "./search-response";
import { createSharedKeyedReads } from "./search-shared-keyed-reads";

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

const readSearchSourceAiPermission = (value: unknown): boolean => {
  if (typeof value !== "boolean") {
    return panic("Search source permission must be a boolean");
  }
  return value;
};

/** The ranked query's decision row, as `d`, for predicates over its columns. */
const shownRow = alias(publishedCaseLawDecisions, "d");

const headlineRegconfig = sql`
  'public.stella_unaccent'::regconfig
`;

/**
 * A facet statement's rows as buckets. Every one of them selects `value` and
 * `count` under those names, so one projection reads them all and a new facet
 * cannot invent a row shape.
 */
const facetBuckets = (
  rows: Record<string, unknown>[] | null | undefined,
): SearchFacetBucket[] =>
  arrayOrEmpty(rows).map((row) => ({
    value: String(row["value"]),
    label: null,
    count: Number(row["count"]),
  }));

type SearchDecisionsBody = v.InferOutput<typeof searchDecisionsBodySchema> & {
  /** Internal MCP excerpt policy; HTTP callers retain their chosen length. */
  sentenceAlignedExcerpt?: boolean;
  /** Internal MCP reading policy; HTTP rows retain the compact preview. */
  headnotePresentation?: "expanded";
  /**
   * Every decision citing `provision`, read from the provision links before
   * the engine runs: the engine filters by the set natively. Absent when the
   * provision is cited too widely for a set, and then each ranked candidate
   * is checked against the links instead.
   */
  provisionDecisionIds?: readonly SafeId<"caseLawDecision">[];
  /**
   * The provision's citing set, when the caller read it already (an agent
   * search reads it once for all its phrasings and warns when it is broad).
   */
  provisionScope?: CaseLawProvisionScope;
  /**
   * Internal: the index key of a provision the decisions must cite, for a
   * country whose citations the index holds and no link records. The engine
   * applies it, so it is apart from `provision`, which the links answer; an
   * index that maps no keys refuses it.
   */
  provisionKey?: string;
  /**
   * Internal: answer the first page's description (`facets`, `total`) and
   * no page. `POST /case/decisions/search/facets` asks this, so a reader
   * draws the hits from one request and the rail from another.
   */
  describeOnly?: true;
  /**
   * Internal: what the caller shows of each hit, which decides what the
   * search reads (`legalSearchReads`). The public search names none and
   * answers every field. The order, the language versions, the total and the
   * cursors are the same under every projection.
   */
  projection?: LegalSearchProjection;
};

type PostgresSearchBody = Omit<
  SearchDecisionsBody,
  | "category"
  | "hasLegalSentence"
  | "docketRegisters"
  | "senate"
  | "provisionKey"
> & {
  provisionKey?: never;
  category?: never;
  hasLegalSentence?: never;
  docketRegisters?: never;
  senate?: never;
};

type SearchDecisionsHandlerArgs = Omit<
  SearchCorpusIndexDecisionsOptions,
  "dependencies"
> & {
  /** Visibility authority already read by the authenticated caller. */
  caseLawVisibilityRevision?: string;
};

/**
 * Answers an API process keeps per search it has answered. The time to live is
 * a burst's length, no longer than a request may still be answering from
 * what it read before a source was revoked or a decision withdrawn; the byte
 * bound holds a storm of distinct queries to a few percent of the process
 * heap.
 */
export const CASE_LAW_SEARCH_ANSWERS_TTL_MS = 30 * 1000;
const CASE_LAW_SEARCH_ANSWERS_MAX_ENTRIES = 512;
const CASE_LAW_SEARCH_ANSWERS_MAX_BYTES = 32 * 1024 * 1024;

type CorpusIndexCaseLawSearchAnswer = Awaited<
  ReturnType<typeof tracedCorpusIndexSearch>
>;

/** A process's search answers, on `now`: production keeps one; a probe builds its own. */
export const createCaseLawSearchAnswers = (now: () => number) =>
  createPublicSearchAnswers<CorpusIndexCaseLawSearchAnswer>({
    limits: {
      maxEntries: CASE_LAW_SEARCH_ANSWERS_MAX_ENTRIES,
      maxBytes: CASE_LAW_SEARCH_ANSWERS_MAX_BYTES,
      ttlMs: CASE_LAW_SEARCH_ANSWERS_TTL_MS,
    },
    now,
  });

const caseLawSearchAnswers = createCaseLawSearchAnswers(
  () => Temporal.Now.instant().epochMilliseconds,
);

/**
 * Forget every answer this process kept, so a test that repeats a search
 * reads it again instead of reading the previous answer.
 */
export const resetCaseLawSearchAnswersForTesting = (): void => {
  caseLawSearchAnswers.clear();
};

/**
 * The identity of a search's answer: the normalized request and the
 * generation it reads. A caller's identity is deliberately absent, because
 * nothing below this point reads it; the one per-tenant input the handler
 * applies, the page limit, is in the key as the value it resolves to. The
 * provision's citing set is derived from `provision`, which the key carries.
 */
export const caseLawSearchCoalescingKey = (
  {
    provisionDecisionIds: _provisionDecisionIds,
    provisionScope: _provisionScope,
    limit,
    projection,
    ...request
  }: SearchDecisionsBody,
  serving: ServingCorpusIndexGeneration,
  admission?: { revision: string; cursorTarget: string | null },
): string =>
  sha256Hex(
    canonicalCorpusJson({
      family: "case_law",
      serving,
      ...(admission === undefined ? {} : { admission }),
      request: {
        ...request,
        limit: normalizeTenantPageLimit(
          limit ?? LIMITS.caseLawSearchPageSizeDefault,
        ),
        // Answers of two projections differ in what they read, so neither is
        // kept for the other; naming the default is the default.
        projection: legalSearchProjectionOf(projection),
      },
    }),
  );

/** Why a part the request asked for besides its page is not in the answer. */
const ANSWER_PART_GAP = {
  /** Its sub-budget ran out first. */
  budget: "budget_exhausted",
  /** Its read failed. */
  failed: "failed",
  /** Its read, or the source policy it depends on, could not be read. */
  unavailable: "unavailable",
  /** Its query ran before the expansion dictionary loaded. */
  warming: "dictionary_warming",
} as const;

const ANSWER_PART_NOT_DUE = { state: "not_due" } as const;

/**
 * How a part of a search's answer besides its page ended: not asked for or
 * never read by this search (`not_due`, which the same search repeats),
 * read in full, or not counted, and why.
 */
type CaseLawAnswerPart =
  | typeof ANSWER_PART_NOT_DUE
  | { readonly state: "complete" }
  | {
      readonly state: "not_counted";
      readonly reason: (typeof ANSWER_PART_GAP)[keyof typeof ANSWER_PART_GAP];
    };

/** The per-word decision counts as their read settled. */
type SettledTermDecisionCounts =
  | typeof ANSWER_PART_NOT_DUE
  | { readonly state: "complete"; readonly counts: TermDecisionCounts }
  | Extract<CaseLawAnswerPart, { state: "not_counted" }>;

/**
 * The parts besides its page a search's answer was asked for. Only the
 * passage path reads the counts; only a corpus query has an expansion; any
 * other answer has none of them due.
 */
export type CaseLawAnswerParts = {
  readonly termDecisionCounts: CaseLawAnswerPart;
  readonly facets: CaseLawAnswerPart;
  readonly queryExpansion: CaseLawAnswerPart;
};

export const CASE_LAW_ANSWER_PARTS_NOT_DUE = {
  termDecisionCounts: ANSWER_PART_NOT_DUE,
  facets: ANSWER_PART_NOT_DUE,
  queryExpansion: ANSWER_PART_NOT_DUE,
} as const satisfies CaseLawAnswerParts;

/**
 * The expansion part of an answer: the query its mode builds, or one that ran
 * unexpanded because its dictionary was not resident. The same search expands
 * once the dictionary loads, so that answer is not kept for the next caller.
 */
const queryExpansionPart = (
  expansion: CorpusQueryExpansion,
): CaseLawAnswerPart => {
  switch (expansion.status) {
    case "as_configured":
      return { state: "complete" };
    case "unexpanded":
      return {
        state: "not_counted",
        reason:
          expansion.reason === "dictionary_warming"
            ? ANSWER_PART_GAP.warming
            : ANSWER_PART_GAP.unavailable,
      };
    default:
      expansion satisfies never;
      return panic("Unhandled query expansion");
  }
};

/** Whether every part the request asked for besides its page was read. */
export const everyAnswerPartRead = (parts: CaseLawAnswerParts): boolean =>
  Object.values(parts).every(({ state }) => state !== "not_counted");

/**
 * Whether a search answer may be kept for the next caller. Only an answer
 * the same search would give again: a non-200 answer, a page cut short by the
 * moment (a skipped partial-match phase among them), or a part the request
 * asked for that was not counted must not outlive it.
 */
export const isCacheableCaseLawSearch = (
  answer: CorpusIndexCaseLawSearchAnswer,
  parts: CaseLawAnswerParts,
): boolean =>
  "hits" in answer &&
  isRepeatableSearchOutcome(answer.paginationOutcome) &&
  everyAnswerPartRead(parts);

type AnswerCaseLawSearchOptions = {
  answers: ReturnType<typeof createCaseLawSearchAnswers>;
  key: string;
  signal: AbortSignal | undefined;
  /** This call's own search, which reports how it read each answer part. */
  run: (
    reportAnswerParts: (parts: CaseLawAnswerParts) => void,
  ) => Promise<CorpusIndexCaseLawSearchAnswer>;
};

/**
 * One case-law search, answered from the kept answers or by its own `run`.
 * An answer is kept only when that run read every part it was asked for, so
 * a search whose counts were not counted is read again by the next caller.
 */
export const answerCaseLawSearch = async ({
  answers,
  key,
  signal,
  run,
}: AnswerCaseLawSearchOptions): Promise<CorpusIndexCaseLawSearchAnswer> => {
  // Set by this call's own run, read when its answer is offered to the cache
  // right after it. A run that reported none is not kept.
  let answerParts: CaseLawAnswerParts | undefined;
  return await searchCoalescedCaseLawPhrasing(
    async (ownRun) =>
      await answers.search({
        key,
        signal,
        cacheable: (answer) =>
          answerParts !== undefined &&
          isCacheableCaseLawSearch(answer, answerParts),
        run: ownRun,
      }),
    async () =>
      await run((parts) => {
        answerParts = parts;
      }),
  );
};

/**
 * A case-law search, answered with what the caller's projection reads
 * (`body.projection`; the public search names none and receives every field).
 * The fields a projection did not read are absent from its answer and from
 * its type, so a caller that would read one does not compile.
 */
export const searchDecisionsHandler = async <
  Projection extends LegalSearchProjection = LegalSearchDefaultProjection,
>(
  args: SearchDecisionsHandlerArgs & { body: { projection?: Projection } },
): Promise<CaseLawSearchHandlerAnswer<Projection>> => {
  const answer = await answerDecisionsSearch(args);
  return "hits" in answer
    ? projectCaseLawSearchResult(
        namedLegalSearchProjection(args.body.projection),
        answer,
      )
    : answer;
};

/**
 * How the index serving the country filters by a provision whose citing set
 * was not read (`provisionKeyFilterOf`, over the served group's contract);
 * null where no generation serves or the group maps no key. The agent
 * surface's warning asks this and the search derives the same filter from
 * the same target, so they cannot disagree on it.
 */
export const servedProvisionIndexFilter = (
  target: Result<ServingCorpusIndexTarget, ServingCorpusIndexTargetError>,
  {
    jurisdiction,
    provision,
  }: { jurisdiction: string; provision: CaseLawProvisionFilter },
): CaseLawProvisionKeyFilter | null =>
  Result.isError(target)
    ? null
    : (provisionKeyFilterOf(
        { country: jurisdiction, provision },
        target.value.contract,
      ) ?? null);

/** Every answer a search gives before its projection: a page, or a status. */
type UnprojectedCaseLawSearchAnswer = Awaited<
  ReturnType<typeof answerDecisionsSearch>
>;

/** What a caller that named `Projection` receives: its page, or a status. */
export type CaseLawSearchHandlerAnswer<
  Projection extends LegalSearchProjection = LegalSearchDefaultProjection,
> =
  | Exclude<UnprojectedCaseLawSearchAnswer, { hits: unknown }>
  | CaseLawSearchResult<Projection>;

const answerDecisionsSearch = async ({
  body,
  caseLawDb,
  observer,
  signal,
  callScope,
  caseLawVisibilityRevision,
}: SearchDecisionsHandlerArgs) => {
  const readFilterScope = callScope?.readFilterScope ?? readCaseLawFilterScope;
  const countryRead = readPublicLawCountry(body.country, {
    domain: "caseLaw",
    admitted: PUBLIC_CASE_LAW_COUNTRIES,
    surface: "search",
  });
  if (countryRead.kind === "unavailable") {
    return countryRead.answer;
  }
  if (countryRead.kind === "unreadable") {
    return status(400, { message: countryRead.message });
  }
  const country = publicCaseLawCountry(countryRead.country);
  if (country === null) {
    return status(404, { message: "Not Found" });
  }
  // Opened here rather than with the search, so a phrasing's record counts
  // the reads before the search: the filter scope, the serving generation,
  // the provision's citing set.
  const trace = createCaseLawSearchTrace(country);
  // Refused before either provider reads anything: a page past the depth
  // bound would be a slow scan rather than a page.
  const pageRefusal = decisionPageRequestRefusal({
    cursor: body.cursor,
    limit: normalizeTenantPageLimit(
      body.limit ?? LIMITS.caseLawSearchPageSizeDefault,
    ),
    offset: body.offset,
  });
  if (pageRefusal !== null) {
    return status(400, { message: pageRefusal });
  }
  const filterScope = await timeCaseLawSearchRead(
    trace,
    { stage: CASE_LAW_SEARCH_STAGE.filterScope, phase: "filter_scope" },
    async () =>
      await readFilterScope({
        country,
        courts: body.courts,
        filters: {
          court: body.court,
          lang: body.language,
          type: body.decisionType,
          sourceId: body.sourceId,
        },
        caseLawDb,
      }),
  );
  // Counts not known fresh keep every court and source: only a language can
  // be refused there.
  switch (filterScope.basis) {
    case CASE_LAW_FILTER_SCOPE_BASIS.fresh:
    case CASE_LAW_FILTER_SCOPE_BASIS.stale:
    case CASE_LAW_FILTER_SCOPE_BASIS.building:
      if (filterScope.removed.length > 0) {
        return status(400, {
          message: `Filters do not belong to ${country}: ${filterScope.removed.map((filter) => filter.field).join(", ")}`,
        });
      }
      break;
    default:
      filterScope satisfies never;
      return panic("Unknown case-law filter scope basis");
  }

  const docketRefusal = docketFilterRefusal({ ...body, country });
  if (docketRefusal !== null) {
    return status(400, { message: docketRefusal });
  }

  const scopedBody = { ...body, country };
  if (envBase.LEGAL_SEARCH_PROVIDER === "corpus-index") {
    const readOwnServingTarget = corpusIndexRequestConfiguration({
      body: scopedBody,
      caseLawDb,
      dependencies: {},
    }).readServingTarget;
    // Every phrasing of a call searches the country's one served generation.
    const readServingTarget =
      callScope === undefined
        ? readOwnServingTarget
        : async () =>
            await callScope.servingTarget(country, readOwnServingTarget);
    const servingTarget = await timeCaseLawSearchRead(
      trace,
      { stage: CASE_LAW_SEARCH_STAGE.servingTarget, phase: "serving_target" },
      readServingTarget,
    );
    const dependencies = { servingTarget };
    const run = async (
      searchSignal?: AbortSignal,
      reportAnswerParts?: (parts: CaseLawAnswerParts) => void,
    ) => {
      const { provision } = scopedBody;
      const provisionScope =
        scopedBody.provisionScope ??
        (provision === undefined
          ? null
          : await timeCaseLawSearchRead(
              trace,
              {
                stage: CASE_LAW_SEARCH_STAGE.provisionScope,
                phase: "provision_scope",
              },
              async () =>
                await readCaseLawProvisionScopeWithinBudget(caseLawDb, {
                  jurisdiction: country,
                  provision,
                }),
            ));
      return await tracedCorpusIndexSearch(
        {
          // A citing set is the filter; otherwise the search filters by the
          // served group's key (`provisionKeyFilterOf`) or the links.
          body:
            provisionScope?.type === "decisions"
              ? {
                  ...scopedBody,
                  provisionDecisionIds: provisionScope.decisionIds,
                }
              : scopedBody,
          caseLawDb,
          observer,
          signal: searchSignal,
          dependencies,
          callScope,
          reportAnswerParts,
        },
        trace,
      );
    };
    if (Result.isError(servingTarget)) {
      return await run(signal);
    }
    return await answerCaseLawSearch({
      answers: caseLawSearchAnswers,
      // A later revision reads no answer kept under an earlier one.
      key: caseLawSearchCoalescingKey(
        scopedBody,
        servingTarget.value.serving,
        // HTTP uses its existing key until the V2 public-reader grant deploys.
        caseLawVisibilityRevision === undefined
          ? undefined
          : {
              revision: caseLawVisibilityRevision,
              cursorTarget: servingTarget.value.cursorTarget,
            },
      ),
      signal,
      run: async (reportAnswerParts) => await run(signal, reportAnswerParts),
    });
  }

  const {
    category,
    hasLegalSentence,
    docketRegisters,
    senate,
    provisionKey: _provisionKey,
    ...postgresBody
  } = scopedBody;
  const provisionRefusal = provisionFilterRefusal(scopedBody, null);
  if (provisionRefusal !== null) {
    return provisionRefusal;
  }
  if (docketRegisters !== undefined || senate !== undefined) {
    return status(400, {
      message:
        "Docket register and senate filters require corpus-index search. Remove docketRegisters and senate from this request.",
    });
  }
  if (category !== undefined || hasLegalSentence !== undefined) {
    return status(400, {
      message:
        "Category and legal-sentence filters require corpus-index search. Remove category and hasLegalSentence or use a corpus-index deployment.",
    });
  }

  return await searchPostgresDecisions(postgresBody, caseLawDb);
};

type CaseLawSearchFacet = (typeof DEFAULT_CASE_LAW_SEARCH_FACETS)[number];

export const CASE_LAW_SEARCH_FACETS = DEFAULT_CASE_LAW_SEARCH_FACETS;

type CaseLawSearchPlanOptions = {
  identityIds?: readonly SafeId<"caseLawDecision">[] | undefined;
  /** Decisions shown above the results: their works are left out of the hits. */
  pinnedIds?: readonly string[] | undefined;
  match?: "all" | "any";
  body: PostgresSearchBody;
  configs: readonly FtsSearchConfig[];
  courtWeights: CourtWeightMap;
  excerpt: Parameters<typeof decisionHeadlineConfig>[0];
  limit: number;
  /**
   * Ranked results ahead of a page addressed by number. Absent for a first
   * page and for a cursor page, whose keyset predicate already places it.
   */
  offset?: number | undefined;
  parsedCursor: DecisionSearchCursor | null;
  queryUsed: string;
  sort: SearchSort;
};

/**
 * The citations that still name a row absorbed into the decision
 * `decisionId` names, counted as the citation lateral counts a decision's
 * own: from a published citing decision whose source may be redistributed.
 * They count for the decision the row went into. A page adds them to its
 * hits only, so a search whose matches hold no absorbed row pays one probe
 * of the absorbed-row index per hit and nothing per match.
 */
export const absorbedCitationCountSql = (decisionId: SQL): SQL => sql`
  SELECT count(*)::int
    FROM case_law_citations c
    JOIN case_law_published_decisions citing_d
      ON citing_d.id = c.citing_decision_id
    JOIN case_law_sources citing_src
      ON citing_src.id = citing_d.source_id
     AND ${sql.raw(redistributableCaseLawSourceSqlFor("citing_src"))}
   WHERE c.cited_decision_id IN (${rowsAbsorbedIntoSql(decisionId)})
`;

/** The statements one Postgres search runs: a page, its total, each facet. */
type CaseLawSearchPlan = {
  hits: SQL;
  total: SQL;
  facets: Record<CaseLawSearchFacet, SQL>;
};

/**
 * Every statement the Postgres search runs, built once per request. Exported
 * so the reader-role suite executes these exact statements under SET ROLE.
 */
export const caseLawSearchPlan = ({
  match = "all",
  identityIds,
  pinnedIds = [],
  body,
  configs,
  courtWeights,
  excerpt,
  limit,
  offset = 0,
  parsedCursor,
  queryUsed,
  sort,
}: CaseLawSearchPlanOptions): CaseLawSearchPlan => {
  const ftsSearch = buildPgFtsSearchSql({
    match,
    configs,
    query: queryUsed,
    refs: {
      language: sql`sd.language`,
      regconfig: sql`sd.regconfig`,
      vector: sql`sd.tsv`,
    },
  });

  // Reporter identity is indexed independently of full text. An identified
  // decision can therefore lack a search document, including its headline.
  const matchPredicate =
    identityIds === undefined
      ? ftsSearch.predicate
      : inArray(sql`d.id`, [...identityIds]);
  const decisionFrom =
    identityIds === undefined
      ? sql`FROM case_law_search_documents sd JOIN case_law_published_decisions d ON d.id = sd.decision_id`
      : sql`FROM case_law_published_decisions d LEFT JOIN case_law_search_documents sd ON sd.decision_id = d.id`;

  const filter = (condition: SQL) =>
    sql`AND ${identityIds === undefined ? condition : decisionScopeValue(condition)}`;
  const courtFilter = body.court ? filter(sql`d.court = ${body.court}`) : sql``;
  const courtListFilter = body.courts
    ? filter(
        sql`d.court IN (${sql.join(
          body.courts.map((court) => sql`${court}`),
          sql`, `,
        )})`,
      )
    : sql``;
  const countryFilter = filter(sql`d.country = ${body.country}`);
  const dateFromFilter = body.dateFrom
    ? filter(sql`d.decision_date >= ${body.dateFrom}`)
    : sql``;
  const dateToFilter = body.dateTo
    ? filter(sql`d.decision_date <= ${body.dateTo}`)
    : sql``;
  const typeFilter = body.decisionType
    ? filter(
        decisionTypeFilterSql(
          sql`d.decision_type`,
          body.decisionType,
          body.country,
        ),
      )
    : sql``;
  const sourceFilter = body.sourceId
    ? filter(sql`d.source_id = ${body.sourceId}`)
    : sql``;
  const languageFilter = body.language
    ? filter(sql`d.language = ${body.language}`)
    : sql``;
  const provisionFilter = body.provision
    ? sql`AND ${provisionLinkMatchSql({
        decisionId: sql`d.id`,
        jurisdiction: body.country,
        provision: body.provision,
      })}`
    : sql``;

  const scoreExpr = blendedRankSql({
    authority: sql`cb.authority`,
    courtStanding: decisionCourtStandingSql({
      countryColumn: "d.country",
      courtColumn: "d.court",
      courtIdColumn: "d.court_id",
      // Read only inside an instance-scoped branch, after its court matched.
      instanceColumn: decisionInstanceSql("d"),
      map: courtWeights,
    }),
    lexicalRank: identityIds === undefined ? ftsSearch.rank : sql`0`,
  });
  const sortKeyExpr = decisionSortKeySql(sort, scoreExpr);

  // The ORDER BY and the cursor predicate read the same materialized sort
  // column: keyset pagination is only stable while the two agree.
  const cursorFilter = parsedCursor
    ? sql`AND ${decisionSearchCursorAfterSql(parsedCursor)}`
    : sql``;

  const matchedPredicate = sql.join(
    [
      matchPredicate,
      courtFilter,
      courtListFilter,
      countryFilter,
      dateFromFilter,
      dateToFilter,
      typeFilter,
      sourceFilter,
      languageFilter,
      provisionFilter,
    ],
    sql` `,
  );

  // The citing court can belong to any jurisdiction — citation graphs cross
  // borders — so this side of the statement reads the flattened registry
  // rather than the decision's own country.
  const courtWeightExpr = courtWeightSql({
    countryColumn: "citing_d.country",
    courtColumn: "citing_d.court",
    courtIdColumn: "citing_d.court_id",
    instanceColumn: decisionInstanceSql("citing_d"),
    entries: flattenCourtWeightEntries(courtWeights),
  });

  const citationAuthorityLateral = sql`
    LATERAL (
      SELECT ln(1 + coalesce(
        sum(
          (${sql.raw(polarityWeightSql("c.polarity"))})
          * (${courtWeightExpr})
          * (1.0 / (1 + COALESCE(extract(epoch FROM (now() - citing_d.decision_date)) / (365.25 * 86400), 1.0)))
        ),
        0
      )) AS authority,
      count(*)::int AS cnt
      FROM case_law_citations c
      JOIN case_law_published_decisions citing_d
        ON citing_d.id = c.citing_decision_id
      JOIN case_law_sources citing_src
        ON citing_src.id = citing_d.source_id
       AND ${sql.raw(redistributableCaseLawSourceSqlFor("citing_src"))}
      WHERE c.cited_decision_id = d.id
    ) cb
  `;

  // Check membership only for a pair that competes for the same slot.
  // Anchor the probes to the inner sibling so a lone hit needs neither.
  const sameWork = sql`sibling.language_group_key = m.language_group_key
    AND ${isWorkVersionSql(
      {
        id: sql.raw("sibling.decision_id"),
        languageGroupKey: sql.raw("sibling.language_group_key"),
        language: sql.raw("sibling.language"),
      },
      {
        id: sql.raw("m.decision_id"),
        language: sql.raw("m.language"),
      },
    )}`;

  // Every matched language version, scored once. The page and the total both
  // read this set, so the representative rule below sees exactly what the
  // page does. `citation_authority` is carried out of the lateral rather than
  // read from the decision's materialized column, which is refreshed on a
  // schedule: the blend ranked on this value, so this is the value the hit
  // reports.
  const matchedCte = sql`
    matched AS (
      SELECT
        d.id AS decision_id,
        d.language_group_key, d.language,
        ${match === "any" ? ftsSearch.coverage : sql`0`} AS term_coverage,
        ${sortKeyExpr} AS sort_key,
        cb.cnt AS citation_count,
        cb.authority AS citation_authority
      ${decisionFrom}
      ${publicCaseLawDecisionJoin}
      LEFT JOIN ${citationAuthorityLateral} ON true
      WHERE ${matchedPredicate}
    )
  `;

  // A judgment matched in several languages is one result. Its representative
  // is its first matched version in the request's order, id as the tie-break:
  // a property of the row and the query, not of the page, so the keyset cursor
  // stays valid across pages.
  const representativeFilter = sql`
      NOT EXISTS (
        SELECT 1
        FROM matched sibling
        WHERE ${sameWork}
          AND ${
            match === "any"
              ? sql`(sibling.term_coverage, sibling.sort_key, sibling.decision_id) > (m.term_coverage, m.sort_key, m.decision_id)`
              : sql`(sibling.sort_key, sibling.decision_id) > (m.sort_key, m.decision_id)`
          }
      )
  `;

  // Each pin is read by its primary key. The total and the facets keep them:
  // they describe what the words match, pinned or not.
  const pinnedFilter =
    pinnedIds.length === 0
      ? sql``
      : sql`AND NOT EXISTS (
        SELECT 1
        FROM case_law_published_decisions pin
        WHERE ${inArray(sql`pin.id`, [...pinnedIds])}
          AND (
            pin.id = m.decision_id
            OR (
              pin.language_group_key = m.language_group_key
              AND ${isWorkVersionSql(
                {
                  id: sql.raw("pin.id"),
                  languageGroupKey: sql.raw("pin.language_group_key"),
                  language: sql.raw("pin.language"),
                },
                {
                  id: sql.raw("m.decision_id"),
                  language: sql.raw("m.language"),
                },
              )}
            )
          )
      )`;

  const hitsQuery = sql`
    WITH ${matchedCte}
    SELECT
      m.decision_id,
      d.case_number,
      d.case_number_type,
      d.slug,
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
      d.court_id,
      d.country,
      d.language,
      d.language_group_key,
      d.decision_date::text AS decision_date,
      d.decision_type,
      d.source_url,
      ${publicRowHoldsDocumentFor(alias(publishedCaseLawDecisions, "d"))} AS has_document,
      coalesce((src.descriptor ->> 'allowsDerivedAi')::boolean, true) AS allows_derived_ai,
      ${whileDecisionTextShownSql(shownRow, publisherHeadnoteMetadataSql(sql.raw("d.metadata")))} AS headnote,
      ${whileDecisionTextShownSql(shownRow, publisherKeywordsMetadataSql(sql.raw("d.metadata")))} AS keywords,
      -- Read from the text: none of it is served while the text is not shown.
      CASE WHEN ${decisionTextShownSql(shownRow)}
        THEN ts_headline(
          ${headlineRegconfig},
          left(
            -- Whitespace-only previews are still excerpt input.
            coalesce(nullif(body_preview.text, ''), d.fulltext, sd.searchable_text),
            ${LIMITS.searchHeadlineDocumentMaxChars}
          ),
          ${ftsSearch.headlineQuery},
          ${decisionHeadlineConfig(excerpt)}
        )
      END AS headline,
      m.sort_key,
      m.citation_count,
      m.citation_authority,
      ${ftsSearch.readingIndex} AS term_reading,
      ${match === "any" ? ftsSearch.termMatches : sql`NULL::boolean[]`} AS term_matches,
      d.created_at
    FROM matched m
    JOIN case_law_published_decisions d
      ON d.id = m.decision_id
    ${identityIds === undefined ? sql`JOIN` : sql`LEFT JOIN`} case_law_search_documents sd ON sd.decision_id = m.decision_id
    JOIN case_law_sources src ON src.id = d.source_id
    ${bodyPreviewJoin}
    WHERE ${representativeFilter}
      ${pinnedFilter}
      ${cursorFilter}
    ORDER BY ${match === "any" ? sql`m.term_coverage DESC,` : sql``} m.sort_key DESC, m.decision_id DESC
    LIMIT ${limit + 1}
    OFFSET ${offset}
  `;

  // Every facet is cross-filtered: it applies the request's other filters and
  // omits its own, so narrowing inside one facet never empties it.
  const facetFrom = sql`
    ${decisionFrom}
    ${publicCaseLawDecisionJoin}
  `;

  // One representative per judgment in each bucket. The total is a
  // single bucket, including when there are no matches.
  const judgments = (bucket: SQL, filters: SQL) => sql`
    WITH bucket_matches AS (
      SELECT d.id AS decision_id, d.language_group_key, d.language, ${bucket} AS value
      ${facetFrom}
      WHERE ${filters}
    )
    SELECT m.value
    FROM bucket_matches m
    LEFT JOIN bucket_matches sibling
      ON sibling.value = m.value
     AND sibling.decision_id < m.decision_id
     AND ${sameWork}
    WHERE sibling.decision_id IS NULL
  `;
  const countQuery = sql`
    SELECT count(*)::int AS total
    FROM (${judgments(sql`true`, matchedPredicate)}) counted
  `;

  const courtFacetQuery = sql`
    SELECT value, count(*)::int AS count
    FROM (${judgments(
      sql`d.court`,
      sql`${matchPredicate}
      ${countryFilter}
      ${provisionFilter}
      ${dateFromFilter}
      ${dateToFilter}
      ${typeFilter}
      ${sourceFilter}
      ${languageFilter}`,
    )}) counted
    GROUP BY 1
    ORDER BY count DESC
    LIMIT ${LIMITS.caseLawFacetCandidateBuckets}
  `;

  const yearFacetQuery = sql`
    SELECT value, count(*)::int AS count
    FROM (${judgments(
      sql`extract(year FROM d.decision_date)::int`,
      sql`${matchPredicate}
      ${courtFilter}
      ${courtListFilter}
      ${countryFilter}
      ${provisionFilter}
      ${typeFilter}
      ${sourceFilter}
      ${languageFilter}
      AND d.decision_date IS NOT NULL`,
    )}) counted
    GROUP BY 1
    ORDER BY 1 DESC
    LIMIT ${LIMITS.caseLawYearFacetLimit}
  `;

  const decisionTypeFacetQuery = sql`
    SELECT value, count(*)::int AS count
    FROM (${judgments(
      decisionTypeKindSql(sql`d.decision_type`, body.country),
      sql`${matchPredicate}
      ${courtFilter}
      ${courtListFilter}
      ${countryFilter}
      ${provisionFilter}
      ${dateFromFilter}
      ${dateToFilter}
      ${sourceFilter}
      ${languageFilter}
      AND d.decision_type IS NOT NULL`,
    )}) counted
    GROUP BY 1
    ORDER BY count DESC, value
    LIMIT ${LIMITS.caseLawFacetLimit}
  `;

  const sourceFacetQuery = sql`
    WITH source_matches AS NOT MATERIALIZED (
      SELECT d.id AS decision_id, d.source_id, d.language_group_key, d.language
      ${facetFrom}
      WHERE ${matchPredicate}
        ${courtFilter}
        ${courtListFilter}
        ${countryFilter}
        ${provisionFilter}
        ${dateFromFilter}
        ${dateToFilter}
        ${typeFilter}
        ${languageFilter}
    )
    SELECT source.id::text AS value, bucket.count
    FROM case_law_sources source
    CROSS JOIN LATERAL (
      SELECT count(*)::int AS count
      FROM (
        SELECT 1
        FROM source_matches m
        WHERE m.source_id = source.id
          AND NOT EXISTS (
            SELECT 1
            FROM source_matches sibling
            WHERE sibling.source_id = m.source_id
              AND sibling.decision_id < m.decision_id
              AND ${sameWork}
            -- Preserve the indexed sibling probe instead of flattening it
            -- into an anti-join that reads the entire matching set.
            LIMIT 1 OFFSET 0
          )
        LIMIT ${LIMITS.caseLawSourceFacetCountCap + 1}
      ) capped_judgments
    ) bucket
    WHERE bucket.count > 0
    ORDER BY bucket.count DESC, source.name, source.id
    LIMIT ${LIMITS.caseLawFacetLimit}
  `;

  const languageFacetQuery = sql`
    SELECT d.language AS value, count(distinct d.id)::int AS count
    ${facetFrom}
    WHERE ${matchPredicate}
      ${courtFilter}
      ${courtListFilter}
      ${countryFilter}
      ${provisionFilter}
      ${dateFromFilter}
      ${dateToFilter}
      ${typeFilter}
      ${sourceFilter}
    GROUP BY d.language
    ORDER BY count DESC
    LIMIT ${LIMITS.caseLawFacetLimit}
  `;

  return {
    hits: hitsQuery,
    total: countQuery,
    facets: {
      court: courtFacetQuery,
      year: yearFacetQuery,
      decisionType: decisionTypeFacetQuery,
      source: sourceFacetQuery,
      language: languageFacetQuery,
    },
  };
};

type RawRows = Record<string, unknown>[];

export const readCaseLawSearchHits = definePublicLawSharedQuery(
  PUBLIC_LAW_SHARED_QUERY.caseLawSearchHits,
  async (
    tx: CaseLawPublicReadTransaction,
    plan: CaseLawSearchPlan,
  ): Promise<RawRows> => await tx.execute(plan.hits),
);

export const readCaseLawSearchTotal = definePublicLawSharedQuery(
  PUBLIC_LAW_SHARED_QUERY.caseLawSearchTotal,
  async (
    tx: CaseLawPublicReadTransaction,
    plan: CaseLawSearchPlan,
  ): Promise<RawRows> => await tx.execute(plan.total),
);

const totalOf = (rows: RawRows): number => Number(rows.at(0)?.["total"]) || 0;

export const readCaseLawSearchFacet = definePublicLawSharedQuery(
  PUBLIC_LAW_SHARED_QUERY.caseLawSearchFacet,
  async (
    tx: CaseLawPublicReadTransaction,
    plan: CaseLawSearchPlan,
    facet: CaseLawSearchFacet,
  ): Promise<RawRows> => await tx.execute(plan.facets[facet]),
);

/**
 * The indexes of the query terms a row's vector holds, from the per-term
 * `boolean[]` the relaxed statement selects. Anything else is a statement
 * this module did not write.
 */
const heldTermIndexes = (value: unknown): ReadonlySet<number> => {
  if (
    !Array.isArray(value) ||
    !value.every((held) => typeof held === "boolean")
  ) {
    return panic("A relaxed search row carries no per-term matches");
  }
  return new Set(value.flatMap((held, index) => (held ? [index] : [])));
};

type PresentPostgresSearchPageOptions = {
  body: PostgresSearchBody;
  caseLawDb: CaseLawPublicReadDb;
  courtWeights: CourtWeightMap;
  isFirstPage: boolean;
  sort: SearchSort;
  relaxed: boolean;
  /** The words the search required, as `queryUsed` holds them. */
  queryReadings: ReturnType<typeof readCorpusFreeText>["readings"];
  hasMore: boolean;
  /** Decisions a reference named: nothing was read of the words they hold. */
  namedIds: ReadonlySet<string>;
  resultRows: RawRows;
  alternatesByGroupKey: Awaited<
    ReturnType<typeof readPublicDecisionLanguageAlternatesByGroup>
  >;
  countResultRaw: RawRows;
  courtResultRaw: RawRows;
  yearResultRaw: RawRows;
  decisionTypeResultRaw: RawRows;
  sourceResultRaw: RawRows;
  languageResultRaw: RawRows;
};

/**
 * The facets a page describes its result set by, or null when it describes
 * nothing: only a first page describes, and only for a request that names
 * its facets (`[]` asks for the total alone).
 */
const describedFacetsOf = (
  body: Pick<PostgresSearchBody, "facets">,
  isFirstPage: boolean,
): Readonly<NonNullable<PostgresSearchBody["facets"]>> | null =>
  isFirstPage ? (body.facets ?? null) : null;

/** The cursor a page ends with: the position of its last row in `sort`. */
const searchCursorAfterRow = (
  sort: SearchSort,
  row: RawRows[number],
): DecisionSearchCursor => {
  const id = String(row["decision_id"]);
  switch (sort) {
    case "relevance":
      return { sort, sortKey: Number(row["sort_key"]), id };
    case "newest":
      return {
        sort,
        position: decisionDatePositionOf({
          decisionDate: rawDecisionDate(row["decision_date"]),
          id,
        }),
      };
    default:
      sort satisfies never;
      return panic(`Unhandled search sort: ${String(sort)}`);
  }
};

const readSearchDocumentPresence = (value: unknown): boolean => {
  if (typeof value !== "boolean") {
    return panic("Search row is missing its document presence projection");
  }
  return value;
};

const presentPostgresSearchPage = async ({
  body,
  caseLawDb,
  courtWeights,
  isFirstPage,
  sort,
  relaxed,
  hasMore,
  namedIds,
  resultRows,
  alternatesByGroupKey,
  countResultRaw,
  courtResultRaw,
  yearResultRaw,
  decisionTypeResultRaw,
  sourceResultRaw,
  languageResultRaw,
  queryReadings,
}: PresentPostgresSearchPageOptions) => {
  const countResult = arrayOrEmpty(countResultRaw);
  const describedFacets = describedFacetsOf(body, isFirstPage);

  const lastRaw = resultRows.at(-1);
  const nextCursor =
    !relaxed && hasMore && lastRaw
      ? encodeDecisionSearchCursor(searchCursorAfterRow(sort, lastRaw))
      : null;

  const hits = resultRows.map((row) => {
    const languageGroupKey = toNullableString(row["language_group_key"]);
    const headline = toNullableString(row["headline"]);
    const presentation = courtPresentation(courtWeights, {
      country: String(row["country"]),
      court: String(row["court"]),
      courtId: toNullableString(row["court_id"]),
      ecli: toNullableString(row["ecli"]),
    });

    const caseNumberType = primaryReferenceTypeFromStored(
      row["case_number_type"],
    );
    const reading = row["term_reading"];
    const queryTerms =
      typeof reading === "number" && queryReadings[reading]
        ? queryReadings[reading].tokens
        : panic("Search row has no matching query reading");
    const wordsHeld = () =>
      namedIds.has(String(row["decision_id"]))
        ? NO_HIT_TERMS
        : allTermsHeld(queryTerms);
    return {
      decisionId: String(row["decision_id"]),
      caseNumber: String(row["case_number"]),
      caseNumberType,
      slug: toNullableString(row["slug"]),
      ecli: toNullableString(row["ecli"]),
      identifiers: decisionIdentifierProjection(row["identifiers"], {
        caseNumber: String(row["case_number"]),
        caseNumberType,
        ecli: toNullableString(row["ecli"]),
      }),
      court: String(row["court"]),
      courtAbbreviation: presentation.courtAbbreviation,
      courtTier: presentation.courtTier,
      country: String(row["country"]),
      language: String(row["language"]),
      languageAlternates: alternatesByGroupKey.alternatesFor({
        id: String(row["decision_id"]),
        languageGroupKey,
      }),
      decisionDate: rawDecisionDate(row["decision_date"]),
      decisionType: toNullableString(row["decision_type"]),
      decisionTypeKind: classifiedDecisionTypeKind(
        toNullableString(row["decision_type"]),
        String(row["country"]),
      ),
      sourceUrl: toNullableString(row["source_url"]),
      textAvailability: readSearchDocumentPresence(row["has_document"])
        ? DECISION_TEXT_AVAILABILITY.AVAILABLE
        : DECISION_TEXT_AVAILABILITY.METADATA_ONLY,
      textWithheldReason: decisionTextWithheldReason({
        allowsDerivedAi: readSearchSourceAiPermission(row["allows_derived_ai"]),
      }),
      keywords: readDecisionKeywords(row["keywords"]),
      headnote: readDecisionHeadnote({
        headnote: row["headnote"],
        keywords: row["keywords"],
        maxChars: decisionHeadnoteMaxChars(body.headnotePresentation),
      }),
      headline: headline ? escapeAndHighlight(headline) : null,
      // Postgres FTS scores whole decisions, so there is no passage to anchor
      // the hit to. Kept on both paths so the response shape does not depend
      // on which provider served it.
      anchorId: null,
      citationCount: servedCitationCount({
        country: String(row["country"]),
        count: Number(row["citation_count"]) || 0,
      }),
      citationAuthority: Number(row["citation_authority"]) || 0,
      // Whole-decision scoring has no passages to count, so the breadth
      // signal is the one match the decision itself is.
      matchingPassages: 1,
      match: relaxed ? ("some_terms" as const) : ("all_terms" as const),
      ...(relaxed
        ? hitTermsFromCoverage(queryTerms, heldTermIndexes(row["term_matches"]))
        : wordsHeld()),
      createdAt:
        row["created_at"] instanceof Date
          ? row["created_at"].toISOString()
          : String(row["created_at"]),
    };
  });

  const total =
    describedFacets !== null
      ? countedSearchTotal(SEARCH_TOTAL_TYPE.EXACT, totalOf(countResult))
      : SEARCH_TOTAL_NOT_COUNTED;

  const sourceBuckets = cappedSourceFacetBuckets(facetBuckets(sourceResultRaw));
  const facets: DecisionSearchFacets | null =
    describedFacets === null || describedFacets.length === 0
      ? null
      : {
          courtYear: null,
          court: groupCourtsByTier({
            buckets: facetBuckets(courtResultRaw),
            country: body.country,
            courtWeights,
            perTierLimit: LIMITS.caseLawFacetLimit,
          }),
          // Already newest-first from the statement; the year is the key it
          // grouped and ordered by.
          year: facetBuckets(yearResultRaw),
          decisionType: decisionTypeKindBuckets(
            facetBuckets(decisionTypeResultRaw),
          ),
          source: labelSourceBuckets(
            sourceBuckets,
            await readCaseLawSourceNames(
              caseLawDb,
              sourceBuckets.map((bucket) => bucket.value),
            ),
          ),
          language: facetBuckets(languageResultRaw),
        };

  return { hits, facets, total, nextCursor };
};

const czechCollectionIdentity = (
  country: string | undefined,
  intent: DecisionQueryIntent,
) =>
  country === "CZE" &&
  intent.type === "identifier" &&
  intent.kind === "reporter"
    ? intent
    : null;

/** What the entry asks for, read one way whichever path answers it. */
const searchIntentOf = (
  body: Pick<SearchDecisionsBody, "country" | "query">,
) => {
  const intent = parseDecisionQuery(body.query, {
    grammar: decisionDocketGrammarForCountry(body.country),
    reporters: decisionReporterGrammarForJurisdiction(body.country),
  });
  return { intent, collection: czechCollectionIdentity(body.country, intent) };
};

type SearchIdentity =
  | { role: "none" }
  | {
      role: Exclude<SearchIdentityRole, "none">;
      reference: DecisionIdentity;
    };

/**
 * The reference a search looks up and what the decisions it names do to the
 * answer. Every path takes its reference from here, so an entry that names a
 * decision on one names it on the other.
 */
const searchIdentityOf = (
  intent: DecisionQueryIntent,
  { paging }: { paging: boolean },
): SearchIdentity => {
  const role = searchIdentityRole(intent, { paging });
  return intent.type !== "identifier" || role === "none"
    ? { role: "none" }
    : { role, reference: intent };
};

type PlanPostgresSearchOptions = Omit<
  CaseLawSearchPlanOptions,
  "identityIds" | "match" | "pinnedIds"
> & {
  caseLawDb: CaseLawPublicReadDb;
  /** A collection citation never falls back to its words. */
  collection: ReturnType<typeof czechCollectionIdentity>;
  identityRole: SearchIdentityRole;
  namedIds: readonly SafeId<"caseLawDecision">[];
};

type PlannedPostgresSearch = {
  plan: CaseLawSearchPlan;
  /** Rows shown above the first page's own, named rather than matched. */
  pinnedRows: RawRows;
  /** The decisions a hit of this search was named by a reference for. */
  namedIds: ReadonlySet<string>;
};

/**
 * What a search reads, given the decisions its reference names: those
 * decisions, or its words with them pinned above. A reference that names
 * nothing within the filters leaves the words a text search, as on the
 * corpus index.
 */
const planPostgresSearch = async ({
  caseLawDb,
  collection,
  identityRole,
  namedIds,
  ...page
}: PlanPostgresSearchOptions): Promise<PlannedPostgresSearch> => {
  const textSearch = {
    plan: caseLawSearchPlan(page),
    pinnedRows: [],
    namedIds: new Set<string>(),
  };
  if (namedIds.length === 0) {
    return textSearch;
  }
  if (identityRole === "answer") {
    const plan = caseLawSearchPlan({ ...page, identityIds: namedIds });
    // Asked of the whole answer and not of this page, so a page past its end
    // is empty instead of a page of the text search.
    const inScope =
      collection !== null ||
      totalOf(
        await caseLawDb(async (tx) => await readCaseLawSearchTotal(tx, plan)),
      ) > 0;
    return inScope
      ? { plan, pinnedRows: [], namedIds: new Set(namedIds.map(String)) }
      : textSearch;
  }
  if (page.body.describeOnly === true) {
    return textSearch;
  }
  // Read on every page: a cursor is a position and carries no pins, and each
  // page leaves out the works the first one pinned.
  const named = caseLawSearchPlan({
    ...page,
    identityIds: namedIds,
    offset: 0,
    parsedCursor: null,
    sort: DEFAULT_SEARCH_SORT,
  });
  const pinnedRows = arrayOrEmpty(
    await caseLawDb(async (tx) => await readCaseLawSearchHits(tx, named)),
  ).slice(0, page.limit);
  const pinnedIds = pinnedRows.map((row) => String(row["decision_id"]));
  return {
    plan: caseLawSearchPlan({ ...page, pinnedIds }),
    pinnedRows: decisionPagePlacement(page.body).isFirstPage ? pinnedRows : [],
    namedIds: new Set(pinnedIds),
  };
};

const emptyCollectionPage = (
  body: SearchDecisionsBody,
  interpretation: DecisionQueryInterpretation,
  identifiedCount: number,
) => {
  const answer = searchAnswer({
    body,
    interpretation,
    hitCount: 0,
    countsResultSet: true,
  });
  return projectCaseLawSearchResponse(
    {
      ...answer,
      hits: [],
      facets: null,
      total: countedSearchTotal(SEARCH_TOTAL_TYPE.EXACT, 0),
      nextCursor: null,
      phases: LOOKUP_PHASES,
      pageReach: SEARCH_PAGE_REACH.REACHED,
      warnings:
        identifiedCount === 0
          ? [collectionCitationUnresolvedWarning(body.query)]
          : answer.warnings,
    },
    decisionHeadnoteMaxChars(body.headnotePresentation),
  );
};

export const searchPostgresDecisions = async (
  body: PostgresSearchBody,
  caseLawDb: CaseLawPublicReadDb,
) => {
  const limit = normalizeTenantPageLimit(
    body.limit ?? LIMITS.caseLawSearchPageSizeDefault,
  );
  const sort = body.sort ?? DEFAULT_SEARCH_SORT;
  const excerpt = excerptLengthOf(body);

  const { isFirstPage, offset } = decisionPagePlacement(body);

  // Validate cursor early so a tampered value fails visibly, and refuse one
  // that bounds a different order: its key is a position in that order.
  let parsedCursor: DecisionSearchCursor | null = null;
  if (body.cursor) {
    parsedCursor = decodeDecisionSearchCursor(body.cursor, sort);
    if (parsedCursor === null) {
      return status(400, { message: "Invalid cursor" });
    }
  }

  // Resolved here as well as on the corpus branch, through the same helper:
  // which words a search required is a property of the request, not of the
  // engine that answered it, so both providers must answer it identically.
  const { intent, collection } = searchIntentOf(body);
  const interpretation = interpretDecisionQuery({
    body,
    // Provision-reference grouping is supported only by the corpus index.
    configuredVariant: "off",
    intent,
  });

  // A cursor here is a position alone, so the page it opens looks the
  // reference up again and stays in the result set the first page was of.
  const identity = searchIdentityOf(intent, { paging: false });
  const namedIds =
    identity.role === "none"
      ? []
      : await findDecisionIdsByIdentity({
          caseLawDb,
          country: body.country,
          identity: identity.reference,
        });
  if (collection !== null && namedIds.length === 0) {
    return emptyCollectionPage(body, interpretation, 0);
  }
  const configs = await loadPublicFtsSearchConfigs();
  // One registry for both places the statements read it: the tier prior on
  // the decision itself, and the weight each incoming citation carries.
  const courtWeights = await loadPublicCourtWeights();
  const {
    plan,
    pinnedRows,
    namedIds: shownByName,
  } = await planPostgresSearch({
    body,
    caseLawDb,
    collection,
    identityRole: identity.role,
    namedIds,
    configs,
    courtWeights,
    excerpt,
    limit,
    offset,
    parsedCursor,
    // The words the search requires, not the sentence they were typed in.
    // `plainto_tsquery` AND-s what it is given, so this is the same
    // exclusion the corpus branch applies, applied at the same boundary.
    queryUsed: interpretation.queryUsed,
    sort,
  });

  // The total and the facets describe the result set, so only its first page
  // reads them, and only for a request that names its facets; a page reached
  // by cursor or by offset goes without.
  const describedFacets = describedFacetsOf(body, isFirstPage);
  const describesOnly = body.describeOnly === true;
  const onDescribedPage = async (
    read: (tx: CaseLawPublicReadTransaction) => Promise<RawRows>,
  ): Promise<RawRows> =>
    describedFacets === null ? [] : await caseLawDb(read);

  // A description alone reads no page.
  const readPageHits = async (): Promise<RawRows> =>
    describesOnly
      ? []
      : await caseLawDb(async (tx) => await readCaseLawSearchHits(tx, plan));

  const readRequestedFacet = async (
    facet: CaseLawSearchFacet,
  ): Promise<RawRows> => {
    if (describedFacets === null || !describedFacets.includes(facet)) {
      return [];
    }
    return await caseLawDb(
      async (tx) => await readCaseLawSearchFacet(tx, plan, facet),
    );
  };

  // Skip the expensive COUNT(*) and the facet queries on paginated requests;
  // these values describe the result set, not the page.
  const [
    hitsResultRaw,
    countResultRaw,
    courtResultRaw,
    yearResultRaw,
    decisionTypeResultRaw,
    sourceResultRaw,
    languageResultRaw,
  ] = await Promise.all([
    readPageHits(),
    onDescribedPage(async (tx) => await readCaseLawSearchTotal(tx, plan)),
    readRequestedFacet("court"),
    readRequestedFacet("year"),
    readRequestedFacet("decisionType"),
    readRequestedFacet("source"),
    readRequestedFacet("language"),
  ]);

  const strictHitsResult = arrayOrEmpty(hitsResultRaw);
  const requiredTerms = partitionCorpusFunctionWords(
    tokenizeCorpusFreeText(body.query),
    interpretation.functionWords,
  ).required;
  const relaxed =
    !describesOnly &&
    strictHitsResult.length === 0 &&
    shouldRelaxCaseLawSearch({
      body,
      intentType: intent.type,
      isFirstPage,
      requiredTerms,
      sort,
      strictHitCount: strictHitsResult.length,
      limit,
      strictEnd: SEARCH_PAGE_END.COMPLETE,
    });
  const hitsResult = relaxed
    ? arrayOrEmpty(
        await caseLawDb(
          async (tx) =>
            await readCaseLawSearchHits(
              tx,
              caseLawSearchPlan({
                body,
                configs,
                courtWeights,
                excerpt,
                limit,
                offset,
                parsedCursor,
                queryUsed: interpretation.queryUsed,
                sort,
                match: "any",
              }),
            ),
        ),
      )
    : strictHitsResult;
  const hasMore = hitsResult.length > limit;
  // The page's own rows stay last: the cursor is the position of the last one.
  const resultRows = [...pinnedRows, ...hitsResult.slice(0, limit)];
  const languageGroupKeys = [
    ...new Set(
      resultRows
        .map((row) => toNullableString(row["language_group_key"]))
        .filter((value): value is string => value !== null),
    ),
  ];
  const alternatesByGroupKey =
    await readPublicDecisionLanguageAlternatesByGroup({
      caseLawDb,
      languageGroupKeys,
    });

  const { hits, facets, total, nextCursor } = await presentPostgresSearchPage({
    body,
    caseLawDb,
    courtWeights,
    isFirstPage,
    sort,
    relaxed,
    queryReadings: readCorpusFreeText(interpretation.queryUsed).readings,
    hasMore,
    namedIds: shownByName,
    resultRows,
    alternatesByGroupKey,
    countResultRaw,
    courtResultRaw,
    yearResultRaw,
    decisionTypeResultRaw,
    sourceResultRaw,
    languageResultRaw,
  });

  const answer = searchAnswer({
    body,
    interpretation,
    hitCount: hits.length,
    partialHitCount: relaxed ? hits.length : 0,
    countsResultSet: isFirstPage && nextCursor === null,
  });
  return projectCaseLawSearchResponse(
    {
      hits,
      facets,
      total,
      nextCursor,
      phases: {
        scan: SEARCH_PAGINATION_COMPLETE,
        partialMatches: relaxed
          ? relaxedPhaseOutcome(
              { provider: "postgres", rows: hitsResult.length, slots: limit },
              SEARCH_PAGINATION_COMPLETE,
            )
          : SEARCH_PHASE_NOT_DUE,
      },
      pageReach: SEARCH_PAGE_REACH.REACHED,
      ...answer,
    },
    decisionHeadnoteMaxChars(body.headnotePresentation),
  );
};

// `country` is deliberately absent from the filters: it selects the index,
// not a clause. It does select the expansion dictionary and the stemming
// language, which is why both are resolved from it here rather than inside
// the query builder.
type CorpusIndexQueryOptions = {
  body: SearchDecisionsBody;
  jurisdictionClause: string | undefined;
  /** The contract of the one index a scoped read targets, else null. */
  contract: CorpusIndexGroupContract | null;
  fields: CaseLawCorpusQueryFields;
  expand?: CorpusTermExpander | undefined;
  /**
   * Passed in rather than read off `fields`, because the request can refuse
   * the exclusion the language allows: `strict` asks for every word, and an
   * identifier has no function words to drop.
   */
  functionWords: ReadonlySet<string> | null;
  /** Passed in for the same reason: `strict` matches only the words typed. */
  legalAlternatives: CorpusTermExpander | null;
  queryVariant: CorpusIndexQueryVariant;
  /** "any" is the relaxed phase's coverage-ranked query; absent is strict. */
  match?: "all" | "any" | undefined;
};

/** The request's filters named after the index fields they apply to. */
const caseLawCorpusFiltersOf = ({
  body,
  contract,
  jurisdictionClause,
}: Pick<
  CorpusIndexQueryOptions,
  "body" | "contract" | "jurisdictionClause"
>): CaseLawCorpusFilters => ({
  court: body.court,
  courts: body.courts,
  courtPartitions: courtPartitionsForCourtFilter(contract, body.court),
  dateFrom: body.dateFrom,
  dateTo: body.dateTo,
  decisionIds: body.provisionDecisionIds,
  documentType: body.decisionType,
  jurisdiction: jurisdictionClause,
  language: body.language,
  provision: provisionKeyFilterOf(body, contract),
  source: body.sourceId,
});

const buildCorpusIndexQuery = ({
  body,
  jurisdictionClause,
  contract,
  fields,
  expand,
  functionWords,
  legalAlternatives,
  queryVariant,
  match,
}: CorpusIndexQueryOptions): string | null =>
  caseLawCorpusQuery({
    jurisdiction: body.country,
    text: body.query,
    match,
    queryVariant,
    functionWords,
    legalAlternatives,
    filters: caseLawCorpusFiltersOf({ body, contract, jurisdictionClause }),
    expand,
    stemming: fields.stemming,
    legacyStemming: fields.legacyStemming,
    surfaceFields: fields.surfaceFields,
    keywordFields: fields.keywordFields,
  });

/**
 * The request as a facet counts across it: its own filter dropped, everything
 * else kept. A switch rather than a facet-to-field map, so a facet added
 * without an answer here does not compile.
 */
const bodyWithoutFacetFilter = (
  body: SearchDecisionsBody,
  facet: CorpusSearchFacetName,
): SearchDecisionsBody => {
  // The keys are dropped, not set to `undefined`: under
  // `exactOptionalPropertyTypes` an absent optional and one holding `undefined`
  // are different types, and only the first is a body.
  switch (facet) {
    case "court": {
      const { court: _court, courts: _courts, ...withoutCourt } = body;
      return withoutCourt;
    }
    case "decisionType": {
      const { decisionType: _decisionType, ...withoutType } = body;
      return withoutType;
    }
    case "source": {
      const { sourceId: _sourceId, ...withoutSource } = body;
      return withoutSource;
    }
    case "language": {
      const { language: _language, ...withoutLanguage } = body;
      return withoutLanguage;
    }
    case "year": {
      // The year facet's own filter is the date range the request carries.
      const { dateFrom: _dateFrom, dateTo: _dateTo, ...withoutDates } = body;
      return withoutDates;
    }
    default:
      facet satisfies never;
      return panic(`Unhandled search facet: ${String(facet)}`);
  }
};

type ResolveCorpusIndexQueryOptions = {
  body: SearchDecisionsBody;
  generation: string;
  jurisdictionClause: string | undefined;
  contract: CorpusIndexGroupContract | null;
  functionWords: ReadonlySet<string> | null;
  legalAlternatives: LegalAlternatives;
  queryVariant: CorpusIndexQueryVariant;
  /** Passed to the strict query only as absent; "any" builds the relaxed one. */
  match?: "all" | "any" | undefined;
};

type ResolvedCorpusIndexQuery = {
  resolved: ExpandedCorpusQuery;
  /**
   * The same query with one facet's own filter left out, built with whichever
   * expansion the resolver executed. A facet counted under a query built from
   * a different dictionary — or with a different stemming language, which the
   * `language` filter also selects — would describe a different result set
   * than the page it sits beside.
   */
  facetQueries: () => CorpusFacetQuery | null;
  termQueries: (words: readonly CorpusQueryWord[]) => string[];
};

/** Mode, dictionary, and shadow accounting are the shared resolver's. */
const resolveCorpusIndexQuery = ({
  body,
  generation,
  jurisdictionClause,
  contract,
  functionWords,
  legalAlternatives: alternatives,
  queryVariant,
  match,
}: ResolveCorpusIndexQueryOptions): ResolvedCorpusIndexQuery => {
  const legalAlternatives = legalAlternativesExpander(alternatives);
  const fields = caseLawCorpusQueryFields({
    generation,
    jurisdiction: body.country,
    language: body.language,
  });
  // Which expander produced the query the resolver chose is not something the
  // resolver reports, and rebuilding a facet query with the wrong one would
  // count a different result set. Recording it per built query and looking the
  // executed one up answers it exactly.
  const expanderByQuery = new Map<string, CorpusTermExpander | undefined>();
  const resolved = resolveExpandedCorpusQuery({
    build: (expand) => {
      const query = buildCorpusIndexQuery({
        body,
        jurisdictionClause,
        contract,
        fields,
        expand,
        functionWords,
        legalAlternatives,
        queryVariant,
        match,
      });
      if (query !== null) {
        expanderByQuery.set(query, expand);
      }
      return query;
    },
    jurisdiction: body.country,
    mode: envBase.QUERY_EXPANSION_MODE,
    text: body.query,
  });

  const facetQueries = (): CorpusFacetQuery | null => {
    if (resolved.type === "empty") {
      return null;
    }
    if (!expanderByQuery.has(resolved.query)) {
      return panic(
        "The resolved corpus query was not one this request built; a facet cannot be counted against it",
      );
    }
    const expand = expanderByQuery.get(resolved.query);
    return (facet) =>
      buildCorpusIndexQuery({
        body: bodyWithoutFacetFilter(body, facet),
        jurisdictionClause,
        contract,
        fields,
        expand,
        // The same exclusion the page was built with: a facet counted over
        // a query that required different words would describe a different
        // result set than the page it sits beside.
        functionWords,
        legalAlternatives,
        queryVariant,
      }) ??
      // Dropping a filter only ever widens the query. What can build to
      // nothing is the reader's text, and it did not, or the resolver
      // would have answered `empty` above.
      panic(
        `The ${facet} facet query built to nothing while the search did not`,
      );
  };

  return {
    // The alternatives are part of the ranking, so the identity a cursor
    // pins names them too: a continuation asked with others is stale.
    resolved:
      resolved.type === "empty"
        ? resolved
        : {
            dictionary: withLegalAlternativesIdentity(
              resolved.dictionary,
              alternatives,
            ),
            expansion: resolved.expansion,
            query: resolved.query,
            type: resolved.type,
          },
    facetQueries,
    termQueries: (words) => {
      if (resolved.type === "empty" || !expanderByQuery.has(resolved.query)) {
        return panic("Term coverage requires an executed corpus query");
      }
      const expand = expanderByQuery.get(resolved.query);
      return distinctCorpusQueryWords(words).map((word) =>
        corpusWordQuery(
          word,
          (query) =>
            buildCorpusIndexQuery({
              body: { ...body, query },
              jurisdictionClause,
              contract,
              fields,
              expand,
              functionWords,
              legalAlternatives,
              queryVariant,
            }) ?? panic("Required term built to an empty coverage query"),
        ),
      );
    },
  };
};

const extractCorpusSnippet = (
  snippet: Record<string, unknown> | undefined,
): string | null => {
  const text = snippet?.["text"];
  const raw = Array.isArray(text) ? text.join(CORPUS_FRAGMENT_JOIN) : text;
  if (typeof raw !== "string" || raw.length === 0) {
    return null;
  }
  return raw.replaceAll("<b>", "<mark>").replaceAll("</b>", "</mark>");
};

/**
 * Reapply the request filters against the current rows: a stale corpus hit
 * (metadata changed, async re-index/delete pending) must not satisfy filters
 * it no longer matches. Both reads apply them, so the page read that actually
 * emits publisher text re-proves the row is still servable rather than
 * inheriting the candidate read's answer.
 */
type CaseLawSearchRowFilterBody = Pick<
  SearchDecisionsBody,
  | "country"
  | "court"
  | "courts"
  | "category"
  | "hasLegalSentence"
  | "docketRegisters"
  | "senate"
  | "provision"
  | "dateFrom"
  | "dateTo"
  | "decisionType"
  | "sourceId"
  | "language"
>;

/**
 * The row filters a provision does not take part in. Membership in a
 * provision is decided per row by a bounded link probe, never by these
 * filters, so the type refuses a body that names one: a caller drops it with
 * {@link withoutProvision}, which states that it decides membership itself.
 */
type CaseLawNonProvisionRowFilterBody = Omit<
  CaseLawSearchRowFilterBody,
  "provision"
> & {
  provision?: never;
};

const withoutProvision = ({
  provision: _provision,
  ...body
}: CaseLawSearchRowFilterBody): CaseLawNonProvisionRowFilterBody => body;

/**
 * Which published rows a read admits.
 *
 * `indexed`: the ids came from the serving index, and the page shows text
 * read from that copy, so only a decision the serving generation holds a
 * copy of may stand for a hit. A queued upsert keeps the applied copy
 * standing (its snippet may be one parse old); a queued erasure, a copy in
 * an index the decision's country no longer routes to, or no copy at all
 * does not.
 *
 * `published`: the database named the ids itself (a docket or an ECLI), and
 * the page shows no index text for them. Every published row answers, as on
 * the reader: a projection that lags or failed must never make a decision
 * the reader opens look absent from search. Redaction needs no index state
 * here; the published view already excludes a redacted row.
 */
type CaseLawRowAdmission = "indexed" | "published";

const caseLawNonProvisionRowFilters = (
  body: CaseLawNonProvisionRowFilterBody,
  generation: string,
  admission: CaseLawRowAdmission,
): SQL[] => {
  const filters: SQL[] = [redistributableCaseLawSource];
  switch (admission) {
    case "indexed":
      filters.push(servedCaseLawCorpusProjection(generation));
      break;
    case "published":
      break;
    default:
      admission satisfies never;
      return panic(`Unhandled row admission: ${String(admission)}`);
  }
  if (body.court) {
    filters.push(eq(publishedCaseLawDecisions.court, body.court));
  }
  if (body.courts !== undefined) {
    filters.push(inArray(publishedCaseLawDecisions.court, body.courts));
  }
  if (body.category !== undefined) {
    filters.push(
      sql`${decisionSearchCategorySql(publishedCaseLawDecisions.metadata)} = ${body.category}`,
    );
  }
  if (body.hasLegalSentence !== undefined) {
    filters.push(
      sql`${decisionHasLegalSentenceSql(publishedCaseLawDecisions.metadata)} = ${body.hasLegalSentence}`,
    );
  }
  if (body.docketRegisters !== undefined || body.senate !== undefined) {
    filters.push(
      decisionDocketRegisterSql(publishedCaseLawDecisions.caseNumber, body),
    );
  }
  filters.push(eq(publishedCaseLawDecisions.country, body.country));
  if (body.dateFrom) {
    filters.push(
      sql`${publishedCaseLawDecisions.decisionDate} >= ${body.dateFrom}`,
    );
  }
  if (body.dateTo) {
    filters.push(
      sql`${publishedCaseLawDecisions.decisionDate} <= ${body.dateTo}`,
    );
  }
  if (body.decisionType) {
    filters.push(
      decisionTypeFilterSql(
        publishedCaseLawDecisions.decisionType,
        body.decisionType,
        body.country,
      ),
    );
  }
  if (body.sourceId) {
    filters.push(eq(publishedCaseLawDecisions.sourceId, body.sourceId));
  }
  if (body.language) {
    filters.push(eq(publishedCaseLawDecisions.language, body.language));
  }
  return filters;
};

type DecisionRowsQueryOptions = {
  admission: CaseLawRowAdmission;
  body: CaseLawSearchRowFilterBody;
  generation: string;
  ids: SafeId<"caseLawDecision">[];
  /** Membership already established while producing these candidates. */
  provisionProofs?: ReadonlyMap<string, ProvisionLinkReadOutcome>;
};

/** A candidate read ranks its rows, so it reads by the registry they rank by. */
type CandidateDecisionRowsQueryOptions = DecisionRowsQueryOptions & {
  /** Which courts read a stated instance (`scopedDecisionInstanceSql`). */
  courtWeights: CourtWeightMap;
};

const provisionOutcomeForRow = (
  body: CaseLawSearchRowFilterBody,
  proofs: ReadonlyMap<string, ProvisionLinkReadOutcome> | undefined,
): SQL<ProvisionLinkReadOutcome> | null => {
  if (body.provision === undefined) {
    return null;
  }
  const probe = provisionLinkReadOutcomeSql({
    decisionId: sql`${publishedCaseLawDecisions.id}`,
    jurisdiction: body.country,
    provision: body.provision,
  });
  if (proofs === undefined) {
    return probe;
  }
  const provedMatches = [...proofs]
    .filter(([, outcome]) => outcome.type === "match")
    .map(([id]) => sql`${id}::uuid`);
  return provedMatches.length === 0
    ? probe
    : sql<ProvisionLinkReadOutcome>`CASE
        WHEN ${publishedCaseLawDecisions.id} IN (${sql.join(provedMatches, sql`, `)})
          THEN jsonb_build_object('type', 'match')
        ELSE ${probe}
      END`;
};

type ProvisionRecord<
  Row extends { provisionOutcome: ProvisionLinkReadOutcome | null },
> = {
  id: string;
  row: Row | null;
};

const partitionProvisionRecords = async <
  Row extends { provisionOutcome: ProvisionLinkReadOutcome | null },
>(
  tx: CaseLawPublicReadTransaction,
  { body }: { body: CaseLawSearchRowFilterBody },
  records: readonly ProvisionRecord<Row>[],
) => {
  const continuations = records.flatMap(({ id, row }) =>
    row?.provisionOutcome?.type === "incomplete"
      ? [{ id, after: row.provisionOutcome.after }]
      : [],
  );
  const continuedMatches = new Set(
    body.provision === undefined || continuations.length === 0
      ? []
      : (
          await tx
            .select({ id: sql<string>`continuation.id` })
            .from(
              sql`jsonb_to_recordset(${JSON.stringify(
                continuations.map(({ id, after }) => ({
                  id,
                  anchor: after.anchor,
                  span_start: after.spanStart,
                })),
              )}::text::jsonb) AS continuation(id uuid, anchor text, span_start integer)`,
            )
            .where(
              provisionLinkMatchSql({
                decisionId: sql`continuation.id`,
                jurisdiction: body.country,
                provision: body.provision,
                after: {
                  anchor: sql`continuation.anchor`,
                  spanStart: sql`continuation.span_start`,
                },
              }),
            )
        ).map(({ id }) => id),
  );
  const resolved = records.map(
    ({
      id,
      row,
    }): { id: string; row: Omit<Row, "provisionOutcome"> | null } => {
      if (row === null) {
        return { id, row: null };
      }
      const { provisionOutcome, ...rest } = row;
      const member =
        body.provision === undefined ||
        provisionOutcome?.type === "match" ||
        continuedMatches.has(id);
      return { id, row: member ? rest : null };
    },
  );
  return partitionReturnedCorpusRecords(resolved);
};

/**
 * What blending a candidate needs, and nothing else. A request reads this for
 * every candidate the scan reaches — a few hundred of them — so every column
 * here is paid for a couple of hundred times to serve a page of ten. The
 * authority and the deciding court drive the blend, the work key folds the
 * language versions of one judgment. SQL evaluates eligibility for every
 * candidate so rehydration can account for exclusions before ranking.
 *
 * Unresolved: a row is returned whether or not it cites a requested
 * provision, carrying the probe's `provisionOutcome`. Only
 * {@link candidateDecisionRowsQuery} decides membership; this form exists for
 * plan measurement, and the module ownership rule confines its importers.
 */
export const unresolvedCandidateDecisionRowsStatement = (
  tx: CaseLawPublicReadTransaction,
  {
    admission,
    body,
    courtWeights,
    generation,
    ids,
    provisionProofs,
  }: CandidateDecisionRowsQueryOptions,
) => {
  const requestedIds = sql`(SELECT unnest(ARRAY[${sql.join(
    ids.map((id) => sql`${id}::uuid`),
    sql`, `,
  )}]::uuid[]) AS id) AS requested`;
  const eligibleRows = tx
    .select({
      id: publishedCaseLawDecisions.id,
      citationAuthority: publishedCaseLawDecisions.citationAuthority,
      // The court's weight is a blend signal; the country scopes the pattern
      // match that resolves it, since court names repeat across borders.
      court: publishedCaseLawDecisions.court,
      // The stated instance, read only for a court an instance-scoped row
      // names; NULL, without a metadata read, for every other court.
      instance: sql<DecisionInstance | null>`${sql.raw(
        scopedDecisionInstanceSql(
          "case_law_published_decisions",
          flattenCourtWeightEntries(courtWeights),
        ),
      )}`.as("decision_instance"),
      country: publishedCaseLawDecisions.country,
      // A directory court is ranked by its id, not by its name.
      courtId: publishedCaseLawDecisions.courtId,
      languageGroupKey: publishedCaseLawDecisions.languageGroupKey,
      // The copy a page's snippet and anchor are read from.
      appliedRevision:
        caseLawCorpusAppliedRevision(generation).as("applied_revision"),
      appliedGeneration:
        caseLawCorpusServingGeneration(generation).as("applied_generation"),
      canRecur:
        sql<boolean>`CASE WHEN ${caseLawCorpusDocumentCanRecur(generation)}
        THEN true ELSE EXISTS (
        SELECT 1 FROM ${publishedCaseLawDecisions} sibling
        WHERE sibling.language_group_key = ${publishedCaseLawDecisions.languageGroupKey}
          AND sibling.id <> ${publishedCaseLawDecisions.id}
      ) END`.as("can_recur"),
      provisionOutcome:
        sql<ProvisionLinkReadOutcome | null>`${provisionOutcomeForRow(body, provisionProofs)}`.as(
          "provision_outcome",
        ),
    })
    .from(publishedCaseLawDecisions)
    .innerJoin(
      caseLawSources,
      eq(caseLawSources.id, publishedCaseLawDecisions.sourceId),
    )
    .where(
      allOf([
        inArray(publishedCaseLawDecisions.id, ids),
        ...caseLawNonProvisionRowFilters(
          withoutProvision(body),
          generation,
          admission,
        ),
      ]),
    )
    // Bounds the content branch and keeps its subplans behind eligibility.
    .limit(ids.length)
    .as("eligible_candidates");
  return tx
    .select({ id: sql<string>`requested.id`, row: getColumns(eligibleRows) })
    .from(requestedIds)
    .leftJoin(eligibleRows, sql`requested.id = ${eligibleRows.id}`)
    .limit(ids.length);
};

export const candidateDecisionRowsQuery = async (
  tx: CaseLawPublicReadTransaction,
  options: CandidateDecisionRowsQueryOptions,
) =>
  partitionProvisionRecords(
    tx,
    options,
    await unresolvedCandidateDecisionRowsStatement(tx, options),
  );

type CandidateDecisionRowsRead = Awaited<
  ReturnType<typeof candidateDecisionRowsQuery>
>;

type CandidateDecisionRow = CandidateDecisionRowsRead["rows"][number];

type ServableCandidateRevisionsOptions = {
  body: CaseLawSearchRowFilterBody;
  /** Which courts read a stated instance (`scopedDecisionInstanceSql`). */
  courtWeights: CourtWeightMap;
  generation: string;
  ids: readonly SafeId<"caseLawDecision">[];
};

/**
 * Which candidates of a generation that stores the ranking signals the page
 * read would serve, and the copy it would serve each from: the page read's own
 * admission (`caseLawNonProvisionRowFilters` under `indexed`), its applied
 * revision and, under a provision filter, the bounded probe of the
 * decision's links ({@link provisionLinkReadOutcomeSql}), which only
 * {@link servableCandidateRevisionsQuery} turns into membership. The blend
 * reads its signals off the hits of that copy, so this is the database half
 * of every indexed ranking.
 *
 * Keyed and bounded: one statement per scan round for the ids that round
 * reached first, each id probing the published decision, its source and its
 * projection state by primary key. A requested id the read does not return is
 * reported excluded. The same read carries the decision's stated instance,
 * which the index does not store, so an index hit ranks at the instance the
 * Postgres path ranks it at, without a statement of its own: a scoped court's
 * row looks it up with a unique point read on id through the search-candidate
 * index, and every other row reads nothing more.
 */
export const servableCandidateRevisionsStatement = (
  tx: CaseLawPublicReadTransaction,
  { body, courtWeights, generation, ids }: ServableCandidateRevisionsOptions,
) => {
  const requestedIds = sql`(SELECT unnest(ARRAY[${sql.join(
    ids.map((id) => sql`${id}::uuid`),
    sql`, `,
  )}]::uuid[]) AS id) AS requested`;
  const servableRows = tx
    .select({
      id: publishedCaseLawDecisions.id,
      // Looked up, with a unique point read on id through the
      // search-candidate index, only for a court an instance-scoped row
      // names; NULL otherwise. An unfiltered read never names `metadata`, so
      // it stays on the covering index; a category, legal-sentence or docket
      // filter reads the row and a provision adds its link probe, each no
      // more than the wide read decides them with.
      instance: scopedDecisionInstanceLookupSql(
        "case_law_published_decisions",
        flattenCourtWeightEntries(courtWeights),
      ).as("decision_instance"),
      appliedRevision:
        caseLawCorpusAppliedRevision(generation).as("applied_revision"),
      appliedGeneration:
        caseLawCorpusServingGeneration(generation).as("applied_generation"),
      provisionOutcome:
        sql<ProvisionLinkReadOutcome | null>`${provisionOutcomeForRow(body, undefined)}`.as(
          "provision_outcome",
        ),
      languageGroupKey: publishedCaseLawDecisions.languageGroupKey,
    })
    .from(publishedCaseLawDecisions)
    .innerJoin(
      caseLawSources,
      eq(caseLawSources.id, publishedCaseLawDecisions.sourceId),
    )
    .where(
      allOf([
        inArray(publishedCaseLawDecisions.id, [...ids]),
        ...caseLawNonProvisionRowFilters(
          withoutProvision(body),
          generation,
          "indexed",
        ),
      ]),
    )
    .limit(ids.length)
    .as("servable_candidates");
  return tx
    .select({ id: sql<string>`requested.id`, row: getColumns(servableRows) })
    .from(requestedIds)
    .leftJoin(servableRows, sql`requested.id = ${servableRows.id}`)
    .limit(ids.length);
};

export const servableCandidateRevisionsQuery = async (
  tx: CaseLawPublicReadTransaction,
  options: ServableCandidateRevisionsOptions,
) => {
  const records = await servableCandidateRevisionsStatement(tx, options);
  // A copy stands only where the decision also cites a requested provision:
  // the probe's outcome, continued past its row budget in one statement.
  return await partitionProvisionRecords(
    tx,
    options,
    records.map(({ id, row }) => {
      const appliedRevision = row?.appliedRevision ?? null;
      return {
        id,
        row:
          row === null || appliedRevision === null
            ? null
            : {
                id: row.id,
                appliedRevision,
                appliedGeneration: row.appliedGeneration,
                instance: row.instance,
                provisionOutcome: row.provisionOutcome,
                languageGroupKey: row.languageGroupKey,
              },
      };
    }),
  );
};

/**
 * What a request has learned about the copies PostgreSQL serves: the copy for
 * each id the keyed read admitted, null for an id it did not. Read once per
 * id, so a scan's later rounds probe only the ids they reach first.
 */
type ServableCaseLawCopies = Map<string, ServableCaseLawCopy | null>;

/**
 * The servable copies a search call has read, shared by its phrasings. The
 * phrasings of one agent call search the same filters with different words,
 * so the engine proposes many of the same decisions to each; whichever
 * phrasing reaches a decision first reads its copy, and the others take that
 * answer instead of probing the same rows again.
 */
export type ReadServableCaseLawCopies =
  CaseLawSearchCallScope["servableCopies"];

/**
 * Every row filter a keyed decision read applies, so two phrasings share an
 * answer only when the read would give it to both. Total over the filter
 * body: a filter added there does not compile until it is named here.
 */
type RowFilterScope = {
  [Field in keyof CaseLawSearchRowFilterBody]-?:
    CaseLawSearchRowFilterBody[Field] | undefined;
};

const rowFilterScope = (body: CaseLawSearchRowFilterBody): RowFilterScope => ({
  country: body.country,
  court: body.court,
  courts: body.courts,
  category: body.category,
  hasLegalSentence: body.hasLegalSentence,
  docketRegisters: body.docketRegisters,
  senate: body.senate,
  provision: body.provision,
  dateFrom: body.dateFrom,
  dateTo: body.dateTo,
  decisionType: body.decisionType,
  sourceId: body.sourceId,
  language: body.language,
});

/**
 * The scope two phrasings share servable copies under: the generation, every
 * row filter, and the courts whose instance the read projects, so a registry
 * refresh that scopes another court starts a fresh scope instead of serving an
 * instance read under the old set.
 */
const servableCopyScope = (
  body: CaseLawSearchRowFilterBody,
  generation: string,
  courtWeights: CourtWeightMap,
): string =>
  canonicalCorpusJson({
    generation,
    filters: rowFilterScope(body),
    instanceScopedCourts: scopedDecisionInstancePatterns(
      flattenCourtWeightEntries(courtWeights),
    ),
  });

/**
 * The scope phrasings join one decision rows read under: what the read
 * admits, the generation, every row filter and, for a read that projects a
 * stated instance, the courts it projects one for.
 */
const decisionRowsScope = ({
  admission,
  body,
  generation,
  courtWeights,
}: {
  admission: CaseLawRowAdmission;
  body: CaseLawSearchRowFilterBody;
  generation: string;
  courtWeights: CourtWeightMap | null;
}): string =>
  canonicalCorpusJson({
    admission,
    generation,
    filters: rowFilterScope(body),
    instanceScopedCourts:
      courtWeights === null
        ? null
        : scopedDecisionInstancePatterns(
            flattenCourtWeightEntries(courtWeights),
          ),
  });

/** The part of a batch's rows read that answers `ids`. */
const rowsReadFor = <
  Row extends { id: string },
  Disposition extends { id: string },
>(
  { rows, dispositions }: { rows: Row[]; dispositions: Disposition[] },
  ids: readonly string[],
) => {
  const own = new Set(ids);
  return {
    rows: rows.filter((row) => own.has(row.id)),
    dispositions: dispositions.filter((disposition) => own.has(disposition.id)),
  };
};

/** The scan's accessor for the hits of the applied copies, and nothing else. */
type AppliedCorpusProjections = (
  appliedById: ReadonlyMap<string, CorpusAppliedProjection>,
) => ReadonlyMap<string, CorpusIndexHit>;

type IndexedCandidateRowsOptions = {
  appliedProjections: AppliedCorpusProjections;
  body: CaseLawSearchRowFilterBody;
  caseLawDb: CaseLawPublicReadDb;
  candidates: readonly { id: string }[];
  courtWeights: CourtWeightMap;
  generation: string;
  hitDispositions: CorpusHitDispositionCounter;
  hydrated: HydratedDecisionRows;
  servable: ServableCaseLawCopies;
  readServableCopies: ReadServableCaseLawCopies;
  /** Adds the ids another phrasing's read answered. */
  countShared: (ids: number) => void;
  timeDbRead: TimeDbRead;
};

/**
 * The candidate rows of a generation that stores the ranking signals: the
 * copy PostgreSQL serves each candidate from (`servableCandidateRevisionsQuery`),
 * and the signals read off that copy's best scanned passage. The row shape is
 * the database read's, so the blend, the fold and the cursor groups run
 * unchanged on either source.
 *
 * A candidate PostgreSQL does not serve is recorded null and never ranks. A
 * served candidate whose applied copy the scan has not reached yet stays
 * unrecorded: only a stale copy of it matched so far, and a later round may
 * reach the applied one. A hit without a well-formed signal set is excluded
 * like a row the database did not return.
 */
const readIndexedCandidateRows = async ({
  appliedProjections,
  body,
  caseLawDb,
  candidates,
  courtWeights,
  generation,
  hitDispositions,
  hydrated,
  servable,
  readServableCopies,
  countShared,
  timeDbRead,
}: IndexedCandidateRowsOptions): Promise<void> => {
  const unread = candidates
    .filter((candidate) => !servable.has(candidate.id))
    .map((candidate) => toSafeId<"caseLawDecision">(candidate.id));
  if (unread.length > 0) {
    // Only this phrasing's own statements are its database reads: a round a
    // sibling's read answered sends nothing, so it adds no read and no
    // database time here, and `candidatesShared` says which ids it took.
    const read = await readServableCopies({
      scope: servableCopyScope(body, generation, courtWeights),
      keys: unread,
      read: async (ids) => {
        const own = await timeDbRead(
          async () =>
            await caseLawDb(
              async (tx) =>
                await servableCandidateRevisionsQuery(tx, {
                  body,
                  courtWeights,
                  generation,
                  ids: ids.map((id) => toSafeId<"caseLawDecision">(id)),
                }),
            ),
        );
        const copies = new Map<string, ServableCaseLawCopy | null>(
          ids.map((id) => [id, null]),
        );
        for (const copy of own.rows) {
          copies.set(String(copy.id), copy);
        }
        return copies;
      },
    });
    countShared(read.shared);
    // Excluded is what the keyed read did not return: the same disposition
    // whichever phrasing's read answered it.
    const copies = unread.map((id) => ({
      id,
      copy: read.values.get(id) ?? null,
    }));
    recordCorpusRehydrationDispositions(
      partitionReturnedCorpusRecords(
        copies.map(({ id, copy }) => ({ id, row: copy })),
      ).dispositions,
      hitDispositions,
    );
    for (const { id, copy } of copies) {
      servable.set(id, copy);
    }
  }
  const copies = candidates.flatMap((candidate) => {
    const copy = servable.get(candidate.id);
    if (copy === null) {
      hydrated.set(candidate.id, null);
    }
    return copy === null || copy === undefined || hydrated.has(candidate.id)
      ? []
      : [copy];
  });
  const fieldsById = appliedProjections(caseLawAppliedProjections(copies));
  const malformed: { id: string; type: "excluded" }[] = [];
  for (const copy of copies) {
    const fields = fieldsById.get(copy.id);
    if (fields === undefined) {
      continue;
    }
    const row = indexedCaseLawCandidateRow(copy, fields);
    if (row === null) {
      malformed.push({ id: copy.id, type: "excluded" });
    }
    hydrated.set(copy.id, row);
  }
  recordCorpusRehydrationDispositions(malformed, hitDispositions);
};

/**
 * Everything a result card shows, read only for the ids the page emits. The
 * publisher summary and the identifier aggregate are the expensive parts, and
 * a page of ten is the only place they are wanted.
 *
 * Unresolved, like {@link unresolvedCandidateDecisionRowsStatement}: only
 * {@link pageDecisionRowsQuery} decides provision membership.
 */
export const unresolvedPageDecisionRowsStatement = (
  tx: CaseLawPublicReadTransaction,
  {
    admission,
    body,
    generation,
    ids,
    provisionProofs,
  }: DecisionRowsQueryOptions,
) => {
  const requestedIds = sql`(SELECT unnest(ARRAY[${sql.join(
    ids.map((id) => sql`${id}::uuid`),
    sql`, `,
  )}]::uuid[]) AS id) AS requested`;
  const columns = publicDecisionRowColumns();
  const eligibleRows = tx
    .select({
      ...columns,
      hasDocument: publicRowHoldsDocumentFor(publishedCaseLawDecisions).as(
        "has_document",
      ),
      sourceDescriptor: caseLawSources.descriptor,
      headnote: columns.headnote.as("headnote"),
      keywords: columns.keywords.as("keywords"),
      // Compared with the revision the page's passages were read from.
      appliedRevision:
        caseLawCorpusAppliedRevision(generation).as("applied_revision"),
      // An engine excerpt is read from the text: none is shown while the
      // text is not.
      textShown:
        sql<boolean>`${decisionTextShownSql(publishedCaseLawDecisions)}`.as(
          "text_shown",
        ),
      // The hit carries every identifier the publisher supplied; a list row
      // does not, so this one column is the search's own.
      identifiers: sql<unknown>`coalesce((
        SELECT jsonb_agg(
          jsonb_build_object(
            'type', identifier.type,
            'value', identifier.value
          )
          ORDER BY identifier.type, identifier.value
        )
        FROM ${caseLawDecisionIdentifiers} identifier
        WHERE identifier.decision_id = ${publishedCaseLawDecisions.id}
      ), '[]'::jsonb)`.as("identifiers"),
      provisionOutcome:
        sql<ProvisionLinkReadOutcome | null>`${provisionOutcomeForRow(body, provisionProofs)}`.as(
          "provision_outcome",
        ),
    })
    .from(publishedCaseLawDecisions)
    .innerJoin(
      caseLawSources,
      eq(caseLawSources.id, publishedCaseLawDecisions.sourceId),
    )
    .where(
      allOf([
        inArray(publishedCaseLawDecisions.id, ids),
        ...caseLawNonProvisionRowFilters(
          withoutProvision(body),
          generation,
          admission,
        ),
      ]),
    )
    // Bounds the content branch and keeps its subplans behind eligibility.
    .limit(ids.length)
    .as("eligible_page");
  return tx
    .select({ id: sql<string>`requested.id`, row: getColumns(eligibleRows) })
    .from(requestedIds)
    .leftJoin(eligibleRows, sql`requested.id = ${eligibleRows.id}`)
    .limit(ids.length);
};

export const pageDecisionRowsQuery = async (
  tx: CaseLawPublicReadTransaction,
  options: DecisionRowsQueryOptions,
) =>
  partitionProvisionRecords(
    tx,
    options,
    await unresolvedPageDecisionRowsStatement(tx, options),
  );

type PageDecisionRow = Awaited<
  ReturnType<typeof pageDecisionRowsQuery>
>["rows"][number];

/**
 * What one request has read so far: a row, or null for an id the current
 * rows no longer answer for (filtered out, scrubbed, pending). A scan ranks
 * everything it has accumulated after every round, so without this record
 * each round re-reads what the earlier rounds read, and the request's
 * database work grows with the square of the rounds.
 */
type HydratedDecisionRows = Map<string, CandidateDecisionRow | null>;

/**
 * Brackets the database call a read makes, so a caller measuring Postgres
 * time measures the wait and not the work around it. Absent wherever nothing
 * is being measured.
 */
type TimeDbRead = <TRead>(run: () => Promise<TRead>) => Promise<TRead>;

const untimedDbRead: TimeDbRead = async (run) => await run();

type PageDecisionRowsRead = Awaited<ReturnType<typeof pageDecisionRowsQuery>>;

type ReadCaseLawPageDecisionRowsOptions = {
  body: SearchDecisionsBody;
  caseLawDb: CaseLawPublicReadDb;
  generation: string;
  /** The ids the page emits, after ranking and the language-group fold. */
  ids: readonly string[];
  timeDbRead?: TimeDbRead | undefined;
  hitDispositions?: CorpusHitDispositionCounter | undefined;
  /**
   * Joins the page reads other phrasings of one call make in the same turn.
   * Absent: the page is read alone.
   */
  readTogether?:
    | TurnBatchedRead<SafeId<"caseLawDecision">, PageDecisionRowsRead>
    | undefined;
};

const readPageDecisionRowsAdmitting = async (
  admission: CaseLawRowAdmission,
  {
    body,
    caseLawDb,
    generation,
    ids,
    timeDbRead = untimedDbRead,
    hitDispositions = createCorpusHitDispositionCounter(),
    readTogether = readUnbatched,
  }: ReadCaseLawPageDecisionRowsOptions,
): Promise<Map<string, PageDecisionRow>> => {
  if (ids.length === 0) {
    return new Map();
  }
  const batch = await readTogether({
    scope: decisionRowsScope({
      admission,
      body,
      generation,
      courtWeights: null,
    }),
    items: new Map(ids.map((id) => [id, toSafeId<"caseLawDecision">(id)])),
    read: async (batchIds) =>
      await timeDbRead(
        async () =>
          await caseLawDb(
            async (tx) =>
              await pageDecisionRowsQuery(tx, {
                admission,
                body,
                generation,
                ids: [...batchIds.values()],
              }),
          ),
      ),
  });
  const read = rowsReadFor(batch, ids);
  recordCorpusRehydrationDispositions(read.dispositions, hitDispositions);
  return new Map(read.rows.map((row) => [String(row.id), row]));
};

/**
 * The wide read, for one page of search hits. Kept independently callable for
 * the same reason the candidate read is: the restricted-role census executes
 * the exact production projection without a live search engine.
 */
export const readCaseLawPageDecisionRows = async (
  options: ReadCaseLawPageDecisionRowsOptions,
): Promise<Map<string, PageDecisionRow>> =>
  await readPageDecisionRowsAdmitting("indexed", options);

/** The wide read for decisions an identifier named: every published row answers. */
export const readNamedCaseLawPageDecisionRows = async (
  options: ReadCaseLawPageDecisionRowsOptions,
): Promise<Map<string, PageDecisionRow>> =>
  await readPageDecisionRowsAdmitting("published", options);

type RehydrateCaseLawCandidatesOptions = CorpusCandidateRankingInput & {
  body: SearchDecisionsBody;
  caseLawDb: CaseLawPublicReadDb;
  /**
   * The court rank registry, read once for the request. Every court a
   * jurisdiction ranks is in it; an empty map ranks every court at the
   * default tier, which contributes nothing to the blend.
   */
  courtWeights: CourtWeightMap;
  generation: string;
  /** The request's record of rows read so far; only ids absent from it are read. */
  hydrated?: HydratedDecisionRows | undefined;
  groups?: DecisionWorkGroups;
  readGroupsTogether?: ReadDecisionWorkGroupsTogether;
  timeGroupsRead?: TimeDbRead;
  carryGroups?: boolean;
  /**
   * A generation that stores the ranking signals on every passage: the
   * candidate rows are the keyed read of the copies PostgreSQL serves plus
   * the signals on those copies' scanned passages (`readIndexedCandidateRows`)
   * instead of the wide database read. Absent: the database read.
   */
  indexed?:
    | {
        appliedProjections: AppliedCorpusProjections;
        /** The request's record of servable copies, shared by its scans. */
        servable: ServableCaseLawCopies;
        /** The call's reader, shared by its phrasings; absent, nothing is shared. */
        readServableCopies?: ReadServableCaseLawCopies | undefined;
        /** Adds the ids another phrasing's read answered. */
        countShared?: ((ids: number) => void) | undefined;
        /**
         * Present when the scan reads only a settled prefix of the ranking:
         * candidates are probed in rank order until it is settled
         * (`admitLazily`) and the ranking may be partial. Absent: every
         * candidate is probed.
         */
        lazy?:
          | {
              demand: CorpusRankingDemand;
              scannedUpperScores: ScannedUpperScores;
            }
          | undefined;
      }
    | undefined;
  timeDbRead?: TimeDbRead | undefined;
  hitDispositions?: CorpusHitDispositionCounter | undefined;
  excludedGroups?: ReadonlySet<string> | undefined;
  /**
   * Joins the database candidate reads other phrasings of one call make in
   * the same turn. Absent: the candidates are read alone.
   */
  readTogether?:
    | TurnBatchedRead<SafeId<"caseLawDecision">, CandidateDecisionRowsRead>
    | undefined;
};

/**
 * The signals case-law search blends on top of the lexical score, beyond the
 * citation authority every stable blend already carries. The ranking and the
 * pagination early-stop bound are both built from this list, so a signal
 * cannot widen one without widening the other.
 */
const caseLawBlendSignals = (
  courtStandingById: ReadonlyMap<string, number>,
): BlendSignal[] => [courtStandingSignal(courtStandingById)];

/**
 * Everything the blend can add on top of the lexical score: the citation
 * authority every stable blend carries, plus this search's own signals.
 * Summed from that same list, so a signal cannot widen the blend without
 * widening the bound. It reads the weights alone, never the values.
 */
const caseLawBlendWeight = (): number =>
  caseLawBlendSignals(new Map()).reduce(
    (total, signal) => total + signal.weight,
    DEFAULT_AUTHORITY_WEIGHT,
  );

/**
 * Upper bound for the pagination early-stop: scanning may end only once no
 * unseen candidate could out-blend the page cursor. Every signal saturates
 * below 1, so the summed weight is the whole of it and the bound reads
 * nothing from the corpus. Under `newest` nothing is added to the engine's
 * order at all, so the next rank's own position score is the bound — which is
 * what lets a date-ordered page stop at the round that fills it.
 */
const caseLawUnseenScoreUpperBound =
  (sort: SearchSort) =>
  (nextPositionScore: number): number => {
    switch (sort) {
      case "relevance":
        return stableBlendUpperBound(nextPositionScore, caseLawBlendWeight());
      case "newest":
        return nextPositionScore;
      default:
        sort satisfies never;
        return panic(`Unhandled search sort: ${String(sort)}`);
    }
  };

type RankCaseLawCandidatesOptions = {
  authorityById: ReadonlyMap<string, number>;
  candidates: readonly ScoredCandidate[];
  /** Each candidate's court standing (`decisionCourtStanding`). */
  courtStandingById: ReadonlyMap<string, number>;
  sort: SearchSort;
};

/**
 * The order a page is cut from. Relevance blends the engine's lexical order
 * with the corpus signals; `newest` does not blend at all — the engine already
 * returned the decisions in date order and the scan appended them in it, each
 * with a strictly decreasing position score, so that order IS the ranking and
 * anything added to it would be a different one than the reader asked for.
 */
const rankCaseLawCandidates = ({
  authorityById,
  candidates,
  courtStandingById,
  sort,
}: RankCaseLawCandidatesOptions): RankedHit[] => {
  switch (sort) {
    case "relevance":
      return blendStableCitationAuthority({
        candidates,
        authorityById,
        signals: caseLawBlendSignals(courtStandingById),
      });
    case "newest":
      return candidates.map((candidate) => ({
        id: candidate.id,
        score: candidate.score,
        lexicalScore: candidate.score,
        citationAuthority: authorityById.get(candidate.id) ?? 0,
      }));
    default:
      sort satisfies never;
      return panic(`Unhandled search sort: ${String(sort)}`);
  }
};

/**
 * The PostgreSQL half of corpus-index search. Keeping it independently
 * callable lets the restricted-role census execute the exact production
 * projection without needing a live search engine.
 */
export const rehydrateCaseLawCandidates = async (
  options: RehydrateCaseLawCandidatesOptions,
) => await rehydrateAdmitting("indexed", options);

/**
 * The decisions an identifier named, ranked like search hits. Every published
 * row answers (`CaseLawRowAdmission`), so a decision the reader opens is never
 * dropped because the serving index has not applied it.
 */
export const rehydrateNamedCaseLawDecisions = async (
  options: RehydrateCaseLawCandidatesOptions & { indexed?: undefined },
) => await rehydrateAdmitting("published", options);

/** Logged when lazy admission ran out of probes with candidates unknown. */
const CASE_LAW_LAZY_ADMISSION_EXHAUSTED_EVENT =
  "case_law.search.lazy_admission_exhausted";

type ScannedUpperScores = (
  scoreOf: (fields: CorpusIndexHit, lexicalScore: number) => number | null,
) => ReadonlyMap<string, number>;

/**
 * The highest relevance score a candidate could rank at off one scanned
 * passage of its copy: the same blend `rankCaseLawCandidates` computes, from
 * the signals stored on that passage, at the court's highest standing over
 * every instance, since the stated instance arrives with the servable copy and
 * the index stores none. Lazy admission needs only upper >= actual. Null for a
 * passage without a well-formed signal set, which never ranks.
 */
const caseLawUpperScoreOf =
  (courtWeights: CourtWeightMap) =>
  (fields: CorpusIndexHit, lexicalScore: number): number | null => {
    const signals = caseLawRankingSignalsOf(fields);
    if (signals === null) {
      return null;
    }
    const id = "upper";
    const [hit] = rankCaseLawCandidates({
      authorityById: new Map([[id, signals.citationAuthority]]),
      candidates: [{ id, score: lexicalScore }],
      courtStandingById: new Map([
        [id, decisionCourtStandingAtAnyInstance(courtWeights, signals)],
      ]),
      sort: "relevance",
    });
    return hit?.score ?? null;
  };

const rehydrateAdmitting = async (
  admission: CaseLawRowAdmission,
  {
    body,
    candidates,
    selectAppliedCandidates,
    caseLawDb,
    courtWeights,
    generation,
    hydrated = new Map(),
    groups = new Map(),
    readGroupsTogether,
    timeGroupsRead = untimedDbRead,
    carryGroups = true,
    indexed,
    timeDbRead = untimedDbRead,
    hitDispositions = createCorpusHitDispositionCounter(),
    excludedGroups = new Set(),
    readTogether = readUnbatched,
  }: RehydrateCaseLawCandidatesOptions,
) => {
  const resolveGroups = async () =>
    await resolveRankingWorkGroups({
      caseLawDb,
      hydrated,
      groups,
      excludedGroups,
      readGroupsTogether,
      timeGroupsRead,
      carry: carryGroups ? admission : "none",
    });

  /** The ranking of every candidate whose row is known. */
  const rankHydrated = () => {
    const byId = new Map<string, CandidateDecisionRow>();
    for (const [id, row] of hydrated) {
      // A search hit stands only on a copy the index applied; a named decision
      // stands on its published row and shows no index text.
      if (
        row !== null &&
        (admission === "published" || row.appliedRevision !== null)
      ) {
        byId.set(id, row);
      }
    }
    const appliedById = caseLawAppliedProjections(byId.values());
    const revisionById = new Map(
      [...appliedById].map(([id, { revision }]) => [id, revision]),
    );
    const appliedCandidates =
      selectAppliedCandidates === undefined
        ? candidates
        : selectAppliedCandidates(appliedById);
    const authorityById = new Map<string, number>();
    // The court a decision comes from is known the day it is published, which
    // is what citation authority cannot say about a judgment nothing cites yet.
    // Resolved here rather than read from the index because the registry is a
    // per-jurisdiction pattern table an operator can revise without a rebuild.
    const courtStandingById = new Map<string, number>();
    for (const [id, row] of byId) {
      authorityById.set(id, row.citationAuthority);
      courtStandingById.set(id, decisionCourtStanding(courtWeights, row));
    }

    // Candidates absent from eligible published rows are dropped. Every
    // version is blended before the fold, so a version whose citation authority
    // lifts it past a lexically stronger sibling still stands for the judgment;
    // the versions of one decision then fold into their best-blended member. The
    // scan's early-stop bound guarantees no unseen version could out-blend an
    // emitted page, so the representative is the same on every rescan.
    const ranked = rankCaseLawCandidates({
      authorityById,
      candidates: appliedCandidates.filter((candidate) =>
        byId.has(candidate.id),
      ),
      courtStandingById,
      sort: body.sort ?? DEFAULT_SEARCH_SORT,
    });
    const { representatives, groupTokenById } = collapseByLanguageGroup(
      ranked,
      (hitId) => resolvedWorkKey(hitId, byId, groups),
    );

    // The page reuses versions already read here. Its card fields are read
    // separately for the decisions it emits.
    return {
      context: null,
      revisionById,
      rehydratedCandidateCount: appliedCandidates.filter((candidate) =>
        byId.has(candidate.id),
      ).length,
      ranked: representatives.filter((hit) => {
        const token = groupTokenById.get(hit.id);
        if (token === undefined) {
          return panic("Missing language group token for representative");
        }
        return !excludedGroups.has(token);
      }),
      groups: !carryGroups
        ? []
        : representatives.flatMap((hit) => {
            if (!byId.get(hit.id)?.canRecur) {
              return [];
            }
            const token = groupTokenById.get(hit.id);
            if (token === undefined) {
              return panic("Missing language group token for representative");
            }
            return [token];
          }),
    };
  };

  if (indexed === undefined) {
    const ids = candidates
      .filter((candidate) => !hydrated.has(candidate.id))
      .map((candidate) => toSafeId<"caseLawDecision">(candidate.id));
    const read =
      ids.length === 0
        ? { rows: [], dispositions: [] }
        : rowsReadFor(
            await readTogether({
              scope: decisionRowsScope({
                admission,
                body,
                generation,
                courtWeights,
              }),
              items: new Map(ids.map((id) => [String(id), id])),
              read: async (batchIds) =>
                await timeDbRead(
                  async () =>
                    await caseLawDb(
                      async (tx) =>
                        await candidateDecisionRowsQuery(tx, {
                          admission,
                          body,
                          courtWeights,
                          generation,
                          ids: [...batchIds.values()],
                        }),
                    ),
                ),
            }),
            ids,
          );
    recordCorpusRehydrationDispositions(read.dispositions, hitDispositions);
    for (const id of ids) {
      hydrated.set(id, null);
    }
    for (const row of read.rows) {
      hydrated.set(String(row.id), row);
    }
    await resolveGroups();
  } else if (admission === "indexed") {
    const readCopies =
      indexed.readServableCopies ??
      createSharedKeyedReads<ServableCaseLawCopy | null>();
    const readRows = async (rowCandidates: readonly { id: string }[]) => {
      await readIndexedCandidateRows({
        appliedProjections: indexed.appliedProjections,
        body,
        caseLawDb,
        candidates: rowCandidates,
        courtWeights,
        generation,
        hitDispositions,
        hydrated,
        servable: indexed.servable,
        readServableCopies: readCopies,
        countShared: indexed.countShared ?? (() => undefined),
        timeDbRead,
      });
      await resolveGroups();
    };
    const lazy = indexed.lazy;
    if (lazy === undefined) {
      await readRows(candidates);
    } else {
      // The copies this search knows already (earlier rounds) rank without a
      // probe; the rest are probed in rank order until the page is settled
      // (`admitLazily`). A candidate a sibling phrasing read is still in a
      // probe's chunk, which the call scope answers without a statement.
      await readRows(
        candidates.filter((candidate) => indexed.servable.has(candidate.id)),
      );
      const admitted = await admitLazily({
        candidateIds: candidates.map(({ id }) => id),
        upperScoreById: lazy.scannedUpperScores(
          caseLawUpperScoreOf(courtWeights),
        ),
        isKnown: (id) => indexed.servable.has(id),
        probe: async (ids) => {
          await readRows(ids.map((id) => ({ id })));
        },
        rankKnown: () => rankHydrated().ranked,
        demand: lazy.demand,
      });
      if (admitted.exhausted) {
        // Not reachable while every probe learns the ids it reads; should it
        // happen, the rest are read as the eager ranking reads them.
        logger.warn(CASE_LAW_LAZY_ADMISSION_EXHAUSTED_EVENT, {
          probes: admitted.probes,
        });
        await readRows(candidates);
        return rankHydrated();
      }
      const ranking = rankHydrated();
      return admitted.complete
        ? ranking
        : {
            ...ranking,
            ranked: admitted.ranked,
            partial: { units: admitted.units },
          };
    }
  } else {
    return panic("Named decisions are never ranked off the index");
  }

  return rankHydrated();
};

type DecisionIdentity = Extract<DecisionQueryIntent, { type: "identifier" }>;

/**
 * The decisions an entry names outright. A docket, an ECLI or a reporter
 * citation tokenises into numbers and abbreviations the text index matches
 * loosely (a plenary docket ranks every plenary decision sharing a number
 * with it), so an identifier is answered from identity instead: the typed
 * identifier rows, plus the canonical citation key the citator resolves by
 * and the ECLI as published, the same id set the lookup reads. A docket reads
 * its whole case file. Bounded by the page size: past that the entry names a
 * list, not a decision.
 */
type DecisionIdentityRead = {
  /** The case-file key a bare docket also reads by (`docketFamilyKeyToRead`). */
  familyKey: string | null;
  identity: DecisionIdentity;
};

type DecisionIdsByIdentitiesQueryOptions = {
  country: string | undefined;
  /** Each entry's read; a row's `read` is its position here. */
  reads: readonly [DecisionIdentityRead, ...DecisionIdentityRead[]];
  tx: CaseLawPublicReadTransaction;
};

type DecisionIdsByIdentityQueryOptions = DecisionIdentityRead & {
  country: string | undefined;
  /** The entry's position in its batch, which every row it answers carries. */
  read: number;
  tx: CaseLawPublicReadTransaction;
};

/** One entry's identity read, bounded: an arm of the batched read below. */
const decisionIdsByIdentityQuery = ({
  country,
  familyKey,
  identity,
  read,
  tx,
}: DecisionIdsByIdentityQueryOptions) =>
  tx
    .select({
      read: sql<number>`${read}::int`.as("identity_read"),
      id: publishedCaseLawDecisions.id,
    })
    .from(publishedCaseLawDecisions)
    .where(
      namedPublishedDecisionsCondition({
        country,
        familyKey,
        locator: decisionIdentityLocatorOf(identity),
        tx,
      }),
    )
    .limit(LIMITS.caseLawSearchPageSizeMax);

/**
 * The identity reads of several entries as one statement: one bounded arm
 * per entry, each row tagged with the entry it answers. Exported so a plan
 * test can EXPLAIN it.
 */
export const decisionIdsByIdentitiesQuery = ({
  country,
  reads: [first, ...rest],
  tx,
}: DecisionIdsByIdentitiesQueryOptions) => {
  const armOf = (entry: DecisionIdentityRead, read: number) =>
    decisionIdsByIdentityQuery({ ...entry, country, read, tx });
  const [second, ...others] = rest.map((read, index) => armOf(read, index + 1));
  const firstArm = armOf(first, 0);
  if (second === undefined) {
    return firstArm;
  }
  let merged = unionAll(firstArm, second);
  for (const arm of others) {
    merged = unionAll(firstArm, arm);
  }
  return merged;
};

/**
 * What every entry of a batch names: its identity rows, in the read's own
 * order, under the entry's key. Two statements beside the id read, however
 * many entries: the identity columns are read for all of them at once.
 */
const readIdentityHitsByEntry = async (
  tx: CaseLawPublicReadTransaction,
  country: string | undefined,
  entries: ReadonlyMap<string, DecisionIdentity>,
): Promise<ReadonlyMap<string, readonly DecisionIdentityHit[]>> => {
  const keys = [...entries.keys()];
  const [first, ...rest] = [...entries.values()].map((identity) => ({
    familyKey: docketFamilyKeyToRead({
      country,
      locator: decisionIdentityLocatorOf(identity),
    }),
    identity,
  }));
  if (first === undefined) {
    return panic("An identity read names no entry");
  }
  const rows = await decisionIdsByIdentitiesQuery({
    country,
    reads: [first, ...rest],
    tx,
  });
  const hitById = new Map(
    (
      await readDecisionIdentityHits(tx, [
        ...new Set(rows.map((row) => row.id)),
      ])
    ).map((hit) => [String(hit.id), hit]),
  );
  return new Map(
    keys.map((key, read) => [
      key,
      rows.flatMap((row) => {
        const hit = row.read === read ? hitById.get(String(row.id)) : undefined;
        return hit === undefined ? [] : [hit];
      }),
    ]),
  );
};

/** Reads several entries' identities together (`readIdentityHitsByEntry`). */
type ReadIdentityHitsTogether = TurnBatchedRead<
  DecisionIdentity,
  ReadonlyMap<string, readonly DecisionIdentityHit[]>
>;

type FindDecisionIdsByIdentityOptions = {
  caseLawDb: CaseLawPublicReadDb;
  country: string | undefined;
  identity: DecisionIdentity;
  timeDbRead?: TimeDbRead | undefined;
  /**
   * Joins the identity reads other phrasings of one call make in the same
   * turn. Absent: the entry is read alone.
   */
  readTogether?: ReadIdentityHitsTogether | undefined;
};

/**
 * The decisions the entry names, resolved: the one decision it singles out,
 * or every candidate it cannot tell apart (a file's siblings, one number at
 * several courts, a sheet no decision is known to carry). Never one sibling
 * chosen for the reader: the page shows what the reference leaves open.
 */
export const findDecisionIdsByIdentity = async ({
  caseLawDb,
  country,
  identity,
  timeDbRead = untimedDbRead,
  readTogether = readUnbatched,
}: FindDecisionIdsByIdentityOptions): Promise<SafeId<"caseLawDecision">[]> => {
  const key = canonicalCorpusJson(identity);
  const hitsByEntry = await readTogether({
    scope: canonicalCorpusJson({ country: country ?? null }),
    items: new Map([[key, identity]]),
    read: async (entries) =>
      await timeDbRead(
        async () =>
          await caseLawDb(
            async (tx) => await readIdentityHitsByEntry(tx, country, entries),
          ),
      ),
  });
  const hits =
    hitsByEntry.get(key) ?? panic("The identity read left out an entry");
  const resolution = resolveDecisionIdentity(identity, hits, {
    reporters: decisionReporterGrammarForJurisdiction(country),
  });
  switch (resolution.status) {
    case "none":
      return [];
    case "unique":
    case "incomplete_identifier":
      return [resolution.decision.id];
    case "ambiguous":
      return resolution.candidates.map((hit) => hit.id);
    // A list shows what the number holds, whichever kind it is.
    case "other_kind_held":
      return resolution.held.map((hit) => hit.id);
    default: {
      resolution satisfies never;
      return panic(`Unhandled identity resolution: ${String(resolution)}`);
    }
  }
};

const resolvedWorkKey = (
  id: string,
  rows: HydratedDecisionRows,
  groups: DecisionWorkGroups,
) => {
  const row = rows.get(id) ?? panic("A ranked decision has no row");
  const key = row.languageGroupKey;
  if (key === null) {
    return null;
  }
  return groups.get(key)?.some((version) => version.id === id) === true
    ? key
    : null;
};

/** The works pinned decisions belong to, which the text scan leaves out. */
const pinnedWorkGroups = (
  pinSet: readonly RankedHit[],
  rows: HydratedDecisionRows,
  groups: DecisionWorkGroups,
): string[] =>
  pinSet.map(({ id }) => workGroupToken(id, resolvedWorkKey(id, rows, groups)));

/** The language groups a page spans, for the alternates read. */
const languageGroupKeysOf = (
  pageRanked: readonly RankedHit[],
  byId: ReadonlyMap<string, { languageGroupKey: string | null }>,
): string[] => [
  ...new Set(
    pageRanked
      .map((hit) => byId.get(hit.id)?.languageGroupKey ?? null)
      .filter((value): value is string => value !== null),
  ),
];

type DecisionHitsPageOptions = {
  alternatesByGroupKey: Awaited<
    ReturnType<typeof readPublicDecisionLanguageAlternatesByGroup>
  >;
  anchorIdById: ReadonlyMap<string, string>;
  byId: ReadonlyMap<string, PageDecisionRow>;
  /** The registry the chip beside each court name is drawn from. */
  courtWeights: CourtWeightMap;
  facets: DecisionSearchFacets | null;
  nextCursor: string | null;
  pageRanked: readonly RankedHit[];
  /**
   * Passages of each decision the query matched, within the scanned window.
   * Empty where the branch scored whole decisions (an identifier lookup), and
   * every hit then counts as the one match it is.
   */
  passageCountById: ReadonlyMap<string, number>;
  snippetById: ReadonlyMap<string, string>;
  /** The revision each decision's snippet and anchor were read from. */
  snippetRevisionById: ReadonlyMap<string, CorpusProjectionRevision>;
  headnotePresentation: SearchDecisionsBody["headnotePresentation"];
  total: SearchTotal;
  /** What every hit of this page holds of the query. */
  match: DecisionSearchMatch;
  /**
   * The query words each hit's decision holds and lacks, in the copy the
   * page shows it from: the row's applied revision is passed, so words read
   * off an earlier copy cannot reach the hit.
   */
  termsOf: (id: string, shown: CorpusProjectionRevision | null) => HitTerms;
};

/** One page of ranked, hydrated decisions in the search response shape. */
export const decisionHitsPage = ({
  alternatesByGroupKey,
  anchorIdById,
  byId,
  courtWeights,
  facets,
  nextCursor,
  pageRanked,
  passageCountById,
  snippetById,
  snippetRevisionById,
  headnotePresentation,
  total,
  match,
  termsOf,
}: DecisionHitsPageOptions) => {
  const hits = pageRanked.flatMap((hit) => {
    const row = byId.get(hit.id);
    if (!row) {
      return [];
    }
    // A decision refreshed between the candidate read and this one holds a
    // newer revision than its passages were read from; its excerpt is
    // withheld rather than shown from the earlier copy.
    const snippetRevision = snippetRevisionById.get(hit.id);
    const passageIsCurrent =
      row.textShown &&
      snippetRevision !== undefined &&
      snippetRevision === row.appliedRevision;

    const presentation = courtPresentation(courtWeights, {
      country: row.country,
      court: row.court,
      courtId: row.courtId,
      ecli: row.ecli,
    });
    const { caseNumberType } = row;
    return [
      {
        decisionId: row.id,
        caseNumber: row.caseNumber,
        caseNumberType,
        slug: row.slug,
        ecli: row.ecli,
        identifiers: decisionIdentifierProjection(row.identifiers, {
          caseNumber: row.caseNumber,
          caseNumberType,
          ecli: row.ecli,
        }),
        court: row.court,
        courtAbbreviation: presentation.courtAbbreviation,
        courtTier: presentation.courtTier,
        country: row.country,
        language: row.language,
        languageAlternates: alternatesByGroupKey.alternatesFor({
          id: row.id,
          languageGroupKey: row.languageGroupKey,
        }),
        decisionDate: row.decisionDate,
        decisionType: row.decisionType,
        decisionTypeKind: classifiedDecisionTypeKind(
          row.decisionType,
          row.country,
        ),
        sourceUrl: row.sourceUrl,
        textAvailability: row.hasDocument
          ? DECISION_TEXT_AVAILABILITY.AVAILABLE
          : DECISION_TEXT_AVAILABILITY.METADATA_ONLY,
        textWithheldReason: decisionTextWithheldReason(row.sourceDescriptor),
        keywords: readDecisionKeywords(row.keywords),
        headnote: readDecisionHeadnote({
          headnote: row.headnote,
          keywords: row.keywords,
          maxChars: decisionHeadnoteMaxChars(headnotePresentation),
        }),
        headline: passageIsCurrent ? (snippetById.get(hit.id) ?? null) : null,
        // Additive: the anchor of the passage the snippet came from, so a
        // result can open the decision scrolled to what matched. Null on a
        // document-granular generation, on unanchored fallback passages, and
        // on a decision the entry named outright.
        anchorId: passageIsCurrent ? (anchorIdById.get(hit.id) ?? null) : null,
        citationCount: servedCitationCount({
          country: row.country,
          count: row.citationCount,
        }),
        // The blend's own input, reported beside the result it ranked.
        citationAuthority: hit.citationAuthority,
        matchingPassages: passageCountById.get(hit.id) ?? 1,
        match,
        ...termsOf(hit.id, row.appliedRevision),
        createdAt: row.createdAt.toISOString(),
      },
    ];
  });

  return {
    hits,
    facets,
    total,
    nextCursor,
    pageReach: SEARCH_PAGE_REACH.REACHED,
  };
};

/** The engine order a request's sort asks the scan for. */
const corpusSearchOrder = (sort: SearchSort): CorpusSearchOrder => {
  switch (sort) {
    case "relevance":
      return RELEVANCE_ORDER;
    case "newest":
      // The generation's own timestamp field, not `decision_date`: the engine
      // requires the timestamp on every document, so it is the only date every
      // passage carries and the only one a total order can be taken over.
      return { type: "newest", timestampField: DECISION_TIMESTAMP_FIELD };
    default:
      sort satisfies never;
      return panic(`Unhandled search sort: ${String(sort)}`);
  }
};

/**
 * Facet and total aggregations, shared across requests in this process.
 *
 * Five minutes, as the browse facets: the counts move only as the corpus is
 * ingested, and they are estimates beside a page read live. The visibility
 * scope and the serving target are read per request and are part of every
 * key, so a revoked source or a new serving generation never waits out the
 * window. One search stores at most seven aggregations (five facets, the
 * total and the court-by-year matrix), each a few hundred buckets at most, so
 * the byte bound is what holds a burst of distinct queries to a few percent
 * of the process heap; the entry bound caps the bookkeeping.
 */
const CASE_LAW_FACET_CACHE_TTL_MS = 5 * 60 * 1000;
const CASE_LAW_FACET_CACHE_MAX_ENTRIES = 512;
const CASE_LAW_FACET_CACHE_MAX_BYTES = 16 * 1024 * 1024;

const caseLawFacetAggregateCache = createCorpusAggregateCache({
  limits: {
    maxEntries: CASE_LAW_FACET_CACHE_MAX_ENTRIES,
    maxBytes: CASE_LAW_FACET_CACHE_MAX_BYTES,
    ttlMs: CASE_LAW_FACET_CACHE_TTL_MS,
  },
  now: () => Temporal.Now.instant().epochMilliseconds,
});

/**
 * Whether an engine aggregation can count the set a request's filters select.
 * Some filters apply to live Postgres candidates rather than corpus fields,
 * so a count the engine takes under them would count decisions the page
 * would never show. Every count a search reports (its total, its facets, its
 * per-word counts) asks this first, so none can count past such a filter.
 */
export const aggregationsApplyEveryFilter = (
  body: SearchDecisionsBody,
  /** The key filter the search applies (`provisionKeyFilterOf`). */
  provisionFilter: CaseLawProvisionKeyFilter | undefined,
): boolean =>
  body.category === undefined &&
  body.hasLegalSentence === undefined &&
  body.docketRegisters === undefined &&
  body.senate === undefined &&
  // An id-set provision filter is the engine's own, and so is a key term
  // that decides membership; only a candidate check against the links
  // (a key that only narrows, or no key) is invisible to aggregations.
  (body.provision === undefined ||
    body.provisionDecisionIds !== undefined ||
    keyDecidesMembership(provisionFilter));

type ReadCaseLawSearchFacetsOptions = {
  signal?: AbortSignal | undefined;
  observer: RegistryRequestObservation;
  body: SearchDecisionsBody;
  provisionFilter: CaseLawProvisionKeyFilter | undefined;
  serving: ServingCorpusIndexGeneration;
  courtWeights: CourtWeightMap;
  /** The generation's document-id field, already asserted aggregatable. */
  decisionCountField: string;
  indexId: string;
  aggregationFilter: string | undefined;
  /** Null when the request has no query the facets could be counted under. */
  queryFor: CorpusFacetQuery | null;
  readSourceRegistry: typeof readCaseLawSourceRegistry;
  /** Where each aggregation came from, once the engine read has settled. */
  recordCacheOutcome: (outcome: CorpusAggregateCacheOutcome) => void;
  totalQuery: string;
};

type CaseLawSearchFacetsRead = {
  facets: DecisionSearchFacets | null;
  total: SearchTotal;
};

/**
 * The corpus-index branch's filter rail and result total, or null when the
 * engine could not answer for them. Both come from the same aggregations: the
 * total is the cardinality of the decision id over the whole query, which is
 * an estimate — the engine counts distinct values from a sketch — and every
 * bucket's count is that cardinality within the bucket.
 *
 * Facets are navigation, not the page's content, so a failed aggregation
 * degrades to a page with no filter rail and an uncounted total rather than
 * to an error a reader sees instead of their results.
 */
/** The facets' part of an answer, from how their read ended. */
const facetsPart = (
  outcome: Awaited<ReturnType<typeof readCaseLawSearchFacets>> | null,
): CaseLawAnswerPart => {
  if (outcome === null) {
    return ANSWER_PART_NOT_DUE;
  }
  switch (outcome.status) {
    case "available":
      return outcome.part;
    case "skipped":
      return ANSWER_PART_NOT_DUE;
    case "unavailable":
      return { state: "not_counted", reason: ANSWER_PART_GAP.unavailable };
    default:
      outcome satisfies never;
      return panic("Unhandled case-law facets outcome");
  }
};

/** The facets and total of a description that was read, none otherwise. */
const facetsRead = (
  outcome: Awaited<ReturnType<typeof readCaseLawSearchFacets>> | null,
) => (outcome?.status === "available" ? outcome.read : null);

type SettleAnswerPartsOptions = {
  counts: SettledTermDecisionCounts;
  facets: Awaited<ReturnType<typeof readCaseLawSearchFacets>> | null;
  expansion: CorpusQueryExpansion;
};

/**
 * How the parts besides the page ended, and the per-word counts the answer
 * carries: none unless they were read.
 */
const settleAnswerParts = ({
  counts,
  facets,
  expansion,
}: SettleAnswerPartsOptions): {
  counts: TermDecisionCounts | null;
  parts: CaseLawAnswerParts;
} => ({
  counts: counts.state === "complete" ? counts.counts : null,
  parts: {
    termDecisionCounts:
      counts.state === "complete" ? { state: "complete" } : counts,
    facets: facetsPart(facets),
    queryExpansion: queryExpansionPart(expansion),
  },
});

const readCaseLawSearchFacets = async ({
  signal,
  observer,
  body,
  provisionFilter,
  serving,
  courtWeights,
  decisionCountField,
  indexId,
  aggregationFilter,
  queryFor,
  readSourceRegistry,
  recordCacheOutcome,
  totalQuery,
}: ReadCaseLawSearchFacetsOptions): Promise<
  | {
      status: "available";
      read: CaseLawSearchFacetsRead;
      /** Not counted when an aggregation it asked for was unreadable. */
      part: CaseLawAnswerPart;
    }
  | { status: "skipped" }
  | { status: "unavailable"; error: unknown }
> => {
  if (
    queryFor === null ||
    body.facets === undefined ||
    !aggregationsApplyEveryFilter(body, provisionFilter)
  ) {
    return { status: "skipped" };
  }
  // Read ahead of the aggregations, and failing closed: source policy is an
  // input to every count below, so a revocation this read cannot confirm means
  // no facets rather than facets that might still advertise a revoked source.
  // The same read carries the display names, so labelling the buckets costs no
  // further round trip once the counts are back.
  const registry = await readSourceRegistry();
  if (Result.isError(registry)) {
    logger.warn("case_law.search_facets.unavailable", {
      "error.type": errorTag(registry.error),
    });
    reportCaseLawIncompleteAnswer({
      surface: "search",
      reason: "facets_unavailable",
      count: 1,
    });
    return { status: "unavailable", error: registry.error };
  }

  // The year buckets run to one year past this one, so a decision a
  // publisher dated ahead still lands in a bucket of its own.
  const currentYear = Temporal.Now.instant().toZonedDateTimeISO("UTC").year;
  const aggregates = caseLawFacetAggregateCache.reader({
    target: { ...serving, indexId, aggregationFilter },
    scope: {
      type: "public_corpus",
      excludedSourceIds: registry.value.excludedSourceIds,
    },
    load: async (input) =>
      await corpusEngineReads(
        serving.cluster,
        CORPUS_ENGINE_REQUEST_KIND.facets,
      ).aggregate({
        indexId,
        ...input,
        filter: aggregationFilter,
        observer,
        signal,
      }),
    readable: (name, answer) =>
      isReadableCorpusAggregation({ name, answer, currentYear }),
  });
  const read = await readCorpusSearchFacets({
    aggregate: aggregates.aggregate,
    requestedFacets: body.facets,
    excludedSourceIds: registry.value.excludedSourceIds,
    currentYear,
    decisionCountField,
    queryFor,
    totalQuery,
  });
  recordCacheOutcome(aggregates.outcome());
  if (Result.isError(read)) {
    logger.warn("case_law.search_facets.unavailable", {
      "error.type": errorTag(read.error),
    });
    reportCaseLawIncompleteAnswer({
      surface: "search",
      reason: "facets_unavailable",
      count: 1,
    });
    return { status: "unavailable", error: read.error };
  }

  const { court, decisionType, language, source, year } = read.value.facets;
  const courtFacets = groupCourtsByTier({
    buckets: court,
    country: body.country,
    courtWeights,
    perTierLimit: LIMITS.caseLawFacetLimit,
  });
  const courtYearUnread =
    body.facets.includes("courtYear") && read.value.courtYear === null;
  if (courtYearUnread) {
    logger.warn("case_law.search_court_year.unavailable", {
      reason: "unreadable_aggregation",
    });
  }
  // A matrix-only consumer has no filter rail; derive its presentation from
  // the courts the matrix itself returned without a second aggregation.
  const matrixCourtCounts = new Map<string, number>();
  if (read.value.courtYear !== null) {
    for (const bucket of read.value.courtYear.buckets) {
      matrixCourtCounts.set(
        bucket.court,
        (matrixCourtCounts.get(bucket.court) ?? 0) + bucket.count,
      );
    }
  }
  const matrixCourts = groupCourtsByTier({
    buckets: [...matrixCourtCounts].map(([value, count]) => ({
      value,
      count,
      label: null,
    })),
    country: body.country,
    courtWeights,
    perTierLimit: LIMITS.caseLawFacetLimit,
  });
  const courtYear = presentCourtYear({
    matrix: read.value.courtYear,
    courts: body.facets.includes("court") ? courtFacets : matrixCourts,
    country: body.country,
    courtWeights,
  });
  return {
    status: "available",
    part: courtYearUnread
      ? { state: "not_counted", reason: ANSWER_PART_GAP.failed }
      : { state: "complete" },
    read: {
      facets:
        body.facets.length === 0
          ? null
          : {
              court: courtFacets,
              courtYear,
              year,
              decisionType: foldStatedDecisionTypeBuckets(
                decisionType,
                body.country,
              ),
              source: labelSourceBuckets(
                source.map(({ value, label, count }) => ({
                  value,
                  label,
                  count,
                  countType: FACET_COUNT_TYPE.ESTIMATE,
                })),
                registry.value.nameById,
              ),
              language,
            },
      total: countedSearchTotal(SEARCH_TOTAL_TYPE.ESTIMATE, read.value.total),
    },
  };
};

/**
 * The engine transport a case-law scan reads through. Relevance reads ids and
 * scores rather than whole passages; the page still ranks by position, so the
 * order it is cut from is the same either way. A date order has no score to
 * read and stays on the native endpoint.
 */
const caseLawScanTransport = (sort: SearchSort): CorpusIndexScanTransport => {
  switch (sort) {
    case "relevance":
      return { type: "scored" };
    case "newest":
      return NATIVE_SCAN_TRANSPORT;
    default:
      sort satisfies never;
      return panic(`Unhandled search sort: ${String(sort)}`);
  }
};

type SearchCorpusIndexDependencies = {
  /** The target the caller read for this request; absent, the search reads it. */
  servingTarget?: Awaited<ReturnType<typeof readServingCorpusIndexTargetTx>>;
  readServingTarget?: () => ReturnType<typeof readServingCorpusIndexTargetTx>;
  /**
   * The ranking arm of a request without `strict`, for in-process callers
   * that compare the arms; no route sets it. Part of the cursor identity.
   */
  rankingArm?: DecisionRankingArm;
  configuredVariant?: CorpusIndexQueryVariant;
  loadCourtWeights?: typeof loadPublicCourtWeights;
  readSourceRegistry?: typeof readCaseLawSourceRegistry;
  /** How the scan's candidates are admitted; the environment's setting else. */
  candidateAdmission?: CaseLawCandidateAdmission;
};

type CorpusIndexRequestConfigurationOptions = {
  body: SearchDecisionsBody;
  caseLawDb: CaseLawPublicReadDb;
  dependencies: SearchCorpusIndexDependencies;
};

const corpusIndexRequestConfiguration = ({
  body,
  caseLawDb,
  dependencies,
}: CorpusIndexRequestConfigurationOptions) => ({
  limit: normalizeTenantPageLimit(
    body.limit ?? LIMITS.caseLawSearchPageSizeDefault,
  ),
  sort: body.sort ?? DEFAULT_SEARCH_SORT,
  configuredVariant:
    dependencies.configuredVariant ?? envBase.CORPUS_INDEX_QUERY_VARIANT,
  loadCourtWeights: dependencies.loadCourtWeights ?? loadPublicCourtWeights,
  // The request's own reader, as every other read of the search.
  readSourceRegistry:
    dependencies.readSourceRegistry ??
    (async () => await readCaseLawSourceRegistry(caseLawDb)),
  candidateAdmission:
    dependencies.candidateAdmission ?? envBase.CASE_LAW_CANDIDATE_ADMISSION,
  readServingTarget:
    dependencies.readServingTarget ??
    (async () => await readCaseLawServingTarget(caseLawDb, body.country)),
});

/** What serves a decision moved between two reads of one search. */
class CaseLawRouteChangedError extends TaggedError("CaseLawRouteChangedError")<{
  message: string;
}> {}

/** The index a case-law search of this country reads, and its contract. */
export const readCaseLawServingTarget = async (
  caseLawDb: CaseLawPublicReadDb,
  country: string,
) =>
  await caseLawDb(
    async (tx) =>
      await readServingCorpusIndexTargetTx(tx, {
        family: "case_law",
        jurisdiction: country,
      }),
  );

/**
 * The answer to a serving-target read that reaches no index. No serving
 * generation is the search index being unavailable, so it answers the typed
 * retryable 503 every REST route and MCP tool resolves.
 */
const servingTargetRefusal = (failure: ServingCorpusIndexTargetError) => {
  switch (failure._tag) {
    case "CorpusServingGenerationAbsentError":
    case "CorpusIndexGroupNotReadyError":
      return searchIndexUnavailableResponse(failure);
    default:
      failure satisfies never;
      return panic(`Unhandled serving target failure: ${String(failure)}`);
  }
};

type SearchedIndex = Result<
  ServingCorpusIndexTarget,
  | ReturnType<typeof servingTargetRefusal>
  | NonNullable<ReturnType<typeof provisionFilterRefusal>>
>;

/**
 * The index a search reads, or the answer that ends it: no index serves the
 * country, or the one that does cannot apply the request's provision filter.
 */
const searchedIndexOf = (
  target: Awaited<ReturnType<typeof readServingCorpusIndexTargetTx>>,
  body: SearchDecisionsBody,
): SearchedIndex => {
  if (Result.isError(target)) {
    return Result.err(servingTargetRefusal(target.error));
  }
  const refusal = provisionFilterRefusal(body, target.value.contract);
  return refusal === null ? Result.ok(target.value) : Result.err(refusal);
};

/** Whether a later read of the target reaches the index `read` reached. */
const servesFromSameIndex = (
  read: ServingCorpusIndexTarget,
  now: Awaited<ReturnType<typeof readServingCorpusIndexTargetTx>>,
): boolean =>
  Result.isOk(now) &&
  now.value.serving.generation === read.serving.generation &&
  now.value.route.indexId === read.route.indexId;

const cursorMatchesCorpusReadTarget = (
  cursor: CorpusSearchCursor | null,
  target: string | null,
): boolean => cursor === null || cursor.target === target;

/**
 * The plan a search reads its ranked counts with: on a ranked first page of
 * two or more words whose filters the engine applies, for a caller that
 * reads the counts (`termDecisionCounts`), none otherwise. Nothing starts a
 * count early for a caller that does not read it.
 */
type RankedCountsPlanOptions = {
  plan: RankedSearchPlan | null;
  body: SearchDecisionsBody;
  provisionFilter: CaseLawProvisionKeyFilter | undefined;
  isFirstPage: boolean;
};

const rankedCountsPlanOf = ({
  plan,
  body,
  provisionFilter,
  isFirstPage,
}: RankedCountsPlanOptions): RankedSearchPlan | null =>
  plan !== null &&
  body.termDecisionCounts === true &&
  isFirstPage &&
  plan.words.length >= 2 &&
  aggregationsApplyEveryFilter(body, provisionFilter)
    ? plan
    : null;

/**
 * How a count read enters the engine queue: at once (`enterNow`, today's path),
 * or, for counts started early, only into an idle slot (`startCountsBesideScan`).
 */
type IdleOnlyEntry = <TRead>(
  enter: () => Promise<TRead>,
  /** The searches the entering request carries. */
  searches: number,
) => Promise<TRead>;

const enterNow: IdleOnlyEntry = async (enter) => await enter();

/**
 * The requests that start at the plan, by the searches each carries: the
 * scan's first and the counts' first.
 */
const EARLY_COUNTS_REQUESTS = [1, 1] as const;

/**
 * The ranked counts of a call of one phrasing start with the scan instead of
 * after the page, when the engine queue has room for the scan's first read
 * and the counts' at once, behind no one (`hasRoom`, read from the queue's
 * state, never by entering it). Otherwise they wait in the queue and press on
 * other callers' reads, so they are read after the page, as before, and so
 * are those of a call of several phrasings, whose scans fill the queue. They
 * are bounded from where they would have started (`startBoundedRequestStep`),
 * so they are abandoned no sooner than there.
 *
 * Started at the plan, they still enter the engine queue only once the
 * scan's first read has (`scanEntered`): within one caller the queue admits
 * reads in the order they entered, so the scan is never behind its own
 * counts when the queue is full of other callers' reads.
 *
 * And an early count read never queues: each one enters only when the queue
 * has its slots free and nobody waiting at that moment (`idleOnly`); otherwise
 * it waits until the counts are due, where they start today, and goes the
 * way it goes today. Early counts only ever use capacity nobody waits for.
 */
export const startCountsBesideScan = <T>({
  plan,
  read,
  scanEntered,
  hasRoom,
  onEarlyRead,
}: {
  plan: RankedSearchPlan | null;
  read: (
    plan: RankedSearchPlan,
    idleOnly: IdleOnlyEntry,
  ) => (signal: AbortSignal) => Promise<T>;
  scanEntered: Promise<undefined>;
  hasRoom: (requests: readonly number[]) => boolean;
  /** Told of each count read that entered an idle slot before it was due. */
  onEarlyRead?: (() => void) | undefined;
}) =>
  plan !== null &&
  caseLawSearchCallPhrasings() === 1 &&
  hasRoom(EARLY_COUNTS_REQUESTS)
    ? startBoundedRequestStep(
        async (signal, due) => {
          await settledOrStopped(scanEntered, signal);
          const idleOnly: IdleOnlyEntry = async (enter, searches) => {
            // Checked and entered in one turn: nothing can take the slots
            // between them.
            if (hasRoom([searches])) {
              onEarlyRead?.();
            } else {
              await settledOrStopped(due, signal);
            }
            return await enter();
          };
          return await read(plan, idleOnly)(signal);
        },
        { label: "case-law-term-decision-counts" },
      )
    : null;

/** Where the ranked counts started, for the stage record. */
export const rankedCountsStartOf = (
  plan: RankedSearchPlan | null,
  early: unknown,
): RankedCountsStart => {
  if (plan === null) {
    return RANKED_COUNTS_START.none;
  }
  return early === null
    ? RANKED_COUNTS_START.afterPage
    : RANKED_COUNTS_START.plan;
};

/** Waits for `ahead`, or until `signal` stops the wait, failing then. */
const settledOrStopped = async (
  ahead: Promise<undefined>,
  signal: AbortSignal,
): Promise<void> => {
  signal.throwIfAborted();
  await Promise.race([
    ahead,
    new Promise<void>((resolve) => {
      signal.addEventListener(
        "abort",
        () => {
          resolve();
        },
        { once: true },
      );
    }),
  ]);
  signal.throwIfAborted();
};

/**
 * Whether a page reads the facets and total: only a first page describes its
 * result set, and only for a request that names its facets.
 */
const readsResultSetDescription = (
  body: SearchDecisionsBody,
  isFirstPage: boolean,
): boolean => describedFacetsOf(body, isFirstPage) !== null;

type SearchCorpusIndexDecisionsOptions = {
  signal?: AbortSignal | undefined;
  body: SearchDecisionsBody;
  caseLawDb: CaseLawPublicReadDb;
  observer: RegistryRequestObservation;
  dependencies?: SearchCorpusIndexDependencies;
  /**
   * What the call this search belongs to has read for its phrasings. An agent
   * search passes one scope to all of them; absent, the search reads
   * everything itself.
   */
  callScope?: CaseLawSearchCallScope | undefined;
  /** Told how the parts besides the page ended, when the search read them. */
  reportAnswerParts?: ((parts: CaseLawAnswerParts) => void) | undefined;
};

type ReportMissingSearchSnippetsOptions = {
  ranked: readonly RankedHit[];
  servedIds: ReadonlySet<string>;
  snippetById: ReadonlyMap<string, string>;
};

export const reportMissingSearchSnippets = ({
  ranked,
  servedIds,
  snippetById,
}: ReportMissingSearchSnippetsOptions): void => {
  reportCaseLawIncompleteAnswer({
    surface: "search",
    reason: "snippet_missing",
    count: ranked.filter(({ id }) => servedIds.has(id) && !snippetById.has(id))
      .length,
  });
};

/**
 * Reports the excerpts and highlights a page asked for and lacks. A page
 * that asked for no excerpt has none missing.
 */
const reportMissingExcerpts = ({
  excerpts,
  ...page
}: ReportMissingSearchSnippetsOptions & { excerpts: boolean }): void => {
  if (!excerpts) {
    return;
  }
  reportMissingSearchSnippets(page);
  reportCaseLawIncompleteAnswer({
    surface: "search",
    reason: "highlight_missing",
    count: page.ranked.filter(({ id }) => {
      const snippet = page.snippetById.get(id);
      return (
        page.servedIds.has(id) &&
        snippet !== undefined &&
        !snippet.includes("<mark>")
      );
    }).length,
  });
};

type CountDroppedIdentityCandidatesOptions = {
  candidateCount: number;
  rehydratedCandidateCount: number;
  offset: number;
  limit: number;
};

/** Page shortfall from candidate rehydration, before the language-group fold. */
export const countDroppedIdentityCandidates = ({
  candidateCount,
  rehydratedCandidateCount,
  offset,
  limit,
}: CountDroppedIdentityCandidatesOptions): number => {
  const inWindow = (count: number) =>
    Math.max(0, Math.min(offset + limit, count) - offset);
  return inWindow(candidateCount) - inWindow(rehydratedCandidateCount);
};

const decodeCaseLawCorpusCursor = (
  cursor: string,
): CorpusSearchCursor | null => {
  const parsedCursor = decodeCorpusSearchCursor(cursor);
  if (parsedCursor === null || !isUuid(parsedCursor.id)) {
    return null;
  }
  return parsedCursor;
};

const RELAXED_TOP_UP_SKIPPED_SINK = failureSink({
  event: "case_law.search_relaxed_top_up.skipped",
  expected: [],
});

/**
 * The share of a request's budget the relaxed top-up may spend. It starts
 * with a strict page in hand and repeats a whole search, so it never gets
 * everything that is left.
 */
const CASE_LAW_RELAXED_TOP_UP_BUDGET_MS = 4000;

/** The request's signal, ended early by the top-up's own budget. */
const topUpSignal = (
  signal: AbortSignal | undefined,
  stepSignal: AbortSignal,
): AbortSignal =>
  signal === undefined ? stepSignal : AbortSignal.any([signal, stepSignal]);

/**
 * The top-up's hits and how it ended. One that did not finish adds no hits and
 * is reported, and its state goes back to the caller, so a page short of its
 * partial matches does not read as a complete one.
 */
const settledRelaxedTopUp = <
  Hits extends { completion: SearchPhaseCompletion },
>(
  outcome: RelaxedTopUpOutcome<Hits> | null,
) => {
  const none = { hits: [], scan: emptyCorpusIndexScan() };
  if (outcome === null) {
    return { ...none, completion: SEARCH_PHASE_NOT_DUE };
  }
  switch (outcome.type) {
    case "read":
      return outcome.value;
    case "degraded":
      // Its budget ran out, as a bounded optional step may: an incomplete
      // answer, counted, and not an error.
      reportCaseLawIncompleteAnswer({
        surface: "search",
        reason: "relaxed_top_up_skipped",
        count: 1,
      });
      return { ...none, completion: { state: "skipped" } as const };
    case "skipped":
      observeFailure(outcome.error, { sink: RELAXED_TOP_UP_SKIPPED_SINK });
      reportCaseLawIncompleteAnswer({
        surface: "search",
        reason: "relaxed_top_up_skipped",
        count: 1,
      });
      return { ...none, completion: { state: "skipped" } as const };
    default:
      outcome satisfies never;
      return panic("Unhandled relaxed top-up outcome");
  }
};

/**
 * A page no scan or partial pass placed: decisions an entry named, a provision
 * listing walked to its end, or a query that built to nothing.
 */
const LOOKUP_PHASES: CaseLawPagePhases = {
  scan: SEARCH_PAGINATION_COMPLETE,
  partialMatches: SEARCH_PHASE_NOT_DUE,
};

/** A passage page's partial matches are a second pass, appended. */
const PASSAGE_HIT_ORDER: CaseLawHitOrder = "all_words_first";

/**
 * Whether a page's words are read: always for a caller that shows them, and
 * otherwise only when its order is decided by them (a full match before a
 * partial one). The score's order is not, so the order is the same either
 * way, and so is everything the order decides.
 */
export const readsCaseLawHitWords = (
  projection: LegalSearchProjection | undefined,
  order: CaseLawHitOrder,
): boolean =>
  legalSearchReads(projection).hitWords === LEGAL_SEARCH_HIT_WORDS.everyHit ||
  caseLawHitGroup("all_terms", order) !== caseLawHitGroup("some_terms", order);

const DESCRIPTION_TIMEOUT_SINK = failureSink({
  event: "case_law.search_description.timed_out",
  expected: [],
});

const TERM_DECISION_COUNTS_SKIPPED_SINK = failureSink({
  event: "case_law.search_term_decision_counts.skipped",
  expected: [],
});

/**
 * How the per-word counts' read settled. They explain a short page rather
 * than fill it, so a count that did not finish leaves the page as it is and
 * only drops the explanation. A count its budget cut is that design at work
 * and is counted as an incomplete answer; only a count that failed is
 * observed as a failure. A ranked read answers none (null) when enough
 * decisions hold every word, which needs no explanation: not due.
 */
export const settledTermDecisionCounts = (
  outcome: RelaxedTopUpOutcome<TermDecisionCounts | null>,
): SettledTermDecisionCounts => {
  switch (outcome.type) {
    case "read":
      return outcome.value === null
        ? ANSWER_PART_NOT_DUE
        : { state: "complete", counts: outcome.value };
    case "degraded":
      reportCaseLawIncompleteAnswer({
        surface: "search",
        reason: "term_decision_counts_skipped",
        count: 1,
      });
      return { state: "not_counted", reason: ANSWER_PART_GAP.budget };
    case "skipped":
      observeFailure(outcome.error, {
        sink: TERM_DECISION_COUNTS_SKIPPED_SINK,
      });
      reportCaseLawIncompleteAnswer({
        surface: "search",
        reason: "term_decision_counts_skipped",
        count: 1,
      });
      return { state: "not_counted", reason: ANSWER_PART_GAP.failed };
    default:
      outcome satisfies never;
      return panic("Unhandled term decision counts outcome");
  }
};

/**
 * Whether a search blends its candidates from the engine's hits. A
 * generation that stores the ranking signals answers the blend from the hits
 * of the copies PostgreSQL serves, so the candidates cost one keyed read of
 * which copy that is instead of the wide row read; the page is read as
 * always. A filter the engine cannot apply (a provision, a category, a legal
 * sentence) is decided per row by that keyed read, so only a read spanning
 * another generation's indexes keeps the wide read.
 */
const caseLawIndexRanking = ({
  generation,
  indexId,
}: {
  generation: string;
  indexId: string;
}): {
  scanFields: readonly string[] | undefined;
  fromIndex: boolean;
} => {
  const fromIndex =
    corpusIndexRankingSignals(
      requireCorpusIndexManifest("case_law", generation),
    ) !== null && !indexId.includes(",");
  return {
    scanFields: fromIndex ? CASE_LAW_RANKING_SCAN_FIELDS : undefined,
    fromIndex,
  };
};

/** Whole sentences need the long excerpt, whatever length was asked for. */
const excerptLengthOf = ({
  sentenceAlignedExcerpt,
  excerpt,
}: Pick<SearchDecisionsBody, "sentenceAlignedExcerpt" | "excerpt">) =>
  sentenceAlignedExcerpt ? "long" : (excerpt ?? DEFAULT_SEARCH_EXCERPT);

/** Collection lookups page by offset and cannot continue a text cursor. */
const readCorpusPageCursor = (
  raw: string | undefined,
  collection: ReturnType<typeof czechCollectionIdentity>,
):
  | { type: "valid"; cursor: CorpusSearchCursor | null }
  | { type: "invalid" } => {
  if (!raw) {
    return { type: "valid", cursor: null };
  }
  if (collection !== null) {
    return { type: "invalid" };
  }
  const cursor = decodeCaseLawCorpusCursor(raw);
  return cursor === null ? { type: "invalid" } : { type: "valid", cursor };
};

/**
 * A corpus-index case-law search. Every answer comes with how the parts
 * besides its page ended, so none can be answered without them, and
 * `reportAnswerParts` hears them once.
 */
export const searchCorpusIndexDecisions = async (
  { reportAnswerParts, ...options }: SearchCorpusIndexDecisionsOptions,
  trace?: CaseLawSearchTrace,
) => {
  const { answer, parts } = await answerCorpusIndexSearch(options, trace);
  reportAnswerParts?.(parts);
  return answer;
};

/** Each registry serves every country in the call. */
const SOURCE_REGISTRY_CALL_KEY = "source-registry";
const COURT_REGISTRY_CALL_KEY = "court-registry";

/** Row shapes owned by the search queries, batched by the call scope. */
export type CaseLawDecisionReads = {
  identityHits: ReadIdentityHitsTogether;
  candidateRows: TurnBatchedRead<
    SafeId<"caseLawDecision">,
    CandidateDecisionRowsRead
  >;
  pageRows: TurnBatchedRead<SafeId<"caseLawDecision">, PageDecisionRowsRead>;
  alternates: ReadDecisionWorkGroupsTogether;
};

const answerCorpusIndexSearch = async (
  {
    signal,
    body,
    caseLawDb,
    observer,
    dependencies = {},
    // A search given no call's scope shares nothing: its own scope is empty,
    // so everything it needs is read by its own statements.
    callScope = createCaseLawSearchCallScope(),
  }: Omit<SearchCorpusIndexDecisionsOptions, "reportAnswerParts">,
  trace: CaseLawSearchTrace = createCaseLawSearchTrace(body.country),
) => {
  const {
    readServingTarget,
    configuredVariant,
    limit,
    loadCourtWeights,
    readSourceRegistry,
    sort,
    candidateAdmission,
  } = corpusIndexRequestConfiguration({
    body,
    caseLawDb,
    dependencies,
  });
  const { startedAt } = trace;
  // Only the first page of a result set describes it (its total, its facets,
  // the decisions a reference pins above it); a page reached by cursor or by
  // offset is a slice of a set the first page already described.
  const { isFirstPage, offset } = decisionPagePlacement(body);
  const { intent, collection } = searchIntentOf(body);
  const pageCursor = readCorpusPageCursor(body.cursor, collection);
  if (pageCursor.type === "invalid") {
    return {
      answer: status(400, { message: "Invalid cursor" }),
      parts: CASE_LAW_ANSWER_PARTS_NOT_DUE,
    };
  }
  const parsedCursor = pageCursor.cursor;

  if (!isCorpusIndexJurisdiction(body.country)) {
    return {
      answer: status(400, { message: "Invalid country" }),
      parts: CASE_LAW_ANSWER_PARTS_NOT_DUE,
    };
  }

  // Where the request's time went. The engine half is the scan's to report;
  // this side is every Postgres read, bracketed at the database call itself so
  // the numbers are wait, not work: the candidate read hands the timer down to
  // where it opens its transaction, because the ranking, folding and
  // collapsing around it are not database time.
  const { dbTimer, stages } = trace;
  const hitDispositions = createCorpusHitDispositionCounter();
  // The scan's record of rows read. The identity path keeps its own: it
  // admits every published row, which must never stand in for a search hit
  // whose index copy is not current. Together they count the candidates the
  // whole request read, once each.
  const hydrated: HydratedDecisionRows = new Map();
  const groups: DecisionWorkGroups = new Map();
  const servable: ServableCaseLawCopies = new Map();
  // Candidates whose copy a sibling phrasing's read answered.
  let candidatesShared = 0;
  // Term decision counts a sibling phrasing's read answered.
  let termCountsShared = 0;
  const sharedTermCounts = {
    shared: callScope.termDecisionCounts,
    onShared: (counts: number) => {
      termCountsShared += counts;
    },
  };
  // Every candidate the scans offered for ranking, probed or not.
  const rankedCandidateIds = new Set<string>();
  const namedHydrated: HydratedDecisionRows = new Map();
  let pageRowsRead = 0;
  // The concurrent phase's two numbers, zero until it runs: a request answered
  // by identity, or one whose entry left nothing to query, never enters it.
  let facetMs = 0;
  let facetCache: CorpusAggregateCacheOutcome = { hits: 0, misses: 0 };
  const interpretation = interpretDecisionQuery({
    body,
    intent,
    configuredVariant,
  });
  const queryClass = decisionQueryClass(intent);
  trace.queryClass = queryClass;
  const report = (hitsReturned: number, scan: CorpusIndexScanReport): void => {
    trace.reported = true;
    const totalMs = performance.now() - startedAt;
    reportCaseLawSearchCompleted({
      candidatesHydrated: hydrated.size + namedHydrated.size,
      candidatesShared,
      termCountsShared,
      candidatesRanked: rankedCandidateIds.size,
      // The keyed read records every id it answered in `servable`, the wide
      // read every id it asked for in `hydrated`.
      candidatesProbed:
        new Set([...servable.keys(), ...hydrated.keys()]).size +
        namedHydrated.size,
      hitDispositions: hitDispositions.snapshot(),
      country: body.country,
      db: dbTimer.timing(),
      engineRequests: trace.engineRequests,
      facetCache,
      facetMs,
      hitsReturned,
      pageRowsRead,
      partialPass: trace.partialPass,
      queryClass,
      rankedCountsEarlyReads: trace.rankedCountsEarlyReads,
      rankedCountsStart: trace.rankedCountsStart,
      time: caseLawSearchTimeAccount(trace, totalMs),
      totalMs,
      ...scan,
    });
  };

  const target = searchedIndexOf(
    await stages.time(
      CASE_LAW_SEARCH_STAGE.servingTarget,
      async () =>
        dependencies.servingTarget ??
        (await dbTimer.time(
          CASE_LAW_SEARCH_DB_READ.servingGeneration,
          readServingTarget,
        )),
    ),
    body,
  );
  if (Result.isError(target)) {
    return {
      answer: target.error,
      parts: CASE_LAW_ANSWER_PARTS_NOT_DUE,
    };
  }
  const { serving, route, contract } = target.value;
  const provisionKeyFilter = provisionKeyFilterOf(body, contract);
  const rankingMode = corpusQueryRankingMode({
    configuredMode: envBase.CORPUS_INDEX_RANKING_MODE,
    sort,
    textTokenCount: tokenizeCorpusFreeText(body.query).length,
  });
  // Whether this request ranks whole decisions, and with which arm. Read now
  // because the arm is part of what a cursor continues.
  const rankedShape = rankedSearchShape({
    decisionTerms: corpusIndexDecisionTerms(
      requireCorpusIndexManifest("case_law", serving.generation),
    ),
    text: body.query,
    sort,
    strict: body.strict === true,
    functionWords: interpretation.functionWords,
    queryVariant: interpretation.queryVariant,
    jurisdiction: body.country,
    unstrictArm: dependencies.rankingArm,
  });
  const cursorTarget = rankedCursorTarget(
    corpusQueryVariantCursorTarget(
      corpusRankingCursorTarget(target.value.cursorTarget, rankingMode),
      interpretation.queryVariant,
    ),
    rankedShape,
  );
  // A different target cannot continue this read, regardless of dictionary
  // or sort; refuse it before registry, expansion, and engine work.
  if (!cursorMatchesCorpusReadTarget(parsedCursor, cursorTarget)) {
    return {
      answer: status(400, { message: "Invalid cursor" }),
      parts: CASE_LAW_ANSWER_PARTS_NOT_DUE,
    };
  }
  const generation = serving.generation;
  // Asserted before any engine work: every decision count this branch reports
  // is a cardinality over this field, so a generation that cannot aggregate
  // over it fails the search rather than serving passage counts as decisions.
  const decisionCountField = requireCaseLawDecisionCountField(generation);
  // Read once for the request and threaded through every hydration round: the
  // loader caches for a minute, but the ranking must see one registry across a
  // whole page. The timer brackets the query rather than the call, so a
  // request served from the cache reports no read instead of a phantom one.
  // One registry for the whole call too: its phrasings rank against the same
  // courts, and only the first to ask reads it.
  const courtWeights = await stages.time(
    CASE_LAW_SEARCH_STAGE.courtWeights,
    async () =>
      await callScope.courtWeights(
        COURT_REGISTRY_CALL_KEY,
        async () =>
          await loadCourtWeights({
            onRead: async (run) =>
              await dbTimer.time(CASE_LAW_SEARCH_DB_READ.courtWeights, run),
          }),
      ),
  );

  /** Whether the country is served from another index than this search reads. */
  const servedElsewhere = async (): Promise<boolean> =>
    !servesFromSameIndex(
      target.value,
      await dbTimer.time(
        CASE_LAW_SEARCH_DB_READ.servingGeneration,
        readServingTarget,
      ),
    );

  /**
   * The wide read, for the ids a page emits and no others: search hits through
   * `readCaseLawPageDecisionRows`, decisions an identifier named through
   * `readNamedCaseLawPageDecisionRows`. `judged` are the copies the index
   * answered a key filter from; a page that would show another is retried.
   *
   * A decision the index offered and no row answers for is dropped: it was
   * withdrawn, or its country moved to another index and took every row with
   * it. Only the target tells the two apart, so a page that lost one reads it
   * again, and no other page does.
   */
  const readPageRows = async (
    read: typeof readCaseLawPageDecisionRows,
    pageRanked: readonly RankedHit[],
    judged: KeyJudgedCopies,
  ): Promise<Result<Map<string, PageDecisionRow>, HandlerError<503>>> => {
    const rows = await read({
      hitDispositions,
      body,
      caseLawDb,
      generation,
      ids: pageRanked.map((hit) => hit.id),
      timeDbRead: async (run) =>
        await dbTimer.time(CASE_LAW_SEARCH_DB_READ.page, run),
      readTogether: callScope.rows.pageRows,
    });
    pageRowsRead += rows.size;
    const hasRowFilter =
      body.court !== undefined ||
      (body.courts !== undefined && body.courts.length > 0) ||
      body.decisionType !== undefined ||
      body.dateFrom !== undefined ||
      body.dateTo !== undefined ||
      body.category !== undefined ||
      body.hasLegalSentence !== undefined ||
      (body.docketRegisters !== undefined && body.docketRegisters.length > 0) ||
      body.provision !== undefined;
    const lost =
      rows.size < pageRanked.length ||
      (read === readCaseLawPageDecisionRows &&
        rows.size < limit &&
        (hasRowFilter
          ? rows.size === 0 && rankedCandidateIds.size > 0
          : [...rankedCandidateIds].some(
              (id) => (hydrated.get(id) ?? null) === null,
            )));
    if (lost && (await servedElsewhere())) {
      return Result.err(
        searchIndexUnavailableError(
          new CaseLawRouteChangedError({
            message: `${generation} stopped serving the country during the search`,
          }),
        ),
      );
    }
    return showsUnjudgedCopy({
      filter: provisionKeyFilter,
      judged,
      shown: rows,
    })
      ? Result.err(
          searchIndexUnavailableError(
            new CaseLawRouteChangedError({
              message: `A decision of ${generation} was replaced during a search narrowed to a provision`,
            }),
          ),
        )
      : Result.ok(rows);
  };

  // An entry that is a reference and nothing else is answered by identity,
  // and only falls through to the text index when nothing answers to it. A
  // cursor means the reader is already paging a text search, which identity
  // never returns. A reference among other words leaves those words a text
  // search; the decisions it names are pinned above that search's results,
  // never in place of them (`searchIdentityRole`).
  const identity = searchIdentityOf(intent, { paging: parsedCursor !== null });
  // The pinned decisions are a page of what the reference names, the same
  // set on the first page and on every offset page: the first shows them,
  // and the text scan of each starts out leaving their works out, which a
  // cursor then carries. A named decision past them stays a text result. A
  // page that pins reads no cursor (`searchIdentityRole`), so the pinned
  // works are all its scan starts out without.
  let pinned: readonly RankedHit[] = [];
  let scanStartGroups: string[] | undefined;
  let namedCopies: KeyJudgedCopies = new Map();
  if (identity.role !== "none") {
    trace.phase = "identity";
    // A call naming several decisions reads them together: every phrasing
    // resumes from the same shared reads, so each step below is one
    // statement for all of them.
    const named = await stages.time(
      CASE_LAW_SEARCH_STAGE.identity,
      async () => {
        const found = await findDecisionIdsByIdentity({
          caseLawDb,
          country: body.country,
          identity: identity.reference,
          timeDbRead: async (run) =>
            await dbTimer.time(CASE_LAW_SEARCH_DB_READ.identity, run),
          readTogether: callScope.rows.identityHits,
        });
        // A section's key leaves the named decisions to the links.
        if (provisionKeyFilter?.type !== "named" || found.length === 0) {
          return Result.ok(found);
        }
        // Only the index says what a decision cites, so one without an
        // applied copy there is not shown to cite the provision.
        const routed = await dbTimer.time(
          CASE_LAW_SEARCH_DB_READ.identity,
          async () =>
            await caseLawDb(
              async (tx) =>
                await readRoutedCaseLawCopies(tx, { generation, ids: found }),
            ),
        );
        // A removed pointer leaves the copies where they were until they are
        // erased, so one that is missing has the target read again.
        if (
          routed.type === "route_changed" ||
          (routed.copies.length < found.length && (await servedElsewhere()))
        ) {
          return Result.err(
            searchIndexUnavailableError(
              new CaseLawRouteChangedError({
                message: `${generation} stopped serving the named decisions during the search`,
              }),
            ),
          );
        }
        namedCopies = new Map(
          routed.copies.map(({ id, revision }) => [id, revision]),
        );
        return await readDecisionsCitingKey({
          aggregateBatch: corpusEngineReads(
            serving.cluster,
            CORPUS_ENGINE_REQUEST_KIND.coverage,
          ).aggregateBatch,
          observer,
          signal,
          indexId: route.indexId,
          revisionField: requireCorpusIndexManifest("case_law", generation)
            .projection.projectionRevisionField,
          copies: routed.copies,
          filter: provisionKeyFilter,
        });
      },
    );
    if (Result.isError(named)) {
      return {
        answer: pageWordsRefusal(named.error),
        parts: CASE_LAW_ANSWER_PARTS_NOT_DUE,
      };
    }
    const ids = named.value;
    if (ids.length > 0) {
      const identityRanking = await stages.time(
        CASE_LAW_SEARCH_STAGE.identity,
        async () =>
          await rehydrateNamedCaseLawDecisions({
            hitDispositions,
            // Always the blended order here, whatever the request asked for: the
            // identity read has no order of its own to preserve, so the unblended
            // branch would hand back whatever order Postgres returned the ids in.
            body: { ...body, sort: DEFAULT_SEARCH_SORT },
            candidates: ids.map((id) => ({ id, score: 1 })),
            caseLawDb,
            courtWeights,
            generation,
            hydrated: namedHydrated,
            groups,
            carryGroups: identity.role === "pin",
            readGroupsTogether: callScope.rows.alternates,
            timeGroupsRead: async (run) =>
              await dbTimer.time(CASE_LAW_SEARCH_DB_READ.alternates, run),
            excludedGroups: new Set(parsedCursor?.excludedGroups),
            timeDbRead: async (run) =>
              await dbTimer.time(CASE_LAW_SEARCH_DB_READ.candidates, run),
            readTogether: callScope.rows.candidateRows,
          }),
      );
      // A docket can name decisions at several courts; the page still honours
      // the requested size and offset, and identity never pages past it.
      const identityAnswer = identityAnswerPage({
        limit,
        offset,
        ranked: identityRanking.ranked,
      });
      if (identity.role === "answer" || isFirstPage) {
        reportCaseLawIncompleteAnswer({
          surface: "search",
          reason: "identity_row_dropped",
          count: countDroppedIdentityCandidates({
            candidateCount: ids.length,
            rehydratedCandidateCount: identityRanking.rehydratedCandidateCount,
            offset,
            limit,
          }),
        });
      }
      if (identity.role === "pin") {
        const pinSet = identityRanking.ranked.slice(0, limit);
        scanStartGroups = pinnedWorkGroups(pinSet, namedHydrated, groups);
        pinned = isFirstPage ? pinSet : [];
      } else if (identityAnswer.type === "answer") {
        const identityPage = identityAnswer.page;
        const identityRows = await stages.time(
          CASE_LAW_SEARCH_STAGE.pageRows,
          async () =>
            await readPageRows(
              readNamedCaseLawPageDecisionRows,
              identityPage,
              namedCopies,
            ),
        );
        if (Result.isError(identityRows)) {
          return {
            answer: pageWordsRefusal(identityRows.error),
            parts: CASE_LAW_ANSWER_PARTS_NOT_DUE,
          };
        }
        const byId = identityRows.value;
        // Timed around the call rather than through the timer's thunk: the
        // alternates read must stay a direct call in this function, which a
        // lint rule enforces so no search path can drop it.
        const identityAlternatesStartedAt = performance.now();
        const endIdentityAlternates = stages.begin(
          CASE_LAW_SEARCH_STAGE.pageDetails,
        );
        const identityAlternates =
          await readPublicDecisionLanguageAlternatesByGroup({
            caseLawDb,
            languageGroupKeys: languageGroupKeysOf(identityPage, byId),
            groups,
            readTogether: callScope.rows.alternates,
          });
        endIdentityAlternates();
        trace.arms.alternatesMs =
          performance.now() - identityAlternatesStartedAt;
        dbTimer.record(
          CASE_LAW_SEARCH_DB_READ.alternates,
          trace.arms.alternatesMs,
        );
        // An entry that names decisions outright is a lookup, not a ranking:
        // it returns what it names, so there is no result set to narrow and
        // no order for `sort` to apply to.
        const page = decisionHitsPage({
          alternatesByGroupKey: identityAlternates,
          anchorIdById: new Map(),
          byId,
          courtWeights,
          facets: null,
          nextCursor: null,
          pageRanked: identityPage,
          passageCountById: new Map(),
          snippetById: new Map(),
          snippetRevisionById: new Map(),
          headnotePresentation: body.headnotePresentation,
          // The decisions the lookup found, not the ones this page holds: a
          // docket naming more decisions than fit a page still reports how
          // many it named.
          total: countedSearchTotal(
            SEARCH_TOTAL_TYPE.EXACT,
            identityRanking.ranked.length,
          ),
          match: "all_terms",
          termsOf: () => NO_HIT_TERMS,
        });
        reportCaseLawIncompleteAnswer({
          surface: "search",
          reason: "identity_row_dropped",
          count: identityPage.length - page.hits.length,
        });
        report(page.hits.length, emptyCorpusIndexScan());
        // An entry that names decisions dropped nothing to find them, so the
        // answer echoes the entry and carries no function-word warning.
        return {
          parts: CASE_LAW_ANSWER_PARTS_NOT_DUE,
          answer: projectCaseLawSearchResponse(
            {
              ...page,
              phases: LOOKUP_PHASES,
              ...searchAnswer({
                body,
                interpretation,
                hitCount: page.hits.length,
                countsResultSet: true,
              }),
            },
            decisionHeadnoteMaxChars(body.headnotePresentation),
          ),
        };
      }
    }
    if (collection !== null) {
      report(0, emptyCorpusIndexScan());
      return {
        answer: emptyCollectionPage(body, interpretation, ids.length),
        parts: CASE_LAW_ANSWER_PARTS_NOT_DUE,
      };
    }
  }
  const pinnedIds = new Set(pinned.map(({ id }) => id));

  // Scoped query → that country's index, plus a jurisdiction clause when that
  // index holds other countries; unscoped → every index of the generation a
  // read may reach (`corpusIndexReadTarget`).
  const { indexId, jurisdictionClause } = route;

  trace.phase = "query_resolve";
  const endResolve = stages.begin(CASE_LAW_SEARCH_STAGE.resolve);
  const { facetQueries, resolved, termQueries } = resolveCorpusIndexQuery({
    body,
    generation,
    jurisdictionClause,
    contract,
    functionWords: interpretation.functionWords,
    legalAlternatives: interpretation.legalAlternatives,
    queryVariant: interpretation.queryVariant,
  });
  endResolve();
  if (resolved.type === "empty") {
    report(0, emptyCorpusIndexScan());
    return {
      parts: CASE_LAW_ANSWER_PARTS_NOT_DUE,
      answer: projectCaseLawSearchResponse(
        {
          hits: [],
          facets: null,
          total: countedSearchTotal(SEARCH_TOTAL_TYPE.EXACT, 0),
          nextCursor: null,
          phases: LOOKUP_PHASES,
          pageReach: SEARCH_PAGE_REACH.REACHED,
          ...searchAnswer({
            body,
            interpretation,
            hitCount: 0,
            countsResultSet: isFirstPage,
          }),
        },
        decisionHeadnoteMaxChars(body.headnotePresentation),
      ),
    };
  }
  // A page boundary only means something inside the ranking that produced it,
  // and both the expansion dictionary and the sort order are part of that
  // ranking. A cursor from a different one is stale, and takes the same path a
  // tampered one does.
  if (
    isStaleCorpusSearchCursor(parsedCursor, {
      dictionary: resolved.dictionary,
      sort,
      target: cursorTarget,
    })
  ) {
    return {
      answer: status(400, { message: "Invalid cursor" }),
      parts: CASE_LAW_ANSWER_PARTS_NOT_DUE,
    };
  }

  // The facets and the total describe the whole result set, so they are read
  // beside the scan rather than after it: nothing in the page depends on them,
  // and a reader waits through the slower of the two instead of the sum.
  // Every order reads the whole result set: under `newest`, an undated
  // decision ranks at `UNDATED_DECISION_TIMESTAMP`, below the dated ones.

  // What a wider excerpt is cut with. Both are pure derivations of the request
  // the query was already built from, so reading them again here cannot
  // disagree with the query the engine answered.
  const excerpt = excerptLengthOf(body);
  const excerptFields = caseLawCorpusQueryFields({
    generation,
    jurisdiction: body.country,
    language: body.language,
  });
  const excerptTokens = corpusExcerptTokens(body.query);
  const projected = legalSearchReads(body.projection);
  const indexRanking = caseLawIndexRanking({ generation, indexId });
  const scopeOf = (scoped: SearchDecisionsBody): string =>
    caseLawCorpusFilterClauses(
      caseLawCorpusFiltersOf({ body: scoped, contract, jurisdictionClause }),
      scoped.country,
    ).join(" AND ");
  // The decision-level search's requests, built in one place so the
  // passage path reads every branch below as "no ranking". Its own function:
  // each choice here is the ranked path's alone.
  const readsOfShape = () => {
    if (rankedShape.type !== "ranked") {
      return {
        plan: null,
        excerptQuery: resolved.query,
        scan: undefined,
        facetQueryFor: facetQueries(),
        totalQuery: resolved.query,
      };
    }
    const plan = planRankedSearch(rankedShape, {
      fields: excerptFields,
      legalAlternatives: legalAlternativesExpander(
        interpretation.legalAlternatives,
      ),
      filterClauses: caseLawCorpusFilterClauses(
        caseLawCorpusFiltersOf({ body, contract, jurisdictionClause }),
        body.country,
      ),
    });
    // The excerpt is cut from the decision's passage that best matches any
    // of the words: the strict passage query would find none in a decision
    // that holds them only across passages.
    const anyWord = resolveCorpusIndexQuery({
      body,
      generation,
      jurisdictionClause,
      contract,
      functionWords: interpretation.functionWords,
      legalAlternatives: interpretation.legalAlternatives,
      queryVariant: interpretation.queryVariant,
      match: "any",
    });
    return {
      plan,
      excerptQuery:
        anyWord.resolved.type === "empty"
          ? resolved.query
          : anyWord.resolved.query,
      scan: { query: plan.scanQuery },
      // Its result set is the decisions holding every word: that is what its
      // total counts and its facets break down.
      facetQueryFor: (facet: CorpusSearchFacetName) =>
        plan.allWordsQuery(scopeOf(bodyWithoutFacetFilter(body, facet))),
      totalQuery: plan.allWordsQuery(plan.scope),
    };
  };
  const endReads = stages.begin(CASE_LAW_SEARCH_STAGE.resolve);
  const reads = readsOfShape();
  endReads();

  const countsPlan = rankedCountsPlanOf({
    plan: reads.plan,
    body,
    provisionFilter: provisionKeyFilter,
    isFirstPage,
  });
  const readRankedCounts =
    (rankedPlan: RankedSearchPlan, idleOnly: IdleOnlyEntry = enterNow) =>
    async (stepSignal: AbortSignal) =>
      await readRankedTermDecisionCounts({
        aggregateBatch: async (input) =>
          await idleOnly(
            async () =>
              await corpusEngineReads(
                serving.cluster,
                CORPUS_ENGINE_REQUEST_KIND.counts,
              ).aggregateBatch(input),
            input.aggregations.length,
          ),
        observer,
        signal: stepSignal,
        indexId,
        filter: route.aggregationFilter,
        decisionCountField,
        plan: rankedPlan,
        limit,
        // The call's shared counts, early or after the page alike.
        ...sharedTermCounts,
        cluster: serving.cluster,
      });
  // Abandoned on every way out of this search.
  // Resolved when the scan's first read has entered the engine queue, or the
  // scan has settled without one.
  const scanEntered = Promise.withResolvers<undefined>();
  using earlyCounts = startCountsBesideScan({
    plan: countsPlan,
    read: readRankedCounts,
    scanEntered: scanEntered.promise,
    hasRoom: (requests) => corpusSearchHasRoomFor(serving.cluster, requests),
    onEarlyRead: () => {
      trace.rankedCountsEarlyReads += 1;
    },
  });
  trace.rankedCountsStart = rankedCountsStartOf(countsPlan, earlyCounts);

  // The strict page and the relaxed top-up are the same scan over different
  // queries; `omit` names decisions the relaxed one must leave out, and its
  // signal ends the scan when the top-up's own budget runs out.
  const readTextPage = async (
    query: string,
    pageLimit: number,
    relaxed: { omit: RelaxedExclusions; signal: AbortSignal } | null,
  ) =>
    readCorpusIndexSearchPage({
      signal: relaxed === null ? signal : topUpSignal(signal, relaxed.signal),
      hitDispositions,
      observer,
      cluster: serving.cluster,
      indexId,
      query,
      limit: pageLimit,
      order: corpusSearchOrder(sort),
      parsedCursor,
      excludedGroups: scanStartGroups,
      skip: offset,
      scanTransport: caseLawScanTransport(sort),
      rankingMode,
      // No excerpt, no highlight request: the page's order and cursor are
      // the scan's either way.
      snippetFields: projected.excerpts ? ["text"] : [],
      projectionRevisionField: requireCorpusIndexManifest(
        "case_law",
        generation,
      ).projection.projectionRevisionField,
      hitSplitFields: corpusIndexHitSplitFields(
        requireCorpusIndexManifest("case_law", generation),
      ),
      rankedScan: reads.scan,
      extractId: (hit) => {
        const id = hit["document_id"];
        return typeof id === "string" && isUuid(id) ? id : null;
      },
      extractSnippet: (snippet, hit) =>
        corpusExcerpt({
          engineSnippet: extractCorpusSnippet(snippet),
          excerpt,
          sentenceAligned: body.sentenceAlignedExcerpt,
          language: excerptFields.stemming?.language ?? null,
          passage: hit["text"],
          tokens: excerptTokens,
        }),
      unseenScoreUpperBound: caseLawUnseenScoreUpperBound(sort),
      // The signals a ranking from the index reads off each hit.
      scanFields: indexRanking.scanFields,
      // The scan names the groups to leave out: a page addressed by offset
      // walks windows the request's own cursor never named.
      rankCandidates: async (
        candidates,
        {
          excludedGroups,
          carryGroups,
          selectAppliedCandidates,
          appliedProjections,
          scannedUpperScores,
          demand,
        },
      ) => {
        for (const { id } of candidates) {
          rankedCandidateIds.add(id);
        }
        // A settled prefix of the ranking serves a strict page under the
        // blend. The relaxed top-up filters the ranking after it is built,
        // and a date order has no blend to bound, so both read it whole.
        const lazy =
          candidateAdmission === "lazy" &&
          demand !== undefined &&
          relaxed === null &&
          sort === "relevance"
            ? { demand, scannedUpperScores }
            : undefined;
        const ranking = await rehydrateCaseLawCandidates({
          hitDispositions,
          body,
          candidates,
          selectAppliedCandidates,
          caseLawDb,
          readTogether: callScope.rows.candidateRows,
          courtWeights,
          generation,
          hydrated,
          groups,
          carryGroups,
          readGroupsTogether: callScope.rows.alternates,
          timeGroupsRead: async (run) =>
            await dbTimer.time(CASE_LAW_SEARCH_DB_READ.alternates, run),
          indexed: indexRanking.fromIndex
            ? {
                appliedProjections,
                servable,
                readServableCopies: callScope.servableCopies,
                countShared: (ids) => {
                  candidatesShared += ids;
                },
                lazy,
              }
            : undefined,
          excludedGroups,
          timeDbRead: async (run) =>
            await dbTimer.time(CASE_LAW_SEARCH_DB_READ.candidates, run),
        });
        return relaxed === null
          ? ranking
          : {
              ...ranking,
              ranked: ranking.ranked.filter(
                (hit) =>
                  !relaxed.omit.ids.has(hit.id) &&
                  !relaxed.omit.workGroupKeys.has(
                    resolvedWorkKey(hit.id, hydrated, groups) ?? "",
                  ),
              ),
            };
      },
    });
  // The result set's description, when the request names its facets.
  // Stamped where it resolves rather than after the phase: the reader waits on
  // the slower arm, and which arm that was is the whole point of the pair.
  const readDescription = async (armStartedAt: number) => {
    const outcome = await readCaseLawSearchFacets({
      signal,
      observer,
      body,
      provisionFilter: provisionKeyFilter,
      serving,
      courtWeights,
      decisionCountField,
      indexId,
      aggregationFilter: route.aggregationFilter,
      queryFor: reads.facetQueryFor,
      readSourceRegistry: async () =>
        await callScope.sourceRegistry(
          SOURCE_REGISTRY_CALL_KEY,
          async () =>
            await dbTimer.time(
              CASE_LAW_SEARCH_DB_READ.sourceRegistry,
              readSourceRegistry,
            ),
        ),
      recordCacheOutcome: (cacheOutcome) => {
        facetCache = cacheOutcome;
      },
      totalQuery: reads.totalQuery,
    });
    facetMs = performance.now() - armStartedAt;
    trace.facetMs = facetMs;
    return outcome;
  };

  // The description alone: no page is scanned. A description the engine
  // could not read is a refusal here, not an empty rail, so the reader is
  // told it can retry rather than shown no filters.
  const answerDescriptionOnly = async () => {
    trace.phase = "scan_and_facets";
    const outcome = readsResultSetDescription(body, isFirstPage)
      ? await stages.time(
          CASE_LAW_SEARCH_STAGE.scanAndFacets,
          async () => await readDescription(performance.now()),
        )
      : ({ status: "skipped" } as const);
    if (outcome.status === "unavailable") {
      // A read the request itself ended says nothing of the index, whether it
      // was the source registry's or the index's own. Told by the reason the
      // request ended with: an index that fails as its caller leaves is down.
      if (
        signal !== undefined &&
        requestAbortRefusal(signal, outcome.error) !== null
      ) {
        signal.throwIfAborted();
      }
      const timeout = publicReadTimeoutError(outcome.error);
      return {
        parts: CASE_LAW_ANSWER_PARTS_NOT_DUE,
        answer:
          timeout === null
            ? searchIndexUnavailableResponse(outcome.error)
            : publicReadTimeoutResponse({
                sink: DESCRIPTION_TIMEOUT_SINK,
                cause: timeout,
              }),
      };
    }
    report(0, emptyCorpusIndexScan());
    // A description with an aggregation it asked for unread is answered, and
    // not kept for the next caller.
    const answerParts: CaseLawAnswerParts = {
      termDecisionCounts: ANSWER_PART_NOT_DUE,
      facets: facetsPart(outcome),
      queryExpansion: queryExpansionPart(resolved.expansion),
    };
    const read = facetsRead(outcome);
    return {
      parts: answerParts,
      answer: projectCaseLawSearchResponse(
        {
          hits: [],
          facets: read?.facets ?? null,
          total: read?.total ?? SEARCH_TOTAL_NOT_COUNTED,
          nextCursor: null,
          phases: LOOKUP_PHASES,
          pageReach: SEARCH_PAGE_REACH.REACHED,
          ...searchAnswer({
            body,
            interpretation,
            hitCount: 0,
            countsResultSet: false,
          }),
        },
        decisionHeadnoteMaxChars(body.headnotePresentation),
      ),
    };
  };
  if (body.describeOnly === true) {
    return await answerDescriptionOnly();
  }

  // Both reads start inside the stage, so every call they make is in it.
  trace.phase = "scan_and_facets";
  const [searchPage, facetsOutcome] = await stages.time(
    CASE_LAW_SEARCH_STAGE.scanAndFacets,
    async () => {
      const concurrentStartedAt = performance.now();
      const pageRead = runWithCorpusAdmissionEntrySink(
        () => {
          scanEntered.resolve(undefined);
        },
        async () => await readTextPage(reads.excerptQuery, limit, null),
      ).then((read) => {
        scanEntered.resolve(undefined);
        trace.scanSettled = true;
        return read;
      });
      const facetRead = readsResultSetDescription(body, isFirstPage)
        ? readDescription(concurrentStartedAt)
        : null;
      return await Promise.all([pageRead, facetRead]);
    },
  );

  const { anchorIdById, passageCountById, revisionById, scan, snippetById } =
    searchPage;
  const facetsAndTotal = facetsRead(facetsOutcome);
  const pageRanked = withPinnedDecisions({
    pinned,
    ranked: searchPage.pageRanked,
  });

  const nextCursor =
    searchPage.nextCursor === null
      ? null
      : encodeCorpusSearchCursor({
          ...searchPage.nextCursor,
          dictionary: resolved.dictionary,
          target: cursorTarget,
        });

  // A row the candidate read saw and this one no longer answers for was
  // scrubbed mid-request; it drops out of the page rather than being served
  // from a stale copy, and the cursor keeps pointing past it.
  // The pinned decisions were named by an identifier, the rest are hits.
  trace.phase = "page_rows";
  const pageRows = await stages.time(CASE_LAW_SEARCH_STAGE.pageRows, async () =>
    Result.all([
      await readPageRows(
        readCaseLawPageDecisionRows,
        pageRanked.filter((hit) => !pinnedIds.has(hit.id)),
        revisionById,
      ),
      await readPageRows(
        readNamedCaseLawPageDecisionRows,
        pageRanked.filter((hit) => pinnedIds.has(hit.id)),
        namedCopies,
      ),
    ]),
  );
  if (Result.isError(pageRows)) {
    return {
      answer: pageWordsRefusal(pageRows.error),
      parts: CASE_LAW_ANSWER_PARTS_NOT_DUE,
    };
  }
  const byId = new Map(pageRows.value.flatMap((rows) => [...rows]));

  const requiredTerms = partitionCorpusFunctionWords(
    readCorpusQueryWords(body.query),
    interpretation.functionWords,
  ).required;
  const checkedTerms = distinctCorpusQueryWords(requiredTerms);
  // Every page reads each decision's words off the copy it shows: a ranked
  // page off the decision field, one aggregation per word over its own
  // decisions; a passage page from the scan, reading again only a decision
  // refreshed since. Not on a sub-budget: a page that states every hit's
  // words is answered with them or fails as a whole. A caller that shows no
  // words reads them only where they order the page (`readsCaseLawHitWords`).
  const readPageWords = async (wordsSignal: AbortSignal) => {
    const rankedPlan = reads.plan;
    const pageOrder =
      rankedPlan === null ? PASSAGE_HIT_ORDER : CASE_LAW_RANKED_HIT_ORDER;
    if (!readsCaseLawHitWords(body.projection, pageOrder)) {
      // The caller does not show them and the order does not read them; the
      // handler's projection takes them off its answer and its type
      // (`projectCaseLawSearchResult`), so no caller reads these as found.
      return Result.ok({
        termsOf: (_id: string, _shown: CorpusProjectionRevision | null) =>
          NO_HIT_TERMS,
        matchOf: rankedMatch,
        hitOrder: pageOrder,
        holdingEveryWord: 0,
      });
    }
    const revisionField = requireCorpusIndexManifest("case_law", generation)
      .projection.projectionRevisionField;
    const shownRevisionOf = (id: string) =>
      byId.get(id)?.appliedRevision ?? null;
    const wordHits = pageRanked.filter((hit) => !pinnedIds.has(hit.id));
    if (rankedPlan === null) {
      // A strict hit holds every word in the copy its passage was scanned
      // from; a decision shown from a newer copy has its words read again
      // off that one, which may not hold them all.
      const scanned: WordsRead = new Map(
        wordHits.flatMap((hit) => {
          const revision = revisionById.get(hit.id);
          return revision === undefined
            ? []
            : [
                [
                  hit.id,
                  { revision, held: new Set(checkedTerms.keys()) },
                ] as const,
              ];
        }),
      );
      const reread = await readWordsAtCopies({
        aggregateBatch: corpusEngineReads(
          serving.cluster,
          CORPUS_ENGINE_REQUEST_KIND.pageWords,
        ).aggregateBatch,
        observer,
        signal: wordsSignal,
        indexId,
        revisionField,
        wordQueries: termQueries(checkedTerms),
        copies: copiesShownSinceRead(scanned, shownRevisionOf),
      });
      return reread.map((rereadWords) => {
        const words = mergeWordsRead(scanned, rereadWords);
        return {
          termsOf: (id: string, shown: CorpusProjectionRevision | null) =>
            pinnedIds.has(id)
              ? NO_HIT_TERMS
              : hitTermsFromCoverage(
                  requiredTerms,
                  wordsHeldAt(words, id, shown),
                ),
          matchOf: rankedMatch,
          // The partial pass appends after the full matches.
          hitOrder: PASSAGE_HIT_ORDER,
          holdingEveryWord: 0,
        };
      });
    }
    const read = await readRankedPageWords({
      aggregateBatch: corpusEngineReads(
        serving.cluster,
        CORPUS_ENGINE_REQUEST_KIND.pageWords,
      ).aggregateBatch,
      observer,
      signal: wordsSignal,
      indexId,
      plan: rankedPlan,
      revisionField,
      // Read off the copy each decision is shown from.
      copies: wordHits.flatMap((hit) => {
        const revision = shownRevisionOf(hit.id);
        return revision === null ? [] : [{ id: hit.id, revision }];
      }),
    });
    return read.map((words) => ({
      termsOf: rankedHitTerms({ plan: rankedPlan, words, pinnedIds }),
      matchOf: rankedMatch,
      hitOrder: CASE_LAW_RANKED_HIT_ORDER,
      holdingEveryWord: rankedPageHoldingEveryWord({
        plan: rankedPlan,
        words,
        scanned: wordHits.map(({ id }) => ({
          id,
          revision: revisionById.get(id),
        })),
      }),
    }));
  };
  // The language alternates (Postgres) and the page's words (the engine) need
  // only the page's rows, so they are read beside each other. The alternates
  // read stays a direct call here, for the same reason as on the identity
  // path.
  const pageDetails = beginPageDetails(trace);
  const [alternatesByGroupKey, pageWordsRead] = await pageDetails.read(
    readPublicDecisionLanguageAlternatesByGroup({
      caseLawDb,
      languageGroupKeys: languageGroupKeysOf(pageRanked, byId),
      groups,
      readTogether: callScope.rows.alternates,
    }),
    async (stopped) =>
      await readPageWords(
        signal === undefined ? stopped : AbortSignal.any([signal, stopped]),
      ),
  );
  trace.phase = "partial_top_up";
  if (Result.isError(pageWordsRead)) {
    return {
      answer: pageWordsRefusal(pageWordsRead.error),
      parts: CASE_LAW_ANSWER_PARTS_NOT_DUE,
    };
  }
  const pageWords = pageWordsRead.value;
  const strictPage = decisionHitsPage({
    alternatesByGroupKey,
    anchorIdById,
    byId,
    courtWeights,
    facets: facetsAndTotal?.facets ?? null,
    nextCursor,
    pageRanked,
    passageCountById,
    snippetById,
    snippetRevisionById: revisionById,
    headnotePresentation: body.headnotePresentation,
    total: facetsAndTotal?.total ?? SEARCH_TOTAL_NOT_COUNTED,
    match: "all_terms",
    termsOf: pageWords.termsOf,
  });
  // On a ranked page a decision holding every word is a full match and one
  // missing a word is partial, wherever in its text the words stand.
  // The page's order is the policy's, applied here and named on the page so
  // every reader keeps it.
  const page = {
    ...strictPage,
    hits: orderCaseLawHits(
      strictPage.hits.map((hit) => ({ ...hit, match: pageWords.matchOf(hit) })),
      pageWords.hitOrder,
    ),
  };
  const strictEnd = searchPageEnd(searchPage);
  // The strict hits stay first and untouched; partial matches only follow.
  const readRelaxedHits = async (stepSignal: AbortSignal) => {
    const relaxedQuery = resolveCorpusIndexQuery({
      body,
      generation,
      jurisdictionClause,
      contract,
      functionWords: interpretation.functionWords,
      legalAlternatives: interpretation.legalAlternatives,
      queryVariant: interpretation.queryVariant,
      match: "any",
    });
    if (relaxedQuery.resolved.type === "empty") {
      return Result.ok({
        hits: [],
        scan: emptyCorpusIndexScan(),
        completion: {
          state: "finished",
          outcome: SEARCH_PAGINATION_COMPLETE,
        } as const,
      });
    }
    const needed = limit - page.hits.length;
    const relaxedPage = await readTextPage(
      relaxedQuery.resolved.query,
      relaxedFetchLimit(needed),
      {
        signal: stepSignal,
        omit: {
          ids: new Set(pageRanked.map((hit) => hit.id)),
          workGroupKeys: new Set(
            pageRanked.flatMap((hit) => {
              const key = resolvedWorkKey(
                hit.id,
                pinnedIds.has(hit.id) ? namedHydrated : hydrated,
                groups,
              );
              return key === null ? [] : [key];
            }),
          ),
        },
      },
    );
    const revisionField = requireCorpusIndexManifest("case_law", generation)
      .projection.projectionRevisionField;
    const candidates = relaxedPage.pageRanked.map(({ id }) => ({
      id,
      revision:
        hydrated.get(id)?.appliedRevision ??
        panic("Ranked candidate has no applied revision"),
    }));
    const coverageStartedAt = performance.now();
    // Every required term, so each hit's matched and missing words are
    // exact rather than read off the longest few.
    const wordQueries = relaxedQuery.termQueries(checkedTerms);
    const readWords = async (
      copies: readonly { id: string; revision: CorpusProjectionRevision }[],
    ) =>
      await readWordsAtCopies({
        aggregateBatch: corpusEngineReads(
          serving.cluster,
          CORPUS_ENGINE_REQUEST_KIND.coverage,
        ).aggregateBatch,
        observer,
        signal: stepSignal,
        indexId,
        revisionField,
        wordQueries,
        copies,
      });
    const candidateWords = await readWords(candidates);
    if (Result.isError(candidateWords)) {
      return Result.err(candidateWords.error);
    }
    const ranked = rankByTermCoverage({
      ranked: relaxedPage.pageRanked,
      coverageById: new Map(
        [...candidateWords.value].map(([id, { held }]) => [id, held]),
      ),
    }).slice(0, needed);
    const relaxedRows = await readPageRows(
      readCaseLawPageDecisionRows,
      ranked,
      relaxedPage.revisionById,
    );
    if (Result.isError(relaxedRows)) {
      return Result.err(relaxedRows.error);
    }
    const relaxedById = relaxedRows.value;
    // A decision refreshed between the candidate read and the page read is
    // shown from its newer copy, so its words are read again off that one.
    // Those words are only stated, never ranked by (the ranking above read
    // the candidates'), so a caller that does not show them skips the read.
    const reread = await readWords(
      projected.hitWords === LEGAL_SEARCH_HIT_WORDS.everyHit
        ? copiesShownSinceRead(
            candidateWords.value,
            (id) => relaxedById.get(id)?.appliedRevision ?? null,
          )
        : [],
    );
    if (Result.isError(reread)) {
      return Result.err(reread.error);
    }
    const words = mergeWordsRead(candidateWords.value, reread.value);
    const coverageScan = {
      ...emptyCorpusIndexScan(),
      rounds:
        (candidates.length === 0 ? 0 : wordQueries.length) +
        (reread.value.size === 0 ? 0 : wordQueries.length),
      indexMs: performance.now() - coverageStartedAt,
    };
    const relaxedAlternates = await readPublicDecisionLanguageAlternatesByGroup(
      {
        caseLawDb,
        languageGroupKeys: languageGroupKeysOf(ranked, relaxedById),
        groups,
        readTogether: callScope.rows.alternates,
      },
    );
    const relaxedHitsPage = decisionHitsPage({
      alternatesByGroupKey: relaxedAlternates,
      anchorIdById: relaxedPage.anchorIdById,
      byId: relaxedById,
      courtWeights,
      facets: null,
      nextCursor: null,
      pageRanked: ranked,
      passageCountById: relaxedPage.passageCountById,
      snippetById: relaxedPage.snippetById,
      snippetRevisionById: relaxedPage.revisionById,
      headnotePresentation: body.headnotePresentation,
      total: SEARCH_TOTAL_NOT_COUNTED,
      match: "some_terms",
      termsOf: (id, shown) =>
        hitTermsFromCoverage(requiredTerms, wordsHeldAt(words, id, shown)),
    });
    // The relaxed scan is reported with the strict one, so a topped-up
    // request's rounds and index time count both reads.
    return Result.ok({
      hits: relaxedHitsPage.hits,
      scan: sumCorpusIndexScans(relaxedPage.scan, coverageScan),
      completion: relaxedPhaseOutcome(
        {
          provider: "index",
          candidates: relaxedPage.pageRanked.length,
          shown: ranked.length,
          nextCursor: relaxedPage.nextCursor,
        },
        relaxedPage.paginationOutcome,
      ),
    });
  };
  // Which word is the rare one, said whenever fewer decisions than the page
  // holds contain every word: the strict set ended on this page, so its size
  // is exactly the hits it showed.
  const readCounts = async (stepSignal: AbortSignal) => {
    const counts = await readTermDecisionCounts({
      aggregateBatch: corpusEngineReads(
        serving.cluster,
        CORPUS_ENGINE_REQUEST_KIND.counts,
      ).aggregateBatch,
      observer,
      signal: stepSignal,
      indexId,
      filter: route.aggregationFilter,
      decisionCountField,
      queries: termQueries(checkedTerms),
      ...sharedTermCounts,
      cluster: serving.cluster,
    });
    return counts.map((values) => ({
      allTerms: page.hits.length,
      terms: checkedTerms.map((term, index) => ({
        term: spelledTerm(term),
        count: values[index] ?? panic("Missing term decision count"),
      })),
      countType: FACET_COUNT_TYPE.ESTIMATE,
    }));
  };
  // Which word is the rare one, when few decisions hold them all: on a
  // ranked search counted against the decision field, on the passage path
  // against the passages, under the partial pass's budget.
  const readCountsIfDue = async (): Promise<SettledTermDecisionCounts> => {
    const rankedPlan = reads.plan;
    // Read for a caller that reads them, and never past a row filter the
    // engine could not take.
    if (
      body.termDecisionCounts !== true ||
      !aggregationsApplyEveryFilter(body, provisionKeyFilter)
    ) {
      return ANSWER_PART_NOT_DUE;
    }
    if (rankedPlan !== null) {
      // A page of decisions that all hold every word proves that at least
      // `limit` do. The count answers null there and the reader is shown no
      // number, so skipping it shows the same.
      if (pageWords.holdingEveryWord >= limit) {
        return ANSWER_PART_NOT_DUE;
      }
      // Under the same sub-budget as the passage path's counts: they only
      // explain a short page, so they never hold the page past it.
      if (earlyCounts !== null) {
        return settledTermDecisionCounts(
          relaxedTopUpOutcome(
            await earlyCounts.settle({
              budgetMs: CASE_LAW_RELAXED_TOP_UP_BUDGET_MS,
            }),
          ),
        );
      }
      return countsPlan !== null
        ? settledTermDecisionCounts(
            relaxedTopUpOutcome(
              await runBoundedRequestStep(readRankedCounts(countsPlan), {
                label: "case-law-term-decision-counts",
                budgetMs: CASE_LAW_RELAXED_TOP_UP_BUDGET_MS,
              }),
            ),
          )
        : ANSWER_PART_NOT_DUE;
    }
    return fewDecisionsHoldEveryWord({
      intentType: intent.type,
      isFirstPage,
      requiredTerms,
      strictHitCount: page.hits.length,
      limit,
      strictEnd,
    })
      ? settledTermDecisionCounts(
          relaxedTopUpOutcome(
            await runBoundedRequestStep(readCounts, {
              label: "case-law-term-decision-counts",
              budgetMs: CASE_LAW_RELAXED_TOP_UP_BUDGET_MS,
            }),
          ),
        )
      : ANSWER_PART_NOT_DUE;
  };
  // Only the passage generations have a partial pass: a generation with the
  // decision field answers partial matches in its one ranked query, or, for
  // the queries it keeps on the passages, not at all.
  const partialPassDue = (): boolean =>
    rankedShape.type === "passages" &&
    rankedShape.reason === "not_a_decision_generation" &&
    shouldRelaxCaseLawSearch({
      body,
      intentType: intent.type,
      isFirstPage,
      requiredTerms,
      sort,
      strictHitCount: page.hits.length,
      limit,
      strictEnd,
    });
  // Each arm's own time is reported beside the stage's, which is the slower
  // of the two.
  // An arm started before the stage (the counts beside the scan) is timed
  // from its own start.
  const timedArm = async <TArm>(
    arm: "countsMs" | "topUpMs",
    run: () => Promise<TArm>,
    armStartedAt = performance.now(),
  ): Promise<TArm> => {
    const value = await run();
    trace.arms[arm] = performance.now() - armStartedAt;
    return value;
  };
  trace.partialPass = partialPassDue();
  const [relaxedOutcome, countsOutcome] = await stages.time(
    CASE_LAW_SEARCH_STAGE.postScan,
    async () =>
      await Promise.all([
        trace.partialPass
          ? timedArm(
              "topUpMs",
              async () =>
                await runBoundedRequestStep(readRelaxedHits, {
                  label: "case-law-relaxed-top-up",
                  budgetMs: CASE_LAW_RELAXED_TOP_UP_BUDGET_MS,
                }).then(relaxedTopUpOutcome),
            )
          : null,
        timedArm("countsMs", readCountsIfDue, earlyCounts?.startedAt),
      ]),
  );
  const relaxed = settledRelaxedTopUp(relaxedOutcome);
  const partialMatches = relaxed.completion;
  const { counts: termDecisionCounts, parts: answerParts } = settleAnswerParts({
    counts: countsOutcome,
    facets: facetsOutcome,
    expansion: resolved.expansion,
  });
  const relaxedHits = relaxed.hits;
  const servedIds = new Set(page.hits.map((hit) => String(hit.decisionId)));
  const dispositions = hitDispositions.snapshot();
  // Rows refused among the candidates probed. Lazy admission probes only as
  // many as the page needs, so this counts refusals among those, not among
  // every candidate scanned; the search record's `candidatesProbed` is the
  // denominator of the share.
  reportCaseLawIncompleteAnswer({
    surface: "search",
    reason: "rehydration_row_dropped",
    count: dispositions.excluded + dispositions.drift,
  });
  reportMissingExcerpts({
    excerpts: projected.excerpts,
    ranked: searchPage.pageRanked,
    servedIds,
    snippetById,
  });
  reportCaseLawSearchStops({
    scan: searchPage.paginationOutcome,
    partialMatches,
  });
  const hits = [...page.hits, ...relaxedHits];
  // An unrelaxed request adds the empty scan, which changes nothing.
  report(hits.length, sumCorpusIndexScans(scan, relaxed.scan));
  reportCaseLawFunctionWordsExcluded({
    country: body.country,
    excludedTokens: interpretation.droppedFunctionWords.length,
    hitsReturned: hits.length,
    queryTokens:
      tokenizeCorpusFreeText(interpretation.queryUsed).length +
      interpretation.droppedFunctionWords.length,
  });
  const answer = searchAnswer({
    body,
    interpretation,
    hitCount: hits.length,
    // Partial hits: appended by the partial pass, or ranked among the rest.
    partialHitCount: hits.filter(({ match }) => match === "some_terms").length,
    countsResultSet: isFirstPage && strictEnd === SEARCH_PAGE_END.COMPLETE,
    partialMatches,
    termDecisionCounts,
    hitOrder: pageWords.hitOrder,
  });
  return {
    parts: answerParts,
    answer: projectCaseLawSearchResponse(
      {
        ...page,
        // The total and facets stay the strict set's; only the hits grew.
        hits,
        // Every phase the request ran decides it: a page whose partial matches
        // were due and unread, or stopped short, is not the whole answer.
        phases: { scan: searchPage.paginationOutcome, partialMatches },
        pageReach: searchPage.reach,
        ...answer,
      },
      decisionHeadnoteMaxChars(body.headnotePresentation),
    ),
  };
};

/**
 * The corpus search, leaving a record of itself when it does not complete. It
 * continues the trace the handler opened, so the reads before it count.
 */
const tracedCorpusIndexSearch = async (
  options: SearchCorpusIndexDecisionsOptions,
  trace: CaseLawSearchTrace,
) =>
  await runTracedCaseLawSearch({
    country: options.body.country,
    observer: options.observer,
    trace,
    run: async (tracing, observer) =>
      await searchCorpusIndexDecisions({ ...options, observer }, tracing),
  });

type ListCaseLawProvisionDecisionsOptions = {
  body: SearchDecisionsBody & { provision: CaseLawProvisionFilter };
  caseLawDb: CaseLawPublicReadDb;
  dependencies?: {
    /** The serving generation, read from the enrollment store when absent. */
    servingGeneration?: string;
    /** The search provider, `LEGAL_SEARCH_PROVIDER` when absent. */
    provider?: typeof envBase.LEGAL_SEARCH_PROVIDER;
    /** The court registry, the public one when absent, as search takes it. */
    loadCourtWeights?: typeof loadPublicCourtWeights;
    /** Test seam for the broad-scope candidate budget. */
    candidateBudget?: number;
    /** Test seam for selecting the broad provision path. */
    provisionIdSetMax?: number;
  };
};

/**
 * A broad provision list asked for an order whose rank walk needs an online
 * index the migrator has not finished building.
 */
class ProvisionWalkIndexNotReadyError extends TaggedError(
  "ProvisionWalkIndexNotReadyError",
)<{
  message: string;
  sort: SearchSort;
}> {}

/** Where a relevance page of a provision list ended. */
type ProvisionAuthorityPosition = {
  key: number;
  id: SafeId<"caseLawDecision">;
};

/**
 * The authority a relevance page of a provision list ended on, bound to the
 * request it was issued for. The key must be a finite number, the column's
 * own kind of value; anything else is refused before the comparison.
 */
const readProvisionAuthorityCursor = (
  cursor: string,
  context: string,
): ProvisionAuthorityPosition | null => {
  const parts = decodePaginationCursor(cursor);
  if (parts?.length !== 3) {
    return null;
  }
  const [cursorContext, key, id] = parts;
  if (
    cursorContext !== context ||
    typeof key !== "number" ||
    !Number.isFinite(key) ||
    typeof id !== "string" ||
    !isUuid(id)
  ) {
    return null;
  }
  return { key, id: toSafeId<"caseLawDecision">(id) };
};

type ProvisionListRow = {
  id: SafeId<"caseLawDecision">;
  decisionDate: string | null;
  citationAuthority: number;
};

/** The last link a decision's membership probe examined. */
type ProvisionProbePosition = { anchor: string; spanStart: number };

/**
 * Where a provision list stopped: the position of the last decision it read
 * and, when that decision's link probe stopped before it could decide, the
 * link the probe resumes after.
 */
type ProvisionListCursor<Position> = {
  position: Position;
  probe?: ProvisionProbePosition;
};

/** How one order writes and reads its own position, bound to a request. */
type ProvisionPositionCodec<Position> = {
  encode: (position: Position) => string;
  decode: (cursor: string) => Position | null;
};

/**
 * The tag that opens a cursor resuming a link probe. A position cursor opens
 * with its request digest, a hex string, so the tag alone tells the two apart.
 */
const PROVISION_PROBE_CURSOR_TAG = "provision-probe/1";

/**
 * The one provision list cursor codec, for every order: an order supplies
 * only its position codec. A plain cursor is the position's own; a resumed
 * probe wraps it, so no part of it is read or rebuilt here:
 *
 *     base64url(JSON [PROVISION_PROBE_CURSOR_TAG, positionCursor, { anchor, spanStart }])
 */
export const provisionListCursorCodec = <Position>(
  positions: ProvisionPositionCodec<Position>,
) => ({
  encode: ({ position, probe }: ProvisionListCursor<Position>): string =>
    probe === undefined
      ? positions.encode(position)
      : encodePaginationCursor([
          PROVISION_PROBE_CURSOR_TAG,
          positions.encode(position),
          { anchor: probe.anchor, spanStart: probe.spanStart },
        ]),
  decode: (cursor: string): ProvisionListCursor<Position> | null => {
    const parts = decodePaginationCursor(cursor);
    if (parts?.at(0) !== PROVISION_PROBE_CURSOR_TAG) {
      const position = positions.decode(cursor);
      return position === null ? null : { position };
    }
    if (parts.length !== 3) {
      return null;
    }
    const [, positionCursor, probe] = parts;
    // The probe resumes after a link's `span_start`, an `integer` column: a
    // value it cannot hold is a cursor this list never issued.
    if (
      typeof positionCursor !== "string" ||
      !isRecord(probe) ||
      typeof probe["anchor"] !== "string" ||
      typeof probe["spanStart"] !== "number" ||
      !Number.isSafeInteger(probe["spanStart"]) ||
      probe["spanStart"] < 0 ||
      probe["spanStart"] > POSTGRES_INTEGER_MAX
    ) {
      return null;
    }
    const position = positions.decode(positionCursor);
    return position === null
      ? null
      : {
          position,
          probe: { anchor: probe["anchor"], spanStart: probe["spanStart"] },
        };
  },
});

/**
 * An order as one rank key and the id tiebreak, both read in `direction`.
 * The rank walk re-reads the key from its own ranked rows, so the order its
 * rows leave in is stated in SQL, never left to the plan.
 */
export type ProvisionRank = {
  key: SQLWrapper;
  direction: (value: SQLWrapper) => SQL;
};

const provisionRankOrderBy = (
  { key, direction }: ProvisionRank,
  id: SQLWrapper,
): SQL[] => [direction(key), direction(id)];

/** How a provision list reads its page in one order. */
type ProvisionListOrder = {
  /** Rows after the page the cursor ended; undefined on a first page. */
  after: SQL | undefined;
  rank: ProvisionRank;
  /**
   * The online indexes that keep this order's broad rank walk bounded. Until
   * every one is built, a broad list in this order is refused, not walked.
   */
  walkIndexes: readonly OnlineIndexName[];
  /** The cursor after `row`; with `probe`, one that resumes its link probe. */
  cursorAfter: (
    row: ProvisionListRow,
    probe?: ProvisionProbePosition,
  ) => string;
  /** The decision at the cursor's position whose link probe it resumes. */
  probe?: {
    decisionId: SafeId<"caseLawDecision">;
    after: ProvisionProbePosition;
    /** The cursor past this decision, without its probe. */
    positionCursor: string;
  };
};

type ProvisionOrderOfOptions<Position> = {
  cursor: string | undefined;
  positions: ProvisionPositionCodec<Position>;
  positionOf: (row: ProvisionListRow) => Position;
  /** Rows after `position`, in this order. */
  after: (position: Position) => SQL;
  rank: ProvisionRank;
  walkIndexes: readonly OnlineIndexName[];
};

/** An order with its cursors written and read by the one cursor codec. */
const provisionOrderOf = <Position extends { id: SafeId<"caseLawDecision"> }>({
  cursor,
  positions,
  positionOf,
  after,
  rank,
  walkIndexes,
}: ProvisionOrderOfOptions<Position>): ProvisionListOrder | null => {
  const codec = provisionListCursorCodec(positions);
  const decoded = cursor === undefined ? undefined : codec.decode(cursor);
  if (decoded === null) {
    return null;
  }
  return {
    after: decoded && after(decoded.position),
    rank,
    walkIndexes,
    cursorAfter: (row, probe) =>
      codec.encode({
        position: positionOf(row),
        ...(probe === undefined ? {} : { probe }),
      }),
    ...(decoded?.probe !== undefined
      ? {
          probe: {
            decisionId: decoded.position.id,
            after: decoded.probe,
            positionCursor: codec.encode({ position: decoded.position }),
          },
        }
      : {}),
  };
};

type ProvisionListOrderOptions = {
  sort: SearchSort;
  /**
   * A digest of the provision, the filters and the order: a cursor issued
   * under any other is refused rather than read as a position in this one.
   */
  context: string;
  cursor: string | undefined;
};

/** The order a provision list reads, or null for a cursor it did not issue. */
const provisionListOrder = ({
  sort,
  context,
  cursor,
}: ProvisionListOrderOptions): ProvisionListOrder | null => {
  const id = publishedCaseLawDecisions.id;
  switch (sort) {
    case "relevance": {
      const key = publishedCaseLawDecisions.citationAuthority;
      return provisionOrderOf<ProvisionAuthorityPosition>({
        cursor,
        positions: {
          encode: (position) =>
            encodePaginationCursor([context, position.key, position.id]),
          decode: (positionCursor) =>
            readProvisionAuthorityCursor(positionCursor, context),
        },
        positionOf: (row) => ({ key: row.citationAuthority, id: row.id }),
        after: (position) =>
          sql`(${key}, ${id}) < (${position.key}, ${position.id})`,
        rank: { key, direction: desc },
        walkIndexes: [CASE_LAW_PROVISION_SEARCH_INDEX],
      });
    }
    case "newest": {
      const rank = decisionDateRankSql(
        "newest",
        publishedCaseLawDecisions.decisionDate,
      );
      return provisionOrderOf<DecisionDatePosition>({
        cursor,
        positions: {
          encode: (position) => encodeDecisionDateCursor(context, position),
          decode: (positionCursor) =>
            decodeDecisionDateCursor(positionCursor, context),
        },
        positionOf: decisionDatePositionOf,
        after: (position) =>
          decisionDateRankAfterSql({ order: "newest", position, rank, id }),
        rank: { key: rank, direction: DECISION_DATE_DIRECTIONS.newest },
        // The rank is the key of an index built before this list existed
        // (`case_law_decisions_country_date_published_idx`).
        walkIndexes: [],
      });
    }
    default:
      sort satisfies never;
      return panic(`Unhandled search sort: ${String(sort)}`);
  }
};

type ProvisionDecisionPageQueryOptions = {
  body: SearchDecisionsBody;
  generation: string;
  after: SQL | undefined;
  orderBy: SQL[];
  limit: number;
  /** The complete citing set: the provision's membership, read by id. */
  decisionIds: readonly SafeId<"caseLawDecision">[];
};

/** A page of a small citing set, ranked within the set's own ids. */
const provisionDecisionPageQuery = (
  tx: CaseLawPublicReadTransaction,
  {
    body,
    generation,
    after,
    orderBy,
    limit,
    decisionIds,
  }: ProvisionDecisionPageQueryOptions,
) =>
  tx
    .select({
      id: publishedCaseLawDecisions.id,
      decisionDate: publishedCaseLawDecisions.decisionDate,
      citationAuthority: publishedCaseLawDecisions.citationAuthority,
    })
    .from(publishedCaseLawDecisions)
    .innerJoin(
      caseLawSources,
      eq(caseLawSources.id, publishedCaseLawDecisions.sourceId),
    )
    .where(
      allOf([
        inArray(publishedCaseLawDecisions.id, decisionIds),
        ...caseLawNonProvisionRowFilters(
          withoutProvision(body),
          generation,
          "indexed",
        ),
        after,
      ]),
    )
    .orderBy(() => [...orderBy])
    .limit(limit);

type BroadProvisionBody = SearchDecisionsBody & {
  provision: CaseLawProvisionFilter;
};

/** The row filters a broad walk checks per examined row; the provision is probed. */
const broadCandidateFilters = (body: BroadProvisionBody, generation: string) =>
  caseLawNonProvisionRowFilters(withoutProvision(body), generation, "indexed");

type ProvisionDecisionWalkQueryOptions = {
  body: BroadProvisionBody;
  generation: string;
  after: SQL | undefined;
  rank: ProvisionRank;
  /**
   * Rank-index rows the walk may examine, counted before the request's
   * filters: its hard read bound, however selective those filters are.
   */
  budget: number;
  /** Rows that end the walk: matches and undecided probes. */
  stopAfter: number;
};

/**
 * A bounded rank walk for a broad provision. The walk examines at most
 * `budget` rank-index rows: the country's published decisions in rank order,
 * capped before any other filter is checked, so a selective date, court or
 * language filter cannot stretch the read across the country. Each examined
 * row is then checked against the request's filters and, when it passes,
 * probed for its own citing links. Both happen only when the outer read pulls
 * the row, so the walk stops as soon as `stopAfter` matching or undecided
 * candidates are found.
 *
 * The rows leave in rank order because the outer query says so: it orders by
 * the rank the rows were capped in, re-read from their own columns. That
 * order is the one the ranked rows already stream in, so the plan needs no
 * sort above the probes (a sort would pull every row first), and `ordinal`
 * numbers the same order. The row at `ordinal = budget` is always returned
 * when it is reached, whether the filters admit it or not, so a walk that
 * spent its budget hands out the position it stopped at. Its
 * `provisionOutcome` is null when the filters exclude it.
 */
export const provisionDecisionWalkQuery = (
  tx: CaseLawPublicReadTransaction,
  {
    body,
    generation,
    after,
    rank,
    budget,
    stopAfter,
  }: ProvisionDecisionWalkQueryOptions,
) => {
  const orderBy = provisionRankOrderBy(rank, publishedCaseLawDecisions.id);
  // Only the rank index's own key and predicate, the country and the
  // publication state, bound the rows examined. Every other filter is
  // checked per examined row by the lateral below.
  const ranked = tx
    .select({
      id: publishedCaseLawDecisions.id,
      decisionDate: publishedCaseLawDecisions.decisionDate,
      citationAuthority: publishedCaseLawDecisions.citationAuthority,
      rankKey: sql`${rank.key}`.as("rank_key"),
      ordinal:
        sql<number>`(row_number() OVER (ORDER BY ${sql.join(orderBy, sql`, `)}))::int`.as(
          "ordinal",
        ),
    })
    .from(publishedCaseLawDecisions)
    .where(and(eq(publishedCaseLawDecisions.country, body.country), after))
    .orderBy(() => [...orderBy])
    .limit(budget)
    .as("ranked");
  // One filter check per pulled row, and one link probe per row the filters
  // admit: the select list is evaluated only for a row its WHERE passes. The
  // LIMIT keeps the lateral a subquery of its own, so the outer filter and
  // the result read one evaluation of it.
  const probe = tx
    .select({
      provisionOutcome:
        sql<ProvisionLinkReadOutcome>`${provisionLinkReadOutcomeSql({
          decisionId: sql`${publishedCaseLawDecisions.id}`,
          jurisdiction: body.country,
          provision: body.provision,
        })}`.as("provision_outcome"),
    })
    .from(publishedCaseLawDecisions)
    .innerJoin(
      caseLawSources,
      eq(caseLawSources.id, publishedCaseLawDecisions.sourceId),
    )
    .where(
      allOf([
        sql`${publishedCaseLawDecisions.id} = ${ranked.id}`,
        ...broadCandidateFilters(body, generation),
      ]),
    )
    .limit(1)
    .as("probe");
  return tx
    .select({
      id: ranked.id,
      decisionDate: ranked.decisionDate,
      citationAuthority: ranked.citationAuthority,
      ordinal: ranked.ordinal,
      // Null for an examined row the request's filters exclude.
      provisionOutcome: sql<ProvisionLinkReadOutcome | null>`${probe.provisionOutcome}`,
    })
    .from(ranked)
    .leftJoinLateral(probe, sql`true`)
    .where(
      sql`(${probe.provisionOutcome} ->> 'type' <> 'noMatch' OR ${ranked.ordinal} = ${budget})`,
    )
    .orderBy(() => [
      ...provisionRankOrderBy({ ...rank, key: ranked.rankKey }, ranked.id),
    ])
    .limit(stopAfter);
};

/**
 * The walk's rows, checked to be the rank order it states: ordinals strictly
 * increasing from the first candidate after the cursor, inside the budget,
 * and no more rows than the walk stops after. A walk read in any other order
 * could leave out a match before the position its cursor moves past, so a
 * violation is a defect, never a page.
 */
export const assertProvisionWalkOrder = <Row extends { ordinal: number }>(
  rows: readonly Row[],
  { budget, stopAfter }: { budget: number; stopAfter: number },
): readonly Row[] => {
  if (rows.length > stopAfter) {
    return panic(
      `The provision walk returned ${rows.length} rows past its stop at ${stopAfter}`,
    );
  }
  let previous = 0;
  for (const { ordinal } of rows) {
    if (!Number.isSafeInteger(ordinal) || ordinal <= previous) {
      return panic(
        `The provision walk returned ordinal ${ordinal} after ${previous}`,
      );
    }
    if (ordinal > budget) {
      return panic(
        `The provision walk returned ordinal ${ordinal} past its budget of ${budget}`,
      );
    }
    previous = ordinal;
  }
  return rows;
};

type ProvisionDecisionProbeQueryOptions = {
  body: BroadProvisionBody;
  generation: string;
  decisionId: SafeId<"caseLawDecision">;
  /** The link an earlier probe stopped at; absent probes from the start. */
  after?: ProvisionProbePosition;
};

/** One listed decision's link probe, resumed after the link it stopped at. */
export const provisionDecisionProbeQuery = (
  tx: CaseLawPublicReadTransaction,
  { body, generation, decisionId, after }: ProvisionDecisionProbeQueryOptions,
) =>
  tx
    .select({
      id: publishedCaseLawDecisions.id,
      decisionDate: publishedCaseLawDecisions.decisionDate,
      citationAuthority: publishedCaseLawDecisions.citationAuthority,
      provisionOutcome: provisionLinkReadOutcomeSql({
        decisionId: sql`${publishedCaseLawDecisions.id}`,
        jurisdiction: body.country,
        provision: body.provision,
        ...(after === undefined ? {} : { after }),
      }),
    })
    .from(publishedCaseLawDecisions)
    .innerJoin(
      caseLawSources,
      eq(caseLawSources.id, publishedCaseLawDecisions.sourceId),
    )
    .where(
      allOf([
        ...broadCandidateFilters(body, generation),
        eq(publishedCaseLawDecisions.id, decisionId),
      ]),
    )
    .limit(1);

type ProvisionListPage = {
  rows: ProvisionListRow[];
  nextCursor: string | null;
};

type ProvisionPageOptions = {
  generation: string;
  order: ProvisionListOrder;
  limit: number;
};

/** A page of a citing set small enough to narrow the rank walk by id. */
const readProvisionIdSetPage = async (
  tx: CaseLawPublicReadTransaction,
  {
    body,
    decisionIds,
    generation,
    order,
    limit,
  }: ProvisionPageOptions & {
    body: SearchDecisionsBody;
    decisionIds: readonly SafeId<"caseLawDecision">[];
  },
): Promise<ProvisionListPage> => {
  const ranked = await provisionDecisionPageQuery(tx, {
    body,
    generation,
    after: order.after,
    orderBy: provisionRankOrderBy(order.rank, publishedCaseLawDecisions.id),
    limit: limit + 1,
    decisionIds,
  });
  const last = ranked.at(limit - 1);
  return {
    rows: ranked.slice(0, limit),
    nextCursor:
      ranked.length > limit && last !== undefined
        ? order.cursorAfter(last)
        : null,
  };
};

/**
 * A page of a broad provision: rank-index rows in rank order, at most
 * `candidateBudget` per request whatever the filters admit, each admitted row
 * probed for its own citing links. A page may hold fewer than `limit` hits,
 * none at all, and still continue: the cursor then names the last row the
 * budget examined, or the decision whose probe could not decide, which the
 * next request resumes first.
 */
const readBroadProvisionPage = async (
  tx: CaseLawPublicReadTransaction,
  {
    body,
    candidateBudget,
    generation,
    order,
    limit,
  }: ProvisionPageOptions & {
    body: BroadProvisionBody;
    candidateBudget: number;
  },
): Promise<ProvisionListPage> => {
  const hits: ProvisionListRow[] = [];
  let walkBudget = candidateBudget;
  if (order.probe !== undefined) {
    const [resumed] = await provisionDecisionProbeQuery(tx, {
      body,
      generation,
      decisionId: order.probe.decisionId,
      after: order.probe.after,
    });
    walkBudget -= 1;
    // A decision that left the list since the cursor was issued (redacted,
    // unpublished, out of the serving generation) is passed over: the walk
    // continues from the cursor's position.
    if (resumed !== undefined) {
      const outcome = resumed.provisionOutcome;
      switch (outcome.type) {
        case "incomplete":
          return {
            rows: [],
            nextCursor: order.cursorAfter(resumed, outcome.after),
          };
        case "match":
          hits.push(resumed);
          break;
        case "noMatch":
          break;
        default:
          outcome satisfies never;
          return panic("Unhandled provision-link read outcome");
      }
    }
    if (walkBudget <= 0) {
      return { rows: hits, nextCursor: order.probe.positionCursor };
    }
  }
  const walk = {
    budget: walkBudget,
    stopAfter: limit + 1 - hits.length,
  };
  const walked = assertProvisionWalkOrder(
    await provisionDecisionWalkQuery(tx, {
      body,
      generation,
      after: order.after,
      rank: order.rank,
      ...walk,
    }),
    walk,
  );
  for (const row of walked) {
    const outcome = row.provisionOutcome;
    // Only the boundary row is returned when the filters exclude it: it
    // carries the position the walk stopped at, never a hit.
    if (outcome === null) {
      continue;
    }
    switch (outcome.type) {
      case "match":
        hits.push(row);
        break;
      case "noMatch":
        break;
      case "incomplete":
        // The walk returns at most `limit + 1` stopping rows, so the hits
        // before an undecided probe still fit the page.
        return {
          rows: hits,
          nextCursor: order.cursorAfter(row, outcome.after),
        };
      default:
        outcome satisfies never;
        return panic("Unhandled provision-link read outcome");
    }
  }
  const last = hits.at(limit - 1);
  if (hits.length > limit && last !== undefined) {
    return { rows: hits.slice(0, limit), nextCursor: order.cursorAfter(last) };
  }
  const boundary = walked.find(({ ordinal }) => ordinal === walkBudget);
  return {
    rows: hits,
    nextCursor: boundary === undefined ? null : order.cursorAfter(boundary),
  };
};

/**
 * Decisions citing a provision, read in authority or date order with keyset
 * pagination. Small citing sets narrow the rank walk by id; broad ones use
 * one indexed citation probe per candidate. Totals are deliberately not
 * counted: counting a popular provision defeats the page's read bound.
 */
export const listCaseLawProvisionDecisions = async ({
  body,
  caseLawDb,
  dependencies = {},
}: ListCaseLawProvisionDecisionsOptions) => {
  const limit = normalizeTenantPageLimit(
    body.limit ?? LIMITS.caseLawSearchPageSizeDefault,
  );
  const docketRefusal = docketFilterRefusal(body);
  if (docketRefusal !== null) {
    return status(400, { message: docketRefusal });
  }
  const sort = body.sort ?? DEFAULT_SEARCH_SORT;
  const scope = { jurisdiction: body.country, provision: body.provision };
  // Total over the row filters the page applies, so a filter added there
  // cannot be left out of what a cursor is bound to.
  const filtersBound = {
    country: body.country,
    court: body.court ?? null,
    courts: body.courts ?? null,
    category: body.category ?? null,
    hasLegalSentence: body.hasLegalSentence ?? null,
    docketRegisters: body.docketRegisters ?? null,
    senate: body.senate ?? null,
    provision: body.provision,
    dateFrom: body.dateFrom ?? null,
    dateTo: body.dateTo ?? null,
    decisionType: body.decisionType ?? null,
    sourceId: body.sourceId ?? null,
    language: body.language ?? null,
  } satisfies Record<keyof CaseLawSearchRowFilterBody, unknown>;
  const order = provisionListOrder({
    sort,
    context: sha256Hex(JSON.stringify([filtersBound, sort])),
    cursor: body.cursor,
  });
  if (order === null) {
    return status(400, { message: "Invalid cursor" });
  }
  // Every page is re-checked against the serving generation's projection,
  // which only the corpus-index provider keeps, as the category and
  // legal-sentence filters are.
  if (
    (dependencies.provider ?? envBase.LEGAL_SEARCH_PROVIDER) !== "corpus-index"
  ) {
    return status(400, {
      message:
        "A provision-only list requires corpus-index search. Pass queries with the provision, or use a corpus-index deployment.",
    });
  }
  let generation = dependencies.servingGeneration;
  if (generation === undefined) {
    const target = await caseLawDb(
      async (tx) =>
        await readServingCorpusIndexTargetTx(tx, {
          family: "case_law",
          jurisdiction: body.country,
        }),
    );
    if (Result.isError(target)) {
      return servingTargetRefusal(target.error);
    }
    generation = target.value.serving.generation;
  }
  const candidateBudget =
    dependencies.candidateBudget ?? LIMITS.caseLawProvisionCandidateBudget;
  // Read outside the page's snapshot: it only chooses the path, and the page
  // keeps only rows that still cite the provision in that snapshot.
  const provisionScope = await readCaseLawProvisionScopeWithinBudget(
    caseLawDb,
    {
      ...scope,
      ...(dependencies.provisionIdSetMax === undefined
        ? {}
        : { idSetMax: dependencies.provisionIdSetMax }),
    },
  );
  // The page, citing sentences and hydrated rows share one snapshot.
  const read = await caseLawDb(async (tx) => {
    // Without its index the walk sorts the whole country per request, the
    // unbounded read it replaces; it waits for the online build instead.
    if (
      provisionScope.type !== "decisions" &&
      order.walkIndexes.length > 0 &&
      !(await readOnlineIndexesReady(tx, order.walkIndexes))
    ) {
      return { type: "walkIndexNotReady" } as const;
    }
    const page =
      provisionScope.type === "decisions"
        ? await readProvisionIdSetPage(tx, {
            body,
            decisionIds: provisionScope.decisionIds,
            generation,
            order,
            limit,
          })
        : await readBroadProvisionPage(tx, {
            body,
            candidateBudget,
            generation,
            order,
            limit,
          });
    const sentences = await readProvisionCitingSentences(
      tx,
      scope,
      page.rows.map(({ id }) => id),
    );
    // The scope predates this snapshot: a decision whose citation has gone
    // since has no citing link here, so it is not a match. The cursor still
    // moves past it, and a short page with a cursor is an ordinary page.
    const emitted = page.rows.filter(({ id }) => sentences.has(String(id)));
    const pageIds = emitted.map(({ id }) => id);
    const hydrated = await pageDecisionRowsQuery(tx, {
      admission: "indexed",
      body,
      generation,
      ids: pageIds,
      provisionProofs: new Map(
        pageIds.map((id) => [String(id), { type: "match" } as const]),
      ),
    });
    return {
      type: "page",
      emitted,
      nextCursor: page.nextCursor,
      sentences,
      byId: new Map(hydrated.rows.map((row) => [String(row.id), row])),
    } as const;
  });
  if (read.type === "walkIndexNotReady") {
    return searchIndexUnavailableResponse(
      new ProvisionWalkIndexNotReadyError({
        message: `The ${sort} provision list waits for ${order.walkIndexes.map(({ name }) => name).join(", ")}`,
        sort,
      }),
    );
  }
  const { emitted, nextCursor, sentences, byId } = read;
  const pageRanked: RankedHit[] = emitted.map((row) => ({
    id: String(row.id),
    score: row.citationAuthority,
    lexicalScore: 0,
    citationAuthority: row.citationAuthority,
  }));
  const alternates = await readPublicDecisionLanguageAlternatesByGroup({
    caseLawDb,
    languageGroupKeys: languageGroupKeysOf(pageRanked, byId),
  });
  const courtWeights = await (
    dependencies.loadCourtWeights ?? loadPublicCourtWeights
  )();
  const page = decisionHitsPage({
    alternatesByGroupKey: alternates,
    anchorIdById: new Map(),
    byId,
    courtWeights,
    facets: null,
    nextCursor,
    pageRanked,
    passageCountById: new Map(),
    // A headline is rendered as markup; a citing sentence is stored text,
    // so it is escaped like any snippet (it carries no highlights).
    snippetById: new Map(
      [...sentences].map(([id, sentence]) => [id, escapeSearchHtml(sentence)]),
    ),
    // The sentences and the rows share one snapshot, so each excerpt belongs
    // to the revision its row was read at.
    // A row with no applied revision pairs with no excerpt revision, so its
    // sentence is not shown, as on the search page.
    snippetRevisionById: new Map(
      [...byId.values()].flatMap((row) =>
        row.appliedRevision === null
          ? []
          : [[String(row.id), row.appliedRevision] as const],
      ),
    ),
    headnotePresentation: body.headnotePresentation,
    total: SEARCH_TOTAL_NOT_COUNTED,
    match: "all_terms",
    termsOf: () => NO_HIT_TERMS,
  });
  return projectCaseLawSearchResponse(
    {
      ...page,
      phases: LOOKUP_PHASES,
      pageReach: SEARCH_PAGE_REACH.REACHED,
      hitOrder: "all_words_first",
      queryUsed: "",
      relaxedHitCount: 0,
      termDecisionCounts: null,
      warnings: [],
    },
    decisionHeadnoteMaxChars(body.headnotePresentation),
  );
};
