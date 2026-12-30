import { panic, Result, UnhandledException } from "better-result";
import { afterEach, describe, expect, test } from "bun:test";
import { PgDialect } from "drizzle-orm/pg-core";

import {
  CASE_LAW_HIT_ORDERS,
  caseLawHitGroup,
} from "@stll/api-contract/search";
import { NO_EXPANSION_DICTIONARY_IDENTITY } from "@stll/legal-morphology/dictionary";
import { rejectionOf } from "@stll/property-testing/rejection";

import { envBase } from "@/api/env-base";
import { courtWeightMapFromSeed } from "@/api/handlers/case-law/court-weight-seed";
import {
  type CaseLawAnswerParts,
  everyAnswerPartRead,
  readsCaseLawHitWords,
  searchCorpusIndexDecisions,
  searchDecisionsHandler,
} from "@/api/handlers/case-law/decisions/search";
import { HttpStatusResponse } from "@/api/http/status";
import { caseLawPublicReadDb } from "@/api/lib/case-law-public-read-db";
import { sourceRegistryError } from "@/api/lib/case-law/non-redistributable-sources";
import { bodyPreviewJoin } from "@/api/lib/case-law/search-sql";
import { resolveHandlerError } from "@/api/lib/errors/handler-error-resolution";
import { requestAbortRefusal } from "@/api/lib/errors/request-abort";
import { CorpusServingGenerationAbsentError } from "@/api/lib/legal-search/corpus-index-generation-store";
import { corpusIndexReadTarget } from "@/api/lib/legal-search/corpus-index-group-contract";
import { CorpusIndexGroupNotReadyError } from "@/api/lib/legal-search/corpus-index-group-enrollment-store";
import type { ServingCorpusIndexTarget } from "@/api/lib/legal-search/corpus-index-group-enrollment-store";
import { CORPUS_INDEX_MANIFESTS } from "@/api/lib/legal-search/corpus-index-manifest";
import {
  CORPUS_INDEX_QUERY_VARIANTS,
  corpusQueryVariantCursorTarget,
} from "@/api/lib/legal-search/corpus-query-variant-policy";
import { corpusRankingCursorTarget } from "@/api/lib/legal-search/corpus-ranking-policy";
import { encodeCorpusSearchCursor } from "@/api/lib/legal-search/corpus-search-cursor";
import {
  PUBLIC_READ_TIMEOUT_CODE,
  publicReadTimeoutError,
} from "@/api/lib/legal-search/public-read-timeout";
import {
  SEARCH_INDEX_UNAVAILABLE_CODE,
  searchIndexUnavailableError,
} from "@/api/lib/legal-search/search-index-unavailable";
import { LEGAL_SEARCH_PROJECTION } from "@/api/lib/legal-search/search-projection";
import {
  requestBudgetExpiry,
  runWithinRequestLatencyCap,
} from "@/api/lib/load/request-latency-budget";
import { installRecordingLogger } from "@/api/tests/helpers/recording-telemetry";
import { createTestFetch } from "@/api/tests/helpers/test-fetch";

const testFetchState = createTestFetch();

describe("which pages read their hits' words", () => {
  test.each(CASE_LAW_HIT_ORDERS)(
    "a caller that shows them reads them on a page in %s order",
    (order) => {
      expect(readsCaseLawHitWords(undefined, order)).toBe(true);
      expect(readsCaseLawHitWords(LEGAL_SEARCH_PROJECTION.reading, order)).toBe(
        true,
      );
    },
  );

  test.each([
    LEGAL_SEARCH_PROJECTION.preview,
    LEGAL_SEARCH_PROJECTION.citation,
  ])("a %s caller reads them only where they order the page", (projection) => {
    for (const order of CASE_LAW_HIT_ORDERS) {
      // The order reads the words exactly when a full and a partial
      // match fall in different groups of it.
      expect(readsCaseLawHitWords(projection, order)).toBe(
        caseLawHitGroup("all_terms", order) !==
          caseLawHitGroup("some_terms", order),
      );
    }
    expect(readsCaseLawHitWords(projection, "all_words_first")).toBe(true);
    expect(readsCaseLawHitWords(projection, "score")).toBe(false);
  });
});

