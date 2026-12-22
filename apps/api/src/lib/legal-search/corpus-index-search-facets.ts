import { panic, Result, TaggedError } from "better-result";

import { DEFAULT_CASE_LAW_SEARCH_FACETS } from "@stll/api-contract/search";
import { compareCodeUnit } from "@stll/collation";
import { Temporal } from "@stll/time";

import type {
  DecisionSearchFacets,
  SearchFacetBucket,
} from "@/api/lib/case-law/decision-search-facets";
import {
  compareFacetBuckets,
  compareYearBuckets,
} from "@/api/lib/case-law/decision-search-facets";
import type {
  CorpusIndexAggregateInput,
  CorpusIndexAggregations,
  CorpusIndexError,
} from "@/api/lib/legal-search/corpus-index-client";
import { DECISION_TIMESTAMP_FIELD } from "@/api/lib/legal-search/corpus-index-config";
import {
  type CorpusCourtYear,
  courtYearAggregation,
  parseCourtYearAggregation,
} from "@/api/lib/legal-search/corpus-index-court-year";
import { corpusExcludedSourcesClause } from "@/api/lib/legal-search/corpus-query";
import { LIMITS } from "@/api/lib/limits";
import { isRecord } from "@/api/lib/type-guards";

/**
 * Result-set facets served by corpus index aggregations.
 *
 * The index unit is a passage: several documents carry one decision's shared
 * fields, so a terms aggregation's `doc_count` counts passages and would read
 * as a wildly inflated decision count. Every bucket's number is therefore a
 * `cardinality` sub-aggregation over the generation's document-id field, which
 * `corpus-index-read-contract` has already proven fast — the columnar store an
 * aggregation reads. A generation that does not mark it fast never reaches
 * here: the contract refuses to build.
 *
 * Cross-filtering is a query-per-facet, not a parameter: a facet omits its own
 * filter so selecting a value inside it does not empty it. Facets whose query
 * comes out identical (the common case, a request with no filters at all)
 * share one engine round trip.
 */

/** A corpus-index aggregation could not be read as decision counts. */
class CorpusSearchFacetsError extends TaggedError("CorpusSearchFacetsError")<{
  message: string;
  cause?: unknown;
}> {}

export const CORPUS_SEARCH_FACET_NAMES = DEFAULT_CASE_LAW_SEARCH_FACETS;

export type CorpusSearchFacetName = (typeof CORPUS_SEARCH_FACET_NAMES)[number];

/**
 * How a facet is aggregated. `year` is a range rather than a terms
 * aggregation because the index maps no per-passage year: the projection
 * writes `decision_year` on a decision's opening passage only, so a terms
 * aggregation over it would describe the decisions a query matched in their
 * opening passage rather than the ones it matched at all. The timestamp field
 * is on every passage, and explicit calendar-year bounds over it are exact
 * where a fixed-interval histogram drifts a day per leap year.
 */
type CorpusFacetSpec =
  | {
      kind: "terms";
      field: string;
      /** Buckets asked of the engine, ranked by passage volume. */
      candidates: number;
      /** Buckets kept after re-ranking by decision count. */
      display: number;
    }
  | { kind: "year_range"; field: string };

/**
 * What each facet aggregates, bound in both directions at compile time: the
 * map must answer for every name the list declares, and for every facet the
 * response declares, so neither side can grow a member the other does not
 * know about.
 */
export const CORPUS_SEARCH_FACET_SPEC = {
  // Every terms facet over-fetches candidates and is cut down after the
  // cardinality sub-aggregation has run, because the engine's own bucket order
  // is passage volume: a value with many short decisions would otherwise
  // disappear behind one with fewer, longer ones. Court keeps them all, since
  // the tier grouping applies its cap per tier rather than across the list.
  court: {
    kind: "terms",
    field: "court",
    candidates: LIMITS.caseLawFacetCandidateBuckets,
    display: LIMITS.caseLawFacetCandidateBuckets,
  },
  // Kept whole like court: the buckets are stated spellings, and the caller
  // folds them into canonical kinds before cutting the list, so a kind spread
  // over several small spellings is not lost behind one large one.
  decisionType: {
    kind: "terms",
    field: "document_type",
    candidates: LIMITS.caseLawFacetCandidateBuckets,
    display: LIMITS.caseLawFacetCandidateBuckets,
  },
  source: {
    kind: "terms",
    field: "source",
    candidates: LIMITS.caseLawFacetCandidateBuckets,
    display: LIMITS.caseLawFacetLimit,
  },
  language: {
    kind: "terms",
    field: "language",
    candidates: LIMITS.caseLawFacetCandidateBuckets,
    display: LIMITS.caseLawFacetLimit,
  },
  year: { kind: "year_range", field: DECISION_TIMESTAMP_FIELD },
} as const satisfies Record<
  Exclude<keyof DecisionSearchFacets, "courtYear">,
  CorpusFacetSpec
