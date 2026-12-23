import { panic, Result, TaggedError } from "better-result";

import { parseIntegerToken } from "@stll/agent-input/numeric-token";
import {
  observeRegistryRequest,
  type RegistryRequestObservation,
} from "@stll/business-registries/shared/request-observer";
import { maxOf, minOf } from "@stll/collections";
import type { FetchWithTimeoutInit } from "@stll/fetch";
import { readCappedBytes } from "@stll/skills/streaming";
import { Temporal } from "@stll/time";

import { envBase } from "@/api/env-base";
import {
  corpusEngineAnswerOf,
  corpusEngineMultiSearchAnswerOf,
  reportCorpusEngineAnswer,
} from "@/api/lib/legal-search/corpus-engine-answer";
import type { QuickwitCluster } from "@/api/lib/legal-search/corpus-generation-contract";
import {
  type CorpusSearchAdmission,
  type CorpusSearchAdmissionGate,
  createCorpusSearchAdmission,
  reportCorpusAdmissionWait,
} from "@/api/lib/legal-search/corpus-index-admission";
import {
  CORPUS_FINAL_INDEX_INDEXING_DEFAULT,
  type CorpusIndexConfig,
} from "@/api/lib/legal-search/corpus-index-config";
import {
  classifyCorpusIndexIngestAnswer,
  type CorpusIndexIngestOutcome,
  type CorpusIndexIngestSchedule,
  sendCorpusIndexIngestRetryingRefusals,
  SYSTEM_CORPUS_INDEX_INGEST_SCHEDULE,
} from "@/api/lib/legal-search/corpus-index-ingest-refusal";
import {
  CORPUS_INDEX_Q09_INGEST_TOPOLOGY_ENV,
  type CorpusIndexIngestTopology,
} from "@/api/lib/legal-search/corpus-index-ingest-topology";
import type { CorpusProjectionDeleteRequest } from "@/api/lib/legal-search/corpus-index-projection-delete-batch";
import { CORPUS_INDEX_INCARNATION_MAX_LENGTH } from "@/api/lib/legal-search/corpus-index-route-proof-contract";
import {
  getPublicReadSignal,
  withPublicReadIo,
} from "@/api/lib/legal-search/public-read-timeout-context";
import { LIMITS } from "@/api/lib/limits";
import {
  requestBoundedTimeout,
  requestBudgetExpiry,
} from "@/api/lib/load/request-latency-budget";
import { logger } from "@/api/lib/observability/logger";
import { rebuildResponse } from "@/api/lib/observability/server-error-answer";
import { isRecord } from "@/api/lib/type-guards";

/**
 * Thin lazy HTTP client over corpus index's REST API. Built on first use
 * (no import-time side effects); every call has a timeout and returns a
 * typed Result. corpus index is purely the lexical first stage — the
 * citation-authority blend happens in the rerank util, not here.
 */

type CorpusIndexErrorRejection = "definite" | "unknown" | "transient";

/**
 * Whether the engine was there to answer. `unreachable` is a request that
 * never got an answer (refused or reset connection, failed DNS lookup, its
 * own timeout expiring) or one a gateway in front of the engine answered for
 * it (502, 503, 504): the index is down or scaled away, and the same request
 * can succeed once it is back. `index_missing` is the engine answering that
 * the index the request named does not exist on the cluster: every path this
 * client sends to is a Stella-built route naming the index, so a 404 from the
 * engine means the index, not the route, and the same request succeeds once
 * the index is created. `budget_expired` is the latency budget of the request
 * being served (an MCP tool call) running out before the engine answered: the
 * engine may be up and merely slower than the caller can wait, so it is the
 * caller's timeout, never an outage; its cause is the budget's own
 * `TimeoutError` (`requestBudgetExpiry`). `caller_aborted` is the signal the
 * caller passed ending the request: whoever asked stopped waiting, which says
 * nothing of the engine. `listing_changed` is the split list changing on every
 * pass of one settlement read, as it does while the engine replaces splits:
 * every response was read, and the same read succeeds once the list holds
 * still. `answered` is everything else, including a response this client could
 * not read, which no retry fixes.
 */
type CorpusIndexErrorReach =
  | "answered"
  | "listing_changed"
  | "unreachable"
  | "index_missing"
  | "budget_expired"
  | "caller_aborted";

/**
 * What a failed exchange says of the engine itself. `budget_expired` is named
 * only by `corpusIndexBudgetExpiry`, which carries the budget's own expiry,
 * so no failure reads as the budget's without the budget's evidence.
 */
type EngineReach = Exclude<
  CorpusIndexErrorReach,
  "budget_expired" | "caller_aborted" | "listing_changed"
>;

/**
 * Why an ES-compatible answer the engine sent with a 200 cannot be read as
 * whole: it names no shard count, it timed out, a shard (split) failed, or an
 * aggregation it was asked for is absent. Each would otherwise read as an
 * exact answer that is short.
 */
export const CORPUS_INDEX_INCOMPLETE_ANSWER = {
  missingShards: "missing_shards",
  timedOut: "timed_out",
  shardFailure: "shard_failure",
  missingAggregation: "missing_aggregation",
} as const;

export type CorpusIndexIncompleteAnswer =
  (typeof CORPUS_INDEX_INCOMPLETE_ANSWER)[keyof typeof CORPUS_INDEX_INCOMPLETE_ANSWER];

export class CorpusIndexError extends TaggedError("CorpusIndexError")<{
  message: string;
  status?: number | undefined;
  cause?: unknown;
  rejection: CorpusIndexErrorRejection;
  reach: CorpusIndexErrorReach;
  /** Set when the engine answered, but not with a whole answer. */
  incompleteAnswer?: CorpusIndexIncompleteAnswer | undefined;
}> {
  constructor(input: {
    message: string;
    status?: number | undefined;
    cause?: unknown;
    rejection?: CorpusIndexErrorRejection | undefined;
    reach?: CorpusIndexErrorReach | undefined;
    incompleteAnswer?: CorpusIndexIncompleteAnswer | undefined;
  }) {
    super({
      ...input,
      rejection: input.rejection ?? "unknown",
      reach: input.reach ?? "answered",
    });
  }
}

/**
 * The statuses a gateway answers with while the engine behind it is gone. An
 * ingest the engine itself refused with 503 before persisting anything is
 * read apart from these (`classifyCorpusIndexIngestAnswer`).
 */
const UNREACHABLE_HTTP_STATUSES: ReadonlySet<number> = new Set([502, 503, 504]);

/** The status the engine answers a request naming an absent index with. */
const INDEX_MISSING_HTTP_STATUS = 404;

const reachForHttpStatus = (status: number): CorpusIndexErrorReach => {
  if (UNREACHABLE_HTTP_STATUSES.has(status)) {
    return "unreachable";
  }
  return status === INDEX_MISSING_HTTP_STATUS ? "index_missing" : "answered";
};

/**
 * The one reading of "the search index is unavailable" every caller shares,
 * so a search route, a tool and a test cannot each draw the line elsewhere.
 * An engine that could not be reached and an index the engine does not hold
 * are both a state of the deployment, not of the request: the same request
 * succeeds once the index is back.
 */
export const isCorpusIndexUnavailable = (error: CorpusIndexError): boolean => {
  switch (error.reach) {
    case "unreachable":
    case "index_missing":
      return true;
    case "answered":
    case "listing_changed":
    case "budget_expired":
    case "caller_aborted":
      return false;
    default:
      error.reach satisfies never;
      return panic(`Unhandled corpus index reach: ${String(error.reach)}`);
  }
};

/**
 * Mirrors Quickwit's default ingest `content_length_limit`; our node config
 * does not set this option.
 */
export const CORPUS_INDEX_ENGINE_INGEST_MAX_BYTES = 10 * 1024 * 1024;

export const CORPUS_INDEX_SEARCH_TIMEOUT_MS = 30_000;

/**
 * How the engine serializes a search response body. Its own default is
 * `pretty_json`, so every hit arrives indented: a newline, the nesting indent,
 * and a space after each colon, for every field of every hit. A scan round
 * reaching a few hundred passages pays that on all of them, and the parsed
 * value is identical either way.
 *
 * The search endpoint has no way to return fewer fields per hit. Quickwit
 * 0.9's `SearchRequestQueryString` declares `deny_unknown_fields` and its whole
 * surface is query / aggs / search_field / snippet_fields / start_timestamp /
 * end_timestamp / max_hits / start_offset / format / sort_by / count_all /
 * allow_failed_splits. A hit is therefore the full stored document, and the
 * body format is the only width this client controls.
 */
const SEARCH_RESPONSE_FORMAT = "json";

/**
 * Upload allowance in front of the engine's commit wait. Under `wait_for` the
 * engine starts that wait only once the NDJSON upload has finished.
 */
const CORPUS_INDEX_INGEST_UPLOAD_BUDGET_MS = 60_000;

/**
 * Whole-request budget for a `wait_for` ingest into an index whose
 * `commit_timeout_secs` is `commitTimeoutSecs`: the engine holds the response
 * until its commit timer publishes the split. A client that gives up first
 * turns a commit that did happen into a batch the caller retries.
 */
export const corpusIndexCommittedIngestTimeoutMs = (
  commitTimeoutSecs: number,
): number => {
  if (!Number.isSafeInteger(commitTimeoutSecs) || commitTimeoutSecs <= 0) {
    return panic(`Invalid corpus index commit timeout: ${commitTimeoutSecs}`);
  }
  return commitTimeoutSecs * 1000 + CORPUS_INDEX_INGEST_UPLOAD_BUDGET_MS;
};

/**
 * Whole-attempt budget for a queued (`auto`) final-generation ingest: the
 * upload allowance alone, since the engine answers once the documents are in
 * its write-ahead log and holds no commit wait. Refusal retries come out of
 * it (`sendCorpusIndexIngestRetryingRefusals`), so the last send still keeps
 * half the allowance. An append's lease and start margin are counted from it
 * (`CORPUS_PROJECTION_APPEND_START_MARGIN_MS`).
 */
export const CORPUS_INDEX_QUEUED_INGEST_TIMEOUT_MS =
  CORPUS_INDEX_INGEST_UPLOAD_BUDGET_MS;

/**
 * Whole-request budget for the compatible `ingestBatch`, which does not name
 * its index's commit window: sized for the window the generations through v7
 * were created with.
 */
export const CORPUS_INDEX_INGEST_TIMEOUT_MS =
  corpusIndexCommittedIngestTimeoutMs(
    CORPUS_FINAL_INDEX_INDEXING_DEFAULT.commitTimeoutSecs,
  );
const ADMIN_TIMEOUT_MS = 30_000;
/**
 * Tighter than search: aggregations serve page chrome (facet counts), so a
 * slow engine must give up well inside the page's own budget rather than
 * hold the request open for the full search timeout.
 */
export const CORPUS_INDEX_AGGREGATION_TIMEOUT_MS = 10_000;
const SPLIT_PAGE_SIZE = 1000;
const MAX_SETTLEMENT_SPLITS = 10_000;
const MAX_SETTLEMENT_SCAN_PASSES = 3;
const SETTLEMENT_SCAN_TIMEOUT_MS = 60_000;
/**
 * Both split states a targeted revision can be in. A staged split is either
 * an indexer split the engine has not published yet or a merge output waiting
 * to replace its inputs; leaving it out would prove a delete against a
 * snapshot the index is about to replace.
 */
const SETTLEMENT_SPLIT_STATE_VALUES = ["Published", "Staged"] as const;
const SETTLEMENT_SPLIT_STATES = SETTLEMENT_SPLIT_STATE_VALUES.join(",");
/** Quickwit stamps split and delete-task instants in whole seconds. */
const METASTORE_TIMESTAMP_UNIT_MS = 1000;

/**
 * What "the engine accepted this batch" is allowed to mean.
 *
 * `auto` returns as soon as the documents are buffered for indexing, so
 * an indexer that dies inside the commit window loses them. That is
 * survivable for a bulk build, whose completeness is verified against a
 * census afterwards, and not survivable for the steady-state path: there
 * the acceptance is what lets the caller mark the row indexed in
 * Postgres, and the row is then neither missing nor stale, so nothing
 * ever selects it again. `wait_for` holds the response until the split
 * is published, which makes the acceptance mean durability.
 *
 * A caller that persists an `auto` acceptance therefore owes two things:
 * a census that can still find documents the commit window lost, and a
 * publish fence, because the documents stay invisible to search and to
 * delete-by-query until the engine's own commit timer fires.
 */