describe("case-law search body preview SQL", () => {
  test("does not expand non-array sections JSONB values", () => {
    const dialect = new PgDialect();
    const compiled = dialect.sqlToQuery(bodyPreviewJoin);

    expect(compiled.sql).toContain("CASE jsonb_typeof(d.sections)");
    expect(compiled.sql).toContain("WHEN 'array' THEN d.sections");
    expect(compiled.sql).toContain("ELSE '[]'::jsonb");
  });
});

describe("PostgreSQL metadata filter admission", () => {
  const unreadableDb = Object.assign(
    async () => panic("Rejected metadata filters must not read the database"),
    caseLawPublicReadDb,
  );

  test.each([
    { category: "A" },
    { hasLegalSentence: true },
    { hasLegalSentence: false },
    { category: "B", hasLegalSentence: false },
  ])("refuses unindexed filters before querying (%j)", async (filters) => {
    const result = await searchDecisionsHandler({
      body: { query: "náhrada škody", country: "CZE", ...filters },
      caseLawDb: unreadableDb,
      observer: "unobserved",
    });
    expect(result).toBeInstanceOf(HttpStatusResponse);
    if (!(result instanceof HttpStatusResponse)) {
      panic("Expected metadata-filter rejection");
    }
    expect(result.code).toBe(400);
    expect(result.response.message).toContain("require corpus-index search");
    expect(result.response.message).toContain(
      "Remove category and hasLegalSentence",
    );
  });
});

test("the corpus handler rejects a cursor after a query variant changes", async () => {
  const manifest = CORPUS_INDEX_MANIFESTS.case_law_v7;
  const resolution = corpusIndexReadTarget({
    manifest,
    jurisdiction: "SVK",
    attestedGroups: new Set(),
    enrolledGroups: new Set(),
  });
  if (resolution.type !== "ready") {
    panic("Expected the base Slovak corpus group to be ready");
  }
  const target = {
    ...resolution.target,
    manifest,
    serving: {
      family: "case_law",
      generation: manifest.generation,
      cluster: manifest.cluster,
    },
  } as const satisfies ServingCorpusIndexTarget;
  const unreadableDb = Object.assign(
    async () =>
      panic("A cursor for another variant must not read rows or court weights"),
    caseLawPublicReadDb,
  );
  for (const mintedVariant of CORPUS_INDEX_QUERY_VARIANTS) {
    const cursor = encodeCorpusSearchCursor({
      dictionary: NO_EXPANSION_DICTIONARY_IDENTITY,
      id: "5a3e6f52-1f0b-4f7e-9a44-3f2c1d0e9b8a",
      score: 0.5,
      sort: "relevance",
      windowStart: 0,
      target: corpusQueryVariantCursorTarget(
        corpusRankingCursorTarget(
          target.cursorTarget,
          envBase.CORPUS_INDEX_RANKING_MODE,
        ),
        mintedVariant,
      ),
    });
    const result = await searchCorpusIndexDecisions({
      body: { query: "§ 451 Občianskeho zákonníka", country: "SVK", cursor },
      caseLawDb: unreadableDb,
      observer: "unobserved",
      dependencies: {
        configuredVariant: mintedVariant === "off" ? "provision-refs" : "off",
        readServingTarget: async () => Result.ok(target),
      },
    });
    expect(result).toBeInstanceOf(HttpStatusResponse);
    if (!(result instanceof HttpStatusResponse)) {
      panic("Expected cross-variant cursor rejection");
    }
    expect(result.code).toBe(400);
    expect(result.response).toEqual({ message: "Invalid cursor" });
  }
});

