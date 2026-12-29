import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import {
  SEARCH_PAGE_END,
  SEARCH_PAGINATION_COMPLETE,
  SEARCH_PAGINATION_TRUNCATED_EMPTY_PAGE,
  SEARCH_PAGINATION_TRUNCATED_EXCLUSION_BUDGET,
  SEARCH_PAGINATION_TRUNCATED_SCAN_BUDGET,
} from "@stll/api-contract/search";
import { mapWithConcurrency } from "@stll/concurrency";
import { classifyFailure, readFailureBrand } from "@stll/errors";
import { assertProperty } from "@stll/property-testing";

import { toSafeId } from "@/api/lib/branded-types";
import { HandlerError, TimeoutError } from "@/api/lib/errors/tagged-errors";
import {
  CORPUS_INDEX_INCOMPLETE_ANSWER,
  type CorpusIndexAggregations,
  corpusIndexBudgetExpiry,
  CorpusIndexError,
  type CorpusIndexIncompleteAnswer,
} from "@/api/lib/legal-search/corpus-index-client";
import { quoteCorpusValue } from "@/api/lib/legal-search/corpus-query";
import { PUBLIC_READ_TIMEOUT_CODE } from "@/api/lib/legal-search/public-read-timeout";
import type { RankedHit } from "@/api/lib/legal-search/rerank";
import {
  corpusIndexReadRefusal,
  isSearchIndexUnavailable,
  SEARCH_INDEX_UNAVAILABLE_CODE,
} from "@/api/lib/legal-search/search-index-unavailable";
import { LIMITS } from "@/api/lib/limits";
import { runWithinRequestLatencyBudget } from "@/api/lib/load/request-latency-budget";
import { isRecord } from "@/api/lib/type-guards";
import { batchAnsweredBy } from "@/api/tests/helpers/aggregation-batch";

import {
  allTermsHeld,
  copiesShownSinceRead,
  distinctRequiredTerms,
  fewDecisionsHoldEveryWord,
  hitTermsFromCoverage,
  mergeWordsRead,
  rankByTermCoverage,
  readTermCoverage,
  readTermDecisionCounts,
  relaxedFetchLimit,
  relaxedPhaseOutcome,
  relaxedTopUpOutcome,
  shouldRelaxCaseLawSearch,
  wordsHeldAt,
} from "./search-relaxed";

type AggregationAnswer = Result<CorpusIndexAggregations, CorpusIndexError>;
type OneAggregation = (input: {
  query: string;
  aggs: Record<string, unknown>;
}) => Promise<AggregationAnswer>;

/** `count` distinct words, as a query's terms. */
const wordsOf = (count: number) =>
  Array.from({ length: count }, (_, index) => ({
    type: "term",
    value: `slovo${String(index)}`,
  }));

const ELIGIBLE = {
  body: {},
  intentType: "text",
  isFirstPage: true,
  requiredTerms: wordsOf(3),
  sort: "relevance",
  strictHitCount: 2,
  limit: 10,
  strictEnd: SEARCH_PAGE_END.COMPLETE,
} as const;

