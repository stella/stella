import { panic, Result } from "better-result";
import { expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/pg-proxy";

import { PUBLIC_COUNTRY_UNAVAILABLE_STATUS } from "@stll/api-contract/public-country-capability";
import {
  SEARCH_PAGINATION_COMPLETE,
  SEARCH_TOTAL_TYPE,
} from "@stll/api-contract/search";
import { NO_EXPANSION_DICTIONARY_IDENTITY } from "@stll/legal-morphology/dictionary";
import { rejectionOf } from "@stll/property-testing/rejection";

import { createPublicStatuteSearch } from "@/api/handlers/legislation/public-search";
import type { readLegislationCandidateRows } from "@/api/handlers/legislation/search";
import { searchLegislationHandler } from "@/api/handlers/legislation/search";
import { projectLegislationSearchHit } from "@/api/handlers/legislation/search-response";
import { createHttpApp } from "@/api/http/app";
import { routes } from "@/api/http/route";
import { isSafePublicHandler } from "@/api/lib/api-handlers";
import { toSafeId } from "@/api/lib/branded-types";
import {
  CORPUS_INDEX_MANIFESTS,
  corpusIndexManifestDigest,
} from "@/api/lib/legal-search/corpus-index-manifest";
import {
  type readCorpusIndexSearchPage,
  scanPageEnd,
} from "@/api/lib/legal-search/corpus-index-pagination";
import {
  decodeCorpusSearchCursor,
  encodeCorpusSearchCursor,
} from "@/api/lib/legal-search/corpus-search-cursor";
import {
  LEGAL_SEARCH_PROJECTION,
  type LegalSearchProjection,
} from "@/api/lib/legal-search/search-projection";
import { legislationPublicReadDb } from "@/api/lib/legislation-public-read-db";
import type {
  LegislationReadDb,
  LegislationReadTransaction,
} from "@/api/lib/legislation-public-read-db";
import { errorBoundary } from "@/api/lib/observability/request-lifecycle";
import { serveForTest } from "@/api/tests/helpers/test-server";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

const result = {
  items: [],
  nextCursor: null,
  paginationOutcome: SEARCH_PAGINATION_COMPLETE,
  total: { type: SEARCH_TOTAL_TYPE.NOT_COUNTED },
};

const timingHit = {
  match: { type: "strict" },
  documentId: "6b1d2f34-58aa-4d1c-9d0f-2c3b4a5e6f70",
  eli: "eli/cz/act/2024/1",
  slug: null,
  title: "Timing fixture",
  country: "CZE",
  language: "cs",
  documentType: "act",
  status: "current",
  effectiveDate: "2024-01-01",
  versionValidFrom: "2024-01-01",
  versionValidTo: null,
  sourceUrl: null,
  headline: null,
  score: 1,
} as const;

const timingCandidateIds = [
  timingHit.documentId,
  "7c2e3f45-69bb-4e2d-8a1b-3c4d5e6f7081",
  "8d3f4056-7acc-4f3e-9b2c-4d5e6f708192",
] as const;

const timingSourceId = toSafeId<"legislationSource">(
  "b1a2d3e4-5678-4789-a123-456789abcdef",
);

const timingTransaction = drizzle(async () => ({
  rows: [],
})) satisfies LegislationReadTransaction;

type TimedSearchFailure = "none" | "hydration" | "index" | "ranking_sync";

/** The scan's servable check, which these fakes stand in for. */
type SelectApplied = Parameters<
  Parameters<typeof readCorpusIndexSearchPage>[0]["rankCandidates"]
>[1]["selectAppliedCandidates"];

const runTimedSearch = async (
  stageTool?: string,
  failure: TimedSearchFailure = "none",
  projection?: LegalSearchProjection,
) => {
  let clock = 0;
  let databaseReads = 0;
  let rankings = 0;
  /** The fields each scan asked the engine to highlight. */
  const snippetFieldReads: string[][] = [];
  /** Every id each candidate-row read asked for, in order. */
  const candidateRowReads: string[][] = [];
  const records: Parameters<
    NonNullable<
      NonNullable<Parameters<typeof searchLegislationHandler>[3]>["emitStage"]
    >
  >[0][] = [];
  const dependencies = {
    provider: "corpus-index",
    loadSearchConfigs: async () => [],
    readServingGeneration: async () =>
      Result.ok({
        family: "legislation",
        generation: "legislation_v2",
        cluster: "q09",
      }),
    now: () => clock,
    emitStage: (record) => {
      records.push(record);
    },
    ...(stageTool === undefined ? {} : { stageTool }),
    corpusReads: {
      readPage: async (options) => {
        snippetFieldReads.push([...options.snippetFields]);
        clock += 7;
        await options.rankCandidates(
          timingCandidateIds.map((id, index) => ({
            id,
            score: 1 - index / 10,
          })),
          {
            excludedGroups: new Set(),
            shownHitId: undefined,
            appliedProjections: () => new Map(),
            scannedUpperScores: () => new Map(),
            selectAppliedCandidates: () => {
              clock += 13;
              rankings += 1;
              if (failure === "ranking_sync" && rankings === 2) {
                throw new Error("ranking failed synchronously");
              }
              // The scan's servable check is faked here: its candidates.
              return asTestRaw<ReturnType<SelectApplied>>(
                timingCandidateIds.map((id, index) => ({
                  id,
                  score: 1 - index / 10,
                })),
              );
            },
          },
        );
        clock += 5;
        if (failure === "index") {
          throw new Error("index read failed");
        }
        const ranked = await options.rankCandidates(
          timingCandidateIds.map((id, index) => ({
            id,
            score: 1 - index / 10,
          })),
          {
            excludedGroups: new Set(),
            shownHitId: undefined,
            appliedProjections: () => new Map(),
            scannedUpperScores: () => new Map(),
            selectAppliedCandidates: () => {
              clock += 13;
              rankings += 1;
              if (failure === "ranking_sync" && rankings === 2) {
                throw new Error("ranking failed synchronously");
              }
              // The scan's servable check is faked here: its candidates.
              return asTestRaw<ReturnType<SelectApplied>>(
                timingCandidateIds.map((id, index) => ({
                  id,
                  score: 1 - index / 10,
                })),
              );
            },
          },
        );
        return {
          pageRanked: [...ranked.ranked],
          context: ranked.context,
          snippetById: new Map(),
          anchorIdById: new Map(),
          passageCountById: new Map(),
          revisionById: ranked.revisionById,
          passageClauseById: new Map(),
          copyDayById: new Map(),
          stop: { type: "exhausted" },
          scan: {
            rounds: 2,
            passagesScanned: 1,
            indexMs: 7,
            earlyStopped: false,
            roundCapHit: false,
            highlightRounds: 0,
          },
          lexicalScores: null,
          nextCursor: null,
          paginationOutcome: SEARCH_PAGINATION_COMPLETE,
          reach: "reached",
        };
      },
      readCandidateRows: (async (_tx, { ids }) => {
        candidateRowReads.push([...ids]);
        return {
          rows: ids.map((id) => ({
            id,
            sourceId: timingSourceId,
            eli: timingHit.eli,
            slug: timingHit.slug,
            title: timingHit.title,
            country: timingHit.country,
            language: timingHit.language,
            documentType: timingHit.documentType,
            statusValue: timingHit.status,
            effectiveDate: timingHit.effectiveDate,
            versionValidFrom: timingHit.versionValidFrom,
            versionValidTo: timingHit.versionValidTo,
            sourceUrl: timingHit.sourceUrl,
            citationAuthority: 0,
            canRecur: false,
            appliedRevision: null,
          })),
          dispositions: [],
        };
      }) satisfies typeof readLegislationCandidateRows,
      readNamedWorks: async () => [],
    },
    projectHit: (hit) => {
      clock += 17;
      return projectLegislationSearchHit(hit);
    },
  } satisfies NonNullable<Parameters<typeof searchLegislationHandler>[3]>;
  const db: LegislationReadDb = async (read) => {
    databaseReads += 1;
    if (databaseReads <= 2) {
      return await read(timingTransaction);
    }
    clock += databaseReads === 3 ? 11 : 3;
    if (failure === "hydration" && databaseReads === 4) {
      throw new Error("hydration failed");
    }
    return await read(timingTransaction);
  };
  const operation = searchLegislationHandler(
    {
      query: "timing",
      limit: 1,
      ...(projection === undefined ? {} : { projection }),
    },
    db,
    "unobserved",
    dependencies,
  );
  return { operation, records, candidateRowReads, snippetFieldReads };
};

test.each([
  [undefined, ["text"]],
  [LEGAL_SEARCH_PROJECTION.reading, ["text"]],
  [LEGAL_SEARCH_PROJECTION.preview, ["text"]],
  [LEGAL_SEARCH_PROJECTION.citation, []],
] as const)(
  "a %s search highlights %j: a caller that shows no excerpt sends no highlight request",
  async (projection, fields) => {
    const { operation, snippetFieldReads } = await runTimedSearch(
      undefined,
      "none",
      projection,
    );
    const answer = await operation;
    expect(snippetFieldReads).toEqual([[...fields]]);
    // The page itself is the same under every projection.
    expect(answer).toMatchObject({
      items: [{ documentId: timingHit.documentId }],
      nextCursor: null,
      paginationOutcome: { type: "complete" },
    });
    // An excerpt that was not read is absent, never a null that would read
    // as none found.
    const items = asTestRaw<{ items: Record<string, unknown>[] }>(answer).items;
    expect(items.map((item) => "headline" in item)).toEqual([
      fields.length > 0,
    ]);
  },
);

test("a full-match scan that spent its budget is not followed by partial matches", async () => {
  const end = scanPageEnd({ type: "budget", budget: "passage" });
  const reads: string[] = [];
  const answer = await searchLegislationHandler(
    { query: "timing", limit: 5 },
    async (read) => await read(timingTransaction),
    "unobserved",
    {
      provider: "corpus-index",
      loadSearchConfigs: async () => [],
      readServingGeneration: async () =>
        Result.ok({
          family: "legislation",
          generation: "legislation_v2",
          cluster: "q09",
        }),
      corpusReads: {
        readPage: async (options) => {
          reads.push(options.query);
          const ranked = await options.rankCandidates([], {
            excludedGroups: new Set(),
            shownHitId: undefined,
            appliedProjections: () => new Map(),
            scannedUpperScores: () => new Map(),
            selectAppliedCandidates: () =>
              asTestRaw<ReturnType<SelectApplied>>([]),
          });
          return {
            pageRanked: [],
            context: ranked.context,
            snippetById: new Map(),
            anchorIdById: new Map(),
            passageCountById: new Map(),
            revisionById: ranked.revisionById,
            passageClauseById: new Map(),
            copyDayById: new Map(),
            stop: { type: "budget", budget: "passage" },
            scan: {
              rounds: 1,
              passagesScanned: 1,
              indexMs: 1,
              earlyStopped: false,
              roundCapHit: false,
              highlightRounds: 0,
            },
            lexicalScores: null,
            ...end,
          };
        },
        readCandidateRows: async () => ({ rows: [], dispositions: [] }),
        readNamedWorks: async () => [],
      },
    },
  );

  expect(reads).toHaveLength(1);
  expect(answer).toMatchObject({
    items: [],
    nextCursor: null,
    paginationOutcome: end.paginationOutcome,
  });
});

test("a later scan round reads only the candidates earlier rounds did not", async () => {
  const { operation, candidateRowReads } = await runTimedSearch();
  await operation;
  // Both rounds rank the same three candidates; only the first reads them.
  expect(candidateRowReads).toEqual([[...timingCandidateIds]]);
});

test.each([
  [undefined, false],
  ["search_legislation", true],
] as const)(
  "shared search reports real stage durations for %s entry point",
  async (tool, hasTool) => {
    const { operation, records } = await runTimedSearch(tool);
    await operation;
    expect(records).toEqual([
      expect.objectContaining({
        stage: "index_scan",
        durationMs: 12,
        rounds: 2,
        candidateCount: 6,
        outcome: "completed",
      }),
      expect.objectContaining({
        stage: "candidate_hydration",
        durationMs: 14,
        rounds: 2,
        candidateCount: 6,
        outcome: "completed",
      }),
      expect.objectContaining({
        stage: "work_collapse_ranking",
        durationMs: 26,
        rounds: 2,
        resultCount: 2,
        outcome: "completed",
      }),
      expect.objectContaining({
        stage: "response_serialization",
        durationMs: 17,
        resultCount: 1,
        outcome: "completed",
      }),
    ]);
    for (const record of records) {
      expect(record.tool).toBe(hasTool ? tool : undefined);
    }
  },
);

test("a failed second-round hydration is attributed after the completed index scan", async () => {
  const { operation, records } = await runTimedSearch(undefined, "hydration");
  expect(await rejectionOf(operation)).toEqual(
    expect.objectContaining({ message: "hydration failed" }),
  );
  expect(records).toEqual([
    expect.objectContaining({
      stage: "index_scan",
      durationMs: 12,
      rounds: 2,
      candidateCount: 6,
      outcome: "completed",
    }),
    expect.objectContaining({
      stage: "candidate_hydration",
      durationMs: 14,
      rounds: 2,
      candidateCount: 6,
      outcome: "failed",
    }),
  ]);
});

test("a synchronous stage failure is recorded and preserves the original rejection", async () => {
  const { operation, records } = await runTimedSearch(
    undefined,
    "ranking_sync",
  );
  const error = await rejectionOf(operation);
  expect(error).toEqual(
    expect.objectContaining({ message: "ranking failed synchronously" }),
  );
  expect(records).toEqual([
    expect.objectContaining({
      stage: "index_scan",
      durationMs: 12,
      rounds: 2,
      candidateCount: 6,
      outcome: "completed",
    }),
    expect.objectContaining({
      stage: "candidate_hydration",
      durationMs: 14,
      rounds: 2,
      candidateCount: 6,
      outcome: "completed",
    }),
    expect.objectContaining({
      stage: "work_collapse_ranking",
      durationMs: 26,
      rounds: 2,
      resultCount: 1,
      outcome: "failed",
    }),
  ]);
});

test("a failed second-round index read keeps both index intervals", async () => {
  const { operation, records } = await runTimedSearch(undefined, "index");
  expect(await rejectionOf(operation)).toEqual(
    expect.objectContaining({ message: "index read failed" }),
  );
  expect(records).toEqual([
    expect.objectContaining({
      stage: "index_scan",
      durationMs: 12,
      rounds: 1,
      candidateCount: 3,
      outcome: "failed",
    }),
    expect.objectContaining({
      stage: "candidate_hydration",
      durationMs: 11,
      rounds: 1,
      outcome: "completed",
    }),
    expect.objectContaining({
      stage: "work_collapse_ranking",
      durationMs: 13,
      rounds: 1,
      outcome: "completed",
    }),
  ]);
});

/** A search the way the web client sends it: a JSON body. */
const statuteSearchRequest = (body: Record<string, unknown>) =>
  new Request("http://localhost/law/statutes/search", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

const testSearchRoute = (search: typeof searchLegislationHandler) => {
  const definition = createPublicStatuteSearch(search);
  expect(isSafePublicHandler(definition.handler)).toBe(true);
  return serveForTest(
    createHttpApp({
      routes: routes({ "/law/statutes/search": { POST: definition } }),
      middleware: [errorBoundary],
    }),
  );
};

test("signed-out statute search normalizes country and forwards filters through the public read boundary", async () => {
  const calls: Parameters<typeof searchLegislationHandler>[] = [];
  await using app = testSearchRoute(async (...args) => {
    calls.push(args);
    return result;
  });
  const response = await app.fetch(
    statuteSearchRequest({
      query: "náhrada",
      country: "CZ",
      documentType: "act",
      status: "current",
      language: "cs",
      dateFrom: "2024-01-01",
      dateTo: "2025-01-01",
      asOf: "2027-01-01",
      limit: 20,
    }),
  );
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual(result);
  expect(calls).toHaveLength(1);
  expect(calls.at(0)?.at(0)).toEqual({
    query: "náhrada",
    jurisdiction: "CZE",
    documentType: "act",
    status: "current",
    language: "cs",
    dateFrom: "2024-01-01",
    dateTo: "2025-01-01",
    asOf: "2027-01-01",
    limit: 20,
  });
  expect(calls.at(0)?.at(1)).toBe(legislationPublicReadDb);
  expect(calls.at(0)?.at(2)).toBe("unobserved");
});

test("public page limits are bounded before the shared operation runs", async () => {
  const calls: Parameters<typeof searchLegislationHandler>[] = [];
  await using app = testSearchRoute(async (...args) => {
    calls.push(args);
    return result;
  });
  for (const limit of [0, 21, 100]) {
    const response = await app.fetch(
      statuteSearchRequest({ query: "text", country: "CZE", limit }),
    );
    expect(response.status).toBe(422);
  }
  expect(calls).toHaveLength(0);
  const response = await app.fetch(
    statuteSearchRequest({ query: "text", country: "CZE" }),
  );
  expect(response.status).toBe(200);
  expect(calls.at(0)?.at(0)).toMatchObject({
    limit: 20,
  });
});

test.each(["Freedonia", "AUT"])(
  "unadmitted public country %s never reaches retrieval",
  async (country) => {
    const calls: Parameters<typeof searchLegislationHandler>[] = [];
    await using app = testSearchRoute(async (...args) => {
      calls.push(args);
      return result;
    });
    const response = await app.fetch(
      statuteSearchRequest({ query: "text", country }),
    );
    expect(response.status).toBe(
      country === "AUT" ? PUBLIC_COUNTRY_UNAVAILABLE_STATUS : 400,
    );
    expect(calls).toHaveLength(0);
  },
);

test("public pagination preserves the corpus phase cursor in both directions", async () => {
  const cursor = encodeCorpusSearchCursor({
    dictionary: NO_EXPANSION_DICTIONARY_IDENTITY,
    target: null,
    sort: "relevance",
    id: "5a3e6f52-1f0b-4f7e-9a44-3f2c1d0e9b8a",
    score: 0.5,
    windowStart: 0,
    phase: {
      type: "relaxed",
      generation: "legislation_v2",
      fingerprint: "a".repeat(64),
      strictWorkTokens: ["AbC_1-"],
    },
  });
  const decoded = decodeCorpusSearchCursor(cursor);
  expect(decoded?.phase?.type).toBe("relaxed");
  const calls: Parameters<typeof searchLegislationHandler>[] = [];
  await using app = testSearchRoute(async (...args) => {
    calls.push(args);
    return { ...result, nextCursor: cursor };
  });
  const response = await app.fetch(
    statuteSearchRequest({ query: "text", country: "CZE", cursor }),
  );
  expect(response.status).toBe(200);
  const body: unknown = await response.json();
  expect(body).toEqual({ ...result, nextCursor: cursor });
  const forwarded = calls.at(0)?.at(0);
  expect(forwarded).toMatchObject({ cursor });
});

/** A read database whose serving legislation generation is registered. */
const servingLegislationDb: LegislationReadDb = async (read) =>
  await read(
    drizzle(async () => ({
      rows: [
        [
          "q09",
          "legislation",
          "legislation_v2",
          corpusIndexManifestDigest(CORPUS_INDEX_MANIFESTS.legislation_v2),
          "serving",
        ],
      ],
    })),
  );

test("callers of one shared statute search leave it on their own cancellation", async () => {
  const flightSignals: AbortSignal[] = [];
  const readStarted = Promise.withResolvers<undefined>();
  const search = async (signal: AbortSignal) =>
    await searchLegislationHandler(
      { query: "shared search left by its callers", limit: 1 },
      servingLegislationDb,
      "unobserved",
      {
        provider: "corpus-index",
        loadSearchConfigs: async () => [],
        signal,
        corpusReads: {
          readPage: async (options) => {
            const flight =
              options.signal ?? panic("A shared read is cancellable");
            flightSignals.push(flight);
            readStarted.resolve(undefined);
            const stopped = Promise.withResolvers<never>();
            flight.addEventListener(
              "abort",
              () => {
                stopped.reject(flight.reason);
              },
              { once: true },
            );
            return await stopped.promise;
          },
          readCandidateRows: async () => ({ rows: [], dispositions: [] }),
          readNamedWorks: async () => [],
        },
      },
    );
  const first = new AbortController();
  const second = new AbortController();
  const one = rejectionOf(search(first.signal));
  const two = rejectionOf(search(second.signal));
  await readStarted.promise;
  expect(flightSignals).toHaveLength(1);
  first.abort(new Error("first caller left"));
  expect(await one).toEqual(new Error("first caller left"));
  expect(flightSignals.at(0)?.aborted).toBe(false);
  second.abort(new Error("second caller left"));
  expect(await two).toEqual(new Error("second caller left"));
  expect(flightSignals.at(0)?.aborted).toBe(true);
});

test("a statute search over HTTP hands the search its request's cancellation", async () => {
  const entered = Promise.withResolvers<undefined>();
  const left = Promise.withResolvers<"left" | "no signal">();
  await using app = testSearchRoute(async (_body, _db, _observer, options) => {
    entered.resolve(undefined);
    const signal = options?.signal;
    if (signal === undefined) {
      left.resolve("no signal");
      return result;
    }
    const aborted = Promise.withResolvers<undefined>();
    signal.addEventListener(
      "abort",
      () => {
        aborted.resolve(undefined);
      },
      { once: true },
    );
    await aborted.promise;
    left.resolve("left");
    return result;
  });
  const client = new AbortController();
  const response = rejectionOf(
    app.fetch(
      new Request("http://localhost/law/statutes/search", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ query: "náhrada", country: "CZ" }),
        signal: client.signal,
      }),
    ),
  );
  await entered.promise;
  client.abort();
  await response;
  expect(await left.promise).toBe("left");
});
