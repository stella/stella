import { panic, Result } from "better-result";

import {
  SEARCH_PAGE_REACH,
  SEARCH_PAGINATION_COMPLETE,
  SEARCH_PAGINATION_TRUNCATED_EXCLUSION_BUDGET,
  SEARCH_PAGINATION_TRUNCATED_SCAN_BUDGET,
  searchPageOutcome,
  type SearchPageReach,
  type SearchPaginationOutcome,
  type SearchScanTruncation,
} from "@stll/api-contract/search";
import type { RegistryRequestObservation } from "@stll/business-registries/shared/request-observer";
import { mapWithConcurrency } from "@stll/concurrency";
import { DAY_IN_MS, Temporal } from "@stll/time";

import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { CORPUS_ENGINE_REQUEST_KIND } from "@/api/lib/legal-search/corpus-engine-answer";
import { corpusEngineReads } from "@/api/lib/legal-search/corpus-engine-reads";
import type { QuickwitCluster } from "@/api/lib/legal-search/corpus-generation-contract";
import { classifyCorpusHit } from "@/api/lib/legal-search/corpus-hit-disposition";
import {
  type CorpusHitDispositionCounter,
  createCorpusHitDispositionCounter,
  reportCorpusHitDispositions,
} from "@/api/lib/legal-search/corpus-hit-telemetry";
import type {
  CorpusIndexHit,
  CorpusIndexQueryDsl,
  CorpusIndexScoredSearchResponse,
  CorpusIndexTimeRange,
} from "@/api/lib/legal-search/corpus-index-client";
import {
  CORPUS_INDEX_SEARCH_TIMEOUT_MS,
  corpusIndexBudgetExpiry,
  CorpusIndexError,
} from "@/api/lib/legal-search/corpus-index-client";
import type { CorpusIndexHitSplitFields } from "@/api/lib/legal-search/corpus-index-manifest";
import {
  type CorpusAppliedProjection,
  type CorpusProjectionRevision,
  type CorpusProjectionRevisionField,
  corpusRevisionClause,
} from "@/api/lib/legal-search/corpus-index-revision-clause";
import type { CorpusRankingDemand } from "@/api/lib/legal-search/corpus-lazy-admission";
import { quoteCorpusValue } from "@/api/lib/legal-search/corpus-query";
import {
  CORPUS_BM25_PASSAGE_LIMIT,
  CORPUS_BM25_RATIO_POWER,
  type CorpusIndexRankingMode,
} from "@/api/lib/legal-search/corpus-ranking-policy";
import {
  corpusEngineSortBy,
  type CorpusSearchOrder,
  type SearchSort,
} from "@/api/lib/legal-search/corpus-search-order";
import { publicReadTimeoutError } from "@/api/lib/legal-search/public-read-timeout";
import type { RankedHit, ScoredCandidate } from "@/api/lib/legal-search/rerank";
import {
  corpusIndexReadRefusal,
  isSearchIndexUnavailable,
} from "@/api/lib/legal-search/search-index-unavailable";
import { LIMITS } from "@/api/lib/limits";
import {
  remainingAnswerTimeMs,
  requestBoundedTimeout,
  runBeforeAnswerDeadline,
} from "@/api/lib/load/request-latency-budget";
import { failureSink } from "@/api/lib/observability/failure";
import { logger } from "@/api/lib/observability/logger";
import { observeFailure } from "@/api/lib/observability/observe-failure";

/**
 * The client answers a failed search with a typed `CorpusIndexError` so its
 * caller can say what the failure was. Re-throwing that value raw spends the
 * classification: no search handler catches `CorpusIndexError`, so the handler
 * boundary grades it `UnhandledException` and answers 500, telling a reader
 * the API broke when the engine is the thing that could not answer.
 *
 * The engine reports its own overload as a 5xx rather than a 429, so status
 * alone cannot separate "busy" from "broken". Both are the caller's cue to
 * retry, which is what 503 says; a 4xx means this module built a request the
 * engine refused, which no retry fixes and 502 reports. Mapping matches
 * `catalogueUpstreamStatus`, the same translation for the skill catalogue.
 * An engine that could not be reached at all, or that does not hold the
 * index, answers with the typed `search_index_unavailable` refusal, and a
 * request whose latency budget ran out with the public read timeout
 * (`corpusIndexReadRefusal`), which every search route and tool maps to the
 * same actionable answer.
 */
const corpusIndexSearchFailure = (error: CorpusIndexError): HandlerError =>
  corpusIndexReadRefusal(
    error,
    (answered) =>
      new HandlerError({
        code: "internal_error",
        status:
          answered.status === undefined ||
          answered.status === 429 ||
          answered.status >= 500
            ? 503
            : 502,
        message: "Search is temporarily unavailable",
        cause: answered,
      }),
  );

/**
 * Highlighting ran out of the window its searches share: the request's latency
 * budget when that window ends with the request, else its own.
 */
const highlightWindowSpent = (
  endsAtRequestDeadline: boolean,
): CorpusIndexError => {
  const spent = new CorpusIndexError({
    message: "Corpus page highlighting exhausted its shared search budget.",
    reach: "unreachable",
  });
  return (
    (endsAtRequestDeadline
      ? corpusIndexBudgetExpiry({ label: "page highlighting", cause: spent })
      : undefined) ?? spent
  );
};

/**
 * A page boundary as the scan means it. `corpus-search-cursor` owns how it
 * reaches a client and back, together with the dictionary the ranked query was
 * built against: what the scan needs and what expansion needs are one string
 * on the wire, and one codec answers for it.
 */
export type SearchCursor = {
  score: number;
  id: string;
  /** Effective experiment mode; absent on existing position cursors. */
  rankingMode?: CorpusIndexRankingMode;
  /**
   * Order the scan behind this cursor ran in. The boundary below is a
   * position in that order and means nothing in another one, so a
   * continuation that changed the order is refused rather than resumed.
   */
  sort: SearchSort;
  /**
   * Rank the scan behind this cursor began at. A scan that proved its own
   * stop bound leaves the window where it is, and the continuation replays it
   * from the same rank: replaying is what keeps a document ranked by its best
   * passage, because every passage of it is scanned again. A scan stopped by
   * the round cap proved nothing, so it hands the next request the rank it
   * reached and the window moves on.
   */
  windowStart: number;
  /**
   * Groups a ranker folds its hits into (`CorpusIndexRanking.groups`) that
   * earlier windows already showed. A window move hands them on, because a
   * group's deeper member in the next window would otherwise show it again;
   * the ranker leaves them out. Proven singletons need no token.
   * Absent before any window has moved.
   */
  excludedGroups?: readonly string[] | undefined;
};

type CorpusIndexRanking<TContext> = {
  ranked: readonly RankedHit[];
  context: TContext;
  /**
   * Tokens of emitted units that may recur beyond this window, including any
   * cursor group the ranker omits, for a continuation into the next window.
   * Rankers must exclude tokens carried in `SearchCursor.excludedGroups`.
   */
  groups: readonly string[];
  /**
   * The revision Postgres records as applied for each ranked id the ranker
   * read as current. The page's snippets and anchors are read from that
   * revision's copy only; a ranked id without one gets neither.
   */
  revisionById: ReadonlyMap<string, CorpusProjectionRevision>;
  /**
   * Ids the ranker places without a scanned applied copy, never from an engine
   * hit: a work an entry names outright, or the version a work is shown as.
   * They show no excerpt. Every other ranked id must be one
   * `selectAppliedCandidates` returned, under the revision it was selected
   * by; the scan refuses a ranking that emits anything else.
   */
  placedWithoutCopy?: ReadonlySet<string> | undefined;
  /**
   * Present on a ranking a demand let the ranker stop short of: `ranked` is
   * then the determined prefix of the whole ranking, and `units` bounds how
   * many entries the whole one holds. Absent: `ranked` is the whole ranking.
   */
  partial?: { units: { min: number; max: number } } | undefined;
};

const appliedCandidateBrand: unique symbol = Symbol("appliedCandidate");

/**
 * A candidate the servable check selected: ranked by its best passage of the
 * copy Postgres records as applied. Only `selectAppliedCandidates` makes one.
 */
type AppliedCandidate = ScoredCandidate & {
  readonly [appliedCandidateBrand]: CorpusProjectionRevision;
};

type SelectAppliedCorpusCandidates = (
  appliedById: ReadonlyMap<string, CorpusAppliedProjection>,
) => readonly AppliedCandidate[];

/** Scan identities require a revision selector; already-scored callers do not. */
export type CorpusCandidateRankingInput =
  | {
      candidates: readonly ScoredCandidate[];
      selectAppliedCandidates?: undefined;
    }
  | {
      candidates: readonly { id: string }[];
      selectAppliedCandidates: SelectAppliedCorpusCandidates;
    };

/**
 * What the ranker must leave out of a ranking: the groups earlier windows of
 * the chain already showed (`SearchCursor.excludedGroups`). Handed to the
 * ranker with every call rather than closed over from the request, because a
 * page may walk windows the request's own cursor never named: one addressed
 * by offset, or one that read past windows holding nothing to show.
 */
type CorpusIndexRankingScope = {
  excludedGroups: ReadonlySet<string>;
  /**
   * The hit the page before this one ended on, for a ranker that folds hits
   * and must not show its group again. Undefined where the cursor names a
   * window's edge: that id is the last passage scanned, not a hit shown.
   */
  shownHitId: string | undefined;
  /**
   * The one place an engine hit becomes servable: given the revision
   * Postgres records as applied for each candidate, the candidates ranked by
   * the best passage of that copy. A candidate Postgres records no applied
   * copy for, or whose applied copy the scan has not reached, is not
   * returned, so a stale, withdrawn or never-applied copy the index still
   * holds can neither rank a decision nor surface it.
   */
  selectAppliedCandidates: SelectAppliedCorpusCandidates;
  /**
   * The stored fields of each candidate's best passage of the copy Postgres
   * records as applied, for a ranker that reads its signals off the hits
   * instead of the database. Keyed by the same applied revisions as
   * `selectAppliedCandidates`, and nothing else: no hit of another copy is
   * reachable from the scope, so signals can only be read off the copy the
   * reader is served.
   */
  appliedProjections: (
    appliedById: ReadonlyMap<string, CorpusAppliedProjection>,
  ) => ReadonlyMap<string, CorpusIndexHit>;
  /**
   * The highest score each candidate could rank at, whichever of its scanned
   * copies turns out to be the applied one: `scoreOf` applied to the best
   * passage of every scanned copy, and the maximum kept. Only numbers leave
   * the scan, so no hit of a copy Postgres does not serve reaches a ranker.
   * A candidate none of whose copies scores (null) is absent.
   */
  scannedUpperScores: (
    scoreOf: (fields: CorpusIndexHit, lexicalScore: number) => number | null,
  ) => ReadonlyMap<string, number>;
  /**
   * Present when the scan reads only a prefix of the ranking: a ranker may
   * then return a determined prefix that settles it (`partial`) instead of
   * the whole ranking. Absent: the whole ranking.
   */
  demand?: CorpusRankingDemand | undefined;
};