describe("when a short strict page is topped up", () => {
  test("a short, exhausted, first relevance page with several terms is", () => {
    expect(shouldRelaxCaseLawSearch(ELIGIBLE)).toBe(true);
    expect(shouldRelaxCaseLawSearch({ ...ELIGIBLE, strictHitCount: 0 })).toBe(
      true,
    );
  });

  test.each([
    ["strict: true", { body: { strict: true } }],
    ["a cursor or offset page", { isFirstPage: false }],
    ["sort newest", { sort: "newest" }],
    ["a full strict page", { strictHitCount: 10 }],
    ["an identifier lookup", { intentType: "identifier" }],
    ["a single required term", { requiredTerms: wordsOf(1) }],
    [
      "one word repeated",
      {
        requiredTerms: [
          { type: "term", value: "škoda" },
          { type: "term", value: "škoda" },
        ],
      },
    ],
    [
      "more words than the phase checks one by one",
      { requiredTerms: wordsOf(LIMITS.caseLawSearchTermCountsMax + 1) },
    ],
    ["a continuation", { strictEnd: SEARCH_PAGE_END.MORE }],
    ["a scan stopped by a budget", { strictEnd: SEARCH_PAGE_END.STOPPED }],
  ] as const)("%s is not", (_name, override) => {
    expect(shouldRelaxCaseLawSearch({ ...ELIGIBLE, ...override })).toBe(false);
  });

  test("the word bound counts a repeated word once", () => {
    // More occurrences than the bound, two distinct words: the queries built
    // from them hold two words, so the pass is due.
    const repeated = [
      ...Array.from({ length: LIMITS.caseLawSearchTermCountsMax + 1 }, () => ({
        type: "term",
        value: "škoda",
      })),
      { type: "term", value: "nárok" },
    ];
    expect(
      shouldRelaxCaseLawSearch({ ...ELIGIBLE, requiredTerms: repeated }),
    ).toBe(true);
  });

  test("strict: false still relaxes", () => {
    expect(
      shouldRelaxCaseLawSearch({ ...ELIGIBLE, body: { strict: false } }),
    ).toBe(true);
  });
});

describe("matched and missing words", () => {
  const terms = [
    { type: "term", value: "loajalita" },
    { type: "phrase", value: "ušlý zisk" },
    { type: "term", value: "loajalita" },
    { type: "term", value: "škoda" },
  ] as const;

  test("every distinct word is checked, in the query's order", () => {
    // Nothing is dropped for length: a word left out of the check would be
    // reported as neither matched nor missing.
    expect(distinctRequiredTerms(terms).map(({ value }) => value)).toEqual([
      "loajalita",
      "ušlý zisk",
      "škoda",
    ]);
  });

  test("a hit holds the words its coverage found and lacks the rest", () => {
    expect(hitTermsFromCoverage(terms, new Set([0, 2]))).toEqual({
      matchedTerms: ["loajalita", "škoda"],
      missingTerms: ['"ušlý zisk"'],
    });
  });

  test("matched and missing partition the distinct words for every subset", () => {
    const distinct = distinctRequiredTerms(terms);
    // Every subset of the word indexes, built by doubling.
    const subsets: number[][] = [[]];
    for (const index of distinct.keys()) {
      for (const set of subsets.slice()) {
        subsets.push([...set, index]);
      }
    }
    expect(subsets).toHaveLength(2 ** distinct.length);
    for (const subset of subsets) {
      const held = new Set(subset);
      const { matchedTerms, missingTerms } = hitTermsFromCoverage(terms, held);
      expect(matchedTerms).toHaveLength(held.size);
      expect(new Set([...matchedTerms, ...missingTerms])).toEqual(
        new Set(allTermsHeld(terms).matchedTerms),
      );
      expect(matchedTerms.length + missingTerms.length).toBe(distinct.length);
    }
  });
});

describe("when the words are counted one by one", () => {
  const SHORT = {
    intentType: "text",
    isFirstPage: true,
    requiredTerms: wordsOf(3),
    strictHitCount: 2,
    limit: 10,
    strictEnd: SEARCH_PAGE_END.COMPLETE,
  } as const;

  test("a short, exhausted first page is", () => {
    expect(fewDecisionsHoldEveryWord(SHORT)).toBe(true);
  });

  test.each([
    ["a full page", { strictHitCount: 10 }],
    ["a continuation page", { isFirstPage: false }],
    ["a scan stopped by a budget", { strictEnd: SEARCH_PAGE_END.STOPPED }],
    ["an identifier", { intentType: "identifier" }],
    ["one word", { requiredTerms: wordsOf(1) }],
  ] as const)("%s is not", (_name, override) => {
    expect(fewDecisionsHoldEveryWord({ ...SHORT, ...override })).toBe(false);
  });

  test("each word gets its own distinct decision count", async () => {
    const asked: unknown[] = [];
    const counts = await readTermDecisionCounts({
      observer: "unobserved",
      indexId: "fixture-index",
      filter: "jurisdiction:CZE",
      decisionCountField: "document_id",
      queries: ["text:a", "text:b"],
      aggregateBatch: batchAnsweredBy(async ({ query, filter, aggs }) => {
        asked.push({ query, filter, aggs });
        return Result.ok({
          decisions: { value: query === "text:a" ? 12.0000001 : 3 },
        });
      }),
    });
    expect(counts.unwrap()).toEqual([12, 3]);
    expect(asked).toContainEqual({
      query: "text:b",
      filter: "jurisdiction:CZE",
      aggs: { decisions: { cardinality: { field: "document_id" } } },
    });
  });

  test("an unreadable count fails rather than reading as zero", async () => {
    const counts = await readTermDecisionCounts({
      observer: "unobserved",
      indexId: "fixture-index",
      filter: undefined,
      decisionCountField: "document_id",
      queries: ["text:a"],
      aggregateBatch: batchAnsweredBy(async () => Result.ok({ decisions: {} })),
    });
    expect(Result.isError(counts)).toBe(true);
  });
});