export const CORPUS_INDEX_COMMIT = {
  /** Buffered for indexing. Needs a census and a publish fence behind it. */
  auto: "auto",
  /** Published as a split. Acceptance means durability at that instant. */
  waitFor: "wait_for",
} as const;

type CorpusIndexCommitMode =
  (typeof CORPUS_INDEX_COMMIT)[keyof typeof CORPUS_INDEX_COMMIT];

type CorpusIndexQueuedIngestInput = {
  indexId: string;
  ndjson: string;
  observer: RegistryRequestObservation;
};

/** A half-open range over the index's timestamp field, in epoch seconds. */
export type CorpusIndexTimeRange = { start: number; end: number };

type CorpusIndexSearchInput = {
  observer: RegistryRequestObservation;
  indexId: string;
  /** Full corpus index query string, including any field:value filter clauses. */
  query: string;
  maxHits: number;
  startOffset?: number | undefined;
  /**
   * `sort_by` value, e.g. `_score` for BM25 (descending). Without it the
   * engine returns hits in document-id order, not relevance order.
   */
  sortBy?: string | undefined;
  snippetFields?: string[] | undefined;
  /** Filters the hits, and lets the engine skip every split outside it. */
  timeRange?: CorpusIndexTimeRange | undefined;
  /** Remaining whole-request budget when several searches share a deadline. */
  timeoutMs?: number | undefined;
  signal?: AbortSignal | undefined;
};

export type CorpusIndexAggregateInput = {
  observer: RegistryRequestObservation;
  indexId: string;
  /** Full corpus index query string the aggregation runs over. */
  query: string;
  /** Fixed generation scope; missing fields match nothing on legacy indexes. */
  filter?: string | undefined;
  /** Engine-native aggregation request, keyed by aggregation name. */
  aggs: Record<string, unknown>;
  timeoutMs?: number | undefined;
  signal?: AbortSignal | undefined;
};

/**
 * The engine's `aggregations` object, one entry per requested name. Left
 * unparsed here: bucket shape is per aggregation kind, so the caller that
 * asked for a shape is the one that can validate it.
 */
export type CorpusIndexAggregations = Record<string, unknown>;

/**
 * An aggregation's query on the ES-compatible endpoint. A filter narrows the
 * documents beside the query, in a clause of its own, so neither string is
 * parsed into the other.
 */
const aggregationQueryDsl = (query: string, filter: string | undefined) => {
  const matching = {
    query_string: { query, default_operator: "AND" },
  };
  return filter === undefined
    ? matching
    : {
        bool: {
          must: [matching],
          filter: [
            {
              query_string: {
                query: filter,
                default_operator: "AND",
                lenient: true,
              },
            },
          ],
        },
      };
};

/** One search of an aggregation batch, as `aggregate` takes it. */
export type CorpusIndexBatchedAggregation = {
  /** Full corpus index query string the aggregation runs over. */
  query: string;
  /** Engine-native aggregation request, keyed by aggregation name. */
  aggs: Record<string, unknown>;
};

export type CorpusIndexAggregateBatchInput<
  TAggregation extends CorpusIndexBatchedAggregation,
> = {
  observer: RegistryRequestObservation;
  indexId: string;
  aggregations: readonly TAggregation[];
  /** Applied to every search of the batch, as `aggregate` applies it to one. */
  filter?: string | undefined;
  timeoutMs?: number | undefined;
  signal?: AbortSignal | undefined;
};

/**
 * One batched aggregation with the engine's answer to it. The caller's own
 * aggregation comes back beside the answer, so nothing pairs them by place.
 */
type CorpusIndexBatchedAnswer<TAggregation> = {
  aggregation: TAggregation;
  answer: Result<CorpusIndexAggregations, CorpusIndexError>;
};

export type CorpusIndexHit = Record<string, unknown>;

type CorpusIndexSearchResponse = {
  numHits: number;
  hits: CorpusIndexHit[];
  snippets: Record<string, unknown>[];
};

/**
 * A best-first read of the engine's ES-compatible endpoint. It returns the
 * same `_score` order the native search does for the same query string, and
 * it can do two things that one cannot: project each hit to named stored
 * fields, and report the BM25 score beside the hit.
 */
/**
 * A scored read's query as ES DSL rather than a query string: what a ranking
 * needs when scope must filter without scoring (`filter`) and words must
 * count toward `minimum_should_match` (`corpus-ranked-decision-query.ts`).
 */
export type CorpusIndexQueryDsl = {
  type: "dsl";
  query: Readonly<Record<string, unknown>>;
};

type CorpusIndexScoredSearchInput = {
  observer: RegistryRequestObservation;
  indexId: string;
  /**
   * Full corpus index query string, read exactly as `search` reads it, or a
   * DSL query sent as given.
   */
  query: string | CorpusIndexQueryDsl;
  /** Rank of the first hit returned. */
  from: number;
  size: number;
  /** Stored fields each hit carries; nothing else of the document is sent. */
  fields: readonly string[];
  /**
   * Fields every hit must carry. A hit without one of them is a malformed
   * response, not a hit to skip: a reader that skipped it would still count it
   * as read and could answer a short page while the engine reports matches.
   */
  requiredFields: readonly string[];
  timeoutMs?: number | undefined;
  signal?: AbortSignal | undefined;
};

type CorpusIndexScoredHit = {
  /** The hit's stored fields, limited to the requested ones. */
  fields: CorpusIndexHit;
  /** BM25 of the hit under the query. */
  score: number;
};

export type CorpusIndexScoredSearchResponse = {
  numHits: number;
  hits: CorpusIndexScoredHit[];
};

const STORED_FIELD_NAME = /^[A-Za-z_][A-Za-z0-9_.]*$/u;

/**
 * The ES-compatible endpoint answers HTTP 200 with the splits it could read
 * when one fails (`allow_partial_search_results` defaults to true there,
 * unlike the native endpoint's `allow_failed_splits`). A ranking or a count
 * missing a split is a short answer that looks whole, so every ES read asks
 * for failure instead, and every ES answer is checked for failed shards too.
 */
export const STRICT_ELASTIC_READ = "allow_partial_search_results=false";

/**
 * Whether an ES-compatible answer reports a shard (split) it could not read.
 * A missing `_shards` is not proof of failure; a count above zero is.
 */
export const elasticAnswerHasFailedShards = (response: unknown): boolean => {
  const shards = isRecord(response) ? response["_shards"] : undefined;
  if (!isRecord(shards)) {
    return false;
  }
  const failed = shards["failed"];
  return typeof failed !== "number" || failed !== 0;
};

/**
 * The request a scored read sends.
 *
 * `default_operator` is AND because that is what the native endpoint applies
 * to the same query string; the ES-compatible default is OR, which would widen
 * every juxtaposed pair of terms into a disjunction. The sort is spelled out
 * so the score arrives in each hit's `sort` value, and the hit count is
 * tracked exactly because the scan decides whether to continue from it.
 */
export const corpusIndexScoredSearchRequest = ({
  indexId,
  query,
  from,
  size,
  fields,
  requiredFields,
}: CorpusIndexScoredSearchInput): {
  path: string;
  body: Record<string, unknown>;
} => {
  if (fields.length === 0) {
    panic("A scored corpus search must name the fields it reads");
  }
  for (const field of requiredFields) {
    if (!fields.includes(field)) {
      panic(`A scored corpus search requires ${field} without reading it`);
    }
  }
  for (const field of fields) {
    if (!STORED_FIELD_NAME.test(field)) {
      panic(`Invalid stored field name for a scored search: ${field}`);
    }
  }
  return {
    path: `/api/v1/_elastic/${indexId}/_search?_source_includes=${fields.join(",")}&${STRICT_ELASTIC_READ}`,
    body: {
      query:
        typeof query === "string"
          ? { query_string: { query, default_operator: "AND" } }
          : query.query,
      from,
      size,
      sort: [{ _score: { order: "desc" } }],
      track_total_hits: true,
    },
  };
};

const scoreOfScoredHit = (hit: Record<string, unknown>): number | null => {
  const sort = hit["sort"];
  const fromSort: unknown = Array.isArray(sort) ? sort.at(0) : undefined;
  const score = typeof fromSort === "number" ? fromSort : hit["_score"];
  return typeof score === "number" && Number.isFinite(score) ? score : null;
};

/**
 * Null when the body is not the shape the endpoint documents, including a hit
 * whose `_source` is missing or null, or lacks one of `requiredFields`.
 */
export const parseCorpusIndexScoredSearchResponse = (
  response: unknown,
  requiredFields: readonly string[],
): CorpusIndexScoredSearchResponse | null => {
  if (elasticAnswerHasFailedShards(response)) {
    return null;
  }
  const outer = isRecord(response) ? response["hits"] : undefined;
  if (!isRecord(outer)) {
    return null;
  }
  const total = outer["total"];
  const numHits = isRecord(total) ? total["value"] : undefined;
  const rawHits = parseRecordArray(outer["hits"]);
  if (
    typeof numHits !== "number" ||
    !Number.isFinite(numHits) ||
    numHits < 0 ||
    rawHits === null
  ) {
    return null;
  }
  const hits: CorpusIndexScoredHit[] = [];
  for (const hit of rawHits) {
    const source = hit["_source"];
    const score = scoreOfScoredHit(hit);
    if (
      !isRecord(source) ||
      score === null ||
      requiredFields.some(
        (field) => source[field] === undefined || source[field] === null,
      )
    ) {
      return null;
    }
    hits.push({ fields: source, score });
  }
  return { numHits, hits };
};

/**
 * Durable identity of one asynchronous engine deletion.
 *
 * Quickwit applies delete tasks to published splits after accepting the
 * request. Retaining the returned opstamp is the bounded proof boundary;
 * discarding it forces operators to list the engine's ever-growing task log.
 */
export type CorpusIndexDeleteTask = {
  opstamp: number;
  /**
   * The metastore's own creation instant for the task, at its second
   * precision. Read from the engine rather than from this process's clock:
   * it is compared against split publish timestamps issued by the same
   * metastore, and a local instant would put clock skew inside that
   * comparison.
   */
  createdAt: Temporal.Instant;
};

type CorpusIndexDeleteSettlementTask = {
  requiredOpstamp: number;
  /**
   * The delete task's metastore creation instant, for a caller that retained
   * it. A split first published after that instant is excluded from the
   * proof; `null` keeps every observed split in it.
   */
  deleteCreatedAt: Temporal.Instant | null;
};

type CorpusIndexDeleteSettlementsInput = {
  observer: RegistryRequestObservation;
  indexId: string;
  /** Delete tasks of this one index, all judged against one split read. */
  tasks: readonly CorpusIndexDeleteSettlementTask[];
};

/**
 * Whether the engine applies delete tasks to a split yet. Quickwit applies
 * them to mature splits only; an immature split matures at `maturesAt`, its
 * creation instant plus the merge policy's maturation period, in the
 * metastore's whole seconds.
 */
type CorpusIndexSplitMaturity =
  { type: "mature" } | { type: "immature"; maturesAt: Temporal.Instant };

/** One split's delete progress, as the pass a settlement is judged on read it. */
export type CorpusIndexSettlementSplit = {
  splitId: string;
  state: (typeof SETTLEMENT_SPLIT_STATE_VALUES)[number];
  /** The highest delete-task opstamp the split has had applied. */
  appliedOpstamp: number;
  /** Null while the split has never been published. */
  publishedAt: Temporal.Instant | null;
  maturity: CorpusIndexSplitMaturity;
};

export type CorpusIndexDeleteSettlement = {
  requiredOpstamp: number;
  /**
   * Splits the proof stands on: published no later than the delete task, or
   * not published yet.
   */
  provingSplits: number;
  /**
   * Splits first published after the delete task. They are outside the proof,
   * and counting them keeps a stalled-settlement diagnostic readable.
   */
  excludedSplits: number;
  laggingSplits: number;
  minAppliedOpstamp: number | null;
  settled: boolean;
  /** The proving splits still below the required opstamp, `laggingSplits` of them. */
  laggingProvingSplits: readonly CorpusIndexSettlementSplit[];
  /**
   * Excluded splits still below the required opstamp. They hold no targeted
   * revision of their own, but a merge output or a split from an indexing
   * run that started before the task can carry one, and the engine applies
   * the task to them like to any other split. A split the task can never
   * reach was created after it, so its opstamp is at or above the task's.
   */
  laggingExcludedSplits: readonly CorpusIndexSettlementSplit[];
};

