import type { PGlite } from "@electric-sql/pglite";
import { panic, Result } from "better-result";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import {
  caseLawDecisions,
  caseLawSources,
  corpusIndexGenerations,
  corpusIndexProjectionIntents,
  corpusIndexProjectionStates,
} from "@/api/db/schema";
import { courtWeightMapFromSeed } from "@/api/handlers/case-law/court-weight-seed";
import {
  rehydrateCaseLawCandidates,
  searchCorpusIndexDecisions,
} from "@/api/handlers/case-law/decisions/search";
import {
  type CaseLawSearchCallScope,
  createCaseLawSearchCallScope,
} from "@/api/handlers/case-law/decisions/search-call-scope";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import type {
  CaseLawPublicReadDb,
  CaseLawPublicReadTransaction,
} from "@/api/lib/case-law-public-read-db";
import { resetPublicCaseLawConfigForTesting } from "@/api/lib/case-law/public-case-law-config";
import type { CaseLawCandidateAdmission } from "@/api/lib/legal-search/case-law-candidate-admission";
import type { ServableCaseLawCopy } from "@/api/lib/legal-search/case-law-indexed-candidates";
import {
  CASE_LAW_RANKING_SIGNAL_FIELDS,
  CITATION_AUTHORITY_BUCKET_MAX,
} from "@/api/lib/legal-search/case-law-ranking-signals";
import {
  type CorpusIndexHit,
  getCorpusIndexClient,
} from "@/api/lib/legal-search/corpus-index-client";
import { corpusIndexReadTarget } from "@/api/lib/legal-search/corpus-index-group-contract";
import {
  CORPUS_INDEX_MANIFESTS,
  corpusIndexManifestDigest,
} from "@/api/lib/legal-search/corpus-index-manifest";
import { buildCaseLawProjectionDocuments } from "@/api/lib/legal-search/corpus-index-projection-builder";
import { readCaseLawRankingSignals } from "@/api/lib/legal-search/corpus-index-projection-ranking-signals";
import { corpusIndexId } from "@/api/lib/legal-search/index-naming";
import {
  LEGAL_SEARCH_PROJECTION,
  type LegalSearchProjection,
} from "@/api/lib/legal-search/search-projection";
import { caseLawSourceRow } from "@/api/tests/helpers/case-law-source-row";
import { installFakeCorpusEngine } from "@/api/tests/helpers/fake-corpus-engine";
import {
  installRecordingLogger,
  type RecordingLogger,
} from "@/api/tests/helpers/recording-telemetry";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import {
  createTestPglite,
  withPublicLawReaderRole,
} from "@/api/tests/pglite-test-db";

/**
 * The search handler run twice over one corpus, admitting its candidates
 * lazily and eagerly, must answer the same pages. The corpus holds more
 * candidates than a first probe reads, decisions the database refuses
 * (redacted, listing-only, a withheld source, an erasure queued, never
 * applied), copies the index still holds of a superseded revision, and
 * language versions folded into one judgment.
 */
const MANIFEST = CORPUS_INDEX_MANIFESTS.case_law_v10;
const GENERATION = MANIFEST.generation;
const FINGERPRINT = "a".repeat(64);
const DECISIONS = 72;
const COURTS = [
  "Nejvyšší soud",
  "Ústavní soud",
  "Krajský soud v Brně",
  "Okresní soud v Kolíně",
] as const;
const LONG_TEXT = `${"první ".repeat(400)}\n\n${"druhý ".repeat(400)}`;
/** Many passages: with these the corpus outgrows one scan round. */
const LONGER_TEXT = Array.from({ length: 12 }, (_unused, block) =>
  `blok${String(block)} `.repeat(400),
).join("\n\n");
const textOf = (index: number) => {
  if (index % 3 === 0) {
    return LONGER_TEXT;
  }
  return index % 5 === 0 ? LONG_TEXT : "Krátký text";
};
/** A fixed instant: nothing here compares it with the clock. */
const APPLIED_AT = new Date("2026-01-15T00:00:00Z");

