import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { PUBLIC_CASE_LAW_COUNTRIES } from "@stll/api-contract/case-law-launch-readiness";
import { assertProperty } from "@stll/property-testing";

import {
  resetCaseLawSearchAnswersForTesting,
  searchDecisionsHandler,
} from "@/api/handlers/case-law/decisions/search";
import {
  SEARCH_INPUT_ROLE,
  searchCallProfileOf,
  searchPhrasingClass,
} from "@/api/handlers/case-law/decisions/search-call-shape";
import {
  recordCaseLawSearchCall,
  SEARCH_CALL_KIND,
  SEARCH_CALL_OUTCOME,
  SEARCH_CALL_SURFACE,
  timeCaseLawSearchPhrasing,
} from "@/api/handlers/case-law/decisions/search-telemetry";
import type { CaseLawPublicReadDb } from "@/api/lib/case-law-public-read-db";
import { resetPublicCaseLawConfigForTesting } from "@/api/lib/case-law/public-case-law-config";
import {
  type CaseLawCountrySearch,
  type CaseLawMultiCountryOutcome,
  type CaseLawProjectedHit,
  searchCaseLawCountries,
} from "@/api/lib/legal-search/case-law-multi-country";
import {
  LEGAL_SEARCH_PROJECTION,
  type LegalSearchProjection,
} from "@/api/lib/legal-search/search-projection";
import { LIMITS } from "@/api/lib/limits";
import { hitInReadingLanguage } from "@/api/mcp/case-law-reading-languages";
import { isSearchCaseLawSuccess } from "@/api/mcp/public-law-handlers";