/**
 * The score a cursor carries at the edge of the window starting at
 * `windowStart`: above every blended score that window can hold, by the
 * bound's own contract. Strictly above: equality would subject the first
 * unread hit to the cursor's id tie-break and could discard it.
 */
const windowEdgeScore = (
  windowStart: number,
  unseenScoreUpperBound: (nextLexicalScore: number) => number,
): number => {
  const bound = unseenScoreUpperBound(corpusIndexLexicalScore(windowStart));
  return bound + Math.max(1, Math.abs(bound)) * Number.EPSILON;
};

type RankingScopeOptions = {
  cursor: SearchCursor | null;
  carriedGroups: ReadonlySet<string>;
  passages: Pick<
    ReturnType<typeof appliedPassages>,
    "selectCandidates" | "appliedProjections" | "upperScores"
  >;
  unseenScoreUpperBound: (nextLexicalScore: number) => number;
};

/** What a ranker reads a candidate's upper score off (`scannedUpperScores`). */
export type CorpusScannedUpperScores =
  CorpusIndexRankingScope["scannedUpperScores"];

/** The scope of a whole ranking; a lazy one adds its `demand`. */
const rankingScopeOf = ({
  cursor,
  carriedGroups,
  passages,
  unseenScoreUpperBound,
}: RankingScopeOptions): CorpusIndexRankingScope => ({
  excludedGroups: carriedGroups,
  // No hit of a later window scores as high as its edge, so a cursor there
  // with that score was cut at the edge.
  shownHitId:
    cursor === null ||
    (cursor.windowStart > 0 &&
      cursor.score ===
        windowEdgeScore(cursor.windowStart, unseenScoreUpperBound))
      ? undefined
      : cursor.id,
  selectAppliedCandidates: passages.selectCandidates,
  appliedProjections: passages.appliedProjections,
  scannedUpperScores: passages.upperScores,
});

/**
 * Where the scan reads its rounds from. Both return the engine's `_score`
 * order for the same query string. Position ranking reads the rank; the
 * experimental BM25 ranking requires the scored transport.
 *
 * - `native`: the engine's own search endpoint. A hit is the whole stored
 *   document, passage text included.
 * - `scored`: the ES-compatible endpoint, projected to the fields the scan
 *   reads (document identity and optional passage metadata), with each hit's BM25
 *   beside it. Relevance order only: a score says nothing about a date order.
 */
export type CorpusIndexScanTransport = { type: "native" } | { type: "scored" };

export const NATIVE_SCAN_TRANSPORT = {
  type: "native",
} as const satisfies CorpusIndexScanTransport;

export const SCORED_SCAN_TRANSPORT = {
  type: "scored",
} as const satisfies CorpusIndexScanTransport;

/** Document identity and optional passage metadata, owned by the scan. */
const CORPUS_INDEX_SCAN_PASSAGE_FIELDS = [
  "document_id",
  "chunk_id",
  "anchor_id",
  "projection_revision",
] as const;

type CorpusIndexSearchPageInput<TContext> = {
  /** Caller-owned counters join this page's counts to the request's existing observation. */
  hitDispositions?: CorpusHitDispositionCounter | undefined;
  observer: RegistryRequestObservation;
  signal?: AbortSignal | undefined;
  cluster: QuickwitCluster;
  indexId: string;
  query: string;
  limit: number;
  parsedCursor: SearchCursor | null;
  /**
   * Groups a read before this one showed, for a read that starts with no
   * cursor (the second phase of a phased search). The ranking leaves them out
   * and the read's cursors carry them on, as a cursor's own `excludedGroups`.
   */
  excludedGroups?: readonly string[] | undefined;
  /**
   * Results of the cursor chain a page addressed by number passes over before
   * its first row. Only a page without a cursor has one: a cursor already
   * says where the page begins. Absent for every other page.
   */
  skip?: number | undefined;
  /**
   * Required: on a document-layout index a native round carries every hit's
   * whole stored text, so the caller decides what each round costs.
   */
  scanTransport: CorpusIndexScanTransport;
  /** A coverage fallback spends one scan round; only emitted hits are highlighted. */
  maxRounds?: number | undefined;
  /**
   * Order the engine returns candidates in, and with it the meaning of the
   * position score below. Required rather than defaulted: the cursor carries
   * the order, so a caller that did not choose one cannot page correctly.
   */
  order: CorpusSearchOrder;
  /** Fixed-window BM25 experiment; the default preserves the position scan. */
  rankingMode?: CorpusIndexRankingMode;
  /**
   * A ranking over whole decisions: the scored scan sends this DSL query in
   * place of `query`, which then serves the excerpt read alone. The scan's
   * hits are the decisions' opening passages, which need not hold any of the
   * words, so each emitted decision's excerpt is cut from its best-matching
   * passage within its applied copy rather than from the scanned one.
   */
  rankedScan?: { query: CorpusIndexQueryDsl } | undefined;
  /** Main transport to restore when the experiment falls back. */
  fallbackScanTransport?: CorpusIndexScanTransport;
  /**
   * Fields the engine highlights. Requested for the passages the page emits
   * and never for the scan: highlighting is per-hit work, and a scan reaches
   * a couple of hundred passages to answer with ten.
   */
  snippetFields: string[];
  /** The manifest's indexed revision field, including on legacy mappings. */
  projectionRevisionField: CorpusProjectionRevisionField;
  /**
   * The stored fields by which a hit names its splits. Each excerpt is then
   * read within its own copy's day, and one of a scanned passage within its
   * kind too, so the engine opens the splits that can hold it and not every
   * one the index has. Null where the generation does not store them.
   */
  hitSplitFields: CorpusIndexHitSplitFields | null;
  extractId: (hit: CorpusIndexHit) => string | null;
  /**
   * Stored fields the scored transport reads beside the scan's own, for a
   * ranker that reads them off `appliedProjections`. The native transport
   * returns whole stored documents and needs none.
   */
  scanFields?: readonly string[] | undefined;
  /**
   * The excerpt one hit shows. Handed the hit beside its snippet because the
   * engine's snippet is a fixed width with no size on the wire: a caller that
   * wants a wider one cuts it from the hit's own stored passage, which costs
   * no further read.
   */
  extractSnippet: (
    snippet: Record<string, unknown> | undefined,
    hit: CorpusIndexHit,
  ) => string | null;
  /**
   * Highest blended score any unseen candidate could still reach, given
   * the next rank's lexical score. The scan continues past a full page
   * until this drops below the would-be cursor, so reranking cannot
   * promote an unseen candidate past an emitted page.
   */
  unseenScoreUpperBound: (nextLexicalScore: number) => number;
  rankCandidates: (
    candidates: readonly { id: string }[],
    scope: CorpusIndexRankingScope,
  ) => Promise<CorpusIndexRanking<TContext>>;
};

type ObservedCorpusIndexSearchPageInput<TContext> =
  CorpusIndexSearchPageInput<TContext> & {
    hitDispositions: CorpusHitDispositionCounter;
  };

/**
 * A budget that ended a scan with results possibly left after it. No cursor
 * can reach them, and the page's emptiness or shortness says nothing about
 * where the results end.
 */
export const CORPUS_INDEX_SCAN_BUDGETS = [
  /** The continuation would carry more groups than a cursor may hold. */
  "exclusion",
  /** The request's passage budget was spent with hits left to read. */
  "passage",
  /** The round cap ended a window that held no readable boundary to move past. */
  "round",
  /** A page addressed by offset ran out of windows before the chain reached it. */
  "window",
  /** The fixed BM25 universe ended with hits left beyond it. */
  "universe",
] as const;

type CorpusIndexScanBudget = (typeof CORPUS_INDEX_SCAN_BUDGETS)[number];

/**
 * Why a scan page ended, and so what follows it. Every exit of the scan and
 * of the offset replay is one of these, and everything a caller reads about
 * the end (the cursor, the pagination outcome, whether the page was reached)
 * is derived from it in one place (`settleScanPage`), so a budget stop cannot
 * read as the end of the results.
 */
export type CorpusIndexScanStop =
  /** Results follow the page; the cursor continues the chain. */
  | { type: "continues"; cursor: SearchCursor }
  /**
   * The engine's hit list ended: nothing follows the page. `groups` are the
   * groups the read showed from its start, the carried ones included, for a
   * read that follows these results (`excludedGroups`); null when they
   * outgrow what a cursor carries.
   */
  | { type: "exhausted"; groups: readonly string[] | null }
  /** A budget ended the scan; results may follow that no cursor can reach. */
  | { type: "budget"; budget: CorpusIndexScanBudget };

type CorpusIndexScanPageEnd = {
  /** Where the next page resumes; null on exhaustion or a budget stop. */
  nextCursor: SearchCursor | null;
  paginationOutcome: SearchPaginationOutcome;
  /**
   * `scan_budget` when a budget ended the scan: the page holds what the scan
   * reached and no cursor follows, which does not mean the results ended.
   */
  reach: SearchPageReach;
};

type CorpusIndexSearchPageResult<TContext> = ScanPage<TContext> &
  CorpusIndexScanPageEnd;

/** What one reader's scan produced, before the page's reach is judged. */
type ScanPage<TContext> = {
  pageRanked: RankedHit[];
  /**
   * Results the ranking placed ahead of the page: the offset, or fewer when
   * the results ended before it. Zero for a page placed by cursor.
   */
  passed: number;
  context: TContext;
  snippetById: Map<string, string>;
  /**
   * Deep-link anchor of the best-scoring passage per emitted document, read
   * with its snippet from the applied revision's copy. Absent for documents
   * indexed whole, for passages the fallback chunker produced from
   * unstructured text (there is no block to anchor to), and when the page
   * asks for no snippet fields.
   */
  anchorIdById: Map<string, string>;
  /**
   * How many passages of a document matched, within the scanned window. A
   * breadth signal — one paragraph on point versus a document that discusses
   * the topic throughout. Reported, not folded into `score`: the count grows
   * as the scan widens, and a score that changes between windows would break
   * the keyset cursor, which assumes an already-emitted hit keeps the score it
   * was emitted with.
   */
  passageCountById: Map<string, number>;
  /** The ranker's applied revision per id; the page's passages were read from these. */
  revisionById: ReadonlyMap<string, CorpusProjectionRevision>;
  /**
   * Clause addressing each document's best passage (see `passageClause`).
   * Like the passage counts and revisions, it covers the page's ids; under a
   * partial ranking it holds only the candidates the ranker probed.
   */
  passageClauseById: Map<string, string>;
  /** The day of each document's applied copy, where the generation stores it. */
  copyDayById: ReadonlyMap<string, CorpusIndexTimeRange>;
  /** Why the scan ended, and so what follows the page. */
  stop: CorpusIndexScanStop;
  /** What the scan spent reaching this page, and why it stopped. */
  scan: CorpusIndexScanReport;
  /** The scores the scan read, under the `scored` transport; null otherwise. */
  lexicalScores: CorpusIndexScanScores | null;
};