type Kind =
  "served" | "redacted" | "listingOnly" | "withheld" | "erased" | "unapplied";

const kindOf = (index: number): Kind => {
  if (index % 11 === 3) {
    return "redacted";
  }
  if (index % 13 === 5) {
    return "listingOnly";
  }
  if (index % 17 === 7) {
    return "withheld";
  }
  if (index % 19 === 2) {
    return "erased";
  }
  if (index % 23 === 4) {
    return "unapplied";
  }
  return "served";
};

/** Every passage the engine holds: each decision's applied copy, and stale copies. */
const passages: CorpusIndexHit[] = [];
const ids: SafeId<"caseLawDecision">[] = Array.from({ length: DECISIONS }, () =>
  createSafeId<"caseLawDecision">(),
);
let client: PGlite;
let caseLawDb: CaseLawPublicReadDb;

// timeout: builds the PGlite schema, then projects every fixture decision.
beforeAll(async () => {
  client = await createTestPglite();
  const db = drizzle({ client });
  caseLawDb = asTestRaw<CaseLawPublicReadDb>(
    async <T>(fn: (tx: CaseLawPublicReadTransaction) => Promise<T>) =>
      await withPublicLawReaderRole(
        db,
        async (roleTx) =>
          await fn(asTestRaw<CaseLawPublicReadTransaction>(roleTx)),
      ),
  );
  const openSource = createSafeId<"caseLawSource">();
  const withheldSource = createSafeId<"caseLawSource">();
  await db.insert(caseLawSources).values([
    caseLawSourceRow({ adapterKey: "open", id: openSource, name: "open" }),
    caseLawSourceRow({
      adapterKey: "withheld",
      id: withheldSource,
      name: "withheld",
      descriptor: {
        license: "restricted",
        attribution: null,
        allowsDerivedAi: false,
        allowsRedistribution: false,
      },
    }),
  ]);
  const groupOf = (index: number) =>
    index % 7 < 2
      ? `g-${String(Math.floor(index / 7))}`
      : `solo-${String(index)}`;
  await db.insert(caseLawDecisions).values(
    ids.map((id, index) => {
      const kind = kindOf(index);
      return {
        id,
        sourceId: kind === "withheld" ? withheldSource : openSource,
        caseNumber: `${String(index + 1)} Cdo 1/2026`,
        citationAuthority: ((index * 37) % 50) / 10,
        court: COURTS[index % COURTS.length] ?? panic("No court"),
        country: "CZE",
        language: index % 7 === 1 ? "en" : "cs",
        languageGroupKey: groupOf(index),
        contentHash: kind === "redacted" ? null : "lazy-admission",
        redactedAt: kind === "redacted" ? APPLIED_AT : null,
        metadata:
          kind === "listingOnly"
            ? { _stellaPartialObservation: { isListingOnly: "true" } }
            : {},
      };
    }),
  );
  await db.insert(corpusIndexGenerations).values({
    family: "case_law",
    generation: GENERATION,
    cluster: MANIFEST.cluster,
    manifestDigest: corpusIndexManifestDigest(MANIFEST),
    status: "building",
  });
  const signals = await db.transaction(
    async (tx) => await readCaseLawRankingSignals(testTransaction(tx), ids),
  );
  const indexId = corpusIndexId(GENERATION, "CZE");
  for (const [index, id] of ids.entries()) {
    const kind = kindOf(index);
    const revision = createSafeId<"corpusIndexProjectionIntent">();
    const documents = buildCaseLawProjectionDocuments({
      manifest: MANIFEST,
      input: {
        family: "case_law",
        documentId: id,
        sourceId: openSource,
        jurisdiction: "CZE",
        language: "cs",
        documentType: null,
        contentHash: "lazy-admission",
        redistributionEligible: true,
        redacted: false,
        listingOnly: false,
        retired: false,
        courtSentences: [],
        provisionKeys: [],
        rankingSignals: signals.get(id) ?? panic("No signals for a fixture"),
        vacatedFrom: null,
        caseNumber: `${String(index + 1)} Cdo 1/2026`,
        identifiersOmitted: 0,
        identifiers: [],
        court: COURTS[index % COURTS.length] ?? panic("No court"),
        courtId: null,
        decisionDate: null,
        ecli: null,
        metadata: null,
      },
      payload: { text: textOf(index), ast: null },
      revision,
      projectionEpoch: 1n,
    });
    passages.push(...documents);
    // A superseded copy the index still holds, scored on its own and written
    // with another authority than the applied copy: lower on some, higher on
    // others. Only the highest score over every scanned copy bounds where
    // the applied one ranks.
    if (index % 5 === 1) {
      const stale = createSafeId<"corpusIndexProjectionIntent">();
      passages.push(
        ...documents.map((document) => ({
          ...document,
          projection_revision: stale,
          [CASE_LAW_RANKING_SIGNAL_FIELDS.citationAuthorityBucket]:
            index % 10 === 1 ? 0 : CITATION_AUTHORITY_BUCKET_MAX,
        })),
      );
    }
    if (kind === "unapplied") {
      continue;
    }
    // db-await-in-loop: one fixture row each, naming its own revision.
    await db.insert(corpusIndexProjectionIntents).values({
      id: revision,
      family: "case_law",
      generation: GENERATION,
      entityId: id,
      epoch: 1n,
      fingerprint: FINGERPRINT,
      indexId,
      status: "applied",
      appendStartedAt: APPLIED_AT,
      appendCommittedAt: APPLIED_AT,
      expectedDocumentCount: documents.length,
      appliedAt: APPLIED_AT,
    });
    // db-await-in-loop: one fixture row each, naming its own revision.
    await db.insert(corpusIndexProjectionStates).values({
      family: "case_law",
      generation: GENERATION,
      entityId: id,
      desiredAction: kind === "erased" ? "erase" : "upsert",
      desiredEpoch: kind === "erased" ? 2n : 1n,
      desiredFingerprint: kind === "erased" ? null : FINGERPRINT,
      desiredIndexId: kind === "erased" ? null : indexId,
      appliedAction: "upsert",
      appliedEpoch: 1n,
      appliedRevision: revision,
      appliedFingerprint: FINGERPRINT,
      appliedIndexId: indexId,
      appliedAt: APPLIED_AT,
    });
  }
}, 120_000);