describe("the counts read in one batch", () => {
  const COUNT_READ = {
    observer: "unobserved",
    indexId: "fixture-index",
    filter: "jurisdiction:CZE",
    decisionCountField: "document_id",
  } as const;

  /** What the engine answers for one query, by kind. */
  const ENGINE_ANSWERS = {
    counted: (count: number) => Result.ok({ decisions: { value: count } }),
    unreadable: () => Result.ok({ decisions: {} }),
    refused: (count: number) =>
      Result.err(
        new CorpusIndexError({ message: `refused ${count}`, status: 400 }),
      ),
    unreachable: () =>
      Result.err(
        new CorpusIndexError({ message: "gone", reach: "unreachable" }),
      ),
  } as const;

  const answersArbitrary = fc.array(
    fc.record({
      count: fc.nat(),
      kind: fc.oneof(
        { arbitrary: fc.constant("counted" as const), weight: 6 },
        {
          arbitrary: fc.constantFrom(
            "unreadable" as const,
            "refused" as const,
            "unreachable" as const,
          ),
          weight: 1,
        },
      ),
    }),
    { maxLength: 9 },
  );

  const settledCounts = (
    read: Awaited<ReturnType<typeof readTermDecisionCounts>>,
  ) =>
    Result.isOk(read)
      ? { counts: read.value }
      : {
          code: read.error.code,
          status: read.error.status,
          message: read.error.message,
        };

  test("term decision counts: one batch answers what one read per query answers", async () => {
    await assertProperty(
      "term decision counts: one batch answers what one read per query answers",
      fc.asyncProperty(answersArbitrary, async (planned) => {
        const answer = async ({ query }: { query: string }) => {
          const { count, kind } =
            planned[Number(query)] ?? panic("Expected a planned query");
          return await Promise.resolve(ENGINE_ANSWERS[kind](count));
        };
        const queries = planned.map((_, index) => String(index));

        // One read per query, the first failing one in order deciding.
        const oneByOne: number[] = [];
        let expected: ReturnType<typeof settledCounts> = { counts: oneByOne };
        for (const query of queries) {
          // db-await-in-loop: an in-memory fake, read in the query's order.
          const single = await readTermDecisionCounts({
            ...COUNT_READ,
            queries: [query],
            aggregateBatch: batchAnsweredBy(answer),
          });
          if (Result.isError(single)) {
            expected = settledCounts(single);
            break;
          }
          oneByOne.push(single.value[0] ?? panic("Expected one count"));
        }

        let requests = 0;
        const batched = await readTermDecisionCounts({
          ...COUNT_READ,
          queries,
          aggregateBatch: async (input) => {
            requests += 1;
            const answered = await batchAnsweredBy(answer)(input);
            // An answer is matched to its query by its tag, not its place.
            return answered.toReversed();
          },
        });
        expect(settledCounts(batched)).toEqual(expected);
        expect(requests).toBe(queries.length === 0 ? 0 : 1);
      }),
    );
  });
});