describe("a search against a serving cluster that holds no index", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    testFetchState.restore();
  });

  test.each(["relevance", "newest"] as const)(
    "answers the typed retryable 503 under the %s order",
    async (sort) => {
      const requested: string[] = [];
      testFetchState.set(
        Object.assign(
          async (input: string | URL | Request) => {
            requested.push(
              input instanceof Request ? input.url : String(input),
            );
            return await Promise.resolve(
              Response.json(
                { message: "could not find indexes matching the IDs" },
                { status: 404 },
              ),
            );
          },
          { preconnect: originalFetch.preconnect },
        ),
      );
      const manifest = CORPUS_INDEX_MANIFESTS.case_law_v7;
      const resolution = corpusIndexReadTarget({
        manifest,
        jurisdiction: "CZE",
        attestedGroups: new Set(),
        enrolledGroups: new Set(),
      });
      if (resolution.type !== "ready") {
        panic("Expected the base Czech corpus group to be ready");
      }
      const target = {
        ...resolution.target,
        manifest,
        serving: {
          family: "case_law",
          generation: manifest.generation,
          cluster: manifest.cluster,
        },
      } as const satisfies ServingCorpusIndexTarget;
      // The engine fails the first round, so no candidate is ever hydrated.
      const unreadableDb = Object.assign(
        async () => panic("A failed scan must not read decision rows"),
        caseLawPublicReadDb,
      );

      const outcome = await rejectionOf(
        searchCorpusIndexDecisions({
          body: {
            query: "smlouva",
            country: "CZE",
            limit: 1,
            sort,
            strict: true,
          },
          caseLawDb: unreadableDb,
          observer: "unobserved",
          dependencies: {
            loadCourtWeights: async () =>
              await Promise.resolve(courtWeightMapFromSeed()),
            readServingTarget: async () =>
              await Promise.resolve(Result.ok(target)),
            readSourceRegistry: async () =>
              await Promise.resolve(
                Result.ok({ excludedSourceIds: [], nameById: new Map() }),
              ),
          },
        }),
      );

      expect(requested.length).toBeGreaterThan(0);
      // The route hands the rejection on inside `Result.tryPromise`, which
      // wraps it; the boundary answers with the HandlerError it resolves.
      expect(
        resolveHandlerError(new UnhandledException({ cause: outcome })),
      ).toMatchObject({
        status: 503,
        code: SEARCH_INDEX_UNAVAILABLE_CODE,
        retryable: true,
      });
    },
  );
});

const SERVING_TARGET_REFUSALS = [
  {
    name: "before any case-law generation serves",
    failure: new CorpusServingGenerationAbsentError({
      message: "No serving corpus generation: case_law",
      family: "case_law",
    }),
  },
  {
    name: "while its index group is not ready",
    failure: new CorpusIndexGroupNotReadyError({
      message: "Corpus index group is not ready",
      indexId: "case_law_v7_cs_sk",
      reason: "pending",
    }),
  },
];

test.each(SERVING_TARGET_REFUSALS)(
  "a search $name answers the typed retryable 503",
  async ({ failure }) => {
    const requested: string[] = [];
    const originalFetch = globalThis.fetch;
    testFetchState.set(
      Object.assign(
        async (input: string | URL | Request) => {
          requested.push(input instanceof Request ? input.url : String(input));
          return await Promise.resolve(Response.json({}, { status: 500 }));
        },
        { preconnect: originalFetch.preconnect },
      ),
    );
    const unreadableDb = Object.assign(
      async () => panic("No serving generation must not read decision rows"),
      caseLawPublicReadDb,
    );
    const outcome = await searchCorpusIndexDecisions({
      body: { query: "smlouva", country: "CZE", limit: 1 },
      caseLawDb: unreadableDb,
      observer: "unobserved",
      dependencies: {
        readServingTarget: async () =>
          await Promise.resolve(Result.err(failure)),
      },
    }).finally(() => {
      testFetchState.restore();
    });

    expect(requested).toEqual([]);
    expect(outcome).toBeInstanceOf(HttpStatusResponse);
    if (!(outcome instanceof HttpStatusResponse)) {
      return;
    }
    // The returned envelope is the body the route error mapping renders for
    // the thrown refusal, so a client cannot tell the two paths apart.
    const thrown = searchIndexUnavailableError(failure);
    expect(outcome.code).toBe(thrown.status);
    // Compared as a value: the envelope's declared type is the union of every
    // body the route may return.
    const body: unknown = outcome.response;
    expect(body).toEqual({
      code: thrown.code,
      message: thrown.message,
      hint: thrown.hint,
      retryable: thrown.retryable,
    });
    expect(outcome.response).toMatchObject({
      code: SEARCH_INDEX_UNAVAILABLE_CODE,
    });
  },
);

