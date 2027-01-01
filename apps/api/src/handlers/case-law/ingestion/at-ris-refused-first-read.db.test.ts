import { panic, Result } from "better-result";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  test,
} from "bun:test";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";
import type { IngestionResult } from "@stll/case-law-ingestion-core/ingestion-types";

import { authRelationsPart } from "@/api/db/auth-schema";
import type { ScopedDb } from "@/api/db/safe-db";
import {
  caseLawDecisions,
  caseLawSearchDocuments,
  caseLawSources,
  corpusIndexGenerations,
  corpusIndexProjectionStates,
  relations,
} from "@/api/db/schema";
import { processDecision } from "@/api/handlers/case-law/ingestion/pipeline/decision";
import { caseLawCorpusDependencies } from "@/api/handlers/case-law/ingestion/pipeline/dependencies";
import { PROCESS_DECISION_STATUS } from "@/api/handlers/case-law/ingestion/pipeline/outcomes";
import { createSafeId } from "@/api/lib/branded-types";
import type {
  CaseLawPublicReadDb,
  CaseLawPublicReadTransaction,
} from "@/api/lib/case-law-public-read-db";
import {
  readPendingTextCountsBySource,
  withRedistributableSubject,
} from "@/api/lib/case-law/public-subject";
import type { GateSurface } from "@/api/lib/case-law/public-subject";
import type { CorpusStorageMode } from "@/api/lib/corpus-storage-mode";
import { indexDecision } from "@/api/lib/legal-search/case-law-search-index";
import {
  CORPUS_INDEX_MANIFESTS,
  corpusIndexManifestDigest,
} from "@/api/lib/legal-search/corpus-index-manifest";
import { readStoredRawFromS3 } from "@/api/lib/legal-search/stored-raw";
import { atRisFixture } from "@/api/tests/helpers/case-law-enrolled-fixtures";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import type { FakeS3 } from "@/api/tests/helpers/fake-s3";
import { transactionScopedDb } from "@/api/tests/helpers/test-transaction";
import {
  createTestPglite,
  withPublicLawReaderRole,
} from "@/api/tests/pglite-test-db";

/**
 * A RIS decision whose document is refused the first time it is seen has no
 * earlier text to keep. It is stored without one: the row says why, the
 * publisher's document is kept, and no reader or search is given the decision
 * as if it were complete. A readable decision beside it takes the same path,
 * so each absence below is one the path would otherwise have filled.
 */

const ADAPTER = ADAPTER_KEYS.AT_COURTS;
const OBSERVED = new Date("2026-02-01T00:00:00Z");

/** Serves Austria's pages, so a page is refused for its text, not its country. */
const AUSTRIAN_PAGES = {
  surface: "pages",
  surfaceCountries: { identity: ["AUT"], pages: ["AUT"], search: ["AUT"] },
} as const satisfies GateSurface;

let client: Awaited<ReturnType<typeof createTestPglite>>;
const connect = (pglite: Awaited<ReturnType<typeof createTestPglite>>) =>
  drizzle({
    client: pglite,
    relations: { ...relations, ...authRelationsPart },
  });
let db: ReturnType<typeof connect>;
let fake: FakeS3;

const scopedDb: ScopedDb = async (callback) =>
  await transactionScopedDb(db)(callback);

const readAsPublic = async <T>(
  read: (tx: CaseLawPublicReadTransaction) => Promise<T>,
) =>
  await withPublicLawReaderRole(db, async (roleTx) => {
    // SAFETY: the role transaction supplies the select surface the reads use.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test handle stands in for a transaction
    const tx = roleTx as unknown as CaseLawPublicReadTransaction;
    return await read(tx);
  });
// SAFETY: brand-only wrapper around the read-role transaction helper.
// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the branded handle carries no behaviour
const publicDb = readAsPublic as unknown as CaseLawPublicReadDb;

beforeAll(async () => {
  client = await createTestPglite();
  db = connect(client);
  await db.insert(corpusIndexGenerations).values({
    family: "case_law",
    generation: "case_law_v5",
    cluster: "q09",
    manifestDigest: corpusIndexManifestDigest(
      CORPUS_INDEX_MANIFESTS.case_law_v5,
    ),
    status: "building",
  });
});

afterAll(async () => {
  await client.close();
});

beforeEach(() => {
  fake = startFakeS3();
});

afterEach(() => {
  fake.stop();
});

/** The modes that give a stored text an index copy, kept in the row or not. */
const MODES = [
  "dual-write",
  "canonical",
] as const satisfies CorpusStorageMode[];