/**
 * BM25 as the engine reported it for what one scan read. Position ranking
 * keeps this as diagnostic evidence; the experimental ranking uses these
 * scores directly, normalized against the first passage.
 */
type CorpusIndexScanScores = {
  /**
   * BM25 of the query's first hit. Null when the window began past it (a
   * continuation) or nothing matched.
   */
  topScore: number | null;
  /** Best passage's BM25 per document, in the order the scan reached them. */
  bestScoreById: ReadonlyMap<string, number>;
  /** Clause addressing each document's best passage (see `passageClause`). */
  passageClauseById: ReadonlyMap<string, string>;
  /** Rank of the first hit the scan did not read. */
  nextOffset: number;
  /** The query's hit count as the engine last reported it. */
  totalHits: number;
  /** BM25 of the last hit read; no unread hit scores above it. */
  lastScore: number | null;
};

/**
 * The cost of one scan. A response looks the same whether it took one engine
 * round trip or the cap's worth, so the count is only observable if the scan
 * reports it.
 */
export type CorpusIndexScanReport = {
  /** Engine round trips spent accumulating candidates. */
  rounds: number;
  /** Hits the engine returned across those rounds. */
  passagesScanned: number;
  /** Scan call durations plus wall time of the concurrent highlight phase. */
  indexMs: number;
  /** Stopped because no unseen candidate could out-blend the page. */
  earlyStopped: boolean;
  /** Stopped at `LIMITS.corpusIndexSearchMaxRounds` instead. */
  roundCapHit: boolean;
  /**
   * One passage batch plus bounded per-document requests for missing matches.
   * Separate from sequential scan `rounds`; an empty page makes no requests.
   */
  highlightRounds: number;
};

/** What a request that never reached the index spent on it. */
export const emptyCorpusIndexScan = (): CorpusIndexScanReport => ({
  rounds: 0,
  passagesScanned: 0,
  indexMs: 0,
  earlyStopped: false,
  roundCapHit: false,
  highlightRounds: 0,
});

/**
 * Two scans one request ran in sequence, reported as one: the counts and
 * index time add up, and either scan stopping early or at the round cap is
 * reported, so a request that scanned twice is never reported as one scan.
 */
export const sumCorpusIndexScans = (
  first: CorpusIndexScanReport,
  second: CorpusIndexScanReport,
): CorpusIndexScanReport => ({
  rounds: first.rounds + second.rounds,
  passagesScanned: first.passagesScanned + second.passagesScanned,
  indexMs: first.indexMs + second.indexMs,
  earlyStopped: first.earlyStopped || second.earlyStopped,
  roundCapHit: first.roundCapHit || second.roundCapHit,
  highlightRounds: first.highlightRounds + second.highlightRounds,
});

/**
 * Passage-layout indexes return several hits per document, so a fixed
 * chunk-space scan budget would reach proportionally fewer documents than the
 * same budget did when one document was one hit — and a cursor can only point
 * at a document the scan can reach again. The budget is therefore scaled by
 * the passages-per-document ratio the scan actually observes: 1.0 on a
 * document-layout index (unchanged behavior, no extra requests), rising to at
 * most this factor on a passage-layout one. The cap is what bounds the extra
 * engine work; a document whose matching passages exceed it simply consumes
 * more of the budget than its share.
 *
 * It bounds candidates, not requests: what the reader waits through is the
 * number of sequential engine round trips, which
 * `LIMITS.corpusIndexSearchMaxRounds` bounds independently of how wide this
 * factor lets the budget grow.
 */
const PASSAGE_OVER_FETCH = 4;

const readAnchorId = (hit: CorpusIndexHit): string | null => {
  const anchorId = hit["anchor_id"];
  return typeof anchorId === "string" && anchorId.length > 0 ? anchorId : null;
};

/**
 * The clause that addresses exactly this hit again. `chunk_id` on a
 * passage-granular generation, `document_id` where the document is the
 * indexed unit; both are raw-tokenised, so a quoted value is an exact term
 * lookup rather than a text match. Read from the hit rather than from the
 * generation's configuration, so a layout the index actually serves decides
 * it. The passage's kind narrows the splits asked, where the generation read
 * tags them by it; a read spanning generations never names the field, which
 * the others do not map.
 */
const passageClause = (
  hit: CorpusIndexHit,
  hitSplitFields: CorpusIndexHitSplitFields | null,
): string | null => {
  const chunkId = hit["chunk_id"];
  if (typeof chunkId === "string" && chunkId.length > 0) {
    const passage = `chunk_id:${quoteCorpusValue(chunkId)}`;
    const kind =
      hitSplitFields === null ? undefined : hit[hitSplitFields.passageKind];
    return hitSplitFields !== null && typeof kind === "string"
      ? `(${passage} AND ${hitSplitFields.passageKind}:${quoteCorpusValue(kind)})`
      : passage;
  }
  const documentId = hit["document_id"];
  return typeof documentId === "string" && documentId.length > 0
    ? `document_id:${quoteCorpusValue(documentId)}`
    : null;
};

const DAY_SECONDS = DAY_IN_MS / 1000;

/** A copy's UTC day, as the engine's half-open time range. */
const copyDayOf = (value: unknown): CorpusIndexTimeRange | null => {
  if (typeof value !== "string") {
    return null;
  }
  const instant = Result.try(() => Temporal.Instant.from(value));
  if (instant.isErr()) {
    return null;
  }
  const start =
    Math.floor(instant.value.epochMilliseconds / 1000 / DAY_SECONDS) *
    DAY_SECONDS;
  return { start, end: start + DAY_SECONDS };
};

type PageClause = {
  id: string;
  /** The scan-selected passage, or null where the excerpt chooses its own. */
  passage: string | null;
  document: string;
  /** The day of the copy both clauses name, or null where none is stored. */
  day: CorpusIndexTimeRange | null;
};

type ReadPageSnippetsOptions = {
  hitDispositions: CorpusHitDispositionCounter;
  observer: RegistryRequestObservation;
  signal?: AbortSignal | undefined;
  /** Scan-selected passages and document fallbacks, both revision-filtered. */
  clauses: readonly PageClause[];
  cluster: QuickwitCluster;
  extractId: (hit: CorpusIndexHit) => string | null;
  extractSnippet: (
    snippet: Record<string, unknown> | undefined,
    hit: CorpusIndexHit,
  ) => string | null;
  indexId: string;
  query: string;
  snippetFields: string[];
};

type PageSnippets = {
  indexMs: number;
  rounds: number;
  snippetById: Map<string, string>;
  anchorIdById: Map<string, string>;
};

/**
 * One request per copy whose day is known, within that day. The others go as
 * one batch of scan-selected chunks, then re-select missing matches within
 * the applied revision.
 */
const readPageSnippets = async ({
  hitDispositions,
  observer,
  signal,
  clauses,
  cluster,
  extractId,
  extractSnippet,
  indexId,
  query,
  snippetFields,
}: ReadPageSnippetsOptions): Promise<PageSnippets> => {
  const snippetById = new Map<string, string>();
  const anchorIdById = new Map<string, string>();
  const seen = new Set<string>();
  if (clauses.length === 0 || snippetFields.length === 0) {
    return { indexMs: 0, rounds: 0, snippetById, anchorIdById };
  }

  const startedAt = performance.now();
  const highlightWindow = requestBoundedTimeout(CORPUS_INDEX_SEARCH_TIMEOUT_MS);
  const deadline = startedAt + highlightWindow.timeoutMs;
  const search = async (
    clause: string,
    maxHits: number,
    timeRange?: CorpusIndexTimeRange,
  ) => {
    const remainingMs = deadline - performance.now();
    const result =
      remainingMs <= 0
        ? Result.err(
            highlightWindowSpent(highlightWindow.endsAtRequestDeadline),
          )
        : await corpusEngineReads(
            cluster,
            CORPUS_ENGINE_REQUEST_KIND.highlight,
          ).search({
            observer,
            signal,
            indexId,
            query: `(${query}) AND (${clause})`,
            maxHits,
            sortBy: "_score",
            snippetFields,
            timeRange,
            timeoutMs: remainingMs,
          });
    if (result.isErr()) {
      throw corpusIndexSearchFailure(result.error);
    }
    return result.value;
  };
  // A batch would span its copies' days, and with them the splits between.
  const dated = clauses.flatMap(({ passage, document, day }) =>
    day === null ? [] : [{ passage, document, day }],
  );
  const undated = clauses.filter(({ day }) => day === null);
  const passages = undated.flatMap(({ passage }) =>
    passage === null ? [] : [passage],
  );
  let rounds = passages.length === 0 ? 0 : 1;
  const fastResults =
    passages.length === 0
      ? []
      : [await search(passages.join(" OR "), passages.length)];

  // The batch names one scan-selected chunk per document; fallbacks return
  // the best-scoring match in the applied revision. Keep one result per document.
  let malformed = 0;
  const recordResults = (results: typeof fastResults) => {
    for (const result of results) {
      for (const [index, hit] of result.hits.entries()) {
        const disposition = classifyCorpusHit(hit, extractId);
        switch (disposition.type) {
          case "malformed":
            malformed += 1;
            break;
          case "valid": {
            const { id } = disposition;
            if (seen.has(id)) {
              break;
            }
            seen.add(id);
            const snippet = extractSnippet(result.snippets[index], hit);
            if (snippet !== null) {
              snippetById.set(id, snippet);
            }
            const anchorId = readAnchorId(hit);
            if (anchorId !== null) {
              anchorIdById.set(id, anchorId);
            }
            break;
          }
          default:
            disposition satisfies never;
            panic("Unhandled corpus hit disposition");
        }
      }
    }
  };
  recordResults(fastResults);
  // The day and the revision are the same copy's, so a miss within the day is
  // a miss in the copy: only the passage choice is left to widen.
  const datedResults = await mapWithConcurrency({
    items: dated,
    limit: LIMITS.corpusIndexHighlightConcurrency,
    operation: async ({ passage, document, day }) => {
      const first = await search(passage ?? document, 1, day);
      return passage === null || first.hits.length > 0
        ? [first]
        : [first, await search(document, 1, day)];
    },
  });
  recordResults(datedResults.flat());
  rounds += datedResults.flat().length;
  // A superseded scan chunk can vanish under the applied-revision filter.
  // Optional snippet/anchor metadata does not make a returned passage missing.
  const missingAfter = (from: typeof clauses) =>
    from.filter(({ id }) => !seen.has(id));
  const missing = missingAfter(undated);
  // Several missing documents are re-selected in one request: hits come best
  // first, and each document's revision-narrowed clause scores its own
  // passages alike, so a document's first hit there is the passage its own
  // request would have chosen. A document whose passages the others crowd
  // out of the batch falls back to a request of its own, so the batch can
  // only remove requests: one engine round instead of one per document,
  // which is what a page reached mid-refresh would otherwise cost.
  if (missing.length > 1) {
    rounds += 1;
    recordResults([
      await search(
        missing.map(({ document }) => document).join(" OR "),
        missing.length * PASSAGE_OVER_FETCH,
      ),
    ]);
  }
  const unresolved = missingAfter(missing);
  const fallbackResults = await mapWithConcurrency({
    items: unresolved,
    limit: LIMITS.corpusIndexHighlightConcurrency,
    operation: async ({ document }) => search(document, 1),
  });
  recordResults(fallbackResults);
  rounds += unresolved.length;
  hitDispositions.record({ malformed });
  return {
    indexMs: performance.now() - startedAt,
    rounds,
    snippetById,
    anchorIdById,
  };
};