afterAll(async () => {
  await client.close();
});

/** A seeded order of every passage: what the engine answers the query with. */
const engineOrder = (seed: number): CorpusIndexHit[] => {
  let state = seed;
  const keyed = passages.map((passage) => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
    return { passage, key: state };
  });
  return keyed.toSorted((a, b) => a.key - b.key).map(({ passage }) => passage);
};

const resolution = corpusIndexReadTarget({
  manifest: MANIFEST,
  jurisdiction: "CZE",
  // The generation's own Czech group, attested as ready.
  attestedGroups: new Set(["cze"]),
  enrolledGroups: new Set(),
});

type Page = {
  courts?: string[];
  limit: number;
  strict: boolean;
  cursor?: string | undefined;
  offset?: number | undefined;
};

/**
 * The fake engine: a query is answered in the order planted for the token it
 * names (`lazyq<seed>x`), so concurrent phrasings each read their own.
 */
const installEngine = (
  orders: ReadonlyMap<string, readonly CorpusIndexHit[]>,
  /** Told each word read (aggregation) the search asks, by its query. */
  onWordRead: (query: string) => void = () => undefined,
) => {
  const orderOf = (query: unknown): readonly CorpusIndexHit[] => {
    const text = JSON.stringify(query);
    for (const [token, order] of orders) {
      if (text.includes(token)) {
        return order;
      }
    }
    return panic("The fake engine was asked a query it plants no order for");
  };
  const engine = getCorpusIndexClient(MANIFEST.cluster);
  return installFakeCorpusEngine(engine, {
    scoredSearch: async ({ query, from, size }) => {
      const order = orderOf(query);
      return await Promise.resolve(
        Result.ok({
          numHits: order.length,
          hits: order.slice(from, from + size).map((fields, rank) => ({
            fields,
            score: order.length - from - rank,
          })),
        }),
      );
    },
    // A scan round reads the order; a highlight round (snippet fields) is
    // answered empty, alike under either admission.
    search: async ({ query, startOffset = 0, maxHits, snippetFields }) => {
      const order = orderOf(query);
      return await Promise.resolve(
        Result.ok(
          snippetFields !== undefined && snippetFields.length > 0
            ? { numHits: 0, hits: [], snippets: [] }
            : {
                numHits: order.length,
                hits: order.slice(startOffset, startOffset + maxHits),
                snippets: [],
              },
        ),
      );
    },
    aggregate: async ({ aggs, query }) => {
      onWordRead(JSON.stringify(query));
      return await Promise.resolve(
        Result.ok(
          Object.fromEntries(
            Object.keys(aggs).map((name) => [
              name,
              // Every count says each decision holds every word, so no
              // count ends the search before its scan.
              {
                value: DECISIONS,
                sum_other_doc_count: 0,
                doc_count_error_upper_bound: 0,
                buckets: [],
              },
            ]),
          ),
        ),
      );
    },
  }).restore;
};

