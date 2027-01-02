import type { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { getTableName, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import type { PublicCountryCapability } from "@stll/api-contract/public-country-capability";
import { dbClock } from "@stll/test-kit/db";

import {
  corpusIndexGenerations,
  corpusIndexProjectionIntents,
  corpusIndexProjectionStates,
  legislationDocuments,
  legislationSources,
} from "@/api/db/schema";
import {
  legislationCandidateRowsStatement,
  readLegislationCandidateRows,
  rehydrateLegislationCandidates,
} from "@/api/handlers/legislation/search";
import type { SearchLegislationBody } from "@/api/handlers/legislation/search-schema";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { executedRows } from "@/api/lib/db/executed-rows";
import { createCorpusHitDispositionCounter } from "@/api/lib/legal-search/corpus-hit-telemetry";
import {
  CORPUS_INDEX_MANIFESTS,
  corpusIndexManifestDigest,
} from "@/api/lib/legal-search/corpus-index-manifest";
import {
  corpusIndexLexicalScore,
  NATIVE_SCAN_TRANSPORT,
  readCorpusIndexSearchPage,
} from "@/api/lib/legal-search/corpus-index-pagination";
import { CORPUS_BM25_RATIO_POWER } from "@/api/lib/legal-search/corpus-ranking-policy";
import { RELEVANCE_ORDER } from "@/api/lib/legal-search/corpus-search-order";
import { corpusIndexId } from "@/api/lib/legal-search/index-naming";
import type {
  LegislationReadDb,
  LegislationReadTransaction,
} from "@/api/lib/legislation-public-read-db";
import { caseLawFreshnessPendingStatesQuery } from "@/api/lib/observability/case-law-freshness-metrics";
import { isRecord } from "@/api/lib/type-guards";
import {
  installCorpusDispositionScan,
  installCorpusRevisionScan,
} from "@/api/tests/helpers/corpus-disposition-scan";
import { withEuLegislation } from "@/api/tests/helpers/eu-legislation-capability";
import {
  createTestPglite,
  withPublicLawReaderRole,
} from "@/api/tests/pglite-test-db";

/**
 * Rehydration decides which corpus hits a legislation page may serve. A
 * generation states desired and applied per document, and only a row whose
 * applied copy sits in the index the document's jurisdiction routes to, with
 * no erasure wanted, may stand for a hit. These tests hold that reading.
 */

const PROJECTED_GENERATION = "legislation_v2";
const PROJECTED_INDEX_ID = corpusIndexId(PROJECTED_GENERATION, "CZE");
const EU_INDEX_ID = corpusIndexId(PROJECTED_GENERATION, "EU");
const OTHER_INDEX_ID = corpusIndexId(PROJECTED_GENERATION, "SVK");
const APPLIED_FINGERPRINT = "a".repeat(64);
const DESIRED_FINGERPRINT = "b".repeat(64);

const sourceId = createSafeId<"legislationSource">();
const unheldId = createSafeId<"legislationDocument">();
const secondProjectedId = createSafeId<"legislationDocument">();
const secondProjectedIntentId = createSafeId<"corpusIndexProjectionIntent">();
const projectedId = createSafeId<"legislationDocument">();
const queuedId = createSafeId<"legislationDocument">();
const movedId = createSafeId<"legislationDocument">();
const erasingId = createSafeId<"legislationDocument">();
const erasingIntentId = createSafeId<"corpusIndexProjectionIntent">();
/** A version that ended, and the one that replaced it, which no index holds yet. */
const endedId = createSafeId<"legislationDocument">();
const endedIntentId = createSafeId<"corpusIndexProjectionIntent">();
const openedId = createSafeId<"legislationDocument">();
const UNAPPLIED_FOR_SECONDS = 3 * 60 * 60;
/** Applied like the first, in a country whose laws are not open to a search. */
const closedId = createSafeId<"legislationDocument">();
const closedIntentId = createSafeId<"corpusIndexProjectionIntent">();
const withdrawnId = createSafeId<"legislationDocument">();
const projectedIntentId = createSafeId<"corpusIndexProjectionIntent">();
const queuedIntentId = createSafeId<"corpusIndexProjectionIntent">();
const movedIntentId = createSafeId<"corpusIndexProjectionIntent">();
const withdrawnIntentId = createSafeId<"corpusIndexProjectionIntent">();

/** Same budget as the schema push: an embedded Postgres is not fast. */
const DB_TEST_TIMEOUT_MS = 120_000;

let client: PGlite;
let legislationDb: LegislationReadDb;
let reads = 0;
beforeEach(() => {
  reads = 0;
});

const candidatesOf = (...ids: string[]) => ids.map((id) => ({ id, score: 1 }));

beforeAll(
  async () => {
    client = await createTestPglite();
    const db = drizzle({ client });
    legislationDb = async <T>(
      fn: (tx: LegislationReadTransaction) => Promise<T>,
    ) => {
      reads += 1;
      return await withPublicLawReaderRole(db, async (roleTx) => {
        // SAFETY: the role transaction supplies the select surface the reads use.
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test handle stands in for a transaction
        const tx = roleTx as unknown as LegislationReadTransaction;
        return await fn(tx);
      });
    };

    await db
      .insert(legislationSources)
      .values([
        { id: sourceId, adapterKey: "statutes-open", name: "Open statutes" },
      ]);

    // The document carries nothing that says what an index holds; that is
    // stated by its projection state alone.
    await db.insert(legislationDocuments).values(
      [
        projectedId,
        queuedId,
        movedId,
        unheldId,
        secondProjectedId,
        erasingId,
      ].map((id, index) => ({
        id,
        sourceId,
        eli: `CZ/2021/${index + 1}`,
        title: `Projected act ${index + 1}`,
        country: "CZE",
        language: "cs",
        contentHash: `hash-${index}`,
      })),
    );
    await db.insert(legislationDocuments).values(
      [
        {
          id: endedId,
          versionValidFrom: "2020-01-01",
          versionValidTo: "2022-01-01",
        },
        { id: openedId, versionValidFrom: "2022-01-01", versionValidTo: null },
      ].map((version) => ({
        ...version,
        sourceId,
        eli: "CZ/2019/1",
        title: "Amended act",
        country: "CZE",
        language: "cs",
        contentHash: `hash-${version.versionValidFrom}`,
      })),
    );
    // Withdrawn by its publisher; nothing has erased it from the index yet.
    await db.insert(legislationDocuments).values({
      id: withdrawnId,
      sourceId,
      eli: "CZ/2020/5",
      title: "Withdrawn act",
      country: "CZE",
      language: "cs",
      contentHash: "hash-withdrawn",
      windowDisposition: "withdrawn",
      windowDispositionBasis: "publisher-unlisted",
    });

    await db.insert(legislationDocuments).values({
      id: closedId,
      sourceId,
      eli: "EU/2021/1",
      title: "Act of a closed country",
      country: "EU",
      language: "en",
      contentHash: "hash-closed",
    });

    await db.insert(corpusIndexGenerations).values({
      family: "legislation",
      generation: PROJECTED_GENERATION,
      cluster: "q09",
      manifestDigest: corpusIndexManifestDigest(
        CORPUS_INDEX_MANIFESTS[PROJECTED_GENERATION],
      ),
      status: "building",
    });

    await db.insert(corpusIndexProjectionIntents).values(
      [
        {
          id: secondProjectedIntentId,
          entityId: secondProjectedId,
          indexId: PROJECTED_INDEX_ID,
        },
        {
          id: projectedIntentId,
          entityId: projectedId,
          indexId: PROJECTED_INDEX_ID,
        },
        { id: queuedIntentId, entityId: queuedId, indexId: PROJECTED_INDEX_ID },
        { id: movedIntentId, entityId: movedId, indexId: OTHER_INDEX_ID },
        { id: endedIntentId, entityId: endedId, indexId: PROJECTED_INDEX_ID },
        {
          id: erasingIntentId,
          entityId: erasingId,
          indexId: PROJECTED_INDEX_ID,
        },
        {
          id: withdrawnIntentId,
          entityId: withdrawnId,
          indexId: PROJECTED_INDEX_ID,
        },
        { id: closedIntentId, entityId: closedId, indexId: EU_INDEX_ID },
      ].map(({ id, entityId, indexId }) => ({
        id,
        family: "legislation" as const,
        generation: PROJECTED_GENERATION,
        entityId,
        epoch: 1n,
        fingerprint: APPLIED_FINGERPRINT,
        indexId,
        status: "applied" as const,
        appendStartedAt: new Date(),
        appendCommittedAt: new Date(),
        expectedDocumentCount: 1,
        appliedAt: new Date(),
      })),
    );

    await db.insert(corpusIndexProjectionStates).values([
      {
        family: "legislation",
        generation: PROJECTED_GENERATION,
        entityId: projectedId,
        desiredAction: "upsert",
        desiredEpoch: 1n,
        desiredFingerprint: APPLIED_FINGERPRINT,
        desiredIndexId: PROJECTED_INDEX_ID,
        appliedAction: "upsert",
        appliedEpoch: 1n,
        appliedRevision: projectedIntentId,
        appliedFingerprint: APPLIED_FINGERPRINT,
        appliedIndexId: PROJECTED_INDEX_ID,
        appliedAt: new Date(),
      },
      {
        family: "legislation",
        generation: PROJECTED_GENERATION,
        entityId: secondProjectedId,
        desiredAction: "upsert",
        desiredEpoch: 1n,
        desiredFingerprint: APPLIED_FINGERPRINT,
        desiredIndexId: PROJECTED_INDEX_ID,
        appliedAction: "upsert",
        appliedEpoch: 1n,
        appliedRevision: secondProjectedIntentId,
        appliedFingerprint: APPLIED_FINGERPRINT,
        appliedIndexId: PROJECTED_INDEX_ID,
        appliedAt: new Date(),
      },
      // The applied revision is behind a queued content change: the copy the
      // engine holds answers until the newer one is applied.
      {
        family: "legislation",
        generation: PROJECTED_GENERATION,
        entityId: queuedId,
        desiredAction: "upsert",
        desiredEpoch: 2n,
        desiredFingerprint: DESIRED_FINGERPRINT,
        desiredIndexId: PROJECTED_INDEX_ID,
        appliedAction: "upsert",
        appliedEpoch: 1n,
        appliedRevision: queuedIntentId,
        appliedFingerprint: APPLIED_FINGERPRINT,
        appliedIndexId: PROJECTED_INDEX_ID,
        appliedAt: new Date(),
      },
      {
        family: "legislation",
        generation: PROJECTED_GENERATION,
        entityId: endedId,
        desiredAction: "upsert",
        desiredEpoch: 1n,
        desiredFingerprint: APPLIED_FINGERPRINT,
        desiredIndexId: PROJECTED_INDEX_ID,
        appliedAction: "upsert",
        appliedEpoch: 1n,
        appliedRevision: endedIntentId,
        appliedFingerprint: APPLIED_FINGERPRINT,
        appliedIndexId: PROJECTED_INDEX_ID,
        appliedAt: dbClock.fromNow(0),
      },
      {
        family: "legislation",
        generation: PROJECTED_GENERATION,
        entityId: openedId,
        desiredAction: "upsert",
        desiredEpoch: 1n,
        desiredFingerprint: APPLIED_FINGERPRINT,
        desiredIndexId: PROJECTED_INDEX_ID,
        desiredAt: dbClock.fromNow(-UNAPPLIED_FOR_SECONDS * 1000),
      },
      // Its erasure is wanted; the engine still holds the copy.
      {
        family: "legislation",
        generation: PROJECTED_GENERATION,
        entityId: erasingId,
        desiredAction: "erase",
        desiredEpoch: 2n,
        appliedAction: "upsert",
        appliedEpoch: 1n,
        appliedRevision: erasingIntentId,
        appliedFingerprint: APPLIED_FINGERPRINT,
        appliedIndexId: PROJECTED_INDEX_ID,
        appliedAt: dbClock.fromNow(0),
      },
      // Converged, but on the index of a jurisdiction the document no longer
      // carries: the copy that would answer sits in another index entirely.
      {
        family: "legislation",
        generation: PROJECTED_GENERATION,
        entityId: movedId,
        desiredAction: "upsert",
        desiredEpoch: 1n,
        desiredFingerprint: APPLIED_FINGERPRINT,
        desiredIndexId: OTHER_INDEX_ID,
        appliedAction: "upsert",
        appliedEpoch: 1n,
        appliedRevision: movedIntentId,
        appliedFingerprint: APPLIED_FINGERPRINT,
        appliedIndexId: OTHER_INDEX_ID,
        appliedAt: new Date(),
      },
      {
        family: "legislation",
        generation: PROJECTED_GENERATION,
        entityId: closedId,
        desiredAction: "upsert",
        desiredEpoch: 1n,
        desiredFingerprint: APPLIED_FINGERPRINT,
        desiredIndexId: EU_INDEX_ID,
        appliedAction: "upsert",
        appliedEpoch: 1n,
        appliedRevision: closedIntentId,
        appliedFingerprint: APPLIED_FINGERPRINT,
        appliedIndexId: EU_INDEX_ID,
        appliedAt: dbClock.fromNow(0),
      },
      // Converged on an upsert in the routed index, exactly as the first
      // document is: the erase its withdrawal calls for has not been asked
      // of the index yet, so the engine still holds and returns it.
      {
        family: "legislation",
        generation: PROJECTED_GENERATION,
        entityId: withdrawnId,
        desiredAction: "upsert",
        desiredEpoch: 1n,
        desiredFingerprint: APPLIED_FINGERPRINT,
        desiredIndexId: PROJECTED_INDEX_ID,
        appliedAction: "upsert",
        appliedEpoch: 1n,
        appliedRevision: withdrawnIntentId,
        appliedFingerprint: APPLIED_FINGERPRINT,
        appliedIndexId: PROJECTED_INDEX_ID,
        appliedAt: new Date(),
      },
    ]);
  },
  { timeout: DB_TEST_TIMEOUT_MS },
);

afterAll(async () => {
  await client.close();
});

test("a generation admits exactly what its projection state holds", async () => {
  const result = await rehydrateLegislationCandidates({
    body: { query: "smlouva" },
    candidates: candidatesOf(projectedId, queuedId, movedId, unheldId),
    generation: PROJECTED_GENERATION,
    legislationDb,
  });

  // The first document's applied copy is in the index this generation routes
  // its jurisdiction to, and so is the second's, whose replacement is queued.
  // The third is converged on another jurisdiction's index, and the fourth
  // has no state row in this generation at all.
  expect(new Set(result.ranked.map((hit) => hit.id))).toEqual(
    new Set([projectedId, queuedId]),
  );
  expect([...result.context.byId.keys()]).toEqual([projectedId, queuedId]);
});

test("a new version not applied yet hides its Work only from searches for its own dates, for as long as the oldest unapplied state", async () => {
  // The engine holds the version that ended, not the one that replaced it.
  const search = async (body: Pick<SearchLegislationBody, "asOf" | "status">) =>
    (
      await rehydrateLegislationCandidates({
        body: { query: "smlouva", ...body },
        candidates: candidatesOf(endedId, openedId),
        generation: PROJECTED_GENERATION,
        legislationDb,
      })
    ).ranked.map((hit) => hit.id);

  expect(await search({})).toEqual([openedId]);
  expect(await search({ asOf: "2021-06-01" })).toEqual([endedId]);
  expect(await search({ status: "current" })).toEqual([]);
  expect(await search({ asOf: "2022-06-01" })).toEqual([]);

  const { rows } = await drizzle({ client }).execute<{ age: number }>(
    caseLawFreshnessPendingStatesQuery({
      family: "legislation",
      generation: PROJECTED_GENERATION,
    }),
  );
  expect(rows.at(0)?.age).toBeGreaterThanOrEqual(UNAPPLIED_FOR_SECONDS);
});

test("a version whose erasure is queued answers nothing", async () => {
  const result = await rehydrateLegislationCandidates({
    body: { query: "smlouva" },
    candidates: candidatesOf(erasingId, projectedId),
    generation: PROJECTED_GENERATION,
    legislationDb,
  });

  expect(result.ranked.map((hit) => hit.id)).toEqual([projectedId]);
});

test("the request filters still bind on the projection state", async () => {
  const result = await rehydrateLegislationCandidates({
    body: { jurisdiction: "SVK", query: "smlouva" },
    candidates: candidatesOf(projectedId),
    generation: PROJECTED_GENERATION,
    legislationDb,
  });

  expect(result.ranked).toEqual([]);
});

test("a withdrawn version is dropped while its erase is still pending", async () => {
  // The first document holds the same converged state in the same index, so
  // the projection state alone would admit both: only the withdrawal differs.
  const result = await rehydrateLegislationCandidates({
    body: { query: "smlouva" },
    candidates: candidatesOf(withdrawnId, projectedId),
    generation: PROJECTED_GENERATION,
    legislationDb,
  });

  expect(result.ranked.map((hit) => hit.id)).toEqual([projectedId]);
  expect([...result.context.byId.keys()]).toEqual([projectedId]);
});

test("an act of a country that is not open is dropped, whatever the index still returns", async () => {
  const candidatesWhile = async (capability: PublicCountryCapability) =>
    await withEuLegislation(capability, async () => {
      const { ranked } = await rehydrateLegislationCandidates({
        body: { query: "smlouva" },
        candidates: candidatesOf(closedId, projectedId),
        generation: PROJECTED_GENERATION,
        legislationDb,
      });
      return ranked.map((hit) => hit.id).toSorted();
    });

  expect(await candidatesWhile("admitted")).toEqual(
    [closedId, projectedId].toSorted(),
  );
  expect(await candidatesWhile("pending_public")).toEqual([projectedId]);
});

test("rehydration accounts for exclusions and absent canonical rows in one read", async () => {
  const hitDispositions = createCorpusHitDispositionCounter();
  const missingId = createSafeId<"legislationDocument">();
  const result = await rehydrateLegislationCandidates({
    body: { query: "smlouva" },
    legislationDb,
    hitDispositions,
    generation: PROJECTED_GENERATION,
    candidates: candidatesOf(
      projectedId,
      queuedId,
      movedId,
      unheldId,
      withdrawnId,
      missingId,
    ),
  });
  expect(new Set(result.ranked.map((hit) => hit.id))).toEqual(
    new Set([projectedId, queuedId]),
  );
  expect([...result.context.byId.keys()]).toEqual([projectedId, queuedId]);
  expect(hitDispositions.snapshot()).toEqual({
    malformed: 0,
    excluded: 3,
    drift: 1,
  });
  expect(reads).toBe(1);
});

test("the legislation read separates eligible content from id-only dispositions", async () => {
  const missingId = createSafeId<"legislationDocument">();
  await legislationDb(async (tx) => {
    const options = {
      body: { query: "smlouva" },
      generation: PROJECTED_GENERATION,
      ids: [projectedId, withdrawnId, movedId, missingId],
    };
    const read = await readLegislationCandidateRows(tx, options);
    expect(read.rows.map((row) => row.id)).toEqual([projectedId]);
    expect(read.dispositions).toEqual(
      expect.arrayContaining([
        { id: withdrawnId, type: "excluded" },
        { id: movedId, type: "excluded" },
        { id: missingId, type: "drift" },
      ]),
    );
    expect(read.dispositions).toHaveLength(3);
    expect(JSON.stringify(read)).not.toContain("Withdrawn act");
    const records = await legislationCandidateRowsStatement(tx, {
      ...options,
      ids: [withdrawnId, movedId],
    });
    expect(records).toHaveLength(2);
    expect(records).toEqual(
      expect.arrayContaining([
        { id: withdrawnId, row: null },
        { id: movedId, row: null },
      ]),
    );
    await tx.execute(sql`SET LOCAL enable_seqscan = off`);
    const statement = legislationCandidateRowsStatement(tx, options);
    const plan = JSON.stringify(
      await tx.execute(sql`EXPLAIN (COSTS OFF) ${statement.getSQL()}`),
    );
    expect(plan).toMatch(
      /Index(?: Only)? Scan using legislation_documents_pkey|Bitmap Index Scan on legislation_documents_pkey/u,
    );
  });
});

/** How often the executed plan read `table`, summed over its scans. */
const readsOf = (node: unknown, table: string): number => {
  if (Array.isArray(node)) {
    return node.reduce<number>((sum, child) => sum + readsOf(child, table), 0);
  }
  if (!isRecord(node)) {
    return 0;
  }
  const loops = node["Actual Loops"];
  return (
    (node["Relation Name"] === table && typeof loops === "number" ? loops : 0) +
    readsOf(node["Plan"], table) +
    readsOf(node["Plans"], table)
  );
};

test("a candidate with another stored version reads no passage count", async () => {
  const passageCountReads = async (id: SafeId<"legislationDocument">) =>
    await legislationDb(async (tx) => {
      const statement = legislationCandidateRowsStatement(tx, {
        body: { query: "smlouva" },
        generation: PROJECTED_GENERATION,
        ids: [id],
      });
      const [explained] = executedRows(
        await tx.execute(
          sql`EXPLAIN (ANALYZE, FORMAT JSON, TIMING OFF) ${statement.getSQL()}`,
        ),
      );
      const [record] = await statement;
      return {
        canRecur: record?.row?.canRecur,
        reads: readsOf(
          isRecord(explained) ? explained["QUERY PLAN"] : undefined,
          getTableName(corpusIndexProjectionIntents),
        ),
      };
    });

  expect(await passageCountReads(endedId)).toEqual({
    canRecur: true,
    reads: 0,
  });
  // The only stored version: its passage count decides.
  expect((await passageCountReads(projectedId)).reads).toBeGreaterThan(0);
});

test("legislation scan counts retained omissions once as eligible candidates grow", async () => {
  const hitDispositions = createCorpusHitDispositionCounter();
  const missingId = createSafeId<"legislationDocument">();
  const restoreFetch = installCorpusDispositionScan([
    { id: withdrawnId, revision: withdrawnIntentId },
    { id: missingId, revision: createSafeId<"corpusIndexProjectionIntent">() },
    { id: projectedId, revision: projectedIntentId },
    { id: secondProjectedId, revision: secondProjectedIntentId },
  ]);
  const candidateCounts: number[] = [];
  const eligibleCounts: number[] = [];
  try {
    const page = await readCorpusIndexSearchPage({
      scanTransport: NATIVE_SCAN_TRANSPORT,
      observer: "unobserved",
      cluster: "q09",
      indexId: PROJECTED_INDEX_ID,
      query: "text:fixture",
      limit: 40,
      order: RELEVANCE_ORDER,
      parsedCursor: null,
      hitDispositions,
      rankingMode: "off",
      snippetFields: ["text"],
      projectionRevisionField: "projection_revision",
      hitSplitFields: null,
      extractId: (hit) =>
        typeof hit["document_id"] === "string" ? hit["document_id"] : null,
      extractSnippet: () => null,
      unseenScoreUpperBound: () => 0,
      rankCandidates: async (candidates, { selectAppliedCandidates }) => {
        candidateCounts.push(candidates.length);
        const result = await rehydrateLegislationCandidates({
          body: { query: "smlouva" },
          generation: PROJECTED_GENERATION,
          legislationDb,
          hitDispositions,
          candidates,
          namedWorks: [],
          selectAppliedCandidates,
        });
        eligibleCounts.push(result.ranked.length);
        return result;
      },
    });
    expect(page.scan.rounds).toBe(3);
    expect(candidateCounts).toEqual([2, 3, 4]);
    expect(eligibleCounts).toEqual([0, 1, 2]);
    expect(hitDispositions.snapshot()).toEqual({
      malformed: 0,
      excluded: 1,
      drift: 1,
    });
    expect(reads).toBe(3);
  } finally {
    restoreFetch();
  }
});

test.each(["off", "bm25-ratio"] as const)(
  "applied revision alone supplies query matches and candidate scores in %s scans",
  async (rankingMode) => {
    const oldRevision = createSafeId<"corpusIndexProjectionIntent">();
    const oldText = "obsolete common common common common";
    const currentText = "current common";
    expect(oldRevision).not.toBe(projectedIntentId);
    expect(oldText).not.toBe(currentText);
    expect(currentText).not.toContain("obsolete");
    const restoreFetch = installCorpusRevisionScan([
      { id: projectedId, revision: oldRevision, text: oldText },
      { id: projectedId, revision: projectedIntentId, text: currentText },
      {
        id: secondProjectedId,
        revision: secondProjectedIntentId,
        text: "common common",
      },
    ]);
    try {
      const search = async (query: string) =>
        await readCorpusIndexSearchPage({
          observer: "unobserved",
          cluster: "q09",
          indexId: PROJECTED_INDEX_ID,
          query: `text:${query}`,
          limit: 40,
          order: RELEVANCE_ORDER,
          parsedCursor: null,
          rankingMode,
          scanTransport:
            rankingMode === "bm25-ratio"
              ? { type: "scored" }
              : { type: "native" },
          snippetFields: ["text"],
          projectionRevisionField: "projection_revision",
          hitSplitFields: null,
          extractId: (hit) =>
            typeof hit["document_id"] === "string" ? hit["document_id"] : null,
          extractSnippet: () => null,
          unseenScoreUpperBound: () => 0,
          rankCandidates: async (candidates, scope) =>
            await rehydrateLegislationCandidates({
              body: { query },
              legislationDb,
              generation: PROJECTED_GENERATION,
              candidates,
              ranking: "lexical",
              namedWorks: [],
              selectAppliedCandidates: scope.selectAppliedCandidates,
            }),
        });
      const obsolete = await search("obsolete");
      expect(obsolete.scan.passagesScanned).toBe(1);
      expect(reads).toBe(1);
      expect(obsolete.pageRanked).toEqual([]);
      const common = await search("common");
      expect(common.scan.passagesScanned).toBe(3);
      expect(reads).toBe(2);
      expect(common.pageRanked.map(({ id }) => id)).toEqual([
        secondProjectedId,
        projectedId,
      ]);
      const applied = common.pageRanked.find(({ id }) => id === projectedId);
      expect(applied?.lexicalScore).toBeCloseTo(
        rankingMode === "off"
          ? corpusIndexLexicalScore(2)
          : (1 / 4) ** CORPUS_BM25_RATIO_POWER,
        10,
      );
      expect(common.passageCountById.get(projectedId)).toBe(1);
      expect(common.passageClauseById.get(projectedId)).toContain("passage-1");
    } finally {
      restoreFetch();
    }
  },
);