describe("relaxedTopUpOutcome", () => {
  const failure = new TimeoutError({
    message: "over",
    label: "case-law-relaxed-top-up",
    timeoutMs: 1, // timeout: an error fixture, nothing waits on it
  });

  test("reads the hits of a finished step", () => {
    expect(
      relaxedTopUpOutcome({ status: "complete", value: Result.ok(["hit"]) }),
    ).toEqual({ type: "read", value: ["hit"] });
  });

  test("a step its budget cut is degraded, carrying no error to observe", () => {
    expect(
      relaxedTopUpOutcome({
        status: "degraded",
        reason: "budget_exhausted",
        budgetMs: 4000,
        error: failure,
      }),
    ).toEqual({ type: "degraded", reason: "budget_exhausted" });
  });

  test.each([
    { status: "complete", value: Result.err(failure) },
    { status: "failed", error: failure },
  ] as const)("a step that failed is skipped with its error %#", (step) => {
    expect(relaxedTopUpOutcome(step)).toEqual({
      type: "skipped",
      error: failure,
    });
  });
});

test("a partial phase whose own scan stopped keeps that stop", () => {
  expect(
    relaxedPhaseOutcome(
      { provider: "index", candidates: 1, shown: 1, nextCursor: null },
      SEARCH_PAGINATION_TRUNCATED_EXCLUSION_BUDGET,
    ),
  ).toEqual({
    state: "finished",
    outcome: SEARCH_PAGINATION_TRUNCATED_EXCLUSION_BUDGET,
  });
});

test.each([
  SEARCH_PAGINATION_COMPLETE,
  SEARCH_PAGINATION_TRUNCATED_SCAN_BUDGET,
  SEARCH_PAGINATION_TRUNCATED_EMPTY_PAGE,
])(
  "a partial scan with visible hits and extra candidates keeps the hits on the finished page ($reason)",
  (scan) => {
    expect(
      relaxedPhaseOutcome(
        { provider: "index", candidates: 2, shown: 1, nextCursor: null },
        scan,
      ),
    ).toEqual({
      state: "finished",
      outcome: SEARCH_PAGINATION_TRUNCATED_SCAN_BUDGET,
    });
  },
);

test("the relaxed scan reads more than the slots to fill, within the page cap", () => {
  expect(relaxedFetchLimit(2)).toBe(6);
  expect(relaxedFetchLimit(LIMITS.caseLawSearchPageSizeMax)).toBe(
    LIMITS.caseLawSearchPageSizeMax,
  );
});

const hit = (id: string, score: number): RankedHit => ({
  id,
  score,
  lexicalScore: score,
  citationAuthority: 0,
});

const MEMBERSHIP = new Map([
  ["term-a", ["four", "two"]],
  ["term-b", ["four", "two"]],
  ["term-c", ["four"]],
  ["term-d", ["four"]],
]);

test.each(["complete", "truncated", "missing"] as const)(
  "engine coverage ranks four terms above two with %s excerpts",
  async (presentation) => {
    // Presentation is deliberately misleading or absent; it never enters the
    // coverage API. Membership in the index is the independent ranking oracle.
    let fourSnippet: string | undefined;
    switch (presentation) {
      case "missing":
        fourSnippet = undefined;
        break;
      case "truncated":
        fourSnippet = "term-a";
        break;
      case "complete":
        fourSnippet = "term-a term-b term-c term-d";
        break;
    }
    const candidates = [
      { ...hit("two", 9), snippet: "term-a term-b" },
      { ...hit("four", 1), snippet: fourSnippet },
    ];
    const queries: string[] = [];
    const coverage = await readTermCoverage({
      ids: candidates.map(({ id }) => id),
      queries: [...MEMBERSHIP.keys()],
      observer: "unobserved",
      indexId: "fixture-index",
      aggregateBatch: batchAnsweredBy(async ({ query, aggs }) => {
        queries.push(query);
        expect(query).toContain('document_id: IN ["two" "four"]');
        expect(aggs).toMatchObject({
          term_coverage: {
            terms: { size: 2, shard_size: 2, order: { _key: "asc" } },
          },
        });
        const term = [...MEMBERSHIP.keys()].find((key) => query.includes(key));
        const ids = term === undefined ? [] : (MEMBERSHIP.get(term) ?? []);
        return Result.ok({
          term_coverage: {
            buckets: ids.map((key) => ({ key, doc_count: 20 })),
            sum_other_doc_count: 0,
            doc_count_error_upper_bound: 0,
          },
        });
      }),
    });
    const coverageById = coverage.unwrap();
    expect(queries).toHaveLength(4);
    expect(
      [...coverageById].map(([id, held]) => [
        id,
        [...held].toSorted((left, right) => left - right),
      ]),
    ).toEqual([
      ["two", [0, 1]],
      ["four", [0, 1, 2, 3]],
    ]);
    expect(
      rankByTermCoverage({ ranked: candidates, coverageById }).map(
        ({ id }) => id,
      ),
    ).toEqual(["four", "two"]);
  },
);