/** One search of a call, under the given admission and call scope. */
const runSearch = async (
  admission: CaseLawCandidateAdmission,
  query: string,
  page: Page,
  callScope: CaseLawSearchCallScope,
  projection?: LegalSearchProjection,
) =>
  await searchCorpusIndexDecisions({
    body: {
      country: "CZE",
      query,
      limit: page.limit,
      strict: page.strict,
      ...(page.courts === undefined ? {} : { courts: page.courts }),
      ...(page.cursor === undefined ? {} : { cursor: page.cursor }),
      ...(page.offset === undefined ? {} : { offset: page.offset }),
      ...(projection === undefined ? {} : { projection }),
    },
    caseLawDb,
    observer: "unobserved",
    callScope,
    dependencies: {
      configuredVariant: "off",
      candidateAdmission: admission,
      loadCourtWeights: async () =>
        await Promise.resolve(courtWeightMapFromSeed()),
      readSourceRegistry: async () =>
        await Promise.resolve(
          Result.ok({ excludedSourceIds: [], nameById: new Map() }),
        ),
      readServingTarget: async () => {
        if (resolution.type !== "ready") {
          return panic("Expected the Czech corpus group to be ready");
        }
        return await Promise.resolve(
          Result.ok({
            ...resolution.target,
            manifest: MANIFEST,
            serving: {
              family: "case_law",
              generation: GENERATION,
              cluster: MANIFEST.cluster,
            },
          }),
        );
      },
    },
  });

/** The query of a phrasing whose engine order is seeded by `seed`. */
const queryOf = (seed: number) => `lazy admission lazyq${String(seed)}x`;

/**
 * One handler call under the given admission, with the engine answering in
 * `order`. Answers the page, the ids the candidate read probed, its
 * statements, and the phrasing record.
 */
const searchUnder = async (
  admission: CaseLawCandidateAdmission,
  order: readonly CorpusIndexHit[],
  query: string,
  page: Page,
  logs: RecordingLogger,
) => {
  const token =
    /lazyq\d+x/u.exec(query)?.[0] ?? panic("A query without its token");
  const restore = installEngine(new Map([[token, order]]));
  const callScope = createCaseLawSearchCallScope();
  const probed: string[] = [];
  let statements = 0;
  const base = callScope.servableCopies;
  callScope.servableCopies = async (request) =>
    await base({
      ...request,
      read: async (keys) => {
        statements += 1;
        probed.push(...keys);
        return await request.read(keys);
      },
    });
  const recordsBefore = logs.records.length;
  resetPublicCaseLawConfigForTesting(caseLawDb);
  try {
    const result = await runSearch(admission, query, page, callScope);
    const record = logs.records
      .slice(recordsBefore)
      .findLast(({ message }) => message === "case_law.search.completed");
    return { result, probed, statements, record: record?.attributes ?? {} };
  } finally {
    restore();
    resetPublicCaseLawConfigForTesting();
  }
};