describe("a result set is described only when the request names its facets", () => {
  afterEach(() => {
    testFetchState.restore();
  });

  test.each([
    {
      label: "absent",
      facets: undefined,
      describeOnly: false,
      aggregations: 0,
    },
    { label: "total only", facets: [], describeOnly: false, aggregations: 1 },
    { label: "court", facets: ["court"], describeOnly: false, aggregations: 1 },
    {
      label: "description only",
      facets: ["court"],
      describeOnly: true,
      aggregations: 1,
    },
  ] as const)(
    "asks the engine for $aggregations result-set aggregations (facets: $label)",
    async ({ label, facets, describeOnly, aggregations }) => {
      const originalFetch = globalThis.fetch;
      const bodies: Record<string, unknown>[] = [];
      // The scan answers once the facet arm has sent its aggregation (or at
      // once when none is expected), then fails so no row is read.
      const aggregationSent = Promise.withResolvers<undefined>();
      if (aggregations === 0) {
        aggregationSent.resolve(undefined);
      }
      testFetchState.set(
        Object.assign(
          async (
            _input: string | URL | Request,
            init?: Parameters<typeof fetch>[1],
          ) => {
            const body: Record<string, unknown> =
              typeof init?.body === "string" ? JSON.parse(init.body) : {};
            bodies.push(body);
            if (body["aggs"] === undefined) {
              if (describeOnly) {
                panic("A description alone must not scan a page");
              }
              await aggregationSent.promise;
            } else {
              aggregationSent.resolve(undefined);
            }
            return Response.json(
              { message: "could not find indexes matching the IDs" },
              { status: 404 },
            );
          },
          { preconnect: originalFetch.preconnect },
        ),
      );
      const manifest = CORPUS_INDEX_MANIFESTS.case_law_v7;
      const resolution = corpusIndexReadTarget({
        manifest,
        jurisdiction: "CZE",
        attestedGroups: new Set(),
        enrolledGroups: new Set(),
      });
      if (resolution.type !== "ready") {
        panic("Expected the base Czech corpus group to be ready");
      }
      const target = {
        ...resolution.target,
        manifest,
        serving: {
          family: "case_law",
          generation: manifest.generation,
          cluster: manifest.cluster,
        },
      } as const satisfies ServingCorpusIndexTarget;
      let registryReads = 0;
      const unreadableDb = Object.assign(
        async () => panic("A failed scan must not read decision rows"),
        caseLawPublicReadDb,
      );

      const [settlement] = await Promise.allSettled([
        searchCorpusIndexDecisions({
          body: {
            // A query no other test caches an aggregation for.
            query: `describe result set ${label}`,
            country: "CZE",
            limit: 1,
            strict: true,
            ...(facets === undefined ? {} : { facets: [...facets] }),
            ...(describeOnly ? { describeOnly: true } : {}),
          },
          caseLawDb: unreadableDb,
          observer: "unobserved",
          dependencies: {
            loadCourtWeights: async () =>
              await Promise.resolve(courtWeightMapFromSeed()),
            readServingTarget: async () =>
              await Promise.resolve(Result.ok(target)),
            readSourceRegistry: async () => {
              registryReads += 1;
              return await Promise.resolve(
                Result.ok({ excludedSourceIds: [], nameById: new Map() }),
              );
            },
          },
        }),
      ]);
      if (settlement.status === "fulfilled" && !describeOnly) {
        panic("Expected the search to fail against a missing index");
      }
      const answer =
        settlement.status === "fulfilled"
          ? settlement.value
          : settlement.reason;

      expect(bodies.filter((body) => body["aggs"] !== undefined)).toHaveLength(
        aggregations,
      );
      // The facet arm's source-policy read goes with its aggregations, so
      // none without facets also proves no aggregation can follow.
      expect(registryReads).toBe(aggregations);
      expect(bodies.some((body) => body["aggs"] === undefined)).toBe(
        !describeOnly,
      );
      if (describeOnly) {
        // A description the engine could not read is a refusal the reader
        // can retry, never an empty rail.
        expect(answer).toMatchObject({
          code: 503,
          response: { code: SEARCH_INDEX_UNAVAILABLE_CODE, retryable: true },
        });
      }
    },
  );
});