test("equal engine coverage keeps the blended order", () => {
  expect(
    rankByTermCoverage({
      ranked: [hit("a", 3), hit("b", 2)],
      coverageById: new Map([
        ["a", new Set([0, 1])],
        ["b", new Set([1, 2])],
      ]),
    }).map(({ id }) => id),
  ).toEqual(["a", "b"]);
});

test.each([
  { buckets: [], sum_other_doc_count: 1, doc_count_error_upper_bound: 0 },
  { buckets: [], sum_other_doc_count: 0, doc_count_error_upper_bound: 1 },
])(
  "incomplete engine membership cannot silently supply coverage: %j",
  async (term_coverage) => {
    const result = await readTermCoverage({
      ids: ["a"],
      queries: ["term"],
      observer: "unobserved",
      indexId: "fixture-index",
      aggregateBatch: batchAnsweredBy(async () => Result.ok({ term_coverage })),
    });
    if (Result.isOk(result)) {
      expect.unreachable("Incomplete coverage must fail");
    }
    expect(result.error).toMatchObject({
      message: "Search term coverage is incomplete",
    });
    expect(readFailureBrand(result.error)).toEqual({
      reason: "response_invalid",
      source: "instance",
    });
  },
);

test("a candidate without measured coverage is an invariant failure", () => {
  expect(() =>
    rankByTermCoverage({ ranked: [hit("a", 1)], coverageById: new Map() }),
  ).toThrow("Missing candidate term coverage");
});

test("an unavailable coverage read returns its tagged failure", async () => {
  const cause = new CorpusIndexError({
    message: "Coverage provider unavailable",
  });
  const result = await readTermCoverage({
    ids: ["a"],
    queries: ["term"],
    observer: "unobserved",
    indexId: "fixture-index",
    aggregateBatch: batchAnsweredBy(async () => Result.err(cause)),
  });
  if (Result.isOk(result)) {
    expect.unreachable("Unavailable coverage must fail");
  }
  expect(result.error).toEqual(
    expect.objectContaining({
      _tag: "HandlerError",
      status: 503,
      code: "upstream_unavailable",
      message: "Search term coverage is temporarily unavailable",
      cause,
    }),
  );
});

const coverageFailure = async (cause: CorpusIndexError) => {
  const result = await readTermCoverage({
    ids: ["a"],
    queries: ["term"],
    observer: "unobserved",
    indexId: "fixture-index",
    aggregateBatch: batchAnsweredBy(async () => Result.err(cause)),
  });
  return Result.isOk(result)
    ? expect.unreachable("A failed coverage read must fail")
    : result.error;
};

test.each(["unreachable", "index_missing"] as const)(
  "an %s index answers coverage with the index refusal",
  async (reach) => {
    const error = await coverageFailure(
      new CorpusIndexError({ message: "index gone", reach }),
    );

    expect(error).toMatchObject({
      status: 503,
      code: SEARCH_INDEX_UNAVAILABLE_CODE,
    });
  },
);

test("a coverage read the request's budget ended is a public read timeout", async () => {
  const error = await runWithinRequestLatencyBudget(
    { label: "search_case_law", budgetMs: 0 },
    async () =>
      await coverageFailure(
        corpusIndexBudgetExpiry({
          label: "POST /coverage",
          cause: new DOMException("The operation timed out.", "TimeoutError"),
        }) ?? expect.unreachable("A budget expiry needs a request scope"),
      ),
  );

  expect(error).toMatchObject({ status: 503, code: PUBLIC_READ_TIMEOUT_CODE });
  expect(isSearchIndexUnavailable(error)).toBe(false);
});