test("each admission step reads its colliding judgment keys in one batch", async () => {
  // The first 32 candidates and the remaining 40 each contain two pairs
  // whose members both survive the published-copy check.
  const candidates = ids.map((id, index) => ({
    id,
    score: 1 - index / DECISIONS,
  }));
  const byRevision = new Map(
    passages.map((hit) => [hit["projection_revision"], hit]),
  );
  const batches: string[][] = [];
  let probes = 0;
  await rehydrateCaseLawCandidates({
    body: { country: "CZE", query: "lazyq1x" },
    candidates,
    caseLawDb,
    courtWeights: courtWeightMapFromSeed(),
    generation: GENERATION,
    carryGroups: false,
    timeDbRead: async (run) => {
      probes += 1;
      return await run();
    },
    readGroupsTogether: async ({ items, read }) => {
      batches.push([...items.keys()].toSorted());
      return await read(items);
    },
    indexed: {
      servable: new Map(),
      appliedProjections: (applied) =>
        new Map(
          [...applied].flatMap(([id, { revision }]) => {
            const hit = byRevision.get(revision);
            return hit === undefined ? [] : [[id, hit] as const];
          }),
        ),
      lazy: {
        demand: { size: 16, settles: () => false },
        scannedUpperScores: () =>
          new Map(candidates.map(({ id, score }) => [id, score + 1])),
      },
    },
  });
  expect(probes).toBe(2);
  expect(batches).toEqual([
    ["g-0", "g-4"],
    ["g-6", "g-9"],
  ]);
});

const numberOf = (attributes: Record<string, unknown>, key: string) => {
  const value = attributes[key];
  return typeof value === "number" ? value : panic(`No ${key} recorded`);
};

// timeout: each run is six handler calls against PGlite.
test("a search admitting its candidates lazily answers the pages an eager one does, probing among its probes, at most three statements a round", async () => {
  const logs = installRecordingLogger();
  // Over the runs: pages a lazy read settled early, and offset pages.
  let settledEarly = 0;
  let multiRound = 0;
  let offsetPages = 0;
  try {
    await assertProperty(
      "a search admitting its candidates lazily answers the pages an eager one does, probing among its probes, at most three statements a round",
      fc.asyncProperty(
        fc.integer({ min: 1, max: 1_000_000 }),
        // Small pages settle in the first round; large ones need a second.
        fc.oneof(
          fc.integer({ min: 1, max: 12 }),
          fc.integer({ min: 30, max: 50 }),
        ),
        fc.boolean(),
        async (seed, limit, strict) => {
          const order = engineOrder(seed);
          const query = queryOf(seed);
          const runs = async (page: Page) => {
            const eager = await searchUnder("eager", order, query, page, logs);
            const lazy = await searchUnder("lazy", order, query, page, logs);
            expect(lazy.result).toEqual(eager.result);
            // Lazy probes are eager probes, and no more statements than the
            // bound allows per scan round.
            const eagerProbed = new Set(eager.probed);
            for (const id of lazy.probed) {
              expect(eagerProbed.has(id)).toBe(true);
            }
            const rounds = numberOf(lazy.record, "rounds");
            expect(lazy.statements).toBeLessThanOrEqual(
              3 * Math.max(1, rounds),
            );
            return { eager, lazy };
          };
          const first = await runs({ limit, strict });
          if (numberOf(first.lazy.record, "rounds") > 1) {
            multiRound += 1;
          }
          if (
            numberOf(first.lazy.record, "candidatesProbed") <
            numberOf(first.lazy.record, "candidatesRanked")
          ) {
            settledEarly += 1;
          }
          const firstResult = first.lazy.result;
          if ("hits" in firstResult && firstResult.nextCursor !== null) {
            await runs({ limit, strict, cursor: firstResult.nextCursor });
          }
          // A page addressed by offset reads its windows whole, lazily or not.
          const offset = await runs({ limit, strict, offset: limit });
          expect(offset.lazy.probed.toSorted()).toEqual(
            offset.eager.probed.toSorted(),
          );
          offsetPages += 1;
        },
      ),
      { numRuns: 20 },
    );
  } finally {
    logs.restore();
  }
  // The runs reached a page settled before every candidate was probed.
  expect(settledEarly).toBeGreaterThan(0);
  expect(offsetPages).toBeGreaterThan(0);
  expect(multiRound).toBeGreaterThan(0);
}, 600_000);