type PageRevisionClausesOptions = {
  pageRanked: readonly RankedHit[];
  revisionById: ReadonlyMap<string, CorpusProjectionRevision>;
  field: CorpusProjectionRevisionField;
  passageClauseById: ReadonlyMap<string, string>;
  copyDayById: ReadonlyMap<string, CorpusIndexTimeRange>;
  /** The scan ranked decisions, not passages: excerpts come from the best passage. */
  rankedScan: { query: CorpusIndexQueryDsl } | undefined;
};

/** Revision-filter the scan-selected chunks and their document fallbacks. */
const pageRevisionClauses = ({
  pageRanked,
  revisionById,
  field,
  passageClauseById,
  copyDayById,
  rankedScan,
}: PageRevisionClausesOptions): ReadPageSnippetsOptions["clauses"] =>
  pageRanked.flatMap(({ id }) => {
    const revision = revisionById.get(id);
    const passage =
      rankedScan === undefined ? passageClauseById.get(id) : undefined;
    // The scan can rank a superseded passage whose chunk no longer matches
    // in the current copy. Choose the passage again within the applied revision.
    return revision === undefined
      ? []
      : [
          {
            id,
            day: copyDayById.get(id) ?? null,
            document: corpusRevisionClause({
              clause: `document_id:${quoteCorpusValue(id)}`,
              field,
              revision,
            }),
            passage:
              passage !== undefined
                ? corpusRevisionClause({
                    clause: passage,
                    field,
                    revision,
                  })
                : null,
          },
        ];
  });

export const isAfterSearchCursor = (
  hit: { score: number; id: string },
  cursor: SearchCursor,
): boolean => {
  if (hit.score < cursor.score) {
    return true;
  }
  if (hit.score > cursor.score) {
    return false;
  }
  return hit.id < cursor.id;
};

/**
 * Position score of the hit at `globalIndex` in whichever order the engine was
 * asked for. Under `_score` it stands in for the lexical score, which the
 * engine reports the order of but not the values of; under a date sort it
 * stands in for the date the same way, and the blend is off, so the only
 * property either use needs is that it strictly decreases with rank. It
 * decays by a factor of e per round of candidates:
 *
 *   lexical(i) = exp(-i / corpusIndexSearchCandidateLimit)
 *
 * Two properties matter. It is strictly decreasing, so the early-stop proof
 * holds unchanged: once `unseenScoreUpperBound(lexical(next))` falls below the
 * page's last blended score, no unseen hit can out-blend an emitted one. And
 * it reads only the rank, so a rescan for page two assigns an already-emitted
 * hit exactly the score its cursor encodes — the previous form divided by the
 * index-wide hit count, which drifts as the corpus changes.
 *
 * What it means for ranking: an additive signal of total weight `w` can lift a
 * candidate over a hit whose lexical score is `s` only while
 * `s - w < lexical(candidate)`, so it reaches at most
 * `candidateLimit × ln(1 / (s - w))` ranks above itself. Citation authority
 * therefore re-orders within a window of the top few hundred hits rather than
 * across the whole list, which is the intended definition: the engine's order
 * is the primary key and the blend re-orders a bounded window of it.
 */
export const corpusIndexLexicalScore = (globalIndex: number): number =>
  Math.exp(-globalIndex / LIMITS.corpusIndexLexicalRankDecay);

type ScanRound = {
  numHits: number;
  hits: readonly CorpusIndexHit[];
  /** BM25 per hit, index-aligned with `hits`; null on the native transport. */
  scores: readonly number[] | null;
};

type ReadScanRoundOptions = {
  observer: RegistryRequestObservation;
  signal?: AbortSignal | undefined;
  cluster: QuickwitCluster;
  indexId: string;
  query: string;
  /** The scored transport's query in place of `query` (`rankedScan`). */
  scanQuery?: CorpusIndexQueryDsl | undefined;
  order: CorpusSearchOrder;
  transport: CorpusIndexScanTransport;
  startOffset: number;
  maxHits: number;
  scanFields?: readonly string[] | undefined;
};

/**
 * One scan round through the chosen transport. Both name the order
 * explicitly: without it the engine returns hits in document-id order and the
 * rank-based position score would be meaningless.
 */
const readScanRound = async ({
  observer,
  signal,
  cluster,
  indexId,
  query,
  scanQuery,
  order,
  transport,
  startOffset,
  maxHits,
  scanFields,
}: ReadScanRoundOptions): Promise<ScanRound> => {
  switch (transport.type) {
    case "native": {
      if (scanQuery !== undefined) {
        panic("A decision ranking reads through the scored transport only");
      }
      const result = await corpusEngineReads(
        cluster,
        CORPUS_ENGINE_REQUEST_KIND.scan,
      ).search({
        observer,
        signal,
        indexId,
        query,
        maxHits,
        startOffset,
        sortBy: corpusEngineSortBy(order),
      });
      if (result.isErr()) {
        throw corpusIndexSearchFailure(result.error);
      }
      return {
        numHits: result.value.numHits,
        hits: result.value.hits,
        scores: null,
      };
    }
    case "scored": {
      if (order.type !== "relevance") {
        panic("A scored scan reads relevance order only");
      }
      const result = await readScoredScanRound({
        observer,
        signal,
        cluster,
        indexId,
        query: scanQuery ?? query,
        from: startOffset,
        size: maxHits,
        scanFields,
      });
      return {
        numHits: result.numHits,
        hits: result.hits.map((hit) => hit.fields),
        scores: result.hits.map((hit) => hit.score),
      };
    }
    default:
      transport satisfies never;
      return panic(`Unhandled scan transport: ${String(transport)}`);
  }
};

/**
 * What the scored transport reports, collected in the order the scan reads
 * it. A native round carries no scores and records nothing.
 */
const scanScoreRecorder = (bestScoreById: ReadonlyMap<string, number>) => {
  let topScore: number | null = null;
  let lastScore: number | null = null;
  return {
    recordRound: (round: ScanRound, startOffset: number): void => {
      if (round.scores === null) {
        return;
      }
      if (startOffset === 0) {
        topScore = round.scores.at(0) ?? null;
      }
      lastScore = round.scores.at(-1) ?? lastScore;
    },
    report: (
      scan: Pick<
        CorpusIndexScanScores,
        "passageClauseById" | "nextOffset" | "totalHits"
      >,
    ): CorpusIndexScanScores => ({
      ...scan,
      topScore,
      bestScoreById,
      lastScore,
    }),
  };
};

type ReadScoredScanRoundOptions = {
  observer: RegistryRequestObservation;
  signal?: AbortSignal | undefined;
  cluster: QuickwitCluster;
  indexId: string;
  query: string | CorpusIndexQueryDsl;
  from: number;
  size: number;
  scanFields?: readonly string[] | undefined;
};

/**
 * One `_score`-ordered round of corpus ids and scores with optional passage
 * metadata. Only document identity is required on every projection layout.
 */
const readScoredScanRound = async ({
  observer,
  signal,
  cluster,
  indexId,
  query,
  from,
  size,
  scanFields = [],
}: ReadScoredScanRoundOptions): Promise<CorpusIndexScoredSearchResponse> => {
  const result = await corpusEngineReads(
    cluster,
    CORPUS_ENGINE_REQUEST_KIND.scan,
  ).scoredSearch({
    observer,
    signal,
    indexId,
    query,
    from,
    size,
    fields: [...new Set([...CORPUS_INDEX_SCAN_PASSAGE_FIELDS, ...scanFields])],
    requiredFields: ["document_id"],
  });
  if (result.isErr()) {
    throw corpusIndexSearchFailure(result.error);
  }
  return result.value;
};

const windowAfterCursor = (
  ranked: readonly RankedHit[],
  parsedCursor: SearchCursor | null,
): RankedHit[] =>
  parsedCursor === null
    ? [...ranked]
    : ranked.filter((hit) => isAfterSearchCursor(hit, parsedCursor));

/**
 * The groups a read leaves out: its cursor's, or, for a read with no cursor,
 * the ones it was started with.
 */
const carriedGroupsOf = ({
  parsedCursor,
  excludedGroups,
}: Pick<
  CorpusIndexSearchPageInput<unknown>,
  "parsedCursor" | "excludedGroups"
>): ReadonlySet<string> =>
  new Set(parsedCursor === null ? excludedGroups : parsedCursor.excludedGroups);

/** `cursor`, carrying `groups` when there are any. */
const withGroups = (
  cursor: SearchCursor,
  groups: readonly string[] | undefined,
): SearchCursor =>
  groups === undefined || groups.length === 0
    ? cursor
    : { ...cursor, excludedGroups: groups };

/**
 * The groups a continuation into the next window must leave out: the ones
 * carried into this window and every one this window held. Everything the
 * window held was emitted (it moves only once its whole ranking fit on a
 * page). Null when the set outgrows the bound: such a continuation is not
 * offered, because a cursor that forgot a group would show it twice.
 */
const groupsPastWindow = (
  carried: ReadonlySet<string>,
  ranking: Pick<CorpusIndexRanking<unknown>, "groups">,
): string[] | null => {
  const groups = new Set([...carried, ...new Set(ranking.groups)]);
  return groups.size > LIMITS.corpusIndexSearchMaxExcludedGroups
    ? null
    : [...groups];
};