test.each([
  { buckets: [{ key: "outside-candidates", doc_count: 1 }] },
  {
    buckets: [
      { key: "a", doc_count: 1 },
      { key: "a", doc_count: 1 },
    ],
  },
  { buckets: [{ key: "a", doc_count: 0 }] },
  { buckets: [{ key: "a", doc_count: 1.5 }] },
  { buckets: [{ key: 1, doc_count: 1 }] },
  { buckets: [null] },
])("invalid membership returns a tagged failure: %j", async ({ buckets }) => {
  const result = await readTermCoverage({
    ids: ["a"],
    queries: ["term"],
    observer: "unobserved",
    indexId: "fixture-index",
    aggregateBatch: batchAnsweredBy(async () =>
      Result.ok({
        term_coverage: {
          buckets,
          sum_other_doc_count: 0,
          doc_count_error_upper_bound: 0,
        },
      }),
    ),
  });
  if (Result.isOk(result)) {
    expect.unreachable("Invalid coverage must fail");
  }
  expect(result.error).toMatchObject({
    _tag: "HandlerError",
    status: 502,
    message: "Search term coverage is invalid",
  });
  expect(readFailureBrand(result.error)).toEqual({
    reason: "response_invalid",
    source: "instance",
  });
});

describe("the words a hit shows are read off the copy it shows", () => {
  const older = toSafeId<"corpusIndexProjectionIntent">(
    "0198e331-e578-7000-8000-0000000000b1",
  );
  const newer = toSafeId<"corpusIndexProjectionIntent">(
    "0198e331-e578-7000-8000-0000000000b2",
  );
  const read = new Map([
    ["kept", { revision: older, held: new Set([0, 1]) }],
    ["refreshed", { revision: older, held: new Set([0, 1]) }],
  ]);

  test("a decision shown from a newer copy is named for a second read", () => {
    expect(
      copiesShownSinceRead(read, (id) => (id === "refreshed" ? newer : older)),
    ).toEqual([{ id: "refreshed", revision: newer }]);
  });

  test("words read off another copy never reach a hit", () => {
    expect(wordsHeldAt(read, "kept", older)).toEqual(new Set([0, 1]));
    expect(() => wordsHeldAt(read, "refreshed", newer)).toThrow("another copy");
    expect(() => wordsHeldAt(read, "kept", null)).toThrow("another copy");
  });

  test("a second read answers for the copy it re-read", () => {
    const merged = mergeWordsRead(
      read,
      new Map([["refreshed", { revision: newer, held: new Set([0]) }]]),
    );
    expect(wordsHeldAt(merged, "refreshed", newer)).toEqual(new Set([0]));
  });
});

/**
 * The coverage read before its terms shared one batch: one aggregation per
 * term, four at a time, the first failure in term order answering. Kept as
 * the oracle the batched read must agree with.
 */