/** What every projection must answer alike of one page. */
const passagePageIdentity = (result: Awaited<ReturnType<typeof runSearch>>) => {
  if (!("hits" in result)) {
    return panic("A passage page every projection answers was refused");
  }
  return {
    hits: result.hits.map((hit) => ({
      decisionId: hit.decisionId,
      language: hit.language,
      alternates: hit.languageAlternates.map(({ id }) => id),
      matchingPassages: hit.matchingPassages,
    })),
    total: result.total,
    hitOrder: result.hitOrder,
    nextCursor: result.nextCursor,
    paginationOutcome: result.paginationOutcome,
  };
};

type ProjectionWalk = {
  seed: number;
  limit: number;
  pages: number;
  strict: boolean;
  projection: LegalSearchProjection | undefined;
};

/**
 * Up to `pages` pages of one search under `projection`, following its cursor.
 * Right after the first page admits its candidates, every copy it admitted
 * is refreshed (a newer revision applied), so the page shows those decisions
 * from copies newer than the ones scanned, and reads their words again. The
 * fixture is put back as found afterwards.
 */
const walkRefreshedPassagePages = async ({
  seed,
  limit,
  pages,
  strict,
  projection,
}: ProjectionWalk) => {
  const db = drizzle({ client });
  const query = queryOf(seed);
  const token =
    /lazyq\d+x/u.exec(query)?.[0] ?? panic("A query without its token");
  const wordReads: string[] = [];
  const restoreEngine = installEngine(
    new Map([[token, engineOrder(seed)]]),
    (wordQuery) => {
      wordReads.push(wordQuery);
    },
  );
  const refreshed = new Map<
    string,
    {
      next: SafeId<"corpusIndexProjectionIntent">;
      state: typeof corpusIndexProjectionStates.$inferSelect;
    }
  >();
  const refreshCopy = async (
    copy: Pick<ServableCaseLawCopy, "id" | "appliedRevision">,
  ) => {
    const stateOf = and(
      eq(corpusIndexProjectionStates.entityId, copy.id),
      eq(corpusIndexProjectionStates.generation, GENERATION),
    );
    const [state] = await db
      .select()
      .from(corpusIndexProjectionStates)
      .where(stateOf);
    const [intent] = await db
      .select()
      .from(corpusIndexProjectionIntents)
      .where(eq(corpusIndexProjectionIntents.id, copy.appliedRevision));
    if (state === undefined || intent === undefined) {
      panic("An admitted copy without its state or intent");
    }
    const next = createSafeId<"corpusIndexProjectionIntent">();
    await db
      .insert(corpusIndexProjectionIntents)
      .values({ ...intent, id: next, epoch: 2n });
    await db
      .update(corpusIndexProjectionStates)
      .set({ desiredEpoch: 2n, appliedEpoch: 2n, appliedRevision: next })
      .where(stateOf);
    refreshed.set(copy.id, { next, state });
  };
  const walked: ReturnType<typeof passagePageIdentity>[] = [];
  try {
    let cursor: string | undefined;
    for (let page = 0; page < pages; page += 1) {
      const callScope = createCaseLawSearchCallScope();
      const base = callScope.servableCopies;
      callScope.servableCopies = async (request) =>
        await base({
          ...request,
          read: async (keys) => {
            const copies = await request.read(keys);
            if (page === 0 && refreshed.size === 0) {
              for (const copy of copies.values()) {
                if (copy !== null) {
                  // db-await-in-loop: one fixture row each, on PGlite's single connection.
                  await refreshCopy(copy);
                }
              }
            }
            return copies;
          },
        });
      resetPublicCaseLawConfigForTesting(caseLawDb);
      // db-await-in-loop: each page continues from the cursor the page before it ended on.
      const result = await runSearch(
        "lazy",
        query,
        { limit, strict, cursor },
        callScope,
        projection,
      );
      const identity = passagePageIdentity(result);
      walked.push(identity);
      if (identity.nextCursor === null) {
        break;
      }
      cursor = identity.nextCursor;
    }
  } finally {
    restoreEngine();
    resetPublicCaseLawConfigForTesting();
    for (const [entityId, { next, state }] of refreshed) {
      // db-await-in-loop: puts back one fixture row each, on PGlite's single connection.
      await db
        .update(corpusIndexProjectionStates)
        .set({
          desiredEpoch: state.desiredEpoch,
          appliedEpoch: state.appliedEpoch,
          appliedRevision: state.appliedRevision,
        })
        .where(
          and(
            eq(corpusIndexProjectionStates.entityId, entityId),
            eq(corpusIndexProjectionStates.generation, GENERATION),
          ),
        );
      // db-await-in-loop: removes the one intent that row was refreshed to.
      await db
        .delete(corpusIndexProjectionIntents)
        .where(eq(corpusIndexProjectionIntents.id, next));
    }
  }
  const refreshedRevisions = [...refreshed.values()].map(({ next }) => next);
  return {
    walked,
    refreshedIds: new Set(refreshed.keys()),
    // The word reads that read a refreshed copy's words, by its revision.
    rereadRevisions: refreshedRevisions.filter((revision) =>
      wordReads.some((wordQuery) => wordQuery.includes(revision)),
    ).length,
  };
};