type ResolveCorpusSearchCursorOptions = {
  parsedCursor: SearchCursor | null;
  carriedGroups: ReadonlySet<string>;
  sort: SearchSort;
  pageRanked: readonly RankedHit[];
  hasMoreInWindow: boolean;
  windowCanContinue: boolean;
  roundCapHit: boolean;
  startOffset: number;
  totalHits: number;
  lastScannedId: string | null;
  ranking: Pick<CorpusIndexRanking<unknown>, "groups">;
  unseenScoreUpperBound: (nextLexicalScore: number) => number;
};

// The window itself moves only when the round cap ended the scan. The cap
// is what makes a page bounded-latency, and it is also why such a page
// cannot prove the blend bound the early stop proves: an unemitted hit in
// the next window may out-blend one this page emitted. Progress is worth
// more than that proof — a decision whose passages fill the whole capped
// window would otherwise leave the reader on a one-hit page with nowhere to
// go, and there is no ceiling on passages per document that the cap could
// be sized above (the chunker's is a hostile-input bound, orders of
// magnitude higher).
const resolveCorpusSearchCursor = ({
  parsedCursor,
  carriedGroups,
  sort,
  pageRanked,
  hasMoreInWindow,
  windowCanContinue,
  roundCapHit,
  startOffset,
  totalHits,
  lastScannedId,
  ranking,
  unseenScoreUpperBound,
}: ResolveCorpusSearchCursorOptions): CorpusIndexScanStop => {
  const lastEmitted = pageRanked.at(-1);
  const windowStart = parsedCursor?.windowStart ?? 0;
  if (hasMoreInWindow || (!roundCapHit && windowCanContinue)) {
    // A scan that stopped short of its cap with nothing to show read an
    // engine that had nothing more to give.
    if (lastEmitted === undefined) {
      return {
        type: "exhausted",
        groups: groupsPastWindow(carriedGroups, ranking),
      };
    }
    // Still inside this window: the groups earlier windows showed stay
    // excluded, and this window's own are behind the cursor.
    return {
      type: "continues",
      cursor: withGroups(
        {
          score: lastEmitted.score,
          id: lastEmitted.id,
          sort,
          windowStart,
        },
        [...carriedGroups],
      ),
    };
  }
  if (startOffset >= totalHits) {
    return {
      type: "exhausted",
      groups: groupsPastWindow(carriedGroups, ranking),
    };
  }
  // Hits are left and the round cap did not end the scan: the passage budget
  // did.
  if (!roundCapHit) {
    return { type: "budget", budget: "passage" };
  }
  // Hydration can reject every candidate in a capped window. Its scanned
  // boundary still advances the next request, without an emitted hit.
  const boundaryId = lastScannedId ?? lastEmitted?.id;
  if (boundaryId === undefined) {
    return { type: "budget", budget: "round" };
  }
  const excludedGroups = groupsPastWindow(carriedGroups, ranking);
  if (excludedGroups === null) {
    return { type: "budget", budget: "exclusion" };
  }
  return {
    type: "continues",
    cursor: withGroups(
      {
        score: windowEdgeScore(startOffset, unseenScoreUpperBound),
        // This id is a scan boundary, not an emitted hit. Group tokens
        // exclude recurring results from earlier windows.
        id: boundaryId,
        sort,
        windowStart: startOffset,
      },
      excludedGroups,
    ),
  };
};

const scanFieldsWith = (
  hitSplitFields: CorpusIndexHitSplitFields | null,
  scanFields: readonly string[] = [],
): readonly string[] =>
  hitSplitFields === null
    ? scanFields
    : [...scanFields, hitSplitFields.timestamp, hitSplitFields.passageKind];

type ScannedCopyDay =
  { type: "read"; value: CorpusIndexTimeRange | null } | { type: "malformed" };

/** A read spanning indexes also reaches mappings that store no timestamp. */
const scannedCopyDay = (
  hit: CorpusIndexHit,
  hitSplitFields: CorpusIndexHitSplitFields | null,
): ScannedCopyDay => {
  const timestamp =
    hitSplitFields === null ? undefined : hit[hitSplitFields.timestamp];
  if (timestamp === undefined || timestamp === null) {
    return { type: "read", value: null };
  }
  const value = copyDayOf(timestamp);
  return value === null ? { type: "malformed" } : { type: "read", value };
};

type ScannedPassage = {
  id: string;
  revision: unknown;
  score: number;
  position: number;
  bm25: number | undefined;
  clause: string | null;
  fields: CorpusIndexHit;
  /** The copy's day; null where the generation does not store it. */
  day: CorpusIndexTimeRange | null;
};

type SelectedPassages = {
  id: string;
  best: ScannedPassage;
  count: number;
};

/**
 * A global read can span mappings with different revision storage. SQL binds
 * each decision to its effective generation; missing physical revisions are
 * accepted only while that decision still uses a legacy mapping.
 */
const appliedPassages = () => {
  const passages = new Map<
    string,
    Map<string | null, { best: ScannedPassage; count: number }>
  >();
  const candidates: { id: string }[] = [];
  const passageClauseById = new Map<string, string>();
  const copyDayById = new Map<string, CorpusIndexTimeRange>();
  const bestScoreById = new Map<string, number>();
  let selected: SelectedPassages[] | undefined;
  const selectedRevisionById = new Map<string, CorpusProjectionRevision>();
  const applied = (appliedById: ReadonlyMap<string, CorpusAppliedProjection>) =>
    [...passages]
      .flatMap(([id, revisions]) => {
        const projection = appliedById.get(id);
        if (projection === undefined) {
          return [];
        }
        const current = revisions.get(projection.revision);
        const legacy =
          projection.retrieval.type === "query_only"
            ? revisions.get(null)
            : undefined;
        if (current === undefined) {
          return legacy === undefined ? [] : [{ id, ...legacy }];
        }
        if (legacy === undefined) {
          return [{ id, ...current }];
        }
        return [
          {
            id,
            best:
              current.best.position < legacy.best.position
                ? current.best
                : legacy.best,
            count: current.count + legacy.count,
          },
        ];
      })
      .toSorted((a, b) => a.best.position - b.best.position);
  return {
    candidates,
    passageClauseById,
    copyDayById,
    bestScoreById,
    appliedProjections: (
      appliedById: ReadonlyMap<string, CorpusAppliedProjection>,
    ): ReadonlyMap<string, CorpusIndexHit> =>
      new Map(applied(appliedById).map(({ id, best }) => [id, best.fields])),
    // Whichever copy is applied, its candidate ranks by one of these best
    // passages (a legacy copy merged with the current one keeps the better of
    // the two), so the maximum bounds the candidate's score.
    upperScores: (
      scoreOf: (fields: CorpusIndexHit, lexicalScore: number) => number | null,
    ): ReadonlyMap<string, number> => {
      const upper = new Map<string, number>();
      for (const [id, revisions] of passages) {
        for (const { best } of revisions.values()) {
          const score = scoreOf(best.fields, best.score);
          if (score !== null && score > (upper.get(id) ?? -Infinity)) {
            upper.set(id, score);
          }
        }
      }
      return upper;
    },
    record: (passage: ScannedPassage): boolean => {
      const { id, revision } = passage;
      if (
        revision !== undefined &&
        revision !== null &&
        typeof revision !== "string"
      ) {
        return false;
      }
      const key = revision ?? null;
      let revisions = passages.get(id);
      if (revisions === undefined) {
        revisions = new Map();
        passages.set(id, revisions);
        candidates.push({ id });
      }
      const existing = revisions.get(key);
      if (existing === undefined) {
        revisions.set(key, { best: passage, count: 1 });
      } else {
        existing.count += 1;
      }
      return true;
    },
    selectCandidates: (
      appliedById: ReadonlyMap<string, CorpusAppliedProjection>,
    ) => {
      selected = applied(appliedById);
      passageClauseById.clear();
      copyDayById.clear();
      bestScoreById.clear();
      selectedRevisionById.clear();
      return selected.map(({ id, best }): AppliedCandidate => {
        if (best.clause !== null) {
          passageClauseById.set(id, best.clause);
        }
        if (best.day !== null) {
          copyDayById.set(id, best.day);
        }
        if (best.bm25 !== undefined) {
          bestScoreById.set(id, best.bm25);
        }
        const revision =
          appliedById.get(id)?.revision ??
          panic("A selected candidate has no applied revision");
        selectedRevisionById.set(id, revision);
        // The one construction of the brand, after the servable check.
        return { id, score: best.score, [appliedCandidateBrand]: revision };
      });
    },
    /**
     * The ranking as the scan may emit it: every ranked id the servable check
     * selected, under the revision it selected it by, or one the ranker places
     * without a copy. Anything else is a ranker that read past the check.
     */
    admit: <TContext>(
      ranking: CorpusIndexRanking<TContext>,
    ): CorpusIndexRanking<TContext> => {
      for (const { id } of ranking.ranked) {
        if (ranking.placedWithoutCopy?.has(id) === true) {
          continue;
        }
        const revision = selectedRevisionById.get(id);
        if (
          revision === undefined ||
          ranking.revisionById.get(id) !== revision
        ) {
          return panic(
            `Corpus ranker emitted ${id} without the copy Postgres records as applied`,
          );
        }
      }
      return ranking;
    },
    counts: (revisionById: ReadonlyMap<string, CorpusProjectionRevision>) => {
      if (selected === undefined) {
        return panic("Corpus ranker did not select applied candidates");
      }
      return new Map(
        selected
          .filter(({ id }) => revisionById.has(id))
          .map(({ id, count }) => [id, count]),
      );
    },
  };
};

type RecordScannedHitsOptions = {
  passages: Pick<ReturnType<typeof appliedPassages>, "record">;
  hits: readonly CorpusIndexHit[];
  extractId: (hit: CorpusIndexHit) => string | null;
  projectionRevisionField: CorpusProjectionRevisionField;
  hitSplitFields: CorpusIndexHitSplitFields | null;
  /** Where the scan's order puts the hit at `index`. */
  placeOf: (
    index: number,
  ) => Pick<ScannedPassage, "score" | "position" | "bm25">;
};

/** Records a scan's hits; one without a readable identity is only counted. */
const recordScannedHits = ({
  passages,
  hits,
  extractId,
  projectionRevisionField,
  hitSplitFields,
  placeOf,
}: RecordScannedHitsOptions): { malformed: number; lastId: string | null } => {
  let malformed = 0;
  let lastId: string | null = null;
  for (const [index, hit] of hits.entries()) {
    const disposition = classifyCorpusHit(hit, extractId);
    switch (disposition.type) {
      case "malformed":
        malformed += 1;
        break;
      case "valid": {
        const { id } = disposition;
        const day = scannedCopyDay(hit, hitSplitFields);
        if (
          day.type === "malformed" ||
          !passages.record({
            id,
            revision: hit[projectionRevisionField],
            ...placeOf(index),
            clause: passageClause(hit, hitSplitFields),
            fields: hit,
            day: day.value,
          })
        ) {
          malformed += 1;
        }
        lastId = id;
        break;
      }
      default:
        disposition satisfies never;
        panic("Unhandled corpus hit disposition");
    }
  }
  return { malformed, lastId };
};