test("a description whose court-by-year matrix was unread is answered and not counted", async () => {
  const originalFetch = globalThis.fetch;
  testFetchState.set(
    Object.assign(
      async (
        _input: string | URL | Request,
        init?: Parameters<typeof fetch>[1],
      ) => {
        const body: Record<string, unknown> =
          typeof init?.body === "string" ? JSON.parse(init.body) : {};
        if (body["aggs"] === undefined) {
          panic("A description alone must not scan a page");
        }
        // The total is counted; the matrix aggregation is absent.
        return await Promise.resolve(
          Response.json({ aggregations: { total: { value: 3 } } }),
        );
      },
      { preconnect: originalFetch.preconnect },
    ),
  );
  const manifest = CORPUS_INDEX_MANIFESTS.case_law_v7;
  const resolution = corpusIndexReadTarget({
    manifest,
    jurisdiction: "CZE",
    attestedGroups: new Set(),
    enrolledGroups: new Set(),
  });
  if (resolution.type !== "ready") {
    panic("Expected the base Czech corpus group to be ready");
  }
  const target = {
    ...resolution.target,
    manifest,
    serving: {
      family: "case_law",
      generation: manifest.generation,
      cluster: manifest.cluster,
    },
  } as const satisfies ServingCorpusIndexTarget;
  const reported: CaseLawAnswerParts[] = [];

  const answer = await searchCorpusIndexDecisions({
    body: {
      // A query no other test caches an aggregation for.
      query: "describe an unread court year matrix",
      country: "CZE",
      limit: 1,
      strict: true,
      facets: ["courtYear"],
      describeOnly: true,
    },
    caseLawDb: Object.assign(
      async () => panic("A description alone must not read decision rows"),
      caseLawPublicReadDb,
    ),
    observer: "unobserved",
    dependencies: {
      loadCourtWeights: async () =>
        await Promise.resolve(courtWeightMapFromSeed()),
      readServingTarget: async () => await Promise.resolve(Result.ok(target)),
      readSourceRegistry: async () =>
        await Promise.resolve(
          Result.ok({ excludedSourceIds: [], nameById: new Map() }),
        ),
    },
    reportAnswerParts: (parts) => {
      reported.push(parts);
    },
  }).finally(() => {
    testFetchState.restore();
  });

  expect(answer).toMatchObject({ hits: [] });
  expect(reported).toEqual([
    {
      termDecisionCounts: { state: "not_due" },
      facets: { state: "not_counted", reason: "failed" },
      queryExpansion: { state: "complete" },
    },
  ]);
  expect(reported.every(everyAnswerPartRead)).toBe(false);
});