export type CorpusIndexDeleteSettlementRead = Result<
  CorpusIndexDeleteSettlement,
  CorpusIndexError
>;

/**
 * Result of checking one immutable manifest against its physical index. Each
 * is what the engine answered; a configuration that could not be read is the
 * call's error instead, and says nothing about the index.
 */
type CorpusIndexConfigAttestation =
  | { status: "missing" }
  | { status: "matching"; indexUri: string }
  /** `path` names the first setting that differs, as `$.doc_mapping.mode`. */
  | { status: "different"; path: string };

/**
 * Where one index's ingest shards stand, by shard id. A position is the
 * engine's record offset in the shard's write-ahead log; `published` is
 * `Infinity` for a closed shard that has published all it will ever hold.
 */
export type CorpusIndexShardPositions = {
  /** The last position each shard the metastore lists has published. */
  published: ReadonlyMap<string, number>;
  /** The last position the ingesters have written to each shard. */
  written: ReadonlyMap<string, number>;
};

/**
 * - `known`: every listed shard still publishing has a written position from
 *   an ingester that answered.
 * - `unknown`: the positions could not be read whole: a request failed, an
 *   answer had another shape, or a shard still publishing had no ingester
 *   answer for it (an ingester the engine's fan-out left out). Nothing may be
 *   concluded from a partial read.
 */
export type CorpusIndexShardPositionsRead =
  | { type: "known"; positions: CorpusIndexShardPositions }
  | {
      type: "unknown";
      reason: "unreadable" | "malformed" | "unwritten_shard" | "stale_debug";
      message: string;
    };

export type CorpusIndexPublishedSplitCount = {
  indexId: string;
  publishedSplits: number;
};

/**
 * Which incarnation of an index id the engine holds now. The engine gives
 * every index it creates a fresh uid (`index_uid`, the id plus a ULID), so
 * an index deleted and created again under the same id, or restored from
 * another metastore, never reads as the one an earlier read saw.
 */
export type CorpusIndexIncarnation =
  { type: "missing" } | { type: "present"; incarnation: string };

type CorpusIndexPublishedSplitCountsInput = {
  includes: (indexId: string) => boolean;
  observer: RegistryRequestObservation;
  /** Ends every read of the census at once, so slow indexes share one budget. */
  signal?: AbortSignal | undefined;
};

export type CorpusIndexClient = {
  createIndex: (
    config: CorpusIndexConfig,
    observer: RegistryRequestObservation,
  ) => Promise<Result<void, CorpusIndexError>>;
  deleteIndex: (
    indexId: string,
    observer: RegistryRequestObservation,
  ) => Promise<Result<void, CorpusIndexError>>;
  indexExists: (
    indexId: string,
    observer: RegistryRequestObservation,
  ) => Promise<Result<boolean, CorpusIndexError>>;
  /** The incarnation of `indexId` the search endpoint reads now. */
  readIndexIncarnation: (
    indexId: string,
    observer: RegistryRequestObservation,
  ) => Promise<Result<CorpusIndexIncarnation, CorpusIndexError>>;
  /**
   * Read where an index's ingest shards stand: the published positions from
   * the metastore's shard listing, the written ones from the engine's
   * cluster-wide debug view, which the engine test tier binds to the pinned
   * image (`corpus-late-publication-suite.ts`).
   */
  readIngestShardPositions: (input: {
    indexId: string;
    observer: RegistryRequestObservation;
  }) => Promise<CorpusIndexShardPositionsRead>;
  /**
   * Published split count of each index the predicate admits, from the search
   * endpoint, which answers while the build lane is parked.
   */
  readPublishedSplitCounts: (
    input: CorpusIndexPublishedSplitCountsInput,
  ) => Promise<Result<CorpusIndexPublishedSplitCount[], CorpusIndexError>>;
  /**
   * Read the engine's materialized config and compare every manifest-pinned
   * value. Quickwit adds defaults and a random doc-mapping UID to the GET
   * response, so raw-object equality is not a valid contract check.
   */
  attestIndexConfig: (
    config: CorpusIndexConfig,
    observer: RegistryRequestObservation,
  ) => Promise<Result<CorpusIndexConfigAttestation, CorpusIndexError>>;
  /**
   * `commit` is required rather than defaulted: the difference between
   * the two modes is whether the caller may persist the acceptance, and
   * a default would let a new call site inherit the wrong one silently.
   */
  ingestBatch: (
    indexId: string,
    ndjson: string,
    commit: CorpusIndexCommitMode,
    observer: RegistryRequestObservation,
  ) => Promise<Result<void, CorpusIndexError>>;
  /**
   * Final-generation append that returns once the engine holds the
   * documents in its write-ahead log, with an exact V2 receipt. A refusal that
   * persisted nothing is sent again inside
   * `CORPUS_INDEX_QUEUED_INGEST_TIMEOUT_MS`. The caller owns the publish fence every observer of the acceptance needs and
   * the census that finds documents a lost write-ahead log never published.
   */
  ingestQueuedBatch: (
    input: CorpusIndexQueuedIngestInput,
  ) => Promise<CorpusIndexIngestOutcome>;
  search: (
    input: CorpusIndexSearchInput,
  ) => Promise<Result<CorpusIndexSearchResponse, CorpusIndexError>>;
  /** `_score` order with scores and projected fields; see the input type. */
  scoredSearch: (
    input: CorpusIndexScoredSearchInput,
  ) => Promise<Result<CorpusIndexScoredSearchResponse, CorpusIndexError>>;
  aggregate: (
    input: CorpusIndexAggregateInput,
  ) => Promise<Result<CorpusIndexAggregations, CorpusIndexError>>;
  /**
   * Several aggregations sent as one multi-search: one engine slot and one
   * round trip, unless the body limit splits the batch. Every aggregation
   * comes back with its own answer, each failing on its own; a request that
   * failed as a whole fails every aggregation it carried.
   */
  aggregateBatch: <TAggregation extends CorpusIndexBatchedAggregation>(
    input: CorpusIndexAggregateBatchInput<TAggregation>,
  ) => Promise<CorpusIndexBatchedAnswer<TAggregation>[]>;
  /**
   * Create one engine delete task. Only a request the cleanup claim made
   * reaches it (`CorpusProjectionDeleteRequest`): the engine's cost grows
   * with its open tasks, so deletes are coalesced, not sent one by one.
   */
  deleteByQuery: (
    request: CorpusProjectionDeleteRequest,
    observer: RegistryRequestObservation,
  ) => Promise<Result<CorpusIndexDeleteTask, CorpusIndexError>>;
  /**
   * One settlement per task, in task order, from one shared read of the
   * index's split list. A failed read fails the call; a task whose own proof
   * cannot settle fails alone.
   */
  readDeleteSettlements: (
    input: CorpusIndexDeleteSettlementsInput,
  ) => Promise<Result<CorpusIndexDeleteSettlementRead[], CorpusIndexError>>;
};

type CorpusIndexEndpointEnv =
  "CORPUS_INDEX_Q09_ENDPOINT" | "CORPUS_INDEX_Q09_SEARCH_ENDPOINT";

type CorpusIndexClusterConfig = {
  mutationEnv: CorpusIndexEndpointEnv;
  searchEnv: CorpusIndexEndpointEnv;
  ingestTopologyEnv: typeof CORPUS_INDEX_Q09_INGEST_TOPOLOGY_ENV;
};

export const CORPUS_INDEX_CLUSTER_CONFIG = {
  q09: {
    mutationEnv: "CORPUS_INDEX_Q09_ENDPOINT",
    searchEnv: "CORPUS_INDEX_Q09_SEARCH_ENDPOINT",
    ingestTopologyEnv: CORPUS_INDEX_Q09_INGEST_TOPOLOGY_ENV,
  },
} as const satisfies Record<QuickwitCluster, CorpusIndexClusterConfig>;

/**
 * The deployment's ingest topology, read when an ingest is sent: a process
 * that appends without stating it fails loudly instead of guessing whether a
 * refusal persisted nothing (`classifyCorpusIndexIngestAnswer`).
 */
const ingestTopology = (
  cluster: QuickwitCluster,
): CorpusIndexIngestTopology => {
  const { ingestTopologyEnv } = CORPUS_INDEX_CLUSTER_CONFIG[cluster];
  return (
    envBase[ingestTopologyEnv] ??
    panic(
      `${ingestTopologyEnv} is required for ${cluster} corpus index ingests`,
    )
  );
};

const mutationBaseUrl = (cluster: QuickwitCluster): string => {
  const { mutationEnv } = CORPUS_INDEX_CLUSTER_CONFIG[cluster];
  const value = envBase[mutationEnv];
  if (value === undefined || value.length === 0) {
    panic(`${mutationEnv} is required for ${cluster} corpus index mutations`);
  }
  return value.replace(/(?<!\/)\/+$/u, "");
};

/** The configured search endpoint, or null when neither env names one. */
export const readCorpusIndexSearchBaseUrl = (
  cluster: QuickwitCluster,
): string | null => {
  const { mutationEnv, searchEnv } = CORPUS_INDEX_CLUSTER_CONFIG[cluster];
  const value = envBase[searchEnv] ?? envBase[mutationEnv];
  if (value === undefined || value.length === 0) {
    return null;
  }
  return value.replace(/(?<!\/)\/+$/u, "");
};

const searchBaseUrl = (cluster: QuickwitCluster): string => {
  const value = readCorpusIndexSearchBaseUrl(cluster);
  if (value === null) {
    const { mutationEnv, searchEnv } = CORPUS_INDEX_CLUSTER_CONFIG[cluster];
    panic(`${searchEnv} or ${mutationEnv} is required for ${cluster} search`);
  }
  return value;
};

/**
 * The client's one outbound boundary: every request is a Stella-built path
 * on one of the configured corpus index cluster URLs.
 */
type CorpusFetchOptions<T> = {
  baseUrl: string;
  path: string;
  init: FetchWithTimeoutInit;
  observer: RegistryRequestObservation;
  consume: (response: Response) => T | Promise<T>;
};

const fetchCorpusIndex = async <T>({
  baseUrl,
  path,
  init,
  observer,
  consume,
}: CorpusFetchOptions<T>): Promise<T> =>
  await withPublicReadIo("corpus-index", async (io) => {
    init.signal?.throwIfAborted();
    observeRegistryRequest(observer);
    return await io.fetch(
      // oxlint-disable-next-line require-safe-outbound-target/require-safe-outbound-target -- baseUrl is one of the configured corpus index cluster URLs; path is Stella-built
      `${baseUrl}${path}`,
      init,
      consume,
    );
  });

/** Liveness response after its network body has settled. */
export const probeCorpusIndexSearchLiveness = async (
  cluster: QuickwitCluster,
  timeoutMs: number,
  observer: RegistryRequestObservation,
): Promise<Response> =>
  await fetchCorpusIndex({
    baseUrl: searchBaseUrl(cluster),
    path: "/health/livez",
    init: { timeoutMs },
    observer,
    consume: async (response) =>
      rebuildResponse(
        response,
        response.body === null ? null : await response.arrayBuffer(),
      ),
  });

const toCorpusIndexError = (error: unknown): CorpusIndexError =>
  error instanceof CorpusIndexError
    ? error
    : new CorpusIndexError({
        message:
          error instanceof Error
            ? error.message
            : "corpus index request failed",
        cause: error,
        rejection: "unknown",
      });

const rejectionForHttpStatus = (
  status: number,
): "definite" | "unknown" | "transient" => {
  if (status === 400 || status === 413 || status === 422) {
    return "definite";
  }
  if (status === 429 || status === 408) {
    return "transient";
  }
  return "unknown";
};

type CorpusIndexRequest = {
  observer: RegistryRequestObservation;
  baseUrl: string;
  path: string;
  init: Omit<RequestInit, "signal">;
  timeoutMs: number;
  signal?: AbortSignal | undefined;
};

/**
 * A request whose timeout the request's latency budget has bounded, with
 * whether that timeout is the request's deadline rather than its own.
 */
type BoundedCorpusIndexRequest = CorpusIndexRequest & {
  endsAtRequestDeadline: boolean;
};