/**
 * What a page reads of its window's ranking: the first `limit + 1` entries
 * past its cursor, and nothing beyond them unless the window ends there. A
 * ranker may stop once a determined prefix holds them.
 */
const pageRankingDemand = (
  limit: number,
  parsedCursor: SearchCursor | null,
): CorpusRankingDemand => ({
  size: limit + 1,
  settles: (prefix) => windowAfterCursor(prefix, parsedCursor).length > limit,
  ahead:
    parsedCursor === null
      ? undefined
      : (upper) => !isAfterSearchCursor(upper, parsedCursor),
});

/**
 * Chunk-space scan budget, grown to keep result-space reach constant across
 * index layouts: a document that returns several passages, or candidates the
 * ranker folded together, consumed budget the way extra passages did.
 */
const scanBudgetFor = (scanned: number, resultUnits: number): number => {
  if (resultUnits === 0) {
    return LIMITS.corpusIndexSearchScanLimit;
  }
  const perDocument = Math.min(scanned / resultUnits, PASSAGE_OVER_FETCH);
  return Math.ceil(
    LIMITS.corpusIndexSearchScanLimit * Math.max(1, perDocument),
  );
};

/** What a budget decides: whether the scan goes on, and its next round's reach. */
const scanBudgetDecision = (scanned: number, budget: number): string =>
  `${String(scanned < budget)}:${String(
    Math.min(LIMITS.corpusIndexSearchCandidateLimit, budget - scanned),
  )}`;

/** Logged when a ranker's partial ranking did not settle its page. */
const CORPUS_LAZY_RANKING_UNSETTLED_EVENT =
  "corpus_index.search.lazy_ranking_unsettled";

/**
 * A partial ranking settles only a page with more behind it in its window; a
 * page that ends its window reads the whole ranking (its groups). A ranker
 * that answers otherwise breaks the demand's contract: the page then reads
 * the whole ranking, which is the answer either way, and says so.
 */
const partialSettlesPage = (
  ranking: Pick<CorpusIndexRanking<unknown>, "partial">,
  hasMoreInWindow: boolean,
): boolean => {
  if (ranking.partial === undefined || hasMoreInWindow) {
    return true;
  }
  logger.warn(CORPUS_LAZY_RANKING_UNSETTLED_EVENT, {
    unitsMin: ranking.partial.units.min,
    unitsMax: ranking.partial.units.max,
  });
  return false;
};

/** The units the budget counts: candidates before any ranking, else entries. */
const resultUnitsOf = (
  ranking: Pick<CorpusIndexRanking<unknown>, "ranked" | "partial"> | null,
  candidateCount: number,
): number => {
  if (ranking === null) {
    return candidateCount;
  }
  return Math.max(1, ranking.partial?.units.max ?? ranking.ranked.length);
};

/**
 * Whether a partial ranking's bounds decide the budget alike. The budget
 * falls as entries grow, so the two ends decide every count between them.
 */
const unitsDecideBudget = (
  scanned: number,
  ranking: Pick<CorpusIndexRanking<unknown>, "partial"> | null,
): boolean => {
  const units = ranking?.partial?.units;
  return (
    units === undefined ||
    scanBudgetDecision(
      scanned,
      scanBudgetFor(scanned, Math.max(1, units.min)),
    ) ===
      scanBudgetDecision(
        scanned,
        scanBudgetFor(scanned, Math.max(1, units.max)),
      )
  );
};

type WindowPageInput<TContext> =
  ObservedCorpusIndexSearchPageInput<TContext> & {
    /**
     * Whether the ranker may answer with a determined prefix (a ranking
     * demand). Off for a step of the offset chain.
     */
    admitLazily?: boolean | undefined;
  };

/**
 * One page of the cursor chain: a scan of the window its cursor names (the
 * first window without one) under the fixed round cap.
 */
const readWindowPage = async <TContext>({
  hitDispositions,
  observer,
  signal,
  cluster,
  indexId,
  query,
  limit,
  order,
  parsedCursor,
  excludedGroups,
  scanTransport,
  maxRounds = LIMITS.corpusIndexSearchMaxRounds,
  snippetFields,
  projectionRevisionField,
  extractId,
  extractSnippet,
  rankCandidates,
  unseenScoreUpperBound,
  scanFields,
  hitSplitFields,
  rankedScan,
  admitLazily = true,
}: WindowPageInput<TContext>): Promise<ScanPage<TContext>> => {
  const passages = appliedPassages();
  const { candidates, passageClauseById, copyDayById, bestScoreById } =
    passages;
  const demand = admitLazily ? pageRankingDemand(limit, parsedCursor) : null;
  const carriedGroups = carriedGroupsOf({ parsedCursor, excludedGroups });
  const wholeScope = rankingScopeOf({
    cursor: parsedCursor,
    carriedGroups,
    passages,
    unseenScoreUpperBound,
  });
  const rankingScope = { ...wholeScope, demand: demand ?? undefined };
  const scores = scanScoreRecorder(bestScoreById);
  let ranking: CorpusIndexRanking<TContext> | null = null;
  let windowed: RankedHit[] = [];
  // Absolute rank in the engine's order, so a hit keeps the score its cursor
  // encodes whichever window reached it; `scanned` is this request's own work,
  // which is what the budget and the telemetry are about.
  const windowStart = parsedCursor?.windowStart ?? 0;
  let startOffset = windowStart;
  let scanned = 0;
  /** Document owning the last passage the scan read; the next window's edge. */
  let lastScannedId: string | null = null;
  let totalHits = Number.POSITIVE_INFINITY;
  let rounds = 0;
  let roundCapHit = false;
  let earlyStopped = false;
  let indexMs = 0;

  // Recomputed from what the scan has seen; a partial ranking whose bounds
  // do not decide it is read whole first (`unitsDecideBudget`).
  const scanBudget = async (): Promise<number> => {
    if (!unitsDecideBudget(scanned, ranking)) {
      ranking = passages.admit(await rankCandidates(candidates, wholeScope));
      windowed = windowAfterCursor(ranking.ranked, parsedCursor);
    }
    return scanBudgetFor(scanned, resultUnitsOf(ranking, candidates.length));
  };

  while (startOffset < totalHits && scanned < (await scanBudget())) {
    // Every round is one more sequential engine round trip in front of the
    // reader. The budget above bounds how many candidates a scan may reach;
    // this bounds how long it may take to give up trying.
    if (rounds >= maxRounds) {
      roundCapHit = true;
      break;
    }

    const maxHits = Math.min(
      LIMITS.corpusIndexSearchCandidateLimit,
      (await scanBudget()) - scanned,
    );
    if (maxHits <= 0) {
      break;
    }
    rounds += 1;

    // The round reads four things off a hit (its document, its passage clause,
    // its anchor, its rank). The native endpoint sends the whole stored
    // document, passage text included, and has no per-hit field projection;
    // the scored transport sends only those fields. Either way the snippet is
    // cut in the separate highlight round below, which keeps highlighting off
    // these hits.
    const roundStartedAt = performance.now();
    const round = await readScanRound({
      observer,
      signal,
      cluster,
      indexId,
      query,
      scanQuery: rankedScan?.query,
      order,
      transport: scanTransport,
      startOffset,
      maxHits,
      scanFields: scanFieldsWith(hitSplitFields, scanFields),
    });
    indexMs += performance.now() - roundStartedAt;

    const hits = round.hits;
    if (hits.length === 0) {
      totalHits = round.numHits;
      break;
    }

    totalHits = Math.max(round.numHits, startOffset + hits.length);
    scores.recordRound(round, startOffset);
    const windowOffset = startOffset;
    const recorded = recordScannedHits({
      passages,
      hits,
      extractId,
      projectionRevisionField,
      hitSplitFields,
      placeOf: (index) => ({
        score: corpusIndexLexicalScore(windowOffset + index),
        position: windowOffset + index,
        bm25: round.scores?.[index],
      }),
    });
    lastScannedId = recorded.lastId ?? lastScannedId;
    hitDispositions.record({ malformed: recorded.malformed });
    startOffset += hits.length;
    scanned += hits.length;
    ranking = passages.admit(await rankCandidates(candidates, rankingScope));
    windowed = windowAfterCursor(ranking.ranked, parsedCursor);
    if (windowed.length > limit) {
      const cursorScore = windowed.at(limit - 1)?.score ?? 0;
      const nextUnseen = unseenScoreUpperBound(
        corpusIndexLexicalScore(startOffset),
      );
      if (nextUnseen < cursorScore) {
        earlyStopped = true;
        break;
      }
    }
  }

  if (ranking === null) {
    ranking = passages.admit(await rankCandidates(candidates, rankingScope));
    windowed = windowAfterCursor(ranking.ranked, parsedCursor);
  }
  if (!partialSettlesPage(ranking, windowed.length > limit)) {
    ranking = passages.admit(await rankCandidates(candidates, wholeScope));
    windowed = windowAfterCursor(ranking.ranked, parsedCursor);
  }
  const hasMoreInWindow = windowed.length > limit;
  const pageRanked = hasMoreInWindow ? windowed.slice(0, limit) : windowed;
  // A follow-up request replays this window and can only reach deeper
  // candidates while the window's own budget is not exhausted; past it a
  // cursor could never be satisfied and must not be advertised. A page with
  // more behind it in its window continues regardless, so its budget is not
  // asked: asking could read the whole ranking the partial one settled.
  const windowCanContinue =
    !hasMoreInWindow &&
    startOffset < totalHits &&
    scanned < (await scanBudget());
  const stop = resolveCorpusSearchCursor({
    parsedCursor,
    carriedGroups,
    sort: order.type,
    pageRanked,
    hasMoreInWindow,
    windowCanContinue,
    roundCapHit,
    startOffset,
    totalHits,
    lastScannedId,
    ranking,
    unseenScoreUpperBound,
  });

  const snippets = await readPageSnippets({
    hitDispositions,
    observer,
    signal,
    clauses: pageRevisionClauses({
      pageRanked,
      revisionById: ranking.revisionById,
      field: projectionRevisionField,
      passageClauseById,
      copyDayById,
      rankedScan,
    }),
    cluster,
    extractId,
    extractSnippet,
    indexId,
    query,
    snippetFields,
  });

  return {
    pageRanked,
    passed: 0,
    context: ranking.context,
    snippetById: snippets.snippetById,
    anchorIdById: snippets.anchorIdById,
    passageCountById: passages.counts(ranking.revisionById),
    revisionById: ranking.revisionById,
    passageClauseById,
    copyDayById,
    stop,
    scan: {
      rounds,
      passagesScanned: scanned,
      indexMs: indexMs + snippets.indexMs,
      earlyStopped,
      roundCapHit,
      highlightRounds: snippets.rounds,
    },
    lexicalScores:
      scanTransport.type === "scored"
        ? scores.report({
            passageClauseById,
            nextOffset: startOffset,
            totalHits,
          })
        : null,
  };
};