// timeout: each run walks up to three pages under three projections against PGlite.
test("every projection answers the same passage pages of a generated search, copies refreshed after admission included", async () => {
  // Over the runs: pages that showed a decision from its refreshed copy.
  let refreshedShown = 0;
  await assertProperty(
    "every projection answers the same passage pages of a generated search, copies refreshed after admission included",
    fc.asyncProperty(
      fc.record({
        seed: fc.integer({ min: 1, max: 1_000_000 }),
        limit: fc.integer({ min: 1, max: 12 }),
        pages: fc.integer({ min: 1, max: 3 }),
        strict: fc.boolean(),
      }),
      async (generated) => {
        // The public search names no projection.
        const reading = await walkRefreshedPassagePages({
          ...generated,
          projection: undefined,
        });
        // Every page the reading search walked answered (a refusal fails the
        // walk), and a passage page reads its words, refreshed copies too.
        expect(reading.walked.length).toBeGreaterThan(0);
        const shown = reading.walked.flatMap(({ hits }) =>
          hits.filter(({ decisionId }) => reading.refreshedIds.has(decisionId)),
        );
        if (shown.length > 0) {
          refreshedShown += 1;
          expect(reading.rereadRevisions).toBeGreaterThan(0);
        }
        for (const projection of [
          LEGAL_SEARCH_PROJECTION.preview,
          LEGAL_SEARCH_PROJECTION.citation,
        ]) {
          // db-await-in-loop: each projection walks the same pages on the restored fixture in turn.
          const projected = await walkRefreshedPassagePages({
            ...generated,
            projection,
          });
          expect(projected.walked).toEqual(reading.walked);
          // The order of a passage page is decided by the words, so they are
          // read under every projection, a refreshed copy's included.
          expect(projected.rereadRevisions).toBe(reading.rereadRevisions);
        }
      },
    ),
    { numRuns: 12 },
  );
  // The runs reached pages showing decisions from their refreshed copies.
  expect(refreshedShown).toBeGreaterThan(0);
}, 600_000);

/** A failure the test injects into one shared read; never a real one. */
class InjectedReadFailureError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InjectedReadFailureError";
  }
}