/** What a failure reads off the request it names. */
type RequestIdentity = Pick<
  BoundedCorpusIndexRequest,
  "init" | "path" | "timeoutMs" | "signal" | "endsAtRequestDeadline"
>;

const requestLabel = ({
  init,
  path,
}: Pick<CorpusIndexRequest, "init" | "path">): string =>
  `${init.method ?? "GET"} ${path}`;

/**
 * The budget covers the whole exchange, so it can expire before the
 * headers arrive or while the body is still streaming. Both abort with
 * the same reason, and neither is a malformed payload.
 */
const isAborted = (error: unknown): boolean =>
  error instanceof Error &&
  (error.name === "TimeoutError" || error.name === "AbortError");

type RequestFailureOptions = {
  request: RequestIdentity;
  error: unknown;
  /** How to describe a failure the budget did not cause. */
  unaborted: string;
};

/**
 * The failure of a request the latency budget of the request being served
 * ended, as a `budget_expired` error carrying the budget's `TimeoutError`, or
 * undefined outside a request scope.
 */
export const corpusIndexBudgetExpiry = ({
  label,
  cause,
}: {
  label: string;
  cause: unknown;
}): CorpusIndexError | undefined => {
  const expiry = requestBudgetExpiry(cause, { clampedTimeout: true });
  return expiry === undefined
    ? undefined
    : new CorpusIndexError({
        message: `corpus index ${label} ran out of the request's latency budget: ${expiry.message}`,
        cause: expiry,
        rejection: "unknown",
        reach: "budget_expired",
      });
};

/**
 * Whether the request's own timer, set to the request's deadline, is what
 * ended it. A caller's abort, and a timeout of the request's own that fired
 * while the budget still had time, are not the budget's.
 */
const endedByRequestDeadline = (
  request: RequestIdentity,
  error: unknown,
): boolean =>
  request.endsAtRequestDeadline &&
  request.signal?.aborted !== true &&
  error instanceof Error &&
  error.name === "TimeoutError";

/**
 * Names the request that failed, and the budget when the budget is what
 * ended it: the request's latency budget (`budget_expired`) when its deadline
 * was the request's, else the request's own (the `reach` given).
 *
 * `fetchWithTimeout` rejects with the abort reason alone, so an expired
 * budget reaches the caller as "The operation timed out." and says
 * neither which request expired nor how long it had. The rejected-status
 * branch below already names the request; this gives the branch that
 * actually fires under load the same.
 */
const requestFailure = ({
  request,
  error,
  unaborted,
  reach,
}: RequestFailureOptions & {
  reach: EngineReach;
}): CorpusIndexError => {
  if (request.signal?.aborted === true) {
    return new CorpusIndexError({
      message: `corpus index ${requestLabel(request)} was cancelled by its caller: ${String(error)}`,
      cause: error,
      rejection: "unknown",
      reach: "caller_aborted",
    });
  }
  return (
    (endedByRequestDeadline(request, error)
      ? corpusIndexBudgetExpiry({
          label: `${requestLabel(request)} after ${request.timeoutMs}ms`,
          cause: error,
        })
      : undefined) ??
    new CorpusIndexError({
      message: isAborted(error)
        ? `corpus index ${requestLabel(request)} failed within its ${request.timeoutMs}ms budget: ${String(error)}`
        : `corpus index ${requestLabel(request)} ${unaborted}: ${String(error)}`,
      cause: error,
      rejection: "unknown",
      reach,
    })
  );
};

/**
 * A body that stopped arriving (the budget expired or the connection dropped
 * mid-stream) is the engine going away; a body that arrived and does not
 * parse is a response, and a retry reads the same bytes.
 */
const bodyReadReach = (error: unknown): EngineReach =>
  error instanceof SyntaxError ? "answered" : "unreachable";

/**
 * Inside a request latency scope (an MCP tool call) every corpus request gives
 * up when the request's budget does, whatever its own timeout: a search, an
 * aggregation or a page of highlights never outwaits the caller. The bounded
 * timeout is the one a failure names, and when it is the request's deadline
 * its expiry is the budget's (`budget_expired`), not the engine's.
 */
const boundToRequestBudget = (
  request: CorpusIndexRequest,
): BoundedCorpusIndexRequest => {
  const { timeoutMs, endsAtRequestDeadline } = requestBoundedTimeout(
    request.timeoutMs,
  );
  return { ...request, timeoutMs, endsAtRequestDeadline };
};

type ConsumeResponse<T> = (
  response: Response,
  request: BoundedCorpusIndexRequest,
) => T | Promise<T>;

/**
 * Why a queued read was not sent, in the terms a sent one fails in: a wait
 * its timeout ended is that timeout expiring (the request's budget when the
 * budget set it), a read the queue estimates cannot start in time is that
 * budget's expiry too, a caller's cancel is the cancel, and a full queue is
 * the index turning the read away, which a retry can get past.
 */
export const admissionRefusal = (
  request: RequestIdentity,
  refused: Extract<CorpusSearchAdmission, { type: "refused" }>,
): CorpusIndexError => {
  logger.warn("corpus_index.search_admission.refused", {
    reason: refused.reason,
    queued: refused.queued,
    waitedMs: Math.round(refused.waitedMs),
  });
  switch (refused.reason) {
    case "busy":
    case "deadline": {
      const notQueued = new CorpusIndexError({
        message: `corpus index ${requestLabel(request)} was not queued: ${String(refused.queued)} reads are already waiting`,
        rejection: "transient",
        reach: "unreachable",
      });
      return refused.reason === "deadline"
        ? (corpusIndexBudgetExpiry({
            label: `${requestLabel(request)} before it could start`,
            cause: notQueued,
          }) ?? notQueued)
        : notQueued;
    }
    case "expired":
    case "aborted":
      return requestFailure({
        request,
        error: refused.cause,
        unaborted: `waited ${String(Math.round(refused.waitedMs))}ms in the search queue`,
        reach: "unreachable",
      });
    default:
      refused.reason satisfies never;
      return panic(`Unhandled admission refusal: ${String(refused.reason)}`);
  }
};

const sendRequest = async <T>(
  unbounded: CorpusIndexRequest,
  consume: ConsumeResponse<T>,
): Promise<T> =>
  await sendBoundedRequest(boundToRequestBudget(unbounded), consume);

/** A search read: where it goes, as its failures name it, and how long it may take. */
type SearchRead = {
  path: string;
  timeoutMs: number;
  signal?: AbortSignal | undefined;
  /** The searches the request carries: one, or a multi-search's count. */
  searches: number;
};

/**
 * A search read waits for the process's engine slots first, one per search it
 * carries (`corpus-index-admission.ts`). The wait is bounded by the read's own
 * timeout and comes out of it: `send` gets what is left, which every corpus
 * request clamps to the request's budget again, so a queued read never holds
 * its caller longer than an unqueued one could. A refusal is the read's
 * failure, returned like any other.
 */
const withSearchAdmission = async <T>(
  admission: CorpusSearchAdmissionGate,
  read: SearchRead,
  send: (remainingAfterWait: number) => Promise<Result<T, CorpusIndexError>>,
): Promise<Result<T, CorpusIndexError>> => {
  const waiting = requestBoundedTimeout(read.timeoutMs);
  // The public-read scope ends with its lease: a read queued under a lost
  // lease leaves the queue instead of holding its place for a response
  // nobody will read.
  const scopeSignal = getPublicReadSignal();
  const signal =
    scopeSignal === undefined || read.signal === undefined
      ? (read.signal ?? scopeSignal)
      : AbortSignal.any([read.signal, scopeSignal]);
  const admitted = await admission.acquire({
    waitLimit: AbortSignal.timeout(waiting.timeoutMs),
    maxWaitMs: waiting.timeoutMs,
    signal,
    searches: read.searches,
  });
  reportCorpusAdmissionWait(admitted.waitedMs);
  if (admitted.type === "refused") {
    return Result.err(
      admissionRefusal(
        {
          init: { method: "POST" },
          path: read.path,
          signal: read.signal,
          ...waiting,
        },
        admitted,
      ),
    );
  }
  // Rounded up: a read admitted at once keeps its whole timeout, not one
  // shaved by the sub-millisecond the admission itself took.
  return await send(
    Math.max(1, Math.ceil(read.timeoutMs - admitted.waitedMs)),
  ).finally(admitted.release);
};

/**
 * The engine refuses `allow_partial_search_results` on a multi-search, so
 * each search's answer is read whole or not at all
 * (`multiSearchAggregations`).
 */
const MULTI_SEARCH_PATH = "/api/v1/_elastic/_msearch";

/**
 * Quickwit's stock REST body limit, which the multi-search contract suite
 * pins (`corpus-index-query-features.contract.test.ts`); our node config does
 * not raise it.
 */
export const MULTI_SEARCH_MAX_BYTES = 1024 * 1024;

/**
 * The searches of a multi-search, in order, as few requests as the body
 * limit allows: a request holds searches whose lines add up to at most
 * `MULTI_SEARCH_MAX_BYTES` UTF-8 bytes. A search too large to share a request
 * goes alone, and the engine refuses it as it would refuse it sent by itself.
 */
export const multiSearchBatches = <TSearch extends { line: string }>(
  searches: readonly TSearch[],
): TSearch[][] => {
  const batches: TSearch[][] = [];
  let batch: TSearch[] = [];
  let bytes = 0;
  for (const search of searches) {
    const size = Buffer.byteLength(search.line);
    if (batch.length > 0 && bytes + size > MULTI_SEARCH_MAX_BYTES) {
      batches.push(batch);
      batch = [];
      bytes = 0;
    }
    batch.push(search);
    bytes += size;
  }
  if (batch.length > 0) {
    batches.push(batch);
  }
  return batches;
};

const incompleteAnswer = (
  reason: CorpusIndexIncompleteAnswer,
): Result<CorpusIndexAggregations, CorpusIndexError> =>
  Result.err(
    new CorpusIndexError({
      message: `corpus index multi-search item is incomplete: ${reason}`,
      incompleteAnswer: reason,
    }),
  );

/**
 * One search's answer inside a multi-search, read whole or not at all. An
 * engine error answers with its status and the failure a caller already maps
 * for that status. Otherwise the answer counts only with a shard count and no
 * failed shard, `timed_out` false, and every aggregation `asked` names:
 * without the strict partial-results flag the engine may answer 200 with
 * what it could read, and that must not read as exact.
 */
export const multiSearchAggregations = ({
  item,
  asked,
}: {
  item: unknown;
  asked: Record<string, unknown>;
}): Result<CorpusIndexAggregations, CorpusIndexError> => {
  if (!isRecord(item)) {
    return incompleteAnswer(CORPUS_INDEX_INCOMPLETE_ANSWER.missingShards);
  }
  const status = item["status"];
  if (item["error"] !== undefined && typeof status === "number") {
    return Result.err(
      new CorpusIndexError({
        message: `corpus index multi-search item -> ${String(status)}: ${JSON.stringify(item["error"]).slice(0, 500)}`,
        status,
        rejection: rejectionForHttpStatus(status),
        reach: reachForHttpStatus(status),
      }),
    );
  }
  const shards = item["_shards"];
  if (!isRecord(shards) || typeof shards["failed"] !== "number") {
    return incompleteAnswer(CORPUS_INDEX_INCOMPLETE_ANSWER.missingShards);
  }
  if (item["timed_out"] !== false) {
    return incompleteAnswer(CORPUS_INDEX_INCOMPLETE_ANSWER.timedOut);
  }
  if (shards["failed"] !== 0) {
    return incompleteAnswer(CORPUS_INDEX_INCOMPLETE_ANSWER.shardFailure);
  }
  const aggregations = item["aggregations"];
  if (
    !isRecord(aggregations) ||
    Object.keys(asked).some((name) => aggregations[name] === undefined)
  ) {
    return incompleteAnswer(CORPUS_INDEX_INCOMPLETE_ANSWER.missingAggregation);
  }
  return Result.ok(aggregations);
};

type SendMultiSearchOptions<
  TAggregation extends CorpusIndexBatchedAggregation,
> = {
  searchAdmission: CorpusSearchAdmissionGate;
  request: CorpusIndexRequest;
  /** The searches the body carries, in its order. */
  aggregations: readonly TAggregation[];
};

