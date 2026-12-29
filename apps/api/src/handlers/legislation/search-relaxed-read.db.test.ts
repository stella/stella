import type { PGlite } from "@electric-sql/pglite";
import { panic, Result } from "better-result";
import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { drizzle } from "drizzle-orm/pglite";
import * as fc from "fast-check";

import { assertProperty, propertyTestTimeout } from "@stll/property-testing";
import { dbClock } from "@stll/test-kit/db";
import { Temporal } from "@stll/time";

import {
  corpusIndexGenerations,
  corpusIndexProjectionIntents,
  corpusIndexProjectionStates,
  legislationDocuments,
  legislationSources,
} from "@/api/db/schema";
import {
  readLegislationCandidateRows,
  searchLegislationHandler,
} from "@/api/handlers/legislation/search";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { getCorpusIndexClient } from "@/api/lib/legal-search/corpus-index-client";
import {
  CORPUS_INDEX_MANIFESTS,
  corpusIndexManifestDigest,
} from "@/api/lib/legal-search/corpus-index-manifest";
import { readCorpusIndexSearchPage } from "@/api/lib/legal-search/corpus-index-pagination";
import { corpusIndexId } from "@/api/lib/legal-search/index-naming";
import { legislationCorpusQuery } from "@/api/lib/legal-search/legislation-query";
import { readNamedLegislationWorks } from "@/api/lib/legal-search/legislation-work-names";
import type {
  LegislationReadDb,
  LegislationReadTransaction,
} from "@/api/lib/legislation-public-read-db";
import { optOutOfCorpusProjectionSeedingGuard } from "@/api/tests/helpers/corpus-projection-seeding-guard";
import {
  createTestPglite,
  withPublicLawReaderRole,
} from "@/api/tests/pglite-test-db";

/**
 * A statute page the strict read leaves short is filled by one relaxed round,
 * ranked by the engine alone. That round scans up to 300 versions to show the
 * last one or two acts; their rows are read only until those acts are
 * settled, and the page is the one reading every row would give.
 */

const GENERATION = "legislation_v2";
const INDEX_ID = corpusIndexId(GENERATION, "CZE");
const FINGERPRINT = "a".repeat(64);
const DB_TEST_TIMEOUT_MS = 120_000;
const ACTS = 60;
const VERSIONS_PER_ACT = 5;
/** Acts the strict read finds: all their versions match strictly. */
const STRICT_ACTS = 8;
const PAGE_LIMIT = 10;

const sourceId = createSafeId<"legislationSource">();

type ActSeed = {
  eli: string;
  /** Oldest first; the last applies today unless the act has ended. */
  versions: SafeId<"legislationDocument">[];
  ended: boolean;
};

const actSeeds = (count: number, from: number, ended: boolean): ActSeed[] =>
  Array.from({ length: count }, (_unused, index) => ({
    eli: `https://example.test/eli/cz/sb/2001/${String(from + index + 1)}`,
    versions: Array.from({ length: VERSIONS_PER_ACT }, () =>
      createSafeId<"legislationDocument">(),
    ),
    ended,
  }));
const acts = actSeeds(ACTS, 0, false);
/** Acts with no version in force: each is shown as the version that matched. */
const endedActs = actSeeds(10, ACTS, true);
const allActs = [...acts, ...endedActs];
const currentOf = (act: ActSeed) =>
  act.versions.at(-1) ?? panic("An act has no version");

let client: PGlite;
let legislationDb: LegislationReadDb;
const appliedRevision = new Map<string, string>();