test("a description refused for an unreadable aggregation observes the facet read's failure", async () => {
  const originalFetch = globalThis.fetch;
  testFetchState.set(
    Object.assign(
      async (
        _input: string | URL | Request,
        init?: Parameters<typeof fetch>[1],
      ) => {
        const body: Record<string, unknown> =
          typeof init?.body === "string" ? JSON.parse(init.body) : {};
        if (body["aggs"] === undefined) {
          panic("A description alone must not scan a page");
        }
        // The engine answers, but with no court aggregation in it.
        return await Promise.resolve(
          Response.json({ aggregations: { total: { value: 3 } } }),
        );
      },
      { preconnect: originalFetch.preconnect },
    ),
  );
  const logs = installRecordingLogger();
  const manifest = CORPUS_INDEX_MANIFESTS.case_law_v7;
  const resolution = corpusIndexReadTarget({
    manifest,
    jurisdiction: "CZE",
    attestedGroups: new Set(),
    enrolledGroups: new Set(),
  });
  if (resolution.type !== "ready") {
    panic("Expected the base Czech corpus group to be ready");
  }
  const target = {
    ...resolution.target,
    manifest,
    serving: {
      family: "case_law",
      generation: manifest.generation,
      cluster: manifest.cluster,
    },
  } as const satisfies ServingCorpusIndexTarget;

  const answer = await searchCorpusIndexDecisions({
    body: {
      // A query no other test caches an aggregation for.
      query: "describe an unreadable court aggregation",
      country: "CZE",
      limit: 1,
      strict: true,
      facets: ["court"],
      describeOnly: true,
    },
    caseLawDb: Object.assign(
      async () => panic("A description alone must not read decision rows"),
      caseLawPublicReadDb,
    ),
    observer: "unobserved",
    dependencies: {
      loadCourtWeights: async () =>
        await Promise.resolve(courtWeightMapFromSeed()),
      readServingTarget: async () => await Promise.resolve(Result.ok(target)),
      readSourceRegistry: async () =>
        await Promise.resolve(
          Result.ok({ excludedSourceIds: [], nameById: new Map() }),
        ),
    },
  }).finally(() => {
    testFetchState.restore();
    logs.restore();
  });

  expect(answer).toMatchObject({
    code: 503,
    response: { code: SEARCH_INDEX_UNAVAILABLE_CODE, retryable: true },
  });
  const refusal = logs.records.find(
    (record) => record.message === "legal_search.index_unavailable",
  );
  expect(refusal?.attributes?.["error.class"]).toBe("CorpusSearchFacetsError");
});

/** The base Czech corpus group, serving. */
const readyCzechTarget = () => {
  const manifest = CORPUS_INDEX_MANIFESTS.case_law_v7;
  const resolution = corpusIndexReadTarget({
    manifest,
    jurisdiction: "CZE",
    attestedGroups: new Set(),
    enrolledGroups: new Set(),
  });
  if (resolution.type !== "ready") {
    panic("Expected the base Czech corpus group to be ready");
  }
  return {
    ...resolution.target,
    manifest,
    serving: {
      family: "case_law",
      generation: manifest.generation,
      cluster: manifest.cluster,
    },
  } as const satisfies ServingCorpusIndexTarget;
};