/**
 * One multi-search request: one round trip, admitted with a slot per search it
 * carries, at most all of them. The engine runs its searches side by side, so
 * as one slot a batch would hold a lone interactive search behind it in the
 * engine's thread pool, which knows nothing of callers; weighed by its
 * searches it waits its turn in the fair queue instead. Every aggregation
 * comes back with its own answer. A request that failed as a whole, or whose
 * answer does not hold exactly one response per search, fails every
 * aggregation it carried.
 */
const sendMultiSearch = async <
  TAggregation extends CorpusIndexBatchedAggregation,
>({
  searchAdmission,
  request,
  aggregations,
}: SendMultiSearchOptions<TAggregation>): Promise<
  CorpusIndexBatchedAnswer<TAggregation>[]
> => {
  const sent = await withSearchAdmission(
    searchAdmission,
    {
      path: request.path,
      timeoutMs: request.timeoutMs,
      signal: request.signal,
      searches: aggregations.length,
    },
    async (
      remainingAfterWait,
    ): Promise<
      Result<CorpusIndexBatchedAnswer<TAggregation>[], CorpusIndexError>
    > => {
      const response = await Result.tryPromise({
        try: async () =>
          await requestJson({ ...request, timeoutMs: remainingAfterWait }),
        catch: toCorpusIndexError,
      });
      if (Result.isError(response)) {
        return response;
      }
      const responses = isRecord(response.value)
        ? response.value["responses"]
        : undefined;
      const items: readonly unknown[] | null = Array.isArray(responses)
        ? responses
        : null;
      if (items === null || items.length !== aggregations.length) {
        return Result.err(
          new CorpusIndexError({
            message: `corpus index multi-search answered ${items === null ? "no" : String(items.length)} responses for ${String(aggregations.length)} searches`,
          }),
        );
      }
      // SAFETY: `items` holds exactly one response per aggregation.
      const answered = aggregations.map((aggregation, position) => ({
        aggregation,
        item: items[position],
        answer: multiSearchAggregations({
          item: items[position],
          asked: aggregation.aggs,
        }),
      }));
      const read = answered.filter(({ answer }) => Result.isOk(answer));
      if (read.length > 0) {
        reportCorpusEngineAnswer(
          corpusEngineMultiSearchAnswerOf(
            read.map(({ item }) => corpusEngineAnswerOf(item)),
          ),
        );
      }
      return Result.ok(
        answered.map(({ aggregation, answer }) => ({ aggregation, answer })),
      );
    },
  );
  return Result.isError(sent)
    ? aggregations.map((aggregation) => ({
        aggregation,
        answer: Result.err(sent.error),
      }))
    : sent.value;
};

const sendBoundedRequest = async <T>(
  request: BoundedCorpusIndexRequest,
  consume: ConsumeResponse<T>,
): Promise<T> =>
  await fetchCorpusIndex({
    baseUrl: request.baseUrl,
    path: request.path,
    init: {
      ...request.init,
      timeoutMs: request.timeoutMs,
      signal: request.signal,
    },
    observer: request.observer,
    consume: async (response) => await consume(response, request),
  }).catch((error: unknown) => {
    if (error instanceof CorpusIndexError) {
      throw error;
    }
    throw requestFailure({
      request,
      error,
      unaborted: "could not be sent",
      reach: "unreachable",
    });
  });

/** An engine error answer is a short JSON message; more is not read. */
const ERROR_BODY_MAX_BYTES = 64 * 1024;

/**
 * A non-2xx answer: its body, when it could be read, and the error a caller
 * reports it as, naming the request, the status and the start of the body.
 */
const readErrorAnswer = async (
  response: Response,
  request: RequestIdentity,
): Promise<{ body: string | null; error: CorpusIndexError }> => {
  const bodyRead = await Result.tryPromise({
    try: async (): Promise<string | null> => {
      if (response.body === null) {
        return "";
      }
      const bytes = await readCappedBytes(response.body, ERROR_BODY_MAX_BYTES);
      // The engine answers UTF-8 JSON; anything else reads as unreadable.
      return bytes === null
        ? null
        : new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    },
    catch: (cause) => cause,
  });
  let detail: string;
  if (Result.isError(bodyRead)) {
    detail = ` (error body unreadable: ${bodyRead.error instanceof Error ? bodyRead.error.message : String(bodyRead.error)})`;
  } else if (bodyRead.value === null) {
    detail = ` (error body over ${ERROR_BODY_MAX_BYTES} bytes)`;
  } else {
    detail = `: ${bodyRead.value.slice(0, 500)}`;
  }
  return {
    body: Result.isError(bodyRead) ? null : bodyRead.value,
    error: new CorpusIndexError({
      message: `corpus index ${requestLabel(request)} -> ${response.status}${detail}`,
      status: response.status,
      rejection: rejectionForHttpStatus(response.status),
      reach: reachForHttpStatus(response.status),
      ...(Result.isError(bodyRead) ? { cause: bodyRead.error } : {}),
    }),
  };
};

const requestJson = async (unbounded: CorpusIndexRequest): Promise<unknown> =>
  await sendRequest(unbounded, async (response, request) => {
    if (!response.ok) {
      throw (await readErrorAnswer(response, request)).error;
    }
    return await response.json().catch((error: unknown) => {
      throw requestFailure({
        request,
        error,
        unaborted: "returned an unreadable body",
        reach: bodyReadReach(error),
      });
    });
  });

/**
 * A shard position as the engine prints it: zero-padded digits, empty before
 * the first record, `~eof` past the last record a closed shard will hold.
 */
const shardPositionOf = (value: unknown): number | null => {
  if (typeof value !== "string") {
    return null;
  }
  if (value.startsWith("~")) {
    return Number.POSITIVE_INFINITY;
  }
  if (value === "") {
    return -1;
  }
  return parseIntegerToken(value, { sign: "unsigned" }).unwrapOr(null);
};

const malformedShardPositions = (
  message: string,
): CorpusIndexShardPositionsRead => ({
  type: "unknown",
  reason: "malformed",
  message: `corpus index shard positions: ${message}`,
});

/**
 * The shard listing and the debug view as one read. A written position is
 * taken from every node that answered; the highest wins should two report a
 * shard. A listed shard that still publishes but that no answering ingester
 * reports leaves the read unknown.
 */
export const corpusIndexShardPositionsFrom = ({
  indexId,
  listed,
  debug,
}: {
  indexId: string;
  listed: unknown;
  debug: unknown;
}): CorpusIndexShardPositionsRead => {
  if (!Array.isArray(listed) || !isRecord(debug)) {
    return malformedShardPositions("unexpected listing or debug shape");
  }
  const published = new Map<string, number>();
  for (const shard of listed) {
    const shardId = isRecord(shard) ? shard["shard_id"] : undefined;
    const position = isRecord(shard)
      ? shardPositionOf(shard["publish_position_inclusive"])
      : null;
    if (typeof shardId !== "string" || position === null) {
      return malformedShardPositions("a listed shard has no id or position");
    }
    published.set(shardId, position);
  }
  const written = new Map<string, number>();
  for (const node of Object.values(debug)) {
    const ingester = isRecord(node) ? node["ingester"] : undefined;
    const shardsByIndex = isRecord(ingester) ? ingester["shards"] : undefined;
    if (!isRecord(shardsByIndex)) {
      continue;
    }
    for (const [indexUid, shards] of Object.entries(shardsByIndex)) {
      if (!indexUid.startsWith(`${indexId}:`)) {
        continue;
      }
      if (!Array.isArray(shards)) {
        return malformedShardPositions(
          "an ingester's shard list is not a list",
        );
      }
      for (const shard of shards) {
        const shardId = isRecord(shard) ? shard["shard_id"] : undefined;
        const position = isRecord(shard)
          ? shardPositionOf(shard["replication_position_inclusive"])
          : null;
        if (typeof shardId !== "string" || position === null) {
          return malformedShardPositions(
            "an ingester's shard has no id or position",
          );
        }
        written.set(
          shardId,
          Math.max(written.get(shardId) ?? Number.NEGATIVE_INFINITY, position),
        );
      }
    }
  }
  for (const [shardId, position] of published) {
    if (position === Number.POSITIVE_INFINITY) {
      continue;
    }
    const writtenPosition = written.get(shardId);
    if (writtenPosition === undefined) {
      return {
        type: "unknown",
        reason: "unwritten_shard",
        message: `corpus index shard positions: no ingester reported shard ${shardId} of ${indexId}`,
      };
    }
    // The listing is read first, so a live debug view has written at least
    // what the listing had published. Less is an older view of the shard.
    if (writtenPosition < position) {
      return {
        type: "unknown",
        reason: "stale_debug",
        message: `corpus index shard positions: shard ${shardId} of ${indexId} reads written ${writtenPosition} below published ${position}`,
      };
    }
  }
  return { type: "known", positions: { published, written } };
};

/** An index's metadata document, or that the engine holds no such index. */
type IndexMetadataRead =
  { type: "missing" } | { type: "present"; metadata: unknown };

const readIndexMetadata = async (
  request: CorpusIndexRequest,
): Promise<Result<IndexMetadataRead, CorpusIndexError>> =>
  await Result.tryPromise({
    try: async () =>
      await sendRequest(
        request,
        async (response, bounded): Promise<IndexMetadataRead> => {
          if (response.status === 404) {
            return { type: "missing" };
          }
          if (!response.ok) {
            throw new CorpusIndexError({
              message: `corpus index ${requestLabel(request)} -> ${response.status}`,
              status: response.status,
            });
          }
          const metadata = await response.json().catch((error: unknown) => {
            throw requestFailure({
              request: bounded,
              error,
              unaborted: "returned an unreadable body",
              reach: bodyReadReach(error),
            });
          });
          return { type: "present", metadata };
        },
      ),
    catch: toCorpusIndexError,
  });

type SettlementSplit = {
  evidence: CorpusIndexSettlementSplit;
  /** Null while the split has never been published. */
  publishedAtSeconds: number | null;
};

/** One complete offset scan of an index's split list, as read. */
type SplitPass = readonly SettlementSplit[];

/**
 * One pass read through one delete task's exclusion instant. A split shifting
 * between offset pages can be read twice in one pass, so each map keeps the
 * reading with the lowest opstamp the pass saw for the split.
 */
type ProvingView = {
  provingSplits: Map<string, CorpusIndexSettlementSplit>;
  excludedSplits: number;
  excluded: Map<string, CorpusIndexSettlementSplit>;
};

const invalidSplitList: () => never = () => {
  throw new CorpusIndexError({
    message: "corpus index split list returned an invalid response",
  });
};

const isMetastoreSeconds = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

const fromMetastoreSeconds = (seconds: number): Temporal.Instant =>
  Temporal.Instant.fromEpochMilliseconds(seconds * METASTORE_TIMESTAMP_UNIT_MS);

/** Null while the split has never been published. */
const parseSplitPublishedAtSeconds = (value: unknown): number | null => {
  if (value === null || value === undefined) {
    return null;
  }
  return isMetastoreSeconds(value) ? value : invalidSplitList();
};

/**
 * Quickwit's `SplitMaturity`: `{"type": "mature"}`, or `{"type": "immature",
 * "maturation_period_millis": n}` counted from the split's
 * `create_timestamp`. The engine adds the period's whole seconds, so the
 * instant does too.
 */
const parseSplitMaturity = (
  split: Record<string, unknown>,
): CorpusIndexSplitMaturity => {
  const maturity = split["maturity"];
  if (!isRecord(maturity)) {
    return invalidSplitList();
  }
  if (maturity["type"] === "mature") {
    return { type: "mature" };
  }
  const periodMillis = maturity["maturation_period_millis"];
  const createdAtSeconds = split["create_timestamp"];
  if (
    maturity["type"] !== "immature" ||
    !isMetastoreSeconds(periodMillis) ||
    !isMetastoreSeconds(createdAtSeconds)
  ) {
    return invalidSplitList();
  }
  return {
    type: "immature",
    maturesAt: fromMetastoreSeconds(
      createdAtSeconds + Math.floor(periodMillis / METASTORE_TIMESTAMP_UNIT_MS),
    ),
  };
};

const isSettlementSplitState = (
  value: unknown,
): value is CorpusIndexSettlementSplit["state"] =>
  SETTLEMENT_SPLIT_STATE_VALUES.some((state) => state === value);