// timeout: an embedded Postgres pushes the whole schema before the seed.
beforeAll(
  async () => {
    client = await createTestPglite();
    await optOutOfCorpusProjectionSeedingGuard(client, {
      reason:
        "Reader suite: stands up canonical rows and their serving states as fixtures; no desired writer runs here, and the writer suites keep the guard.",
    });
    const db = drizzle({ client });
    legislationDb = async <T>(
      fn: (tx: LegislationReadTransaction) => Promise<T>,
    ) =>
      await withPublicLawReaderRole(db, async (roleTx) => {
        // SAFETY: the role transaction supplies the select surface the reads use.
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test handle stands in for a transaction
        const tx = roleTx as unknown as LegislationReadTransaction;
        return await fn(tx);
      });

    await db
      .insert(legislationSources)
      .values([{ id: sourceId, adapterKey: "statutes-open", name: "Open" }]);
    await db.insert(legislationDocuments).values(
      allActs.flatMap((act, actIndex) =>
        act.versions.map((id, version) => ({
          id,
          sourceId,
          eli: act.eli,
          title: `${String(actIndex + 1)}/2001 Sb., o věci ${String(actIndex + 1)}`,
          country: "CZE",
          language: "cs",
          versionValidFrom: `${String(2010 + version)}-01-01`,
          versionValidTo:
            version === VERSIONS_PER_ACT - 1 && !act.ended
              ? null
              : `${String(2011 + version)}-01-01`,
          contentHash: `act-${String(actIndex)}-${String(version)}`,
        })),
      ),
    );
    await db.insert(corpusIndexGenerations).values({
      family: "legislation",
      generation: GENERATION,
      cluster: "q09",
      manifestDigest: corpusIndexManifestDigest(
        CORPUS_INDEX_MANIFESTS[GENERATION],
      ),
      status: "building",
    });
    const intents = allActs.flatMap((act) =>
      act.versions.map((entityId) => ({
        id: createSafeId<"corpusIndexProjectionIntent">(),
        entityId,
      })),
    );
    for (const { id, entityId } of intents) {
      appliedRevision.set(entityId, id);
    }
    await db.insert(corpusIndexProjectionIntents).values(
      intents.map(({ id, entityId }) => ({
        id,
        family: "legislation" as const,
        generation: GENERATION,
        entityId,
        epoch: 1n,
        fingerprint: FINGERPRINT,
        indexId: INDEX_ID,
        status: "applied" as const,
        appendStartedAt: dbClock.fromNow(0),
        appendCommittedAt: dbClock.fromNow(0),
        expectedDocumentCount: 1,
        appliedAt: dbClock.fromNow(0),
      })),
    );
    await db.insert(corpusIndexProjectionStates).values(
      intents.map(({ id, entityId }) => ({
        family: "legislation" as const,
        generation: GENERATION,
        entityId,
        desiredAction: "upsert" as const,
        desiredEpoch: 1n,
        desiredFingerprint: FINGERPRINT,
        desiredIndexId: INDEX_ID,
        appliedAction: "upsert" as const,
        appliedEpoch: 1n,
        appliedRevision: id,
        appliedFingerprint: FINGERPRINT,
        appliedIndexId: INDEX_ID,
        appliedAt: dbClock.fromNow(0),
      })),
    );
  },
  { timeout: DB_TEST_TIMEOUT_MS },
);

afterAll(async () => {
  await client.close();
});

const passageOf = (id: string) => ({
  document_id: id,
  projection_revision:
    appliedRevision.get(id) ?? panic("The version is not applied"),
});

/** Two words, so the relaxed query (either word) differs from the strict one. */
const QUERY = "věc zákon";
const engineQuery = (match: "strict" | "relaxed") =>
  legislationCorpusQuery({
    // The jurisdiction picks the stemmings, as the search's own body does.
    request: { query: QUERY, jurisdiction: "CZE" },
    generation: GENERATION,
    match,
    now: () => Temporal.Instant.from("2026-06-01T00:00:00Z"),
  }) ?? panic(`The fixture query has no ${match} form`);

/** Scan queries the engine mock did not expect; every test asserts none. */
const unknownQueries: string[] = [];

type EnginePassages = {
  strict: readonly Record<string, string>[];
  relaxed: readonly Record<string, string>[];
};

/**
 * Runs `run` against an engine that answers the strict and relaxed queries
 * from `passages` in their order, and highlights only the documents a
 * highlight clause names: a version the page does not ask an excerpt for gets
 * none.
 */
const withEngine = async <T>(
  passages: EnginePassages,
  run: () => Promise<T>,
): Promise<T> => {
  const strictQuery = engineQuery("strict");
  const relaxedQuery = engineQuery("relaxed");
  expect(relaxedQuery).not.toBe(strictQuery);
  const engine = getCorpusIndexClient("q09");
  const scan = spyOn(engine, "scoredSearch").mockImplementation(
    async ({ query, from, size }) => {
      if (query !== strictQuery && query !== relaxedQuery) {
        unknownQueries.push(JSON.stringify(query));
      }
      const read = query === strictQuery ? passages.strict : passages.relaxed;
      return Result.ok({
        numHits: read.length,
        hits: read
          .slice(from, from + size)
          .map((fields, index) => ({ fields, score: 1000 - from - index })),
      });
    },
  );
  const highlight = spyOn(engine, "search").mockImplementation(
    async ({ query }) => {
      const hits = allActs
        .flatMap((act) => act.versions.map(String))
        .filter((id) => query.includes(id))
        .map((id) => passageOf(id));
      return Result.ok({
        numHits: hits.length,
        hits,
        snippets: hits.map(({ document_id }) => ({
          text: [`<b>${QUERY}</b> ${document_id}`],
        })),
      });
    },
  );
  try {
    const result = await run();
    expect(unknownQueries).toEqual([]);
    return result;
  } finally {
    scan.mockRestore();
    highlight.mockRestore();
  }
};