// timeout: each run is several concurrent handler calls plus each alone, against PGlite.
test("phrasings of one call admitting lazily through one call scope answer as each alone, also when a sibling's shared read fails", async () => {
  const logs = installRecordingLogger();
  // Over the runs: candidates a sibling's read answered, and keys a phrasing
  // read again after the read it waited on failed.
  let sharedSeen = 0;
  let rereadAfterFailure = 0;
  try {
    await assertProperty(
      "phrasings of one call admitting lazily through one call scope answer as each alone, also when a sibling's shared read fails",
      fc.asyncProperty(
        fc.uniqueArray(fc.integer({ min: 1, max: 1_000_000 }), {
          minLength: 2,
          maxLength: 5,
        }),
        fc.integer({ min: 1, max: 12 }),
        fc.boolean(),
        fc.subarray([...COURTS]),
        async (seeds, limit, failFirstRead, courts) => {
          const page: Page = {
            limit,
            strict: true,
            ...(courts.length === 0 ? {} : { courts }),
          };
          // Oracle: every phrasing alone, probing every candidate.
          const alone: Awaited<ReturnType<typeof searchUnder>>[] = [];
          for (const seed of seeds) {
            // db-await-in-loop: the oracle runs each phrasing by itself.
            alone.push(
              await searchUnder(
                "eager",
                engineOrder(seed),
                queryOf(seed),
                page,
                logs,
              ),
            );
          }

          const restore = installEngine(
            new Map(
              seeds.map((seed) => [`lazyq${String(seed)}x`, engineOrder(seed)]),
            ),
          );
          const callScope = createCaseLawSearchCallScope();
          const base = callScope.servableCopies;
          const failedKeys = new Set<string>();
          let failingRead: Parameters<typeof base>[0]["read"] | undefined;
          callScope.servableCopies = async (request) =>
            await base({
              ...request,
              read: async (keys) => {
                if (keys.some((key) => failedKeys.has(key))) {
                  rereadAfterFailure += 1;
                }
                // A persistent failure of one participant also affects
                // its separate retry after a combined probe fails.
                if (failFirstRead) {
                  failingRead ??= request.read;
                }
                if (request.read === failingRead) {
                  for (const key of keys) {
                    failedKeys.add(key);
                  }
                  throw new InjectedReadFailureError(
                    "injected shared read failure",
                  );
                }
                return await request.read(keys);
              },
            });
          const recordsBefore = logs.records.length;
          resetPublicCaseLawConfigForTesting(caseLawDb);
          let together: PromiseSettledResult<
            Awaited<ReturnType<typeof runSearch>>
          >[];
          try {
            together = await Promise.allSettled(
              seeds.map(
                async (seed) =>
                  await runSearch("lazy", queryOf(seed), page, callScope),
              ),
            );
          } finally {
            restore();
            resetPublicCaseLawConfigForTesting();
          }
          for (const record of logs.records.slice(recordsBefore)) {
            const shared = record.attributes?.["candidatesShared"];
            if (
              record.message === "case_law.search.completed" &&
              typeof shared === "number"
            ) {
              sharedSeen += shared;
            }
          }

          // Every phrasing answers as it does alone, except the one whose
          // own read was made to fail: exactly that one, and only when a
          // failure was injected.
          const differing = together.filter(
            (settled, index) =>
              settled.status !== "fulfilled" ||
              !Bun.deepEquals(settled.value, alone[index]?.result),
          );
          expect(differing.length).toBe(failingRead === undefined ? 0 : 1);
          for (const settled of differing) {
            const failure =
              settled.status === "rejected"
                ? settled.reason
                : panic("A phrasing answered differently without failing");
            expect(failure).toBeInstanceOf(InjectedReadFailureError);
          }
        },
      ),
      { numRuns: 15 },
    );
  } finally {
    logs.restore();
  }
  // The runs reached both sharing and a sibling reading again what the
  // failed read had owned.
  expect(sharedSeen).toBeGreaterThan(0);
  expect(rereadAfterFailure).toBeGreaterThan(0);
}, 600_000);