const parseSettlementSplit = (
  split: Record<string, unknown>,
): SettlementSplit => {
  const publishedAtSeconds = parseSplitPublishedAtSeconds(
    split["publish_timestamp"],
  );
  const splitId = split["split_id"];
  const appliedOpstamp = split["delete_opstamp"];
  const state = split["split_state"];
  if (
    !isSettlementSplitState(state) ||
    typeof splitId !== "string" ||
    splitId.length === 0 ||
    typeof appliedOpstamp !== "number" ||
    !Number.isSafeInteger(appliedOpstamp) ||
    appliedOpstamp < 0
  ) {
    return invalidSplitList();
  }
  return {
    evidence: {
      splitId,
      state,
      appliedOpstamp,
      publishedAt:
        publishedAtSeconds === null
          ? null
          : fromMetastoreSeconds(publishedAtSeconds),
      maturity: parseSplitMaturity(split),
    },
    publishedAtSeconds,
  };
};

const keepLowestOpstamp = (
  splits: Map<string, CorpusIndexSettlementSplit>,
  split: CorpusIndexSettlementSplit,
): void => {
  const previous = splits.get(split.splitId);
  if (
    previous === undefined ||
    split.appliedOpstamp < previous.appliedOpstamp
  ) {
    splits.set(split.splitId, split);
  }
};

/**
 * The metastore stamps split and delete-task instants in whole seconds, so a
 * delete task's own instant is compared at that precision: a split published
 * inside the task's second stays in the proof.
 */
const toMetastoreSeconds = (instant: Temporal.Instant | null): number | null =>
  instant === null
    ? null
    : Math.floor(instant.epochMilliseconds / METASTORE_TIMESTAMP_UNIT_MS);

const provingView = (
  pass: SplitPass,
  deleteCreatedAtSeconds: number | null,
): ProvingView => {
  let excludedSplits = 0;
  const provingSplits = new Map<string, CorpusIndexSettlementSplit>();
  const excluded = new Map<string, CorpusIndexSettlementSplit>();
  for (const { evidence, publishedAtSeconds } of pass) {
    // A split published after the delete task was created is outside the
    // proof; see the settlement call site in the projection cleanup store for
    // why that is exact. A split with no publish timestamp has not been
    // published yet and stays in the proof.
    if (
      deleteCreatedAtSeconds !== null &&
      publishedAtSeconds !== null &&
      publishedAtSeconds > deleteCreatedAtSeconds
    ) {
      excludedSplits += 1;
      keepLowestOpstamp(excluded, evidence);
      continue;
    }
    keepLowestOpstamp(provingSplits, evidence);
  }
  return { provingSplits, excludedSplits, excluded };
};

/**
 * The first pass whose proving-split identities equal the pass before it (the
 * first pass is compared with an empty set), or null while none has.
 *
 * Quickwit lists by numeric offset, not a snapshot cursor. A split published
 * or retired while an earlier page is read can shift a later page, so one pass
 * can miss a split. Only a complete pass with exactly the identity set of the
 * pass before it may clear durable delete state; ongoing churn fails closed.
 * Only the proving set has to settle: an index taking continuous appends never
 * stops adding splits the proof already excludes. Since that set depends on
 * the task's instant, stability is judged per task over passes all tasks of
 * the index share.
 *
 * Opstamps come from the stabilizing pass alone. A split read before its
 * delete task landed is caught up by the time the pass that settles the
 * identity set reads it again, and carrying the earlier value forward would
 * report it as lagging for as long as the index keeps churning.
 *
 * The excluded splits are not held to that stability, so the view keeps each
 * one's latest reading from any pass up to the stabilizing one: an offset
 * shift that hid an excluded split from the last pass must not make the
 * splits the delete has still to reach look complete. A split read on both
 * sides of the instant (staged on one page, published on the next) keeps both
 * readings, so neither can hide the other's lag.
 */
const stableProvingView = (
  passes: readonly SplitPass[],
  deleteCreatedAtSeconds: number | null,
): ProvingView | null => {
  let previousSplitIds: ReadonlySet<string> = new Set();
  const excludedSeen = new Map<string, CorpusIndexSettlementSplit>();
  for (const pass of passes) {
    const view = provingView(pass, deleteCreatedAtSeconds);
    for (const [splitId, split] of view.excluded) {
      excludedSeen.set(splitId, split);
    }
    const splitIds = new Set(view.provingSplits.keys());
    if (
      splitIds.size === previousSplitIds.size &&
      splitIds.isSubsetOf(previousSplitIds)
    ) {
      return { ...view, excluded: excludedSeen };
    }
    previousSplitIds = splitIds;
  }
  return null;
};

const isValidRequiredOpstamp = (requiredOpstamp: number): boolean =>
  Number.isSafeInteger(requiredOpstamp) && requiredOpstamp >= 0;

const judgeDeleteSettlement = (
  passes: readonly SplitPass[],
  { requiredOpstamp, deleteCreatedAt }: CorpusIndexDeleteSettlementTask,
): CorpusIndexDeleteSettlementRead => {
  if (!isValidRequiredOpstamp(requiredOpstamp)) {
    return Result.err(
      new CorpusIndexError({
        message: "corpus index delete settlement received an invalid opstamp",
      }),
    );
  }
  const view = stableProvingView(passes, toMetastoreSeconds(deleteCreatedAt));
  if (view === null) {
    return Result.err(
      new CorpusIndexError({
        message:
          "corpus index split list did not reach a stable proving-split set",
        reach: "listing_changed",
      }),
    );
  }
  const isLagging = ({ appliedOpstamp }: CorpusIndexSettlementSplit) =>
    appliedOpstamp < requiredOpstamp;
  const appliedOpstamps = [...view.provingSplits.values()].map(
    ({ appliedOpstamp }) => appliedOpstamp,
  );
  const laggingProvingSplits = [...view.provingSplits.values()].filter(
    isLagging,
  );
  return Result.ok({
    requiredOpstamp,
    provingSplits: view.provingSplits.size,
    excludedSplits: view.excludedSplits,
    laggingSplits: laggingProvingSplits.length,
    minAppliedOpstamp:
      appliedOpstamps.length === 0 ? null : minOf(appliedOpstamps),
    settled: laggingProvingSplits.length === 0,
    laggingProvingSplits,
    laggingExcludedSplits: [...view.excluded.values()].filter(isLagging),
  });
};

const parseRecordArray = (value: unknown): Record<string, unknown>[] | null => {
  if (!Array.isArray(value)) {
    return null;
  }

  const records: Record<string, unknown>[] = [];
  for (const item of value) {
    if (!isRecord(item)) {
      return null;
    }
    records.push(item);
  }
  return records;
};

type IngestReceiptMode = "compatible" | "exact-v2";

type IngestOnceOptions = {
  observer: RegistryRequestObservation;
  baseUrl: string;
  indexId: string;
  ndjson: string;
  commit: CorpusIndexCommitMode;
  receiptMode: IngestReceiptMode;
  timeoutMs: number;
  /** Times the exchange, which a refusal must answer inside. */
  nowMs: () => number;
  /** Whether a refusal can be read as nothing persisted. */
  topology: CorpusIndexIngestTopology;
};

/** The receipt checks of an accepted ingest: the mismatch, or null. */
const checkIngestReceipt = (
  response: unknown,
  { ndjson, receiptMode }: Pick<IngestOnceOptions, "ndjson" | "receiptMode">,
): CorpusIndexError | null => {
  const sentDocs = ndjson
    .split("\n")
    .filter((line) => line.trim().length > 0).length;
  if (!isRecord(response)) {
    return new CorpusIndexError({
      message: "corpus index ingest returned an invalid response",
    });
  }
  const processing = response["num_docs_for_processing"];
  const ingested = response["num_ingested_docs"];
  const rejectedValue = response["num_rejected_docs"];
  const parseFailures = response["parse_failures"];
  let rejected = 0;
  if (typeof rejectedValue === "number") {
    rejected = rejectedValue;
  } else if (Array.isArray(parseFailures)) {
    rejected = parseFailures.length;
  }
  if (receiptMode === "exact-v2") {
    if (sentDocs > 0 && ingested === 0 && rejected > 0) {
      return new CorpusIndexError({
        message: `corpus index ingest rejected all ${sentDocs} documents`,
        rejection: "definite",
      });
    }
    if (
      sentDocs === 0 ||
      processing !== sentDocs ||
      ingested !== sentDocs ||
      rejectedValue !== 0
    ) {
      return new CorpusIndexError({
        message: `corpus index ingest receipt did not commit all ${sentDocs} documents (processing=${String(processing)}, ingested=${String(ingested)}, rejected=${String(rejectedValue)})`,
        rejection: "unknown",
      });
    }
    return null;
  }
  // The legacy engine can accept the HTTP request while dropping
  // documents. v0.8 reports fewer counters than v0.9, so this path keeps
  // the compatible checks until the old cluster is retired.
  if (rejected > 0) {
    return new CorpusIndexError({
      message: `corpus index ingest rejected ${rejected} of ${sentDocs} documents`,
      rejection: ingested === 0 ? "definite" : "unknown",
    });
  }
  if (typeof processing === "number" && processing < sentDocs) {
    return new CorpusIndexError({
      message: `corpus index ingest accepted ${processing} of ${sentDocs} documents`,
      rejection: "unknown",
    });
  }
  return null;
};

/**
 * Send one ingest request. A non-2xx answer the engine gave before persisting
 * anything is `refused` (`classifyCorpusIndexIngestAnswer`); every other
 * failure is `failed` with the error a caller reads its outcome from.
 */
const ingestOnce = async (
  options: IngestOnceOptions,
): Promise<CorpusIndexIngestOutcome> => {
  const {
    baseUrl,
    indexId,
    ndjson,
    commit,
    observer,
    timeoutMs,
    nowMs,
    topology,
  } = options;
  const sent = await Result.tryPromise({
    try: async (): Promise<CorpusIndexIngestOutcome> => {
      const sentAtMs = nowMs();
      return await sendRequest(
        {
          observer,
          baseUrl,
          path: `/api/v1/${indexId}/ingest?commit=${commit}`,
          init: {
            method: "POST",
            headers: { "content-type": "application/x-ndjson" },
            body: ndjson,
          },
          timeoutMs,
        },
        async (response, request): Promise<CorpusIndexIngestOutcome> => {
          if (response.ok) {
            const receipt = await Result.tryPromise({
              try: async (): Promise<unknown> => await response.json(),
              catch: (error) =>
                requestFailure({
                  request,
                  error,
                  unaborted: "returned an unreadable body",
                  reach: bodyReadReach(error),
                }),
            });
            const mismatch = receipt.isErr()
              ? receipt.error
              : checkIngestReceipt(receipt.value, options);
            return mismatch === null
              ? { type: "committed", refusals: 0 }
              : { type: "failed", error: mismatch, refusals: 0 };
          }
          const { body, error } = await readErrorAnswer(response, request);
          const answer = classifyCorpusIndexIngestAnswer({
            status: response.status,
            body,
            elapsedMs: nowMs() - sentAtMs,
            topology,
          });
          switch (answer.type) {
            case "refused":
              return {
                type: "refused",
                reason: answer.reason,
                status: answer.status,
                message: error.message,
                refusals: 1,
              };
            case "other":
              return { type: "failed", error, refusals: 0 };
            default:
              answer satisfies never;
              return panic(`Unhandled ingest answer: ${String(answer)}`);
          }
        },
      );
    },
    catch: toCorpusIndexError,
  });
  return sent.isOk()
    ? sent.value
    : { type: "failed", error: sent.error, refusals: 0 };
};

/**
 * A single ingest's outcome for the callers that read it as a `Result`. A
 * refusal is an error the caller may retry; it persisted nothing.
 */
const corpusIndexIngestOutcomeResult = (
  outcome: CorpusIndexIngestOutcome,
): Result<void, CorpusIndexError> => {
  switch (outcome.type) {
    case "committed":
      return Result.ok(undefined);
    case "refused":
      return Result.err(
        new CorpusIndexError({
          message: outcome.message,
          status: outcome.status,
          rejection: "transient",
          reach: "answered",
        }),
      );
    case "failed":
      return Result.err(outcome.error);
    default:
      outcome satisfies never;
      return panic(`Unhandled ingest outcome: ${String(outcome)}`);
  }
};

const CONFIG_TAG_FIELDS_PATH = "$.doc_mapping.tag_fields";
const isQuickwitOwnedConfigValue = (
  path: string,
  key: string,
  value: unknown,
): boolean =>
  ((path === "$" && key === "index_uri") ||
    (path === "$.doc_mapping" && key === "doc_mapping_uid")) &&
  typeof value === "string" &&
  value.length > 0;