>;

/**
 * Oldest year a bucket is offered for. Everything below it falls into the one
 * catch-all bucket the engine adds, which is not a year a reader filters by.
 */
export const CORPUS_YEAR_FACET_FLOOR = 1900;

export type CorpusYearRange = { key: string; from: number; to: number };

/**
 * Midnight UTC on 1 January, as the engine takes a bound on a datetime fast
 * field: a number of NANOSECONDS since the epoch. An ISO string is refused and
 * milliseconds are read as nanoseconds, so the unit is the whole contract.
 *
 * Every such instant is a whole number of days times 86_400 x 10^9, whose odd
 * part is small enough to sit in a double's mantissa, so the conversion is
 * exact for every year this facet spans. The panic is the proof, not a
 * fallback: a bound that lost precision would move a year boundary silently.
 */
const startOfYearNanoseconds = (year: number): number => {
  const epochNanoseconds = Temporal.Instant.from(
    `${String(year).padStart(4, "0")}-01-01T00:00:00Z`,
  ).epochNanoseconds;
  const bound = Number(epochNanoseconds);
  return BigInt(bound) === epochNanoseconds
    ? bound
    : panic(`Year boundary ${year} is not exactly representable as a bound`);
};

/**
 * One half-open `[1 Jan, 1 Jan)` range per calendar year, keyed by the year.
 * Runs one year past the current one so a decision a publisher dated ahead
 * still lands in a bucket rather than in the engine's tail.
 */
export const corpusYearRanges = (currentYear: number): CorpusYearRange[] => {
  const ranges: CorpusYearRange[] = [];
  for (let year = CORPUS_YEAR_FACET_FLOOR; year <= currentYear + 1; year += 1) {
    ranges.push({
      key: String(year),
      from: startOfYearNanoseconds(year),
      to: startOfYearNanoseconds(year + 1),
    });
  }
  return ranges;
};

/**
 * Per-split candidate depth behind each bucket, as the browse facets use it:
 * terms aggregations merge per-split top-k lists, and a depth at `size` alone
 * makes the merge approximate across many splits.
 */
const FACET_SEGMENT_SIZE = 5000;

/** Sub-aggregation name under every terms bucket; never a facet's own name. */
const DECISIONS_AGGREGATION = "decisions";

/** Top-level aggregation name for the whole query's decision count. */
const TOTAL_AGGREGATION = "total";
const COURT_YEAR_AGGREGATION = "courtYear";

type FacetAggregationsOptions = {
  decisionCountField: string;
  /** Facets this request answers; the aggregation is named after each. */
  names: readonly CorpusSearchFacetName[];
  /** Whether this request also carries the whole query's decision count. */
  withTotal: boolean;
  withCourtYear: boolean;
  yearRanges: readonly CorpusYearRange[];
};