/**
 * Windows one page may walk: one addressed by offset, to reach its depth, or
 * one by cursor whose windows hold nothing to show. A window is what one scan
 * reads under the fixed round cap; the chain moves to the next window once it
 * has shown everything the previous one ranked. Sized so the depth bound is
 * reachable when a decision costs up to `PASSAGE_OVER_FETCH` passages; a page
 * past what these windows hold is reported as stopped, never as the end of
 * the results.
 */
export const CORPUS_INDEX_PAGE_WINDOW_CAP = Math.ceil(
  (LIMITS.caseLawResultDepthMax * PASSAGE_OVER_FETCH) /
    (LIMITS.corpusIndexSearchMaxRounds *
      LIMITS.corpusIndexSearchCandidateLimit),
);

/** Engine round trips one page addressed by offset may spend scanning. */
export const CORPUS_INDEX_OFFSET_PAGE_MAX_ROUNDS =
  CORPUS_INDEX_PAGE_WINDOW_CAP * LIMITS.corpusIndexSearchMaxRounds;

/**
 * Whether the request has time for another window as slow as its slowest one,
 * and to answer after it. Out of time, the page is answered with its cursor
 * rather than lost to the request's deadline.
 */
const hasTimeForWindow = (slowestWindowMs: number): boolean => {
  const remaining = remainingAnswerTimeMs();
  return remaining === undefined || remaining > slowestWindowMs * 2;
};

const LATER_WINDOW_UNREAD_SINK = failureSink({
  event: "legal_search.later_window_unread",
  expected: [],
});

/**
 * Whether a window failed for want of time or of the engine, which says
 * nothing about the windows already read. Anything else is a defect or the
 * caller leaving, and ends the page.
 */
const isWindowUnread = (error: unknown): boolean =>
  publicReadTimeoutError(error) !== null || isSearchIndexUnavailable(error);

/**
 * A page of the cursor chain. A window whose every candidate was refused (a
 * filter only Postgres can check, or copies it does not serve) has nothing to
 * show, so the page reads on into the next one, exactly as a client following
 * the cursor would, until a window shows a hit, the results end, or the page
 * has spent its windows or its caller's time. Only a spent page is empty
 * with a cursor, and its outcome says so (`searchPageOutcome`).
 *
 * A further window is extra: it ends at the time the caller wants its answer,
 * and one that could not be read leaves the page as the last window read it,
 * with the cursor that starts at the window that failed.
 */
const readCursorChainPage = async <TContext>(
  options: ObservedCorpusIndexSearchPageInput<TContext>,
): Promise<ScanPage<TContext>> => {
  let slowestWindowMs = 0;
  const readWindow = async (
    parsedCursor: SearchCursor | null,
  ): Promise<ScanPage<TContext>> => {
    const startedAt = performance.now();
    const page = await readWindowPage({ ...options, parsedCursor });
    slowestWindowMs = Math.max(slowestWindowMs, performance.now() - startedAt);
    return page;
  };
  let page = await readWindow(options.parsedCursor);
  for (
    let windows = 1;
    windows < CORPUS_INDEX_PAGE_WINDOW_CAP &&
    page.pageRanked.length === 0 &&
    page.stop.type === "continues" &&
    hasTimeForWindow(slowestWindowMs);
    windows += 1
  ) {
    // Each window starts where the one before it stopped.
    const { cursor } = page.stop;
    const pending = runBeforeAnswerDeadline(
      async () => await readWindow(cursor),
    );
    const read = await Result.tryPromise({
      try: async () => await pending,
      catch: (error: unknown) => error,
    });
    if (Result.isError(read) && isWindowUnread(read.error)) {
      observeFailure(read.error, {
        sink: LATER_WINDOW_UNREAD_SINK,
        ctx: { source: "corpus_index_pagination", operation: "read_window" },
      });
      return page;
    }
    const next = await pending;
    page = { ...next, scan: sumCorpusIndexScans(page.scan, next.scan) };
  }
  return page;
};

/**
 * A page addressed by offset: the cursor chain's own pages, replayed in one
 * request, and the slice of them the offset names.
 *
 * Exact by construction rather than by a property of the ranking. Each step
 * is the very page a client following cursors would read (the same window,
 * the same fixed round cap, the same cursor), asked for as many results as
 * are still missing; the chain's results do not depend on how it is cut
 * into pages, because a page that stops early has proven its order and one
 * that hits the cap shows its whole window before the window moves. So the
 * results here are the chain's results, in its order, and the cursor handed
 * on is the one the chain holds after the page's last result.
 */
const readOffsetChainPage = async <TContext>(
  options: ObservedCorpusIndexSearchPageInput<TContext>,
): Promise<ScanPage<TContext>> => {
  const { limit, parsedCursor, skip = 0 } = options;
  if (parsedCursor !== null) {
    panic("A search page is placed by its cursor or by its offset, not both");
  }
  const reach = skip + limit;
  const chain: RankedHit[] = [];
  const revisionById = new Map<string, CorpusProjectionRevision>();
  const passageCountById = new Map<string, number>();
  const passageClauseById = new Map<string, string>();
  const copyDayById = new Map<string, CorpusIndexTimeRange>();
  const scan = emptyCorpusIndexScan();
  let step: ScanPage<TContext> | null = null;
  let cursor: SearchCursor | null = null;
  for (
    let window = 0;
    window < CORPUS_INDEX_PAGE_WINDOW_CAP &&
    chain.length < reach &&
    (step === null || step.stop.type === "continues");
    window += 1
  ) {
    // Sequential by construction: each step continues from the cursor the
    // step before it ended on, exactly as the chain does.
    step = await readWindowPage({
      ...options,
      limit: reach - chain.length,
      parsedCursor: cursor,
      // Only the page's own results are highlighted, once, below.
      snippetFields: [],
      // The chain merges every step's revisions, passage counts and clauses,
      // not only its page's, so each step reads its whole ranking.
      admitLazily: false,
    });
    chain.push(...step.pageRanked);
    for (const [id, revision] of step.revisionById) {
      revisionById.set(id, revision);
    }
    for (const [id, count] of step.passageCountById) {
      passageCountById.set(id, count);
    }
    for (const [id, clause] of step.passageClauseById) {
      passageClauseById.set(id, clause);
    }
    for (const [id, day] of step.copyDayById) {
      copyDayById.set(id, day);
    }
    scan.rounds += step.scan.rounds;
    scan.passagesScanned += step.scan.passagesScanned;
    scan.indexMs += step.scan.indexMs;
    scan.earlyStopped = step.scan.earlyStopped;
    scan.roundCapHit ||= step.scan.roundCapHit;
    cursor = step.stop.type === "continues" ? step.stop.cursor : null;
  }
  if (step === null) {
    return panic("An offset page reads at least one window");
  }
  // The chain's own stop, unless the windows ran out with the chain still
  // going short of the page: that is a budget, never the end of the results.
  const stop: CorpusIndexScanStop =
    chain.length < reach && step.stop.type === "continues"
      ? { type: "budget", budget: "window" }
      : step.stop;
  const pageRanked = chain.slice(skip, reach);
  const snippets = await readPageSnippets({
    hitDispositions: options.hitDispositions,
    observer: options.observer,
    signal: options.signal,
    clauses: pageRevisionClauses({
      pageRanked,
      revisionById,
      field: options.projectionRevisionField,
      passageClauseById,
      copyDayById,
      rankedScan: options.rankedScan,
    }),
    cluster: options.cluster,
    extractId: options.extractId,
    extractSnippet: options.extractSnippet,
    indexId: options.indexId,
    query: options.query,
    snippetFields: options.snippetFields,
  });
  return {
    pageRanked,
    passed: Math.min(chain.length, skip),
    context: step.context,
    snippetById: snippets.snippetById,
    anchorIdById: snippets.anchorIdById,
    passageCountById,
    revisionById,
    passageClauseById,
    copyDayById,
    stop,
    scan: {
      ...scan,
      indexMs: scan.indexMs + snippets.indexMs,
      highlightRounds: snippets.rounds,
    },
    lexicalScores: null,
  };
};

/** A page of the position scan: by cursor, or by offset along the chain. */
const readPositionSearchPage = async <TContext>(
  options: ObservedCorpusIndexSearchPageInput<TContext>,
): Promise<ScanPage<TContext>> =>
  (options.skip ?? 0) > 0
    ? await readOffsetChainPage(options)
    : await readCursorChainPage(options);

type ScoredPassage = CorpusIndexScoredSearchResponse["hits"][number];

const compareBm25Passages = (
  left: ScoredPassage,
  right: ScoredPassage,
): number => {
  const scoreOrder = right.score - left.score;
  if (scoreOrder !== 0) {
    return scoreOrder;
  }
  for (const field of ["document_id", "anchor_id", "chunk_id"] as const) {
    const leftValue = left.fields[field];
    const rightValue = right.fields[field];
    const leftId = typeof leftValue === "string" ? leftValue : "";
    const rightId = typeof rightValue === "string" ? rightValue : "";
    if (leftId < rightId) {
      return -1;
    }
    if (leftId > rightId) {
      return 1;
    }
  }
  return 0;
};

const bm25TopScore = (hits: readonly ScoredPassage[]): number | null => {
  const topScore = hits.at(0)?.score ?? null;
  if (topScore !== null && topScore < 0) {
    panic("BM25 ratio ranking requires a nonnegative top score");
  }
  for (const { score } of hits) {
    if (topScore === null || score < 0 || score > topScore) {
      panic("BM25 ratio ranking received an invalid score");
    }
  }
  return topScore;
};

/** `stop` with its continuation, if it has one, marked as cut in `rankingMode`. */
const withRankingMode = (
  stop: CorpusIndexScanStop,
  rankingMode: CorpusIndexRankingMode,
): CorpusIndexScanStop =>
  stop.type === "continues"
    ? { type: "continues", cursor: { ...stop.cursor, rankingMode } }
    : stop;