test.each([
  {
    label: "its caller's abort",
    query: "describe a read its caller ends",
    endedRead: "index",
    abortsCaller: true,
    budgetMs: 10_000,
    expected: { status: 400, code: "request_aborted" },
  },
  {
    label: "its latency budget",
    query: "describe a read its budget ends",
    endedRead: "index",
    abortsCaller: false,
    budgetMs: 50,
    expected: { status: 503, code: PUBLIC_READ_TIMEOUT_CODE },
  },
  {
    label: "its caller's abort of the source registry",
    query: "describe a registry read its caller ends",
    endedRead: "registry",
    abortsCaller: true,
    budgetMs: 10_000,
    expected: { status: 400, code: "request_aborted" },
  },
  {
    label: "its latency budget at the source registry",
    query: "describe a registry read its budget ends",
    endedRead: "registry",
    abortsCaller: false,
    budgetMs: 10_000,
    expected: { status: 503, code: PUBLIC_READ_TIMEOUT_CODE },
  },
])(
  "a description ended by $label is refused as that",
  async ({ query, endedRead, abortsCaller, budgetMs, expected }) => {
    const originalFetch = globalThis.fetch;
    const caller = new AbortController();
    testFetchState.set(
      Object.assign(
        async (
          _input: string | URL | Request,
          init?: Parameters<typeof fetch>[1],
        ) => {
          const signal = init?.signal ?? panic("Expected a bounded read");
          const ended = Promise.withResolvers<never>();
          const reject = () => ended.reject(signal.reason);
          signal.addEventListener("abort", reject);
          if (signal.aborted) {
            reject();
          }
          if (abortsCaller) {
            caller.abort();
          }
          return await ended.promise;
        },
        { preconnect: originalFetch.preconnect },
      ),
    );
    const logs = installRecordingLogger();
    const settled = await Result.tryPromise(
      async () =>
        await runWithinRequestLatencyCap(
          { label: "description", budgetMs },
          async () =>
            await searchCorpusIndexDecisions({
              body: {
                query,
                country: "CZE",
                limit: 1,
                strict: true,
                facets: ["court"],
                describeOnly: true,
              },
              caseLawDb: Object.assign(
                async () =>
                  panic("A description alone must not read decision rows"),
                caseLawPublicReadDb,
              ),
              observer: "unobserved",
              signal: caller.signal,
              dependencies: {
                loadCourtWeights: async () =>
                  await Promise.resolve(courtWeightMapFromSeed()),
                readServingTarget: async () =>
                  await Promise.resolve(Result.ok(readyCzechTarget())),
                readSourceRegistry: async () => {
                  if (endedRead === "index") {
                    return Result.ok({
                      excludedSourceIds: [],
                      nameById: new Map(),
                    });
                  }
                  if (abortsCaller) {
                    caller.abort();
                  }
                  return Result.err(
                    sourceRegistryError(
                      abortsCaller
                        ? caller.signal.reason
                        : requestBudgetExpiry("statement cancelled", {
                            clampedTimeout: true,
                          }),
                    ),
                  );
                },
              },
            }),
        ),
    ).finally(() => {
      testFetchState.restore();
      logs.restore();
    });

    // Read as the route reads it, returned or rejected.
    const answered = Result.isOk(settled) ? settled.value : settled.error;
    expect(
      requestAbortRefusal(caller.signal, answered) ??
        publicReadTimeoutError(answered),
    ).toMatchObject(expected);
    // An ended read is no defect of the server.
    expect(logs.at("ERROR")).toEqual([]);
    expect(logs.records.map(({ message }) => message)).not.toContain(
      "legal_search.index_unavailable",
    );
  },
);

test("an index that fails as its caller leaves is still reported as down", async () => {
  const originalFetch = globalThis.fetch;
  const caller = new AbortController();
  testFetchState.set(
    Object.assign(
      async () => {
        caller.abort();
        return await Promise.reject(new TypeError("Unable to connect"));
      },
      { preconnect: originalFetch.preconnect },
    ),
  );
  const logs = installRecordingLogger();

  const answer = await searchCorpusIndexDecisions({
    body: {
      query: "describe an index that fails as its caller leaves",
      country: "CZE",
      limit: 1,
      strict: true,
      facets: ["court"],
      describeOnly: true,
    },
    caseLawDb: Object.assign(
      async () => panic("A description alone must not read decision rows"),
      caseLawPublicReadDb,
    ),
    observer: "unobserved",
    signal: caller.signal,
    dependencies: {
      loadCourtWeights: async () =>
        await Promise.resolve(courtWeightMapFromSeed()),
      readServingTarget: async () =>
        await Promise.resolve(Result.ok(readyCzechTarget())),
      readSourceRegistry: async () =>
        await Promise.resolve(
          Result.ok({ excludedSourceIds: [], nameById: new Map() }),
        ),
    },
  }).finally(() => {
    testFetchState.restore();
    logs.restore();
  });

  expect(answer).toMatchObject({
    code: 503,
    response: { code: SEARCH_INDEX_UNAVAILABLE_CODE, retryable: true },
  });
});
