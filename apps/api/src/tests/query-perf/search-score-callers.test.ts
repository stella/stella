import { panic } from "better-result";
import { describe, expect, test } from "bun:test";

import {
  resetCaseLawSearchAnswersForTesting,
  searchDecisionsHandler,
} from "@/api/handlers/case-law/decisions/search";
import type { CaseLawPublicReadDb } from "@/api/lib/case-law-public-read-db";
import { resetPublicCaseLawConfigForTesting } from "@/api/lib/case-law/public-case-law-config";

import { withQueryPerfFixture } from "./fixture";
import { callSearchCaseLawTool } from "./request-surfaces";
import { measureRequestWork } from "./request-work";
import { REQUEST_WORK_HOME, seedRequestWorkCorpus } from "./request-work-seed";
import {
  installSearchScoreEngine,
  type SearchScoreEngineWork,
  searchScoreEngineWork,
  searchScoreTopicOf,
} from "./search-score-engine";
import { QUERY_PERF_CONNECTION_SETTINGS } from "./settings";

const enabled = process.env["STELLA_RUN_QUERY_PERF_TESTS"] === "true";
const CALLERS_TIMEOUT_MS = 240_000;

/**
 * Two words of two topics: a query few decisions answer whole. Each shape
 * asks its own pair, all of one form, so no shape reads an answer or an
 * aggregation another one cached.
 */
const queryOf = (shape: number) => {
  const first = searchScoreTopicOf(shape);
  const second = searchScoreTopicOf(shape + 1);
  return `${first[0]} ${second[1]}`;
};
const RAIL_FACETS = [
  "court",
  "year",
  "decisionType",
  "language",
  "source",
] as const;

/**
 * Each caller's first page, as that caller sends it. The web's page and its
 * description are two requests, sent together.
 */
const CALLER_SHAPES = {
  // A plain HTTP search that asks for nothing beyond its hits.
  http: async (caseLawDb: CaseLawPublicReadDb, query: string) =>
    await searchDecisionsHandler({
      body: { query, country: REQUEST_WORK_HOME, limit: 10 },
      caseLawDb,
      observer: "unobserved",
    }),
  // The same search asking for everything a first page can describe.
  httpEverything: async (caseLawDb: CaseLawPublicReadDb, query: string) =>
    await searchDecisionsHandler({
      body: {
        query,
        country: REQUEST_WORK_HOME,
        limit: 10,
        facets: [...RAIL_FACETS],
        termDecisionCounts: true,
      },
      caseLawDb,
      observer: "unobserved",
    }),
  webPage: async (caseLawDb: CaseLawPublicReadDb, query: string) =>
    await searchDecisionsHandler({
      body: {
        query,
        country: REQUEST_WORK_HOME,
        limit: 25,
        excerpt: "short",
      },
      caseLawDb,
      observer: "unobserved",
    }),
  // What `POST /case/decisions/search/facets` asks the handler.
  webDescription: async (caseLawDb: CaseLawPublicReadDb, query: string) =>
    await searchDecisionsHandler({
      body: {
        query,
        country: REQUEST_WORK_HOME,
        facets: [...RAIL_FACETS],
        describeOnly: true,
      },
      caseLawDb,
      observer: "unobserved",
    }),
  mcp: async (caseLawDb: CaseLawPublicReadDb, query: string) =>
    await callSearchCaseLawTool(
      { country: REQUEST_WORK_HOME, queries: [query] },
      caseLawDb,
    ),
  mcpFacets: async (caseLawDb: CaseLawPublicReadDb, query: string) =>
    await callSearchCaseLawTool(
      { country: REQUEST_WORK_HOME, queries: [query], facets: ["court"] },
      caseLawDb,
    ),
} as const;

type CallerShape = keyof typeof CALLER_SHAPES;

const CALLER_SHAPE_ORDER = [
  "http",
  "httpEverything",
  "webPage",
  "webDescription",
  "mcp",
  "mcpFacets",
] as const satisfies readonly CallerShape[];

describe.skipIf(!enabled)("engine requests per first page, by caller", () => {
  test(
    "a caller pays for the facets, the total and the word counts only when it asks for them",
    async () => {
      const databaseUrl =
        process.env["DATABASE_URL"] ??
        panic("DATABASE_URL required for the caller scorecard");
      const processDatabase = decodeURIComponent(
        new URL(databaseUrl).pathname.slice(1),
      );
      await withQueryPerfFixture({
        databaseUrl,
        profileId: "search_score",
        timeoutMs: CALLERS_TIMEOUT_MS,
        run: async (db, deadline, openClient) => {
          const { db: measuring } = openClient({
            max: 1,
            connection: QUERY_PERF_CONNECTION_SETTINGS,
          });
          await deadline.run(
            "seed",
            async () => await seedRequestWorkCorpus(db),
          );
          const engine = installSearchScoreEngine();
          try {
            const measured = new Map<CallerShape, SearchScoreEngineWork>();
            for (const [index, shape] of CALLER_SHAPE_ORDER.entries()) {
              const run = CALLER_SHAPES[shape];
              const query = queryOf(index);
              // db-await-in-loop: shapes run one at a time; each owns its engine calls.
              resetCaseLawSearchAnswersForTesting();
              engine.take();
              await deadline.run(shape, async () => {
                await measureRequestWork({
                  label: shape,
                  database: measuring,
                  processDatabase,
                  run: async (caseLawDb) => {
                    resetPublicCaseLawConfigForTesting(caseLawDb);
                    return await run(caseLawDb, query);
                  },
                });
              });
              measured.set(shape, searchScoreEngineWork(engine.take()));
            }
            resetPublicCaseLawConfigForTesting();
            const requests = Object.fromEntries(
              [...measured].map(([shape, work]) => [
                shape,
                {
                  engineRequests: work.engineRequests,
                  engineSearchRounds: work.engineSearchRounds,
                  engineAggregations: work.engineAggregations,
                },
              ]),
            );
            console.info(JSON.stringify(requests, null, 2));
            // The plain search and the web's page send the same requests:
            // neither asks for the description or the word counts. The
            // description is one aggregation and no page. Asking for
            // everything adds the description and the count of decisions
            // holding every word; an agent reads that count, and one
            // aggregation more when it names facets.
            expect(requests).toEqual({
              http: {
                engineRequests: 5,
                engineSearchRounds: 2,
                engineAggregations: 3,
              },
              httpEverything: {
                engineRequests: 7,
                engineSearchRounds: 2,
                engineAggregations: 10,
              },
              webPage: {
                engineRequests: 5,
                engineSearchRounds: 2,
                engineAggregations: 3,
              },
              webDescription: {
                engineRequests: 1,
                engineSearchRounds: 0,
                engineAggregations: 6,
              },
              mcp: {
                engineRequests: 6,
                engineSearchRounds: 2,
                engineAggregations: 4,
              },
              mcpFacets: {
                engineRequests: 7,
                engineSearchRounds: 2,
                engineAggregations: 6,
              },
            });
          } finally {
            engine.restore();
          }
        },
      });
    },
    CALLERS_TIMEOUT_MS + 60_000, // timeout: seeds the fixture and runs every caller shape inside the fixture's own deadline.
  );
});