const facetAggregations = ({
  decisionCountField,
  names,
  withTotal,
  withCourtYear,
  yearRanges,
}: FacetAggregationsOptions): Record<string, unknown> => {
  // KNOWN LIMITATION: this counts language versions, not judgments. The page
  // folds the versions of one judgment into a representative
  // (`collapseByLanguageGroup`), and the Postgres branch counts the fold, so a
  // judgment matched in two languages counts twice here and once there. No
  // field of the served generation carries the language-group identity, so
  // there is nothing to take the cardinality over; correcting it needs a
  // generation that projects the group key, not a change here.
  const decisions = {
    [DECISIONS_AGGREGATION]: {
      cardinality: { field: decisionCountField },
    },
  };
  const aggregationFor = (spec: CorpusFacetSpec): Record<string, unknown> => {
    switch (spec.kind) {
      case "terms":
        return {
          terms: {
            field: spec.field,
            size: spec.candidates,
            segment_size: FACET_SEGMENT_SIZE,
            // Passage volume, because that is the only order the engine can
            // rank buckets by before the sub-aggregation runs. It decides
            // which buckets survive `size`, never what a reader sees: the
            // parse re-sorts by the decision count below.
            order: { _count: "desc" },
          },
          aggs: decisions,
        };
      case "year_range":
        return {
          range: { field: spec.field, ranges: yearRanges },
          aggs: decisions,
        };
      default:
        spec satisfies never;
        return panic(`Unhandled corpus facet spec: ${String(spec)}`);
    }
  };
  const aggs = new Map<string, unknown>();
  for (const name of names) {
    aggs.set(name, aggregationFor(CORPUS_SEARCH_FACET_SPEC[name]));
  }
  if (withTotal) {
    aggs.set(TOTAL_AGGREGATION, { cardinality: { field: decisionCountField } });
  }
  if (withCourtYear) {
    aggs.set(
      COURT_YEAR_AGGREGATION,
      courtYearAggregation({
        decisionCountField,
        yearRanges,
      }),
    );
  }
  return Object.fromEntries(aggs);
};

/**
 * A cardinality value, rounded to the count it estimates. The engine answers
 * with a JSON float from a sketch, and a fractional "3.0000000001 decisions"
 * is not a number to put in front of a reader. Null when the shape is not one.
 */
export const readCardinality = (aggregation: unknown): number | null => {
  if (!isRecord(aggregation)) {
    return null;
  }
  const value = aggregation["value"];
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return null;
  }
  return Math.round(value);
};

/**
 * Terms buckets as decision counts, or null when the engine returned a shape
 * this facet cannot be read from. Null is a hard failure, never an empty
 * facet: silently reporting "no courts" would look like a query nothing
 * answers.
 */
const parseFacetBuckets = (
  aggregation: unknown,
  display: number,
): SearchFacetBucket[] | null => {
  if (!isRecord(aggregation) || !Array.isArray(aggregation["buckets"])) {
    return null;
  }
  const buckets: SearchFacetBucket[] = [];
  for (const bucket of aggregation["buckets"]) {
    if (!isRecord(bucket)) {
      return null;
    }
    const count = readCardinality(bucket[DECISIONS_AGGREGATION]);
    // A bucket the engine did not count decisions for is the failure this
    // parse exists to catch: its passage count is right there and serving it
    // would look plausible.
    if (count === null) {
      return null;
    }
    // A value no reader can filter by — a document whose court is the empty
    // string — is one bucket to leave out, not a reason to drop the whole
    // rail. These four fields are raw-tokenised text, so a non-string key
    // cannot be a value either.
    const key = bucket["key"];
    if (typeof key !== "string" || key.length === 0) {
      continue;
    }
    buckets.push({ value: key, label: null, count });
  }
  return buckets.toSorted(compareFacetBuckets).slice(0, display);
};

/**
 * Range buckets as decision counts. Only the years this request asked for are
 * read: the engine adds one unkeyed catch-all bucket for everything below the
 * first bound, and a decision older than the floor is not a year a reader
 * filters by. A year nothing matched is dropped rather than shown as zero, so
 * the facet lists the years the result set actually spans.
 */
const parseYearBuckets = (
  aggregation: unknown,
  ranges: readonly CorpusYearRange[],
): SearchFacetBucket[] | null => {
  if (!isRecord(aggregation) || !Array.isArray(aggregation["buckets"])) {
    return null;
  }
  const requested = new Set(ranges.map((range) => range.key));
  const buckets: SearchFacetBucket[] = [];
  for (const bucket of aggregation["buckets"]) {
    if (!isRecord(bucket)) {
      return null;
    }
    const key = bucket["key"];
    if (typeof key !== "string" || !requested.has(key)) {
      continue;
    }
    const count = readCardinality(bucket[DECISIONS_AGGREGATION]);
    if (count === null) {
      return null;
    }
    if (count > 0) {
      buckets.push({ value: key, label: null, count });
    }
  }
  return buckets.toSorted(compareYearBuckets);
};