type ReadPageOptions = {
  /** Eager withholds the scan's demand, so every candidate's row is read. */
  lazy: boolean;
  limit: number;
  projection: "citation" | "preview";
  cursor?: string | undefined;
};

/** One search page, with the size of every candidate-row read it made. */
const readPage = async ({
  lazy,
  limit,
  projection,
  cursor,
}: ReadPageOptions) => {
  const rowReads: number[] = [];
  const response = await searchLegislationHandler(
    {
      query: QUERY,
      jurisdiction: "CZE",
      limit,
      projection,
      ...(cursor === undefined ? {} : { cursor }),
    },
    legislationDb,
    "unobserved",
    {
      provider: "corpus-index",
      loadSearchConfigs: async () => [],
      readServingGeneration: async () =>
        Result.ok({
          family: "legislation",
          generation: GENERATION,
          cluster: "q09",
        }),
      corpusReads: {
        // Eager: the ranker is never told a page reads only a prefix.
        readPage: async (input) =>
          await readCorpusIndexSearchPage(
            lazy
              ? input
              : {
                  ...input,
                  rankCandidates: async (candidates, scope) =>
                    await input.rankCandidates(candidates, {
                      ...scope,
                      demand: undefined,
                    }),
                },
          ),
        readCandidateRows: async (tx, options) => {
          rowReads.push(options.ids.length);
          return await readLegislationCandidateRows(tx, options);
        },
        readNamedWorks: readNamedLegislationWorks,
      },
    },
  );
  if (!("items" in response)) {
    return panic("relaxed fixture search was refused");
  }
  return { response, rowReads };
};

// timeout: two whole searches against an embedded Postgres.
test(
  "the relaxed round reads rows only until the acts it adds are settled, and shows the same page",
  async () => {
    // The strict read holds every version of the first acts, the relaxed
    // round every version of every act, act by act.
    const passages = {
      strict: acts
        .slice(0, STRICT_ACTS)
        .flatMap((act) => act.versions.map((id) => passageOf(String(id)))),
      relaxed: acts.flatMap((act) =>
        act.versions.map((id) => passageOf(String(id))),
      ),
    };
    const page = { limit: PAGE_LIMIT, projection: "citation" } as const;
    const { eager, lazy } = await withEngine(passages, async () => ({
      eager: await readPage({ ...page, lazy: false }),
      lazy: await readPage({ ...page, lazy: true }),
    }));

    const expected = acts.slice(0, PAGE_LIMIT).map((act) => currentOf(act));
    expect(eager.response.items.map(({ documentId }) => documentId)).toEqual(
      expected.map(String),
    );
    expect(lazy.response.items).toEqual(eager.response.items);
    expect(lazy.response.nextCursor).toBe(eager.response.nextCursor);
    expect(lazy.response.nextCursor).not.toBeNull();

    // The strict read's rows are read once and shared; the relaxed round
    // reads the rest of its 300 versions, or only the first chunk of them
    // and the version the last settled act is shown as, which ranks past it.
    const strictRows = STRICT_ACTS * VERSIONS_PER_ACT;
    expect(eager.rowReads).toEqual([
      strictRows,
      ACTS * VERSIONS_PER_ACT - strictRows,
    ]);
    expect(lazy.rowReads).toEqual([strictRows, 32, 1]);
  },
  DB_TEST_TIMEOUT_MS,
);

/** Every version of every act, the strict and relaxed reads' vocabulary. */
const pool = allActs.flatMap((act) => act.versions.map(String));
/** A copy the index still holds and Postgres no longer serves. */
const STALE_REVISION = String(createSafeId<"corpusIndexProjectionIntent">());

type PropertyScenario = {
  strict: readonly number[];
  relaxed: { version: number; stale: boolean }[];
  limit: number;
};