const readTermCoverageOneByOne = async ({
  aggregate,
  queries,
  ids,
}: {
  aggregate: OneAggregation;
  queries: readonly string[];
  ids: readonly string[];
}): ReturnType<typeof readTermCoverage> => {
  if (ids.length === 0) {
    return Result.ok(new Map());
  }
  const coverage = new Map(ids.map((id) => [id, new Set<number>()]));
  const candidates = `document_id: IN [${ids.map(quoteCorpusValue).join(" ")}]`;
  const results = await mapWithConcurrency({
    items: queries.map((query, index) => ({ query, index })),
    limit: 4,
    operation: async ({
      query,
      index,
    }): Promise<Result<void, HandlerError<400 | 502 | 503>>> => {
      const answer = await aggregate({
        query: `(${query}) AND (${candidates})`,
        aggs: {
          term_coverage: {
            terms: {
              field: "document_id",
              size: ids.length,
              shard_size: ids.length,
              order: { _key: "asc" },
              show_term_doc_count_error: true,
            },
          },
        },
      });
      if (Result.isError(answer)) {
        return Result.err(
          corpusIndexReadRefusal(
            answer.error,
            (answered) =>
              new HandlerError({
                code: "upstream_unavailable",
                status: 503,
                message: "Search term coverage is temporarily unavailable",
                cause: answered,
              }),
          ),
        );
      }
      const buckets = answer.value["term_coverage"];
      if (
        !isRecord(buckets) ||
        !Array.isArray(buckets["buckets"]) ||
        buckets["sum_other_doc_count"] !== 0 ||
        buckets["doc_count_error_upper_bound"] !== 0
      ) {
        return Result.err(
          classifyFailure(
            new HandlerError({
              status: 502,
              code: "internal_error",
              message: "Search term coverage is incomplete",
              cause: new CorpusIndexError({
                message: "Expected exact candidate term buckets",
              }),
            }),
            "response_invalid",
          ),
        );
      }
      const seen = new Set<string>();
      for (const bucket of buckets["buckets"]) {
        if (
          !isRecord(bucket) ||
          typeof bucket["key"] !== "string" ||
          !coverage.has(bucket["key"]) ||
          seen.has(bucket["key"]) ||
          !Number.isSafeInteger(bucket["doc_count"]) ||
          Number(bucket["doc_count"]) <= 0
        ) {
          return Result.err(
            classifyFailure(
              new HandlerError({
                status: 502,
                code: "internal_error",
                message: "Search term coverage is invalid",
                cause: new CorpusIndexError({
                  message: "Unexpected candidate term bucket",
                }),
              }),
              "response_invalid",
            ),
          );
        }
        const id = bucket["key"];
        seen.add(id);
        (coverage.get(id) ?? panic("Missing candidate coverage")).add(index);
      }
      return Result.ok(undefined);
    },
  });
  for (const result of results) {
    if (Result.isError(result)) {
      return Result.err(result.error);
    }
  }
  return Result.ok(coverage);
};

const CANDIDATES = ["a", "b", "c", "d", "e", "f"];

/** How the engine answers one term's aggregation. */
type TermAnswer =
  | { type: "holders"; holders: string[] }
  | { type: "incomplete" }
  | { type: "outsider" }
  | { type: "duplicate" }
  | {
      type: "refused";
      reach: CorpusIndexError["reach"];
      incompleteAnswer: CorpusIndexIncompleteAnswer | null;
    };

const termAnswerArbitrary = (ids: readonly string[]) =>
  fc.oneof(
    {
      weight: 6,
      arbitrary: fc.record({
        type: fc.constant("holders" as const),
        holders: fc.subarray([...ids]),
      }),
    },
    { weight: 1, arbitrary: fc.constant({ type: "incomplete" } as const) },
    { weight: 1, arbitrary: fc.constant({ type: "outsider" } as const) },
    { weight: 1, arbitrary: fc.constant({ type: "duplicate" } as const) },
    {
      weight: 1,
      arbitrary: fc.record({
        type: fc.constant("refused" as const),
        reach: fc.constantFrom(
          "answered" as const,
          "unreachable" as const,
          "index_missing" as const,
          "caller_aborted" as const,
        ),
        // An item the engine answered with less than a whole answer.
        incompleteAnswer: fc.option(
          fc.constantFrom(...Object.values(CORPUS_INDEX_INCOMPLETE_ANSWER)),
        ),
      }),
    },
  );

const coverageCaseArbitrary = fc.subarray(CANDIDATES).chain((ids) =>
  fc.record({
    ids: fc.constant(ids),
    answers: fc.array(termAnswerArbitrary(ids), { maxLength: 6 }),
    // The request carrying every term failed as a whole: each term's own
    // read would have failed the same way.
    wholeRequest: fc.option(
      fc.constantFrom(
        "answered" as const,
        "unreachable" as const,
        "caller_aborted" as const,
      ),
    ),
  }),
);