/** The buckets a facet's own aggregation kind reads out of the answer. */
const parseFacetAggregation = (
  name: CorpusSearchFacetName,
  aggregation: unknown,
  yearRanges: readonly CorpusYearRange[],
): SearchFacetBucket[] | null => {
  const spec: CorpusFacetSpec = CORPUS_SEARCH_FACET_SPEC[name];
  switch (spec.kind) {
    case "terms":
      return parseFacetBuckets(aggregation, spec.display);
    case "year_range":
      return parseYearBuckets(aggregation, yearRanges);
    default:
      spec satisfies never;
      return panic(`Unhandled corpus facet spec: ${String(spec)}`);
  }
};

/** One engine round trip: the facets that share a query, and their names. */
type FacetRequest = {
  names: CorpusSearchFacetName[];
  query: string;
  withTotal: boolean;
  withCourtYear: boolean;
};

type FacetRequestsOptions = {
  queryFor: CorpusFacetQuery;
  totalQuery: string;
  excludedSourceIds: readonly string[];
  requestedFacets: readonly (CorpusSearchFacetName | "courtYear")[];
};

/**
 * Group the facets by the query they run under, so a request with no filters
 * — every cross-filtered query identical to the full one — costs one round
 * trip instead of five.
 */
const facetRequests = ({
  queryFor,
  totalQuery,
  excludedSourceIds,
  requestedFacets,
}: FacetRequestsOptions): FacetRequest[] => {
  // Applied here rather than by the caller, so no query this module sends can
  // be the one that forgot it: hydration re-applies the policy to the hits, so
  // without it a revoked source keeps a bucket and a count while contributing
  // none of the decisions behind them.
  // Sorted, because the set arrives in whatever order the registry read it
  // in, and the query text is what a cached aggregation is keyed by.
  const excluded = corpusExcludedSourcesClause(
    excludedSourceIds.toSorted(compareCodeUnit),
  );
  const byQuery = new Map<string, FacetRequest>();
  const requestFor = (rawQuery: string): FacetRequest => {
    const query =
      excluded === null ? rawQuery : `(${rawQuery}) AND ${excluded}`;
    const existing = byQuery.get(query);
    if (existing !== undefined) {
      return existing;
    }
    const created: FacetRequest = {
      names: [],
      query,
      withTotal: false,
      withCourtYear: false,
    };
    byQuery.set(query, created);
    return created;
  };
  requestFor(totalQuery).withTotal = true;
  for (const name of new Set(requestedFacets)) {
    if (name === "courtYear") {
      requestFor(totalQuery).withCourtYear = true;
      continue;
    }
    requestFor(queryFor(name)).names.push(name);
  }
  return [...byQuery.values()];
};

/**
 * The engine query one facet is counted under: this facet's own filter
 * dropped, every other filter kept.
 *
 * A function rather than a record, because a record is a shape a facet can go
 * missing from — and a facet whose query went missing is sent to the engine
 * with no query at all, which it refuses, taking the whole filter rail and the
 * result total down with it. Asked per name from the declared list, a facet
 * added to that list cannot be forgotten here.
 */
export type CorpusFacetQuery = (facet: CorpusSearchFacetName) => string;

/** The engine call this read makes; injected so a test needs no network. */
export type CorpusAggregate = (
  input: Pick<CorpusIndexAggregateInput, "query" | "aggs">,
) => Promise<Result<CorpusIndexAggregations, CorpusIndexError>>;

type IsReadableCorpusAggregationOptions = {
  /** The aggregation's name in the engine request. */
  name: string;
  answer: unknown;
  currentYear: number;
};

/**
 * Whether `readCorpusSearchFacets` reads this named answer as an answer. A
 * cache keeps only these: an answer it would refuse, or a court-by-year
 * matrix it would report not counted, is asked again rather than replayed.
 */
export const isReadableCorpusAggregation = ({
  name,
  answer,
  currentYear,
}: IsReadableCorpusAggregationOptions): boolean => {
  if (name === TOTAL_AGGREGATION) {
    return readCardinality(answer) !== null;
  }
  const yearRanges = corpusYearRanges(currentYear);
  if (name === COURT_YEAR_AGGREGATION) {
    return (
      parseCourtYearAggregation({ aggregation: answer, yearRanges }) !== null
    );
  }
  const facet = CORPUS_SEARCH_FACET_NAMES.find((known) => known === name);
  return (
    facet !== undefined &&
    parseFacetAggregation(facet, answer, yearRanges) !== null
  );
};