/** Store `input` as the first observation of its source and read it back. */
const storeFirstRead = async (
  input: IngestionResult,
  mode: CorpusStorageMode,
) => {
  const sourceId = createSafeId<"caseLawSource">();
  await db.insert(caseLawSources).values({
    id: sourceId,
    adapterKey: `at-ris-first-read-${sourceId}`,
    name: "RIS first read fixture",
  });
  const outcome = await processDecision({
    input,
    sourceId,
    scopedDb,
    observedAt: OBSERVED,
    observationOrder: 1n,
    corpus: { ...caseLawCorpusDependencies(), mode },
  });
  expect(outcome.unwrap().status).toBe(PROCESS_DECISION_STATUS.COMPLETE);
  const rows = await db
    .select()
    .from(caseLawDecisions)
    .where(eq(caseLawDecisions.sourceId, sourceId));
  expect(rows).toHaveLength(1);
  const row = rows.at(0) ?? panic("Expected the decision to be stored");

  const indexed = await indexDecision(row.id, scopedDb, {
    provider: "pg-fts",
    resolveConfig: async () =>
      await Promise.resolve({ regconfig: "german", useUnaccent: false }),
  });
  expect(Result.isOk(indexed)).toBe(true);
  return {
    row,
    searchDocuments: await db
      .select({ text: caseLawSearchDocuments.searchableText })
      .from(caseLawSearchDocuments)
      .where(eq(caseLawSearchDocuments.decisionId, row.id)),
    wantedIndexCopies: (
      await db
        .select({ fingerprint: corpusIndexProjectionStates.desiredFingerprint })
        .from(corpusIndexProjectionStates)
        .where(eq(corpusIndexProjectionStates.entityId, row.id))
    ).filter(({ fingerprint }) => fingerprint !== null),
    publicPage: await withRedistributableSubject(
      publicDb,
      AUSTRIAN_PAGES,
      { kind: "id", id: row.id },
      async ({ id }) => await Promise.resolve(id),
    ),
    pendingTexts: await readAsPublic(
      async (tx) => await readPendingTextCountsBySource(tx, [sourceId]),
    ),
  };
};

test.each(MODES)(
  "a decision refused at its first read is stored without a text and published nowhere (%s)",
  async (mode) => {
    const refused = await atRisFixture(ADAPTER, "with-text").buildDecision();
    // Checked before the write, which stores an empty text as none: a refusal
    // states no text at all, never an empty one.
    expect(refused.isListingOnly).toBe(true);
    expect(refused.fulltext).toBeUndefined();
    const sourceRaw = refused.sourceRaw ?? panic("Expected the original");
    expect(sourceRaw).toContain("<abstand>Zusatz</abstand>");

    const stored = await storeFirstRead(refused, mode);

    expect(stored.row.fulltext).toBeNull();
    expect(stored.row.contentHash).toBeNull();
    expect(stored.row.textS3Key).toBeNull();
    expect(stored.row.metadata).toMatchObject({
      detailStatus: "text-fidelity-mismatch",
    });

    const original = await readStoredRawFromS3(
      stored.row.sourceRawS3Key ?? panic("Expected the original to be kept"),
    );
    expect(new TextDecoder().decode(original.unwrap() ?? undefined)).toBe(
      sourceRaw,
    );

    // Its own page is not found, and its source counts it as a missing text.
    expect(stored.publicPage).toBeNull();
    expect(stored.pendingTexts).toEqual([
      { sourceId: stored.row.sourceId, pendingTextCount: 1 },
    ]);

    expect(stored.searchDocuments).toEqual([]);
    expect(stored.wantedIndexCopies).toEqual([]);
  },
);

test.each(MODES)(
  "a decision read whole at its first read is published and searchable (%s)",
  async (mode) => {
    const read = await atRisFixture(ADAPTER).buildDecision();
    const text = read.fulltext ?? panic("Expected the decision's text");

    const stored = await storeFirstRead(read, mode);

    expect(stored.row.fulltext).toBe(mode === "canonical" ? null : text);
    expect(stored.row.contentHash).not.toBeNull();
    expect(stored.row.textS3Key).not.toBeNull();
    expect(stored.row.metadata).not.toHaveProperty("detailStatus");
    expect(stored.publicPage).toBe(stored.row.id);
    expect(stored.pendingTexts).toEqual([
      { sourceId: stored.row.sourceId, pendingTextCount: 0 },
    ]);
    expect(stored.searchDocuments).toHaveLength(1);
    expect(stored.wantedIndexCopies).toHaveLength(1);
  },
);