const termAnswerOf = ({
  answer,
  ids,
}: {
  answer: TermAnswer;
  ids: readonly string[];
}): AggregationAnswer => {
  const exact = (buckets: unknown[]) =>
    Result.ok({
      term_coverage: {
        buckets,
        sum_other_doc_count: 0,
        doc_count_error_upper_bound: 0,
      },
    });
  switch (answer.type) {
    case "holders":
      return exact(answer.holders.map((key) => ({ key, doc_count: 2 })));
    case "incomplete":
      return Result.ok({
        term_coverage: {
          buckets: [],
          sum_other_doc_count: 1,
          doc_count_error_upper_bound: 0,
        },
      });
    case "outsider":
      return exact([{ key: "outside", doc_count: 1 }]);
    case "duplicate":
      return exact(
        ids.length === 0
          ? []
          : [
              { key: ids[0], doc_count: 1 },
              { key: ids[0], doc_count: 1 },
            ],
      );
    case "refused":
      return Result.err(
        new CorpusIndexError({
          message: "engine refused",
          reach: answer.reach,
          incompleteAnswer: answer.incompleteAnswer ?? undefined,
        }),
      );
    default:
      answer satisfies never;
      return panic("Unhandled term answer");
  }
};

/** A read's outcome as a caller sees it: the coverage, or the refusal. */
const coverageOutcome = (read: Awaited<ReturnType<typeof readTermCoverage>>) =>
  Result.isOk(read)
    ? {
        type: "coverage",
        coverage: [...read.value].map(([id, held]) => [
          id,
          [...held].toSorted((left, right) => left - right),
        ]),
      }
    : {
        type: "refused",
        status: read.error.status,
        code: read.error.code,
        message: read.error.message,
        brand: readFailureBrand(read.error),
      };

test("term coverage read in one batch answers as the term-by-term read did", async () => {
  await assertProperty(
    "term coverage read in one batch answers as the term-by-term read did",
    fc.asyncProperty(
      coverageCaseArbitrary,
      async ({ ids, answers, wholeRequest }) => {
        const queries = answers.map((_, index) => `term${String(index)}`);
        const answerFor = (query: string): AggregationAnswer => {
          if (wholeRequest !== null) {
            return Result.err(
              new CorpusIndexError({
                message: "request failed",
                reach: wholeRequest,
              }),
            );
          }
          const index = queries.findIndex((term) =>
            query.startsWith(`((${term}) AND (`),
          );
          return termAnswerOf({
            answer: answers.at(index) ?? panic(`Unexpected query ${query}`),
            ids,
          });
        };
        let batches = 0;
        const batched = await readTermCoverage({
          ids,
          queries,
          observer: "unobserved",
          indexId: "fixture-index",
          aggregateBatch: async ({ aggregations }) => {
            batches += 1;
            // Answered out of order: the read pairs each answer by its own
            // term, never by its place.
            return await Promise.resolve(
              aggregations
                .map((aggregation) => ({
                  aggregation,
                  answer: answerFor(aggregation.query),
                }))
                .toReversed(),
            );
          },
        });
        const oneByOne = await readTermCoverageOneByOne({
          ids,
          queries,
          aggregate: async ({ query }) => answerFor(query),
        });
        expect(coverageOutcome(batched)).toEqual(coverageOutcome(oneByOne));
        // One request for every term, none when there is nothing to read.
        expect(batches).toBe(ids.length === 0 || queries.length === 0 ? 0 : 1);
      },
    ),
  );
});

test("a coverage batch that leaves a term unanswered is a bug, never zero holders", async () => {
  const read = await Result.tryPromise({
    try: async () =>
      await readTermCoverage({
        ids: ["a"],
        queries: ["term0", "term1"],
        observer: "unobserved",
        indexId: "fixture-index",
        aggregateBatch: async ({ aggregations }) =>
          await Promise.resolve(
            aggregations.slice(0, 1).map((aggregation) => ({
              aggregation,
              answer: termAnswerOf({
                answer: { type: "holders", holders: ["a"] },
                ids: ["a"],
              }),
            })),
          ),
      }),
    catch: (error) => error,
  });
  expect(Result.isError(read)).toBe(true);
});