const versionArbitrary = fc.nat(pool.length - 1);
// Several passages may name one version; a share of them name a copy
// Postgres no longer serves, all of them for a round that shows nothing.
const scenarioArbitrary: fc.Arbitrary<PropertyScenario> = fc
  .constantFrom(0, 2, 10)
  .chain((staleTenths) => {
    const passage = fc.record({
      version: versionArbitrary,
      stale: fc.nat(9).map((roll) => roll < staleTenths),
    });
    return fc.record({
      // Often empty, so the relaxed round makes the whole first page.
      strict: fc.oneof(
        fc.constant([]),
        fc.array(versionArbitrary, { maxLength: 40 }),
      ),
      relaxed: fc.oneof(
        fc.array(passage, { maxLength: 40 }),
        // Past one probe, past several, and past one engine round.
        fc.array(passage, { minLength: 40, maxLength: 300 }),
        fc.array(passage, { minLength: 301, maxLength: 420 }),
      ),
      limit: fc.integer({ min: 1, max: 10 }),
    });
  });

const versionAt = (index: number) =>
  pool.at(index) ?? panic("The scenario names no fixture version");

const enginePassagesOf = ({
  strict,
  relaxed,
}: PropertyScenario): EnginePassages => ({
  strict: strict.map((index) => passageOf(versionAt(index))),
  relaxed: relaxed.map(({ version, stale }) => ({
    ...passageOf(versionAt(version)),
    ...(stale ? { projection_revision: STALE_REVISION } : {}),
  })),
});

type FollowedPage = Awaited<ReturnType<typeof readPage>>["response"];

/** Pages from the first on, following each cursor, at most `left` of them. */
const followPages = async (
  options: Omit<ReadPageOptions, "cursor">,
  rowReads: number[],
  left: number,
  cursor?: string,
): Promise<FollowedPage[]> => {
  const { response, rowReads: read } = await readPage({ ...options, cursor });
  rowReads.push(...read);
  return response.nextCursor === null || left === 1
    ? [response]
    : [
        response,
        ...(await followPages(
          options,
          rowReads,
          left - 1,
          response.nextCursor,
        )),
      ];
};

const outcomeKey = ({ paginationOutcome }: FollowedPage) =>
  paginationOutcome.type === "complete"
    ? paginationOutcome.type
    : `${paginationOutcome.type}:${paginationOutcome.reason}`;

test(
  "a lazily read relaxed round answers every page as reading every row does",
  async () => {
    const outcomes = new Set<string>();
    let excerpts = 0;
    let laterPages = 0;
    await assertProperty(
      "a lazily read relaxed round answers every page as reading every row does",
      fc.asyncProperty(scenarioArbitrary, async (scenario) => {
        const page = { limit: scenario.limit, projection: "preview" } as const;
        const eagerRows: number[] = [];
        const lazyRows: number[] = [];
        const { eager, lazy } = await withEngine(
          enginePassagesOf(scenario),
          async () => ({
            eager: await followPages({ ...page, lazy: false }, eagerRows, 3),
            lazy: await followPages({ ...page, lazy: true }, lazyRows, 3),
          }),
        );
        // Acts, versions shown, excerpts, cursors (a later page's names the
        // version an act is shown as) and stop reasons alike.
        expect(lazy).toEqual(eager);
        const sum = (reads: number[]) =>
          reads.reduce((total, rows) => total + rows, 0);
        expect(sum(lazyRows)).toBeLessThanOrEqual(sum(eagerRows));
        laterPages += eager.length - 1;
        for (const response of eager) {
          outcomes.add(outcomeKey(response));
          excerpts += response.items.filter((item) =>
            JSON.stringify(item).includes("<mark>"),
          ).length;
        }
      }),
      {
        numRuns: 40,
        examples: [
          // Every act's oldest version first and its current one past the first
          // probe: the settled acts are shown as versions no probe read.
          [
            {
              strict: [],
              relaxed: Array.from(
                { length: VERSIONS_PER_ACT },
                (_unused, version) =>
                  Array.from({ length: 40 }, (_act, act) => ({
                    version: act * VERSIONS_PER_ACT + version,
                    stale: false,
                  })),
              ).flat(),
              limit: 3,
            },
          ],
          // Three windows that show nothing: an empty page with a cursor.
          [
            {
              strict: [],
              relaxed: Array.from({ length: 950 }, (_unused, index) => ({
                version: index % pool.length,
                stale: true,
              })),
              limit: 3,
            },
          ],
        ],
      },
    );
    // The scenarios reach every way a page ends, follow cursors into later
    // pages, and show excerpts.
    expect([...outcomes].toSorted()).toEqual(
      expect.arrayContaining(["complete", "truncated:empty_page"]),
    );
    expect(laterPages).toBeGreaterThan(0);
    expect(excerpts).toBeGreaterThan(0);
  },
  propertyTestTimeout(DB_TEST_TIMEOUT_MS),
);