type ReadCorpusSearchFacetsOptions = {
  aggregate: CorpusAggregate;
  requestedFacets?: readonly (CorpusSearchFacetName | "courtYear")[];
  /**
   * Sources whose redistribution permission is revoked. Their documents leave
   * the index asynchronously, so every aggregation excludes them by name.
   */
  excludedSourceIds: readonly string[];
  /** Newest year the facet offers a bucket for, minus the one-year lookahead. */
  currentYear: number;
  decisionCountField: string;
  queryFor: CorpusFacetQuery;
  /** The request's full query: what the total counts. */
  totalQuery: string;
};

type CorpusSearchFacetsRead = {
  facets: Record<CorpusSearchFacetName, SearchFacetBucket[]>;
  /** Distinct decisions the whole query matches. */
  total: number;
  courtYear: CorpusCourtYear | null;
};

export const readCorpusSearchFacets = async ({
  aggregate,
  requestedFacets = CORPUS_SEARCH_FACET_NAMES,
  currentYear,
  excludedSourceIds,
  decisionCountField,
  queryFor,
  totalQuery,
}: ReadCorpusSearchFacetsOptions): Promise<
  Result<CorpusSearchFacetsRead, CorpusSearchFacetsError>
> => {
  const yearRanges = requestedFacets.some(
    (name) => name === "year" || name === "courtYear",
  )
    ? corpusYearRanges(currentYear)
    : [];
  const requests = facetRequests({
    queryFor,
    totalQuery,
    excludedSourceIds,
    requestedFacets,
  });
  const answers = await Promise.all(
    requests.map(
      async ({ names, query, withTotal, withCourtYear }) =>
        await aggregate({
          query,
          aggs: facetAggregations({
            decisionCountField,
            names,
            withTotal,
            withCourtYear,
            yearRanges,
          }),
        }),
    ),
  );

  const facets = new Map<CorpusSearchFacetName, SearchFacetBucket[]>([
    ["court", []],
    ["decisionType", []],
    ["source", []],
    ["language", []],
    ["year", []],
  ]);
  let total: number | null = null;
  let courtYear: CorpusCourtYear | null = null;
  for (const [index, answer] of answers.entries()) {
    const request = requests[index];
    if (request === undefined) {
      return Result.err(
        new CorpusSearchFacetsError({
          message: "corpus index facet answers did not match the requests",
        }),
      );
    }
    if (Result.isError(answer)) {
      return Result.err(
        new CorpusSearchFacetsError({
          message: answer.error.message,
          cause: answer.error,
        }),
      );
    }
    if (request.withTotal) {
      total = readCardinality(answer.value[TOTAL_AGGREGATION]);
    }
    if (request.withCourtYear) {
      courtYear = parseCourtYearAggregation({
        aggregation: answer.value[COURT_YEAR_AGGREGATION],
        yearRanges,
      });
    }
    for (const name of request.names) {
      const buckets = parseFacetAggregation(
        name,
        answer.value[name],
        yearRanges,
      );
      if (buckets === null) {
        return Result.err(
          new CorpusSearchFacetsError({
            message: `corpus index returned an unreadable ${name} facet aggregation`,
          }),
        );
      }
      facets.set(name, buckets);
    }
  }

  const court =
    facets.get("court") ?? panic("Missing declared corpus facet: court");
  const decisionType =
    facets.get("decisionType") ??
    panic("Missing declared corpus facet: decisionType");
  const source =
    facets.get("source") ?? panic("Missing declared corpus facet: source");
  const language =
    facets.get("language") ?? panic("Missing declared corpus facet: language");
  const year =
    facets.get("year") ?? panic("Missing declared corpus facet: year");
  if (total === null) {
    return Result.err(
      new CorpusSearchFacetsError({
        message: "corpus index did not answer every requested facet",
      }),
    );
  }
  return Result.ok({
    facets: { court, decisionType, source, language, year },
    total,
    courtYear,
  });
};