const isStringArray = (value: readonly unknown[]): value is readonly string[] =>
  value.every((item) => typeof item === "string");

const compareConfigKeys = (left: string, right: string): number => {
  if (left < right) {
    return -1;
  }
  return left > right ? 1 : 0;
};

const normalizeAttestedArray = (
  path: string,
  value: readonly unknown[],
): readonly unknown[] =>
  path === CONFIG_TAG_FIELDS_PATH && isStringArray(value)
    ? value.toSorted(compareConfigKeys)
    : value;

/**
 * Quickwit 0.9 accepts `fast: true` for a text field, then returns the
 * equivalent explicit raw normalizer from the index metadata endpoint. Keep
 * the immutable manifest's shorthand stable while comparing the engine's
 * materialized representation. No other normalizer or field type is
 * equivalent.
 */
type MaterializedRawTextFastFieldOptions = {
  expectedField: Record<string, unknown>;
  observedField: Record<string, unknown>;
  key: string;
};

const isMaterializedRawTextFastField = ({
  expectedField,
  observedField,
  key,
}: MaterializedRawTextFastFieldOptions): boolean => {
  if (
    key !== "fast" ||
    expectedField["type"] !== "text" ||
    observedField["type"] !== "text" ||
    expectedField["fast"] !== true
  ) {
    return false;
  }
  const observedFast = observedField["fast"];
  return (
    isRecord(observedFast) &&
    Object.keys(observedFast).length === 1 &&
    observedFast["normalizer"] === "raw"
  );
};

/**
 * Return the first manifest-pinned value that differs from Quickwit state.
 *
 * Final manifests pin materialized engine defaults. Only server-owned values
 * such as `index_uri` and `doc_mapping_uid` are outside this comparison. Arrays
 * remain exact: an extra field mapping or tokenizer is physical schema drift.
 */
const configDifference = (
  expected: unknown,
  observed: unknown,
  path = "$",
): string | null => {
  if (Array.isArray(expected)) {
    if (!Array.isArray(observed)) {
      return path;
    }
    const normalizedExpected = normalizeAttestedArray(path, expected);
    const normalizedObserved = normalizeAttestedArray(path, observed);
    if (normalizedExpected.length !== normalizedObserved.length) {
      return `${path}.length`;
    }
    for (const [index, expectedItem] of normalizedExpected.entries()) {
      const difference = configDifference(
        expectedItem,
        normalizedObserved.at(index),
        `${path}[${index}]`,
      );
      if (difference !== null) {
        return difference;
      }
    }
    return null;
  }
  if (isRecord(expected)) {
    if (!isRecord(observed)) {
      return path;
    }
    for (const [key, expectedValue] of Object.entries(expected)) {
      if (
        isMaterializedRawTextFastField({
          expectedField: expected,
          observedField: observed,
          key,
        })
      ) {
        continue;
      }
      const difference = configDifference(
        expectedValue,
        observed[key],
        `${path}.${key}`,
      );
      if (difference !== null) {
        return difference;
      }
    }
    for (const key of Object.keys(observed)) {
      if (
        Object.hasOwn(expected, key) ||
        isQuickwitOwnedConfigValue(path, key, observed[key])
      ) {
        continue;
      }
      return `${path}.${key}`;
    }
    return null;
  }
  return Object.is(expected, observed) ? null : path;
};