import { withQueryPerfFixture } from "./fixture";
import { callSearchCaseLawTool } from "./request-surfaces";
import { measuredCaseLawDb, measureRequestWork } from "./request-work";
import { REQUEST_WORK_HOME, seedRequestWorkCorpus } from "./request-work-seed";
import {
  installSearchScoreEngine,
  type SearchScoreEngineWork,
  searchScoreEngineWork,
  searchScoreRequestsByKind,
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
  // The palette's country search: the excerpt, no words.
  httpPreview: async (caseLawDb: CaseLawPublicReadDb, query: string) =>
    await searchDecisionsHandler({
      body: {
        query,
        country: REQUEST_WORK_HOME,
        limit: 10,
        projection: LEGAL_SEARCH_PROJECTION.preview,
      },
      caseLawDb,
      observer: "unobserved",
    }),
  // The OpenAI-compatible `search`'s country search: neither.
  httpCitation: async (caseLawDb: CaseLawPublicReadDb, query: string) =>
    await searchDecisionsHandler({
      body: {
        query,
        country: REQUEST_WORK_HOME,
        limit: 10,
        projection: LEGAL_SEARCH_PROJECTION.citation,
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

/** Reading languages a page's language versions are chosen for. */
const READING_LANGUAGES = [["cs"], ["sk"], ["en"]] as const;

/**
 * What a projection may not change about a hit: which decision it is, in
 * which language version a reader is shown it, and where the scan put it.
 */
const hitIdentity = (
  hit: CaseLawProjectedHit<typeof LEGAL_SEARCH_PROJECTION.citation>,
) => ({
  decisionId: hit.decisionId,
  language: hit.language,
  matchingPassages: hit.matchingPassages,
  alternates: hit.languageAlternates.map(({ id, language }) => [id, language]),
  shown: READING_LANGUAGES.map((languages) => {
    const shown = hitInReadingLanguage(hit, languages);
    return [shown.decisionId, shown.language];
  }),
});

/** A page across countries, less the fields a projection decides. */
const countriesPageIdentity = (outcome: CaseLawMultiCountryOutcome) =>
  outcome.type === "page"
    ? {
        countries: outcome.countries.map(({ country, hits }) => ({
          country,
          hits: hits.map(hitIdentity),
        })),
        cursors: outcome.cursors,
        paginationOutcome: outcome.paginationOutcome,
      }
    : { failed: outcome.country };

const CALLER_SHAPE_ORDER = [
  "http",
  "httpEverything",
  "webPage",
  "webDescription",
  "mcp",
  "mcpFacets",
  "httpPreview",
  "httpCitation",
] as const satisfies readonly CallerShape[];

/**
 * One OpenAI-compatible search's engine requests, per country and kind. The
 * fixture's answers are all in its home country, so the others scan and find
 * nothing. A country with hits reads the scan, the excerpts and the words
 * when every field is shown, and only the scan for a citation.
 */
const NOTHING_FOUND = { scan: 1 };
const COMPAT_SEARCH_REQUESTS_BY_COUNTRY = {
  reading: {
    CZE: { scan: 1, highlight: 1, pageWords: 1 },
    EU: NOTHING_FOUND,
    HUN: NOTHING_FOUND,
    POL: NOTHING_FOUND,
    SVK: NOTHING_FOUND,
  },
  citation: {
    CZE: { scan: 1 },
    EU: NOTHING_FOUND,
    HUN: NOTHING_FOUND,
    POL: NOTHING_FOUND,
    SVK: NOTHING_FOUND,
  },
};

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
          const groups = await deadline.run(
            "seed",
            async () => await seedRequestWorkCorpus(db),
          );
          const engine = installSearchScoreEngine({ groups });
          try {
            const measured = new Map<
              CallerShape,
              SearchScoreEngineWork & {
                byKind: ReturnType<typeof searchScoreRequestsByKind>;
              }
            >();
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
              const calls = engine.take();
              measured.set(shape, {
                ...searchScoreEngineWork(calls),
                byKind: searchScoreRequestsByKind(calls),
              });
            }
            resetPublicCaseLawConfigForTesting();
            const requests = Object.fromEntries(
              [...measured].map(([shape, work]) => [
                shape,
                {
                  engineRequests: work.engineRequests,
                  engineSearchRounds: work.engineSearchRounds,
                  engineAggregations: work.engineAggregations,
                  byKind: work.byKind,
                },
              ]),
            );
            console.info(JSON.stringify(requests, null, 2));
            // The plain search and the web's page send the same requests:
            // neither asks for the description or the word counts. The
            // description is one aggregation and no page. Asking for
            // everything adds the description and the count of decisions
            // holding every word; an agent reads that count, and one
            // aggregation more when it names facets. A page's words are one
            // aggregation per word and one for the cut mark, three for two
            // words, sent together as one multi-search request. A caller that
            // shows no words reads none on a ranked page, and one that shows
            // no excerpt sends no highlight.
            const page = { scan: 1, highlight: 1, pageWords: 1 };
            expect(requests).toEqual({
              http: {
                engineRequests: 3,
                engineSearchRounds: 2,
                engineAggregations: 3,
                byKind: page,
              },
              httpEverything: {
                engineRequests: 5,
                engineSearchRounds: 2,
                engineAggregations: 10,
                byKind: { ...page, facets: 1, counts: 1 },
              },
              webPage: {
                engineRequests: 3,
                engineSearchRounds: 2,
                engineAggregations: 3,
                byKind: page,
              },
              webDescription: {
                engineRequests: 1,
                engineSearchRounds: 0,
                engineAggregations: 6,
                byKind: { facets: 1 },
              },
              mcp: {
                engineRequests: 4,
                engineSearchRounds: 2,
                engineAggregations: 4,
                byKind: { ...page, counts: 1 },
              },
              mcpFacets: {
                engineRequests: 5,
                engineSearchRounds: 2,
                engineAggregations: 6,
                byKind: { ...page, facets: 1, counts: 1 },
              },
              httpPreview: {
                engineRequests: 2,
                engineSearchRounds: 2,
                engineAggregations: 0,
                byKind: { scan: 1, highlight: 1 },
              },
              httpCitation: {
                engineRequests: 1,
                engineSearchRounds: 1,
                engineAggregations: 0,
                byKind: { scan: 1 },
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

  test(
    "the OpenAI-compatible search asks each country only for what it returns",
    async () => {
      const databaseUrl =
        process.env["DATABASE_URL"] ??
        panic("DATABASE_URL required for the caller scorecard");
      await withQueryPerfFixture({
        databaseUrl,
        profileId: "search_score",
        timeoutMs: CALLERS_TIMEOUT_MS,
        run: async (db, deadline, openClient) => {
          const { db: reader } = openClient({
            max: 1,
            connection: QUERY_PERF_CONNECTION_SETTINGS,
          });
          const groups = await deadline.run(
            "seed",
            async () =>
              await seedRequestWorkCorpus(db, { languageAlternates: true }),
          );
          const caseLawDb = measuredCaseLawDb(reader);
          resetPublicCaseLawConfigForTesting(caseLawDb);
          const engine = installSearchScoreEngine({ groups });
          // One topic's words: every country's answers hold them all.
          const query = searchScoreTopicOf(0).join(" ");
          const searchEveryCountry = async (
            projection: LegalSearchProjection,
          ) => {
            resetCaseLawSearchAnswersForTesting();
            engine.take();
            // Each country is a phrasing of one call, by its position, as the
            // compatible search records it: its requests carry that position.
            const positions: readonly string[] = PUBLIC_CASE_LAW_COUNTRIES;
            const search: CaseLawCountrySearch = async (options) =>
              await timeCaseLawSearchPhrasing({
                index: positions.indexOf(options.body.country),
                country: options.body.country,
                answered: isSearchCaseLawSuccess,
                run: async () =>
                  await searchDecisionsHandler({ ...options, caseLawDb }),
              });
            const outcome = await recordCaseLawSearchCall({
              surface: SEARCH_CALL_SURFACE.mcp,
              kind: SEARCH_CALL_KIND.countries,
              profile: searchCallProfileOf<{ query: string }>({
                input: { query },
                roles: { query: SEARCH_INPUT_ROLE.query },
                phrasingClasses: [searchPhrasingClass(query, undefined)],
              }),
              country: undefined,
              outcomeOf: () => SEARCH_CALL_OUTCOME.hit,
              run: async () =>
                await searchCaseLawCountries({
                  query,
                  projection,
                  countries: PUBLIC_CASE_LAW_COUNTRIES,
                  cursors: {},
                  cap: LIMITS.mcpCompatDecisionPageSizeDefault,
                  observer: "unobserved",
                  search,
                }),
            });
            const calls = engine.take();
            return {
              page: countriesPageIdentity(outcome),
              requests: Object.fromEntries(
                PUBLIC_CASE_LAW_COUNTRIES.map((country, position) => [
                  country,
                  searchScoreRequestsByKind(
                    calls.filter(({ phrasing }) => phrasing === position),
                  ),
                ]),
              ),
              // Every request belongs to one country.
              unattributed: calls.filter(
                ({ phrasing }) => phrasing === undefined,
              ).length,
            };
          };
          try {
            const reading = await searchEveryCountry(
              LEGAL_SEARCH_PROJECTION.reading,
            );
            const citation = await searchEveryCountry(
              LEGAL_SEARCH_PROJECTION.citation,
            );
            console.info(
              JSON.stringify(
                { reading: reading.requests, citation: citation.requests },
                null,
                2,
              ),
            );
            expect(reading.page).not.toHaveProperty("failed");
            expect([reading.unattributed, citation.unattributed]).toEqual([
              0, 0,
            ]);
            // The same decisions, in the same order and language versions,
            // and the same cursors: only what was read for them differs.
            expect(citation.page).toEqual(reading.page);
            expect({
              reading: reading.requests,
              citation: citation.requests,
            }).toEqual(COMPAT_SEARCH_REQUESTS_BY_COUNTRY);
          } finally {
            engine.restore();
            resetPublicCaseLawConfigForTesting();
          }
        },
      });
    },
    CALLERS_TIMEOUT_MS + 60_000, // timeout: seeds the fixture and runs one search per projection inside the fixture's own deadline.
  );

  test(
    "the word counts take two requests however many words they explain, and none on a page that proves them",
    async () => {
      const databaseUrl =
        process.env["DATABASE_URL"] ??
        panic("DATABASE_URL required for the caller scorecard");
      await withQueryPerfFixture({
        databaseUrl,
        profileId: "search_score",
        timeoutMs: CALLERS_TIMEOUT_MS,
        run: async (db, deadline, openClient) => {
          const { db: reader } = openClient({
            max: 1,
            connection: QUERY_PERF_CONNECTION_SETTINGS,
          });
          const groups = await deadline.run(
            "seed",
            async () => await seedRequestWorkCorpus(db),
          );
          const caseLawDb = measuredCaseLawDb(reader);
          resetPublicCaseLawConfigForTesting(caseLawDb);
          const engine = installSearchScoreEngine({
            groups,
            countByTopic: true,
          });
          const wordOf = (topic: number) => searchScoreTopicOf(topic)[0];
          const countsFor = async (query: string, limit: number) => {
            resetCaseLawSearchAnswersForTesting();
            engine.take();
            const answer = await searchDecisionsHandler({
              body: {
                query,
                country: REQUEST_WORK_HOME,
                limit,
                termDecisionCounts: true,
              },
              caseLawDb,
              observer: "unobserved",
            });
            if (!isSearchCaseLawSuccess(answer)) {
              return panic("The counted search answered no page");
            }
            const { counts = 0 } = searchScoreRequestsByKind(engine.take());
            return {
              requests: counts,
              words: answer.termDecisionCounts?.terms.length ?? null,
            };
          };
          try {
            const [twoWords, fourWords, provenPage, shortPage] = [
              await countsFor(`${wordOf(0)} ${wordOf(1)}`, 10),
              await countsFor([0, 1, 2, 3].map(wordOf).join(" "), 10),
              // Both words of one topic, which four decisions hold.
              await countsFor(searchScoreTopicOf(4).join(" "), 3),
              await countsFor(searchScoreTopicOf(5).join(" "), 10),
            ];
            expect({ twoWords, fourWords, provenPage, shortPage }).toEqual({
              // One for the decisions holding every word, one for each word.
              twoWords: { requests: 2, words: 2 },
              fourWords: { requests: 2, words: 4 },
              provenPage: { requests: 0, words: null },
              shortPage: { requests: 2, words: 2 },
            });
          } finally {
            engine.restore();
            resetPublicCaseLawConfigForTesting();
          }
        },
      });
    },
    CALLERS_TIMEOUT_MS + 60_000, // timeout: seeds the fixture and runs four searches inside the fixture's own deadline.
  );

  test(
    "every projection answers the same pages of a generated search",
    async () => {
      const databaseUrl =
        process.env["DATABASE_URL"] ??
        panic("DATABASE_URL required for the caller scorecard");
      await withQueryPerfFixture({
        databaseUrl,
        profileId: "search_score",
        timeoutMs: CALLERS_TIMEOUT_MS,
        run: async (db, deadline, openClient) => {
          const { db: reader } = openClient({
            max: 1,
            connection: QUERY_PERF_CONNECTION_SETTINGS,
          });
          const groups = await deadline.run(
            "seed",
            async () =>
              await seedRequestWorkCorpus(db, { languageAlternates: true }),
          );
          const caseLawDb = measuredCaseLawDb(reader);
          resetPublicCaseLawConfigForTesting(caseLawDb);
          const engine = installSearchScoreEngine({ groups });
          /** Up to `pages` pages of one search, following its cursor. */
          const walk = async ({
            query,
            limit,
            pages,
            projection,
          }: {
            query: string;
            limit: number;
            pages: number;
            projection: LegalSearchProjection | undefined;
          }) => {
            const walked: unknown[] = [];
            let cursor: string | undefined;
            for (let page = 0; page < pages; page += 1) {
              resetCaseLawSearchAnswersForTesting();
              // db-await-in-loop: each page continues from the cursor the page before it ended on.
              const answer = await searchDecisionsHandler({
                body: {
                  query,
                  country: REQUEST_WORK_HOME,
                  limit,
                  ...(projection === undefined ? {} : { projection }),
                  ...(cursor === undefined ? {} : { cursor }),
                },
                caseLawDb,
                observer: "unobserved",
              });
              if (!isSearchCaseLawSuccess(answer)) {
                walked.push({ refused: true });
                break;
              }
              walked.push({
                hits: answer.hits.map(hitIdentity),
                total: answer.total,
                hitOrder: answer.hitOrder,
                nextCursor: answer.nextCursor,
                paginationOutcome: answer.paginationOutcome,
              });
              if (answer.nextCursor === null) {
                break;
              }
              cursor = answer.nextCursor;
            }
            return walked;
          };
          const topic = fc.nat({ max: 7 });
          try {
            await assertProperty(
              "every projection answers the same pages of a generated search",
              fc.asyncProperty(
                fc.record({
                  first: topic,
                  // A second topic's word: no decision holds every word.
                  second: fc.option(topic, { nil: undefined }),
                  limit: fc.integer({ min: 1, max: 25 }),
                  pages: fc.integer({ min: 1, max: 3 }),
                }),
                async ({ first, second, limit, pages }) => {
                  const query =
                    second === undefined
                      ? searchScoreTopicOf(first).join(" ")
                      : `${searchScoreTopicOf(first)[0]} ${searchScoreTopicOf(second)[1]}`;
                  // The public search names no projection.
                  const reading = await walk({
                    query,
                    limit,
                    pages,
                    projection: undefined,
                  });
                  // The reading search answered every page it walked, so the
                  // comparison below is between answers, never refusals.
                  expect(reading.length).toBeGreaterThan(0);
                  expect(reading).not.toContainEqual({ refused: true });
                  for (const projection of [
                    LEGAL_SEARCH_PROJECTION.preview,
                    LEGAL_SEARCH_PROJECTION.citation,
                  ]) {
                    // db-await-in-loop: each projection walks the same pages in turn.
                    expect(
                      await walk({ query, limit, pages, projection }),
                    ).toEqual(reading);
                  }
                },
              ),
              { numRuns: 20 },
            );
          } finally {
            engine.restore();
            resetPublicCaseLawConfigForTesting();
          }
        },
      });
    },
    CALLERS_TIMEOUT_MS + 60_000, // timeout: seeds the fixture and walks every generated search under three projections inside the fixture's own deadline.
  );
});