/** A bounded candidate universe, replayed whole before grouping and paging. */
const readBm25SearchPage = async <TContext>(
  options: ObservedCorpusIndexSearchPageInput<TContext>,
): Promise<ScanPage<TContext>> => {
  const {
    hitDispositions,
    observer,
    signal,
    cluster,
    indexId,
    query,
    limit,
    order,
    parsedCursor,
    skip = 0,
    scanTransport,
    snippetFields,
    projectionRevisionField,
    extractId,
    extractSnippet,
    rankCandidates,
    scanFields,
    hitSplitFields,
  } = options;
  if (
    order.type !== "relevance" ||
    scanTransport.type !== "scored" ||
    (parsedCursor !== null && parsedCursor.windowStart !== 0)
  ) {
    panic("BM25 ranking requires a scored relevance scan in window zero");
  }
  const startedAt = performance.now();
  const round = await readScoredScanRound({
    observer,
    signal,
    cluster,
    indexId,
    query: options.rankedScan?.query ?? query,
    from: 0,
    size: CORPUS_BM25_PASSAGE_LIMIT + 1,
    scanFields: scanFieldsWith(hitSplitFields, scanFields),
  });
  const indexMs = performance.now() - startedAt;
  const topScore = bm25TopScore(round.hits);
  const cutoff = round.hits.at(CORPUS_BM25_PASSAGE_LIMIT - 1);
  const lookahead = round.hits.at(CORPUS_BM25_PASSAGE_LIMIT);
  if (
    cutoff !== undefined &&
    lookahead !== undefined &&
    cutoff.score === lookahead.score
  ) {
    // The pinned engine cannot sort text identities. A tied cutoff cannot
    // define a stable universe, so this query stays on the position path.
    if (parsedCursor !== null) {
      throw new HandlerError({ status: 400, message: "Invalid cursor" });
    }
    const page = await readPositionSearchPage({
      ...options,
      scanTransport: options.fallbackScanTransport ?? scanTransport,
    });
    page.stop = withRankingMode(page.stop, "off");
    page.scan.indexMs += indexMs;
    page.scan.rounds += 1;
    page.scan.passagesScanned += round.hits.length;
    return page;
  }
  const hits = round.hits
    .slice(0, CORPUS_BM25_PASSAGE_LIMIT)
    .toSorted(compareBm25Passages);
  const passages = appliedPassages();
  const { candidates, bestScoreById, passageClauseById, copyDayById } =
    passages;
  const carriedGroups = carriedGroupsOf(options);
  const { malformed } = recordScannedHits({
    passages,
    hits: hits.map(({ fields }) => fields),
    extractId,
    projectionRevisionField,
    hitSplitFields,
    placeOf: (position) => {
      const score = hits.at(position)?.score;
      if (topScore === null || score === undefined) {
        return panic("A nonempty BM25 universe requires a top score");
      }
      return {
        score:
          topScore === 0 ? 0 : (score / topScore) ** CORPUS_BM25_RATIO_POWER,
        position,
        bm25: score,
      };
    },
  });
  hitDispositions.record({ malformed });
  const ranking = passages.admit(
    await rankCandidates(
      candidates,
      rankingScopeOf({
        cursor: parsedCursor,
        carriedGroups,
        passages,
        unseenScoreUpperBound: options.unseenScoreUpperBound,
      }),
    ),
  );
  const windowed = windowAfterCursor(ranking.ranked, parsedCursor);
  const pageRanked = windowed.slice(skip, skip + limit);
  const last = pageRanked.at(-1);
  // The universe replays whole from window zero, so the cursor's position
  // alone keeps this page's groups behind it; exclusions it carried in stay.
  // The universe is bounded: hits past it are results no cursor reaches.
  const universeEnd: CorpusIndexScanStop =
    round.numHits > hits.length
      ? { type: "budget", budget: "universe" }
      : { type: "exhausted", groups: groupsPastWindow(carriedGroups, ranking) };
  const stop: CorpusIndexScanStop =
    windowed.length > skip + limit && last !== undefined
      ? {
          type: "continues",
          cursor: withGroups(
            {
              score: last.score,
              id: last.id,
              sort: order.type,
              windowStart: 0,
              rankingMode: "bm25-ratio",
            },
            [...carriedGroups],
          ),
        }
      : universeEnd;
  const snippets = await readPageSnippets({
    hitDispositions,
    observer,
    signal,
    clauses: pageRevisionClauses({
      pageRanked,
      revisionById: ranking.revisionById,
      field: projectionRevisionField,
      passageClauseById,
      copyDayById,
      rankedScan: options.rankedScan,
    }),
    cluster,
    extractId,
    extractSnippet,
    indexId,
    query,
    snippetFields,
  });
  return {
    pageRanked,
    passed: Math.min(windowed.length, skip),
    context: ranking.context,
    snippetById: snippets.snippetById,
    anchorIdById: snippets.anchorIdById,
    passageCountById: passages.counts(ranking.revisionById),
    revisionById: ranking.revisionById,
    passageClauseById,
    copyDayById,
    stop,
    scan: {
      rounds: 1,
      passagesScanned: hits.length,
      indexMs: indexMs + snippets.indexMs,
      earlyStopped: false,
      roundCapHit: false,
      highlightRounds: snippets.rounds,
    },
    lexicalScores: {
      topScore,
      bestScoreById,
      passageClauseById,
      nextOffset: hits.length,
      totalHits: round.numHits,
      lastScore: hits.at(-1)?.score ?? null,
    },
  };
};

const readScanPage = async <TContext>(
  options: ObservedCorpusIndexSearchPageInput<TContext>,
): Promise<ScanPage<TContext>> => {
  const cursorMode = options.parsedCursor?.rankingMode;
  if (
    cursorMode === "bm25-ratio" &&
    (options.rankingMode !== "bm25-ratio" ||
      options.parsedCursor?.windowStart !== 0)
  ) {
    throw new HandlerError({ status: 400, message: "Invalid cursor" });
  }
  const mode =
    options.parsedCursor === null
      ? (options.rankingMode ?? "off")
      : (options.parsedCursor.rankingMode ?? "off");
  switch (mode) {
    case "bm25-ratio":
      return await readBm25SearchPage(options);
    case "off": {
      const page = await readPositionSearchPage({
        ...options,
        scanTransport: options.fallbackScanTransport ?? options.scanTransport,
      });
      if (
        options.rankingMode === "bm25-ratio" ||
        options.parsedCursor?.rankingMode === "off"
      ) {
        page.stop = withRankingMode(page.stop, "off");
      }
      return page;
    }
    default:
      mode satisfies never;
      return panic("Unknown corpus ranking mode");
  }
};

/**
 * The pagination outcome each budget reports. The type admits no `complete`:
 * a scan a budget ended did not read every match.
 */
const BUDGET_PAGINATION_OUTCOME = {
  exclusion: SEARCH_PAGINATION_TRUNCATED_EXCLUSION_BUDGET,
  passage: SEARCH_PAGINATION_TRUNCATED_SCAN_BUDGET,
  round: SEARCH_PAGINATION_TRUNCATED_SCAN_BUDGET,
  window: SEARCH_PAGINATION_TRUNCATED_SCAN_BUDGET,
  universe: SEARCH_PAGINATION_TRUNCATED_SCAN_BUDGET,
} as const satisfies Record<CorpusIndexScanBudget, SearchScanTruncation>;

/**
 * Everything a caller reads about how a page ends, derived from why its scan
 * stopped. Only a stop that proves the results ended, or a cursor that goes
 * on, counts as having reached the page; every budget stop is `scan_budget`,
 * so a short or empty page it left can never read as the end of the list.
 */
export const scanPageEnd = (
  stop: CorpusIndexScanStop,
): CorpusIndexScanPageEnd => {
  switch (stop.type) {
    case "continues":
      return {
        nextCursor: stop.cursor,
        paginationOutcome: SEARCH_PAGINATION_COMPLETE,
        reach: SEARCH_PAGE_REACH.REACHED,
      };
    case "exhausted":
      return {
        nextCursor: null,
        paginationOutcome: SEARCH_PAGINATION_COMPLETE,
        reach: SEARCH_PAGE_REACH.REACHED,
      };
    case "budget":
      return {
        nextCursor: null,
        paginationOutcome: BUDGET_PAGINATION_OUTCOME[stop.budget],
        reach: SEARCH_PAGE_REACH.SCAN_BUDGET,
      };
    default:
      stop satisfies never;
      return panic("Unhandled scan stop");
  }
};

const settleScanPage = <TContext>(
  page: ScanPage<TContext>,
): CorpusIndexSearchPageResult<TContext> => {
  const end = scanPageEnd(page.stop);
  return {
    ...page,
    ...end,
    paginationOutcome: searchPageOutcome({
      hitCount: page.pageRanked.length,
      nextCursor: end.nextCursor,
      outcome: end.paginationOutcome,
    }),
  };
};

/**
 * Two reads answered as one page, the second's hits after the first's: what
 * both read for their hits, both scans' cost, and the second's stop, which is
 * where the page continues. The outcome is read off the joined page, so a
 * second read that found nothing to show beside the first's hits does not
 * make the page an empty one.
 */
export const joinScanPages = <TContext>(
  first: CorpusIndexSearchPageResult<TContext>,
  second: CorpusIndexSearchPageResult<TContext>,
): CorpusIndexSearchPageResult<TContext> =>
  settleScanPage({
    ...second,
    pageRanked: [...first.pageRanked, ...second.pageRanked],
    passed: first.passed + second.passed,
    snippetById: new Map([...first.snippetById, ...second.snippetById]),
    anchorIdById: new Map([...first.anchorIdById, ...second.anchorIdById]),
    passageCountById: new Map([
      ...first.passageCountById,
      ...second.passageCountById,
    ]),
    revisionById: new Map([...first.revisionById, ...second.revisionById]),
    passageClauseById: new Map([
      ...first.passageClauseById,
      ...second.passageClauseById,
    ]),
    copyDayById: new Map([...first.copyDayById, ...second.copyDayById]),
    scan: sumCorpusIndexScans(first.scan, second.scan),
  });

const readObservedCorpusIndexSearchPage = async <TContext>(
  options: ObservedCorpusIndexSearchPageInput<TContext>,
): Promise<CorpusIndexSearchPageResult<TContext>> =>
  settleScanPage(await readScanPage(options));

export const readCorpusIndexSearchPage = async <TContext>(
  options: CorpusIndexSearchPageInput<TContext>,
): Promise<CorpusIndexSearchPageResult<TContext>> => {
  if (options.parsedCursor !== null && options.excludedGroups !== undefined) {
    return panic("A cursor carries its own excluded groups");
  }
  const hitDispositions =
    options.hitDispositions ?? createCorpusHitDispositionCounter();
  const page = await readObservedCorpusIndexSearchPage({
    ...options,
    hitDispositions,
  });
  if (options.hitDispositions === undefined) {
    reportCorpusHitDispositions({ counts: hitDispositions.snapshot() });
  }
  return page;
};