const buildClient = (
  cluster: QuickwitCluster,
  searchAdmission: CorpusSearchAdmissionGate,
  ingestSchedule: CorpusIndexIngestSchedule,
): CorpusIndexClient => ({
  createIndex: async (config, observer) =>
    await Result.tryPromise({
      try: async () => {
        await requestJson({
          observer,
          baseUrl: mutationBaseUrl(cluster),
          path: "/api/v1/indexes",
          init: {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(config),
          },
          timeoutMs: ADMIN_TIMEOUT_MS,
        });
      },
      catch: toCorpusIndexError,
    }),

  deleteIndex: async (indexId, observer) =>
    await Result.tryPromise({
      try: async () => {
        await requestJson({
          observer,
          baseUrl: mutationBaseUrl(cluster),
          path: `/api/v1/indexes/${indexId}`,
          init: { method: "DELETE" },
          timeoutMs: ADMIN_TIMEOUT_MS,
        });
      },
      catch: toCorpusIndexError,
    }),

  readIngestShardPositions: async ({ indexId, observer }) => {
    const read = async (path: string) =>
      await Result.tryPromise({
        try: async () =>
          await requestJson({
            observer,
            baseUrl: mutationBaseUrl(cluster),
            path,
            init: { method: "GET" },
            timeoutMs: ADMIN_TIMEOUT_MS,
          }),
        catch: toCorpusIndexError,
      });
    // The listing first: a shard the engine creates after it is not one any
    // acceptance before this read could have written to.
    const listed = await read(
      `/api/v1/indexes/${encodeURIComponent(indexId)}/sources/_ingest-source/shards`,
    );
    if (Result.isError(listed)) {
      return {
        type: "unknown",
        reason: "unreadable",
        message: listed.error.message,
      };
    }
    const debug = await read("/api/developer/debug");
    if (Result.isError(debug)) {
      return {
        type: "unknown",
        reason: "unreadable",
        message: debug.error.message,
      };
    }
    return corpusIndexShardPositionsFrom({
      indexId,
      listed: listed.value,
      debug: debug.value,
    });
  },

  readPublishedSplitCounts: async ({ includes, observer, signal }) => {
    const read = async (path: string) =>
      await Result.tryPromise({
        try: async () =>
          await requestJson({
            observer,
            baseUrl: searchBaseUrl(cluster),
            path,
            init: { method: "GET" },
            timeoutMs: ADMIN_TIMEOUT_MS,
            signal,
          }),
        catch: toCorpusIndexError,
      });
    const listed = await read("/api/v1/indexes");
    if (Result.isError(listed)) {
      return Result.err(listed.error);
    }
    const indexes = parseRecordArray(listed.value);
    if (indexes === null) {
      return Result.err(
        new CorpusIndexError({
          message: "corpus index split census: malformed index list",
        }),
      );
    }
    const indexIds = indexes.flatMap((metadata) => {
      const config = metadata["index_config"];
      const indexId = isRecord(config) ? config["index_id"] : undefined;
      return typeof indexId === "string" && includes(indexId) ? [indexId] : [];
    });
    const counts: CorpusIndexPublishedSplitCount[] = [];
    // Sequential: a handful of metastore reads an hour needs no fan-out.
    for (const indexId of indexIds) {
      const described = await read(`/api/v1/indexes/${indexId}/describe`);
      if (Result.isError(described)) {
        return Result.err(described.error);
      }
      const publishedSplits = isRecord(described.value)
        ? described.value["num_published_splits"]
        : undefined;
      if (typeof publishedSplits !== "number") {
        return Result.err(
          new CorpusIndexError({
            message: `corpus index split census: ${indexId} reported no num_published_splits`,
          }),
        );
      }
      counts.push({ indexId, publishedSplits });
    }
    return Result.ok(counts);
  },

  indexExists: async (indexId, observer) =>
    await Result.tryPromise({
      try: async () =>
        await sendRequest(
          {
            observer,
            baseUrl: mutationBaseUrl(cluster),
            path: `/api/v1/indexes/${indexId}`,
            init: { method: "GET" },
            timeoutMs: ADMIN_TIMEOUT_MS,
          },
          (response) => {
            if (response.status === 404) {
              return false;
            }
            if (!response.ok) {
              throw new CorpusIndexError({
                message: `corpus index GET /api/v1/indexes/${indexId} -> ${response.status}`,
                status: response.status,
              });
            }
            return true;
          },
        ),
      catch: toCorpusIndexError,
    }),

  readIndexIncarnation: async (indexId, observer) => {
    const read = await readIndexMetadata({
      observer,
      // The endpoint the census reads, so the incarnation is the one the
      // census pages observed.
      baseUrl: searchBaseUrl(cluster),
      path: `/api/v1/indexes/${indexId}`,
      init: { method: "GET" },
      timeoutMs: ADMIN_TIMEOUT_MS,
    });
    if (read.isErr()) {
      return Result.err(read.error);
    }
    if (read.value.type === "missing") {
      return Result.ok({ type: "missing" });
    }
    const { metadata } = read.value;
    const incarnation = isRecord(metadata) ? metadata["index_uid"] : undefined;
    const config = isRecord(metadata) ? metadata["index_config"] : undefined;
    // An uid names its index id first: `<index id>:<ULID>`.
    if (
      typeof incarnation !== "string" ||
      !incarnation.startsWith(`${indexId}:`) ||
      incarnation.length <= indexId.length + 1 ||
      incarnation.length > CORPUS_INDEX_INCARNATION_MAX_LENGTH ||
      !isRecord(config) ||
      config["index_id"] !== indexId
    ) {
      return Result.err(
        new CorpusIndexError({
          message: `corpus index ${indexId} metadata named no incarnation of it`,
        }),
      );
    }
    return Result.ok({ type: "present", incarnation });
  },

  attestIndexConfig: async (config, observer) => {
    const read = await readIndexMetadata({
      observer,
      baseUrl: mutationBaseUrl(cluster),
      path: `/api/v1/indexes/${config.index_id}`,
      init: { method: "GET" },
      timeoutMs: ADMIN_TIMEOUT_MS,
    });
    if (read.isErr()) {
      return Result.err(read.error);
    }
    if (read.value.type === "missing") {
      return Result.ok({ status: "missing" });
    }
    const { metadata } = read.value;
    if (!isRecord(metadata) || !isRecord(metadata["index_config"])) {
      return Result.err(
        new CorpusIndexError({
          message: "corpus index metadata omitted its index config",
        }),
      );
    }
    const observedConfig = metadata["index_config"];
    const difference = configDifference(config, observedConfig);
    if (difference !== null) {
      return Result.ok({ status: "different", path: difference });
    }
    const indexUri = observedConfig["index_uri"];
    if (typeof indexUri !== "string" || indexUri.length === 0) {
      return Result.err(
        new CorpusIndexError({
          message: `corpus index ${config.index_id} metadata omitted its index URI`,
        }),
      );
    }
    return Result.ok({ status: "matching", indexUri });
  },

  ingestBatch: async (indexId, ndjson, commit, observer) =>
    corpusIndexIngestOutcomeResult(
      await ingestOnce({
        observer,
        baseUrl: mutationBaseUrl(cluster),
        indexId,
        ndjson,
        commit,
        receiptMode: "compatible",
        timeoutMs: CORPUS_INDEX_INGEST_TIMEOUT_MS,
        nowMs: ingestSchedule.nowMs,
        topology: ingestTopology(cluster),
      }),
    ),

  ingestQueuedBatch: async ({ indexId, ndjson, observer }) =>
    await sendCorpusIndexIngestRetryingRefusals({
      schedule: ingestSchedule,
      budgetMs: CORPUS_INDEX_QUEUED_INGEST_TIMEOUT_MS,
      send: async (timeoutMs) =>
        await ingestOnce({
          observer,
          baseUrl: mutationBaseUrl(cluster),
          indexId,
          ndjson,
          commit: CORPUS_INDEX_COMMIT.auto,
          receiptMode: "exact-v2",
          timeoutMs,
          nowMs: ingestSchedule.nowMs,
          topology: ingestTopology(cluster),
        }),
    }),

  search: async ({
    observer,
    indexId,
    query,
    maxHits,
    startOffset,
    sortBy,
    snippetFields,
    timeRange,
    timeoutMs = CORPUS_INDEX_SEARCH_TIMEOUT_MS,
    signal,
  }) =>
    await withSearchAdmission(
      searchAdmission,
      {
        path: `/api/v1/${indexId}/search`,
        timeoutMs: Math.min(timeoutMs, CORPUS_INDEX_SEARCH_TIMEOUT_MS),
        signal,
        searches: 1,
      },
      async (remainingAfterWait) =>
        await Result.tryPromise({
          try: async () => {
            const body: Record<string, unknown> = {
              query,
              max_hits: maxHits,
              format: SEARCH_RESPONSE_FORMAT,
            };
            if (startOffset !== undefined) {
              body["start_offset"] = startOffset;
            }
            if (sortBy !== undefined) {
              body["sort_by"] = sortBy;
            }
            if (snippetFields !== undefined && snippetFields.length > 0) {
              body["snippet_fields"] = snippetFields.join(",");
            }
            if (timeRange !== undefined) {
              body["start_timestamp"] = timeRange.start;
              body["end_timestamp"] = timeRange.end;
            }
            const response = await requestJson({
              observer,
              baseUrl: searchBaseUrl(cluster),
              path: `/api/v1/${indexId}/search`,
              init: {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify(body),
              },
              timeoutMs: remainingAfterWait,
              signal,
            });
            if (!isRecord(response)) {
              throw new CorpusIndexError({
                message: "corpus index search returned an invalid response",
              });
            }
            const numHits = response["num_hits"];
            const hits = parseRecordArray(response["hits"]);
            // The engine includes `snippets` only when snippet fields were
            // requested and at least one hit exists: without either, a missing
            // key carries no snippets; with both, a missing key is a malformed
            // response.
            const snippetsExpected =
              snippetFields !== undefined &&
              snippetFields.length > 0 &&
              hits !== null &&
              hits.length > 0;
            const snippets =
              response["snippets"] === undefined && !snippetsExpected
                ? []
                : parseRecordArray(response["snippets"]);
            if (
              typeof numHits !== "number" ||
              !Number.isFinite(numHits) ||
              numHits < 0 ||
              hits === null ||
              snippets === null
            ) {
              throw new CorpusIndexError({
                message: "corpus index search returned an invalid response",
              });
            }
            reportCorpusEngineAnswer(corpusEngineAnswerOf(response));
            return {
              numHits,
              hits,
              snippets,
            };
          },
          catch: toCorpusIndexError,
        }),
    ),

  scoredSearch: async (input) => {
    const { path, body } = corpusIndexScoredSearchRequest(input);
    return await withSearchAdmission(
      searchAdmission,
      {
        path,
        timeoutMs: Math.min(
          input.timeoutMs ?? CORPUS_INDEX_SEARCH_TIMEOUT_MS,
          CORPUS_INDEX_SEARCH_TIMEOUT_MS,
        ),
        signal: input.signal,
        searches: 1,
      },
      async (remainingAfterWait) =>
        await Result.tryPromise({
          try: async () => {
            const response = await requestJson({
              observer: input.observer,
              baseUrl: searchBaseUrl(cluster),
              path,
              init: {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify(body),
              },
              timeoutMs: remainingAfterWait,
              signal: input.signal,
            });
            const parsed = parseCorpusIndexScoredSearchResponse(
              response,
              input.requiredFields,
            );
            if (parsed === null) {
              throw new CorpusIndexError({
                message:
                  "corpus index scored search returned an invalid response",
              });
            }
            reportCorpusEngineAnswer(corpusEngineAnswerOf(response));
            return parsed;
          },
          catch: toCorpusIndexError,
        }),
    );
  },

  aggregate: async ({
    indexId,
    query,
    filter,
    aggs,
    observer,
    timeoutMs = CORPUS_INDEX_AGGREGATION_TIMEOUT_MS,
    signal,
  }) => {
    const path =
      filter === undefined
        ? `/api/v1/${indexId}/search`
        : `/api/v1/_elastic/${indexId}/_search?${STRICT_ELASTIC_READ}`;
    return await withSearchAdmission(
      searchAdmission,
      {
        path,
        timeoutMs: Math.min(timeoutMs, CORPUS_INDEX_AGGREGATION_TIMEOUT_MS),
        signal,
        searches: 1,
      },
      async (remainingAfterWait) =>
        await Result.tryPromise({
          try: async () => {
            const response = await requestJson({
              observer,
              baseUrl: searchBaseUrl(cluster),
              path,
              init: {
                method: "POST",
                headers: { "content-type": "application/json" },
                // Aggregations only: hits are the expensive part of the
                // response and the caller wants counts, not documents.
                body: JSON.stringify(
                  filter === undefined
                    ? {
                        query,
                        max_hits: 0,
                        aggs,
                        format: SEARCH_RESPONSE_FORMAT,
                      }
                    : {
                        size: 0,
                        track_total_hits: false,
                        query: aggregationQueryDsl(query, filter),
                        aggs,
                      },
                ),
              },
              timeoutMs: remainingAfterWait,
              signal,
            });
            if (
              !isRecord(response) ||
              !isRecord(response["aggregations"]) ||
              elasticAnswerHasFailedShards(response)
            ) {
              throw new CorpusIndexError({
                message:
                  "corpus index aggregation returned an invalid response",
              });
            }
            reportCorpusEngineAnswer(corpusEngineAnswerOf(response));
            return response["aggregations"];
          },
          catch: toCorpusIndexError,
        }),
    );
  },

  aggregateBatch: async ({
    indexId,
    aggregations,
    filter,
    observer,
    timeoutMs = CORPUS_INDEX_AGGREGATION_TIMEOUT_MS,
    signal,
  }) => {
    const header = JSON.stringify({ index: indexId });
    const searches = aggregations.map((aggregation) => ({
      aggregation,
      line: `${header}\n${JSON.stringify({
        size: 0,
        track_total_hits: false,
        query: aggregationQueryDsl(aggregation.query, filter),
        aggs: aggregation.aggs,
      })}\n`,
    }));
    const answered = await Promise.all(
      multiSearchBatches(searches).map(async (batch) => {
        const body = batch.map(({ line }) => line).join("");
        return await sendMultiSearch({
          searchAdmission,
          aggregations: batch.map(({ aggregation }) => aggregation),
          request: {
            observer,
            baseUrl: searchBaseUrl(cluster),
            path: MULTI_SEARCH_PATH,
            init: {
              method: "POST",
              headers: { "content-type": "application/x-ndjson" },
              body,
              // A search over the body limit goes alone and the engine
              // answers 413 before reading it; a pooled socket would hand
              // the next request a connection the engine resets.
              ...(Buffer.byteLength(body) > MULTI_SEARCH_MAX_BYTES
                ? { keepalive: false }
                : {}),
            },
            timeoutMs: Math.min(timeoutMs, CORPUS_INDEX_AGGREGATION_TIMEOUT_MS),
            signal,
          },
        });
      }),
    );
    return answered.flat();
  },

  deleteByQuery: async ({ indexId, query }, observer) =>
    await Result.tryPromise({
      try: async () => {
        const response = await requestJson({
          observer,
          baseUrl: mutationBaseUrl(cluster),
          path: `/api/v1/${indexId}/delete-tasks`,
          init: {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ query }),
          },
          timeoutMs: ADMIN_TIMEOUT_MS,
        });
        const createdAtSeconds = isRecord(response)
          ? response["create_timestamp"]
          : null;
        if (
          !isRecord(response) ||
          typeof response["opstamp"] !== "number" ||
          !Number.isSafeInteger(response["opstamp"]) ||
          response["opstamp"] < 0 ||
          typeof createdAtSeconds !== "number" ||
          !Number.isSafeInteger(createdAtSeconds) ||
          createdAtSeconds < 0
        ) {
          throw new CorpusIndexError({
            message: "corpus index delete task returned an invalid response",
          });
        }
        return {
          opstamp: response["opstamp"],
          createdAt: Temporal.Instant.fromEpochMilliseconds(
            createdAtSeconds * METASTORE_TIMESTAMP_UNIT_MS,
          ),
        };
      },
      catch: toCorpusIndexError,
    }),

  readDeleteSettlements: async ({ indexId, tasks, observer }) =>
    await Result.tryPromise({
      try: async () => {
        const deadline =
          Temporal.Now.instant().epochMilliseconds + SETTLEMENT_SCAN_TIMEOUT_MS;
        const remainingBudget = (): number => {
          const remaining = deadline - Temporal.Now.instant().epochMilliseconds;
          if (remaining <= 0) {
            throw new CorpusIndexError({
              message: `corpus index delete settlement exceeded its ${SETTLEMENT_SCAN_TIMEOUT_MS}ms budget`,
            });
          }
          return Math.min(remaining, ADMIN_TIMEOUT_MS);
        };
        const readSplitPass = async (): Promise<SplitPass> => {
          let offset = 0;
          const pass: SettlementSplit[] = [];
          const readSplitPage = async (): Promise<void> => {
            const response = await requestJson({
              observer,
              baseUrl: mutationBaseUrl(cluster),
              path: `/api/v1/indexes/${indexId}/splits?offset=${offset}&limit=${SPLIT_PAGE_SIZE}&split_states=${SETTLEMENT_SPLIT_STATES}`,
              init: { method: "GET" },
              timeoutMs: remainingBudget(),
            });
            const splits = isRecord(response)
              ? parseRecordArray(response["splits"])
              : null;
            if (splits === null) {
              invalidSplitList();
            }
            if (pass.length + splits.length > MAX_SETTLEMENT_SPLITS) {
              throw new CorpusIndexError({
                message: `corpus index split list exceeds ${MAX_SETTLEMENT_SPLITS} splits`,
              });
            }
            for (const split of splits) {
              pass.push(parseSettlementSplit(split));
            }
            if (splits.length < SPLIT_PAGE_SIZE) {
              return;
            }
            offset += splits.length;
            await readSplitPage();
          };
          await readSplitPage();
          return pass;
        };
        // Every task of the index judges the same passes, so the list is read
        // only until each distinct exclusion instant has a stable proving set,
        // or the pass ceiling is reached, however many tasks share the read.
        const exclusionInstants = [
          ...new Set(
            tasks
              .filter(({ requiredOpstamp }) =>
                isValidRequiredOpstamp(requiredOpstamp),
              )
              .map(({ deleteCreatedAt }) =>
                toMetastoreSeconds(deleteCreatedAt),
              ),
          ),
        ];
        const passes: SplitPass[] = [];
        const readUntilStable = async (): Promise<void> => {
          if (
            passes.length === MAX_SETTLEMENT_SCAN_PASSES ||
            exclusionInstants.every(
              (seconds) => stableProvingView(passes, seconds) !== null,
            )
          ) {
            return;
          }
          passes.push(await readSplitPass());
          await readUntilStable();
        };
        await readUntilStable();
        return tasks.map((task) => judgeDeleteSettlement(passes, task));
      },
      catch: toCorpusIndexError,
    }),
});

const cachedClients = new Map<QuickwitCluster, CorpusIndexClient>();
const searchAdmissions = new Map<QuickwitCluster, CorpusSearchAdmissionGate>();

/**
 * The longest wait a corpus read arriving now should expect, across this
 * process's search queues; zero until a queue has seen enough reads to say.
 */
/**
 * Whether `reads` more search reads would each start at once on this
 * process's engine queue for `cluster`, behind no one (`hasRoomFor` of its
 * admission). Read from the queue's state; no request is made.
 */
export const corpusSearchHasRoomFor = (
  cluster: QuickwitCluster,
  requests: readonly number[],
): boolean => {
  getCorpusIndexClient(cluster);
  return searchAdmissions.get(cluster)?.hasRoomFor(requests) ?? true;
};

export const estimatedCorpusSearchWaitMs = (): number =>
  maxOf([
    0,
    ...[...searchAdmissions.values()].map((admission) =>
      admission.estimatedWaitMs(),
    ),
  ]);

/**
 * A client of its own whose ingest retry reads `ingestSchedule` instead of
 * the process clock, so a test can answer a send at once on a virtual clock
 * that a loaded machine cannot stretch.
 */
export const createCorpusIndexClientForTesting = (
  cluster: QuickwitCluster,
  ingestSchedule: CorpusIndexIngestSchedule,
): CorpusIndexClient =>
  buildClient(
    cluster,
    createCorpusSearchAdmission({
      slots: LIMITS.corpusIndexSearchConcurrency,
    }),
    ingestSchedule,
  );

export const getCorpusIndexClient = (
  cluster: QuickwitCluster,
): CorpusIndexClient => {
  const cached = cachedClients.get(cluster);
  if (cached !== undefined) {
    return cached;
  }
  // One search queue per cluster for the life of the process: every search
  // read of this process to that engine waits in it.
  const admission = createCorpusSearchAdmission({
    slots: LIMITS.corpusIndexSearchConcurrency,
  });
  const client = buildClient(
    cluster,
    admission,
    SYSTEM_CORPUS_INDEX_INGEST_SCHEDULE,
  );
  searchAdmissions.set(cluster, admission);
  cachedClients.set(cluster, client);
  return client;
};
