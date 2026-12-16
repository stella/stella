import type { PGlite } from "@electric-sql/pglite";
import { panic, Result } from "better-result";
import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { drizzle } from "drizzle-orm/pglite";

import { dbClock } from "@stll/test-kit/db";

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
  /** Oldest first; the last applies today. */
  versions: SafeId<"legislationDocument">[];
};

const acts: ActSeed[] = Array.from({ length: ACTS }, (_unused, act) => ({
  eli: `https://example.test/eli/cz/sb/2001/${String(act + 1)}`,
  versions: Array.from({ length: VERSIONS_PER_ACT }, () =>
    createSafeId<"legislationDocument">(),
  ),
}));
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
      acts.flatMap((act, actIndex) =>
        act.versions.map((id, version) => ({
          id,
          sourceId,
          eli: act.eli,
          title: `${String(actIndex + 1)}/2001 Sb., o věci ${String(actIndex + 1)}`,
          country: "CZE",
          language: "cs",
          versionValidFrom: `${String(2010 + version)}-01-01`,
          versionValidTo:
            version === VERSIONS_PER_ACT - 1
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
    const intents = acts.flatMap((act) =>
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

/**
 * One relaxed page: the strict read holds every version of the first acts,
 * the relaxed round every version of every act, act by act.
 */
const searchPage = async ({ lazy }: { lazy: boolean }) => {
  const strict = acts
    .slice(0, STRICT_ACTS)
    .flatMap((act) => act.versions.map((id) => passageOf(String(id))));
  const relaxed = acts.flatMap((act) =>
    act.versions.map((id) => passageOf(String(id))),
  );
  let reads = 0;
  const engineScan = spyOn(
    getCorpusIndexClient("q09"),
    "scoredSearch",
  ).mockImplementation(async ({ from, size }) => {
    reads += 1;
    // The strict read is the request's first; the relaxed round its second.
    const passages = reads === 1 ? strict : relaxed;
    return Result.ok({
      numHits: passages.length,
      hits: passages
        .slice(from, from + size)
        .map((fields, index) => ({ fields, score: 100 - from - index })),
    });
  });
  const rowReads: number[] = [];
  try {
    const response = await searchLegislationHandler(
      {
        query: "věc",
        jurisdiction: "CZE",
        limit: PAGE_LIMIT,
        projection: "citation",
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
  } finally {
    engineScan.mockRestore();
  }
};

// timeout: two whole searches against an embedded Postgres.
test(
  "the relaxed round reads rows only until the acts it adds are settled, and shows the same page",
  async () => {
    const eager = await searchPage({ lazy: false });
    const lazy = await searchPage({ lazy: true });

    const expected = acts.slice(0, PAGE_LIMIT).map((act) => currentOf(act));
    expect(eager.response.items.map(({ documentId }) => documentId)).toEqual(
      expected.map(String),
    );
    expect(lazy.response.items).toEqual(eager.response.items);
    expect(lazy.response.nextCursor).toBe(eager.response.nextCursor);
    expect(lazy.response.nextCursor).not.toBeNull();

    // The strict read's rows are read once and shared; the relaxed round
    // reads the rest of its 300 versions, or only the first chunk of them.
    const strictRows = STRICT_ACTS * VERSIONS_PER_ACT;
    expect(eager.rowReads).toEqual([
      strictRows,
      ACTS * VERSIONS_PER_ACT - strictRows,
    ]);
    expect(lazy.rowReads).toEqual([strictRows, 32]);
  },
  DB_TEST_TIMEOUT_MS,
);
