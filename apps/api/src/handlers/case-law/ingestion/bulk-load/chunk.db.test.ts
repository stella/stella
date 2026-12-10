import { Result } from "better-result";
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { eq, inArray, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import { compareCodeUnit } from "@stll/collation";
import { rejectionOf } from "@stll/property-testing/rejection";

import { authRelationsPart } from "@/api/db/auth-schema";
import type { ScopedDb } from "@/api/db/safe-db-types";
import {
  CASE_LAW_CORPUS_UPLOAD_INTENT_STATUS,
  caseLawBulkLoadExceptions,
  caseLawBulkLoadShards,
  caseLawCorpusUploadIntents,
  caseLawDecisionIdentifiers,
  caseLawDecisions,
  caseLawDecisionSourceIdentities,
  caseLawSources,
  relations,
} from "@/api/db/schema";
import { courtListenerImport } from "@/api/handlers/case-law/ingestion/adapters/courtlistener/import";
import {
  decodeBulkChunk,
  loadBulkChunk,
  prepareBulkChunk,
  type PreparedBulkChunk,
} from "@/api/handlers/case-law/ingestion/bulk-load/chunk";
import {
  type BulkLoadShardKey,
  openBulkLoadShardTx,
} from "@/api/handlers/case-law/ingestion/bulk-load/ledger";
import {
  type AdmittedBulkShard,
  type LoadedBulkShard,
  readAdmittedBulkShard,
  readBulkLoadPart,
} from "@/api/handlers/case-law/ingestion/bulk-load/part";
import {
  planRecordedClusters,
  TEST_EXTRACT,
  TEST_OUTPUT_PREFIX,
  TEST_PART,
  writeTestPart,
} from "@/api/handlers/case-law/ingestion/bulk-load/test-transform-output";
import type { BulkDecisionRecord } from "@/api/handlers/case-law/ingestion/bulk-transform/contract";
import { toSafeId } from "@/api/lib/branded-types";
import { CorpusPackError } from "@/api/lib/legal-search/corpus-pack";
import type { putCorpusPacks } from "@/api/lib/legal-search/corpus-pack-writer";
import { transactionScopedDb } from "@/api/tests/helpers/test-transaction";
import { createTestPglite } from "@/api/tests/pglite-test-db";

/**
 * What a chunk must prove: it refuses while its raw envelopes have no pack
 * to ride in; it writes its decisions settled with what the online insert
 * writes beside a new row, and moves the ledger, in one transaction; and
 * whatever refuses it (a replay, an identity an online write took after the
 * pre-check, a payload that did not land) commits nothing of it, so the
 * next attempt resumes from where the ledger stands.
 */

const SOURCE_ID = toSafeId<"caseLawSource">(
  "0198e331-e578-7000-8000-000000000c01",
);
const ONLINE_DECISION_ID = toSafeId<"caseLawDecision">(
  "0198e331-e578-7000-8000-000000000c99",
);
const JURISDICTION = courtListenerImport.country;
const ADAPTER = courtListenerImport.key;

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof drizzle>;
let scopedDb: ScopedDb;
let shard: AdmittedBulkShard;
let loaded: LoadedBulkShard;
let key: BulkLoadShardKey;

beforeAll(async () => {
  client = await createTestPglite();
  db = drizzle({ client, relations: { ...relations, ...authRelationsPart } });
  scopedDb = transactionScopedDb(db);
  const { store, readExtractManifest } = await writeTestPart({
    shards: [await planRecordedClusters(SOURCE_ID)],
  });
  const part = (
    await readBulkLoadPart({
      objects: store,
      outputPrefix: TEST_OUTPUT_PREFIX,
      extract: TEST_EXTRACT,
      part: TEST_PART,
      readExtractManifest,
    })
  ).unwrap("the recorded part is loadable");
  shard = part.shards.at(0) ?? expect.unreachable();
  loaded = (
    await readAdmittedBulkShard({
      objects: store,
      outputPrefix: TEST_OUTPUT_PREFIX,
      runId: part.claim.runId,
      shard,
    })
  ).unwrap("the recorded shard reads");
  key = {
    sourceId: SOURCE_ID,
    runId: part.claim.runId,
    shardId: shard.shardId,
  };
});

afterAll(async () => {
  await client.close();
});

beforeEach(async () => {
  await db.execute(
    sql`DROP TRIGGER IF EXISTS online_reservation ON case_law_decisions`,
  );
  await db.delete(caseLawBulkLoadExceptions).where(sql`true`);
  await db.delete(caseLawBulkLoadShards).where(sql`true`);
  await db.delete(caseLawCorpusUploadIntents).where(sql`true`);
  await db.delete(caseLawDecisionIdentifiers).where(sql`true`);
  await db.delete(caseLawDecisionSourceIdentities).where(sql`true`);
  await db.delete(caseLawDecisions).where(sql`true`);
  await db.delete(caseLawSources).where(sql`true`);
  await db.insert(caseLawSources).values({
    id: SOURCE_ID,
    adapterKey: ADAPTER,
    name: "CourtListener",
  });
  (
    await scopedDb(
      async (tx) =>
        await openBulkLoadShardTx(tx, {
          key,
          extract: TEST_EXTRACT,
          part: TEST_PART,
          shard,
          quarantined: loaded.quarantined,
        }),
    )
  ).unwrap("the shard opens");
});

const recordsOf = (fromRecord: number, toRecord: number) =>
  loaded.decisions
    .slice(fromRecord, toRecord)
    .map((record, index) => ({ line: fromRecord + index, record }));

/** Lines of the shard decoded for loading; packs take no raw member yet. */
const decoded = async (
  fromRecord: number,
  toRecord: number,
): Promise<PreparedBulkChunk> =>
  (
    await decodeBulkChunk({
      members: loaded.members,
      records: recordsOf(fromRecord, toRecord),
      fromRecord,
      toRecord,
      jurisdiction: JURISDICTION,
    })
  ).unwrap("the recorded lines decode");

const landing: typeof putCorpusPacks = async () =>
  await Promise.resolve(Result.ok(undefined));

const load = async (
  chunk: PreparedBulkChunk,
  putPacks: typeof putCorpusPacks = landing,
) =>
  await loadBulkChunk({
    scopedDb,
    putPacks,
    key,
    adapterKey: ADAPTER,
    jurisdiction: JURISDICTION,
    chunk,
    mode: "canonical",
  });

const refusalOf = (outcome: Awaited<ReturnType<typeof load>>): string =>
  outcome.isErr() ? outcome.error.refusal.type : "loaded";

const ledger = async () =>
  (
    await db
      .select({
        nextRecord: caseLawBulkLoadShards.nextRecord,
        inserted: caseLawBulkLoadShards.inserted,
        excepted: caseLawBulkLoadShards.excepted,
      })
      .from(caseLawBulkLoadShards)
  ).at(0);

const storedDocuments = async () =>
  (
    await db
      .select({ sourceDocumentId: caseLawDecisions.sourceDocumentId })
      .from(caseLawDecisions)
  )
    .map(({ sourceDocumentId }) => sourceDocumentId)
    .toSorted((left, right) => compareCodeUnit(left ?? "", right ?? ""));

test("a chunk is refused whole while packs take no raw member, before any write", async () => {
  const prepared = await prepareBulkChunk({
    members: loaded.members,
    records: recordsOf(0, 3),
    fromRecord: 0,
    toRecord: 3,
    jurisdiction: JURISDICTION,
  });
  expect(prepared.isErr() ? prepared.error.refusal : "prepared").toEqual({
    type: "raw-unpackable",
    reason: "kind-undefined",
  });
  expect(await db.select().from(caseLawCorpusUploadIntents)).toHaveLength(0);
});

test("a record whose members hash otherwise than it states, or whose loose fields the online write cannot store, refuses its chunk", async () => {
  const refusalOfRecord = async (
    change: (record: BulkDecisionRecord) => BulkDecisionRecord,
  ) => {
    const [first, ...rest] = recordsOf(0, 2);
    const changed = await decodeBulkChunk({
      members: loaded.members,
      records: [
        {
          line: 0,
          record: change((first ?? expect.unreachable()).record),
        },
        ...rest,
      ],
      fromRecord: 0,
      toRecord: 2,
      jurisdiction: JURISDICTION,
    });
    return changed.isErr() ? changed.error.refusal.type : "decoded";
  };
  expect({
    asIs: await refusalOfRecord((record) => record),
    otherHash: await refusalOfRecord((record) =>
      record.payload.type === "corpus"
        ? {
            ...record,
            payload: { ...record.payload, contentHash: "0".repeat(64) },
          }
        : expect.unreachable(),
    ),
    unknownIdentifier: await refusalOfRecord((record) => ({
      ...record,
      identifierRows: [{ type: "docket", value: "1", normalizedValue: "1" }],
    })),
    unknownJudgeRole: await refusalOfRecord((record) => ({
      ...record,
      judges: [{ role: "clerk", nameAsPrinted: "A. Clerk" }],
    })),
  }).toEqual({
    asIs: "decoded",
    otherHash: "chunk-invalid",
    unknownIdentifier: "chunk-invalid",
    unknownJudgeRole: "chunk-invalid",
  });
});

test("a jurisdiction whose citations the loader would have to write as a graph is never loaded", async () => {
  const chunk = await decoded(0, 1);
  expect(
    String(
      await rejectionOf(
        loadBulkChunk({
          scopedDb,
          putPacks: landing,
          key,
          adapterKey: ADAPTER,
          jurisdiction: "CZE",
          chunk,
          mode: "canonical",
        }),
      ),
    ),
  ).toContain("writes no citation graph rows");
  expect(await db.select().from(caseLawCorpusUploadIntents)).toHaveLength(0);
});

test("a chunk writes its decisions settled, reserves their publisher documents, stores their identifiers and moves the ledger", async () => {
  const size = loaded.decisions.length;
  expect(size).toBeGreaterThan(3);
  const chunk = await decoded(0, size);
  const outcome = (await load(chunk)).unwrap("the chunk loads");

  expect(outcome).toMatchObject({
    inserted: size,
    exceptions: [],
    progress: { nextRecord: size, inserted: size, loaded: true },
  });
  const ids = chunk.decisions.map(({ decisionId }) => decisionId);
  const rows = await db
    .select({
      id: caseLawDecisions.id,
      sourceDocumentId: caseLawDecisions.sourceDocumentId,
      corpusMirrorStatus: caseLawDecisions.corpusMirrorStatus,
      contentHash: caseLawDecisions.contentHash,
      fulltext: caseLawDecisions.fulltext,
      sourceObservationOrder: caseLawDecisions.sourceObservationOrder,
    })
    .from(caseLawDecisions)
    .where(inArray(caseLawDecisions.id, ids));
  expect(rows).toHaveLength(size);
  for (const { record, decisionId } of chunk.decisions) {
    const row =
      rows.find(({ id }) => id === decisionId) ?? expect.unreachable();
    expect(row.sourceDocumentId).toBe(record.sourceDocumentId);
    expect(row.corpusMirrorStatus).toBe("settled");
    expect(row.contentHash).toBe(
      record.payload.type === "corpus" ? record.payload.contentHash : null,
    );
    // Canonical storage keeps the text in the pack only.
    expect(row.fulltext).toBeNull();
  }
  // One observation order for the chunk, taken from the source's counter.
  expect(
    new Set(rows.map(({ sourceObservationOrder }) => sourceObservationOrder))
      .size,
  ).toBe(1);

  const identities = await db
    .select({
      sourceDocumentId: caseLawDecisionSourceIdentities.sourceDocumentId,
      decisionId: caseLawDecisionSourceIdentities.decisionId,
    })
    .from(caseLawDecisionSourceIdentities);
  expect(
    new Map(identities.map((row) => [row.sourceDocumentId, row.decisionId])),
  ).toEqual(
    new Map(
      chunk.decisions.map(({ record, decisionId }) => [
        record.sourceDocumentId,
        decisionId,
      ]),
    ),
  );
  expect(identities).toHaveLength(chunk.decisions.length);
  const identifiers = await db
    .select({ decisionId: caseLawDecisionIdentifiers.decisionId })
    .from(caseLawDecisionIdentifiers);
  expect(identifiers).toHaveLength(
    chunk.decisions.reduce(
      (sum, { writes }) => sum + writes.identifierRows.length,
      0,
    ),
  );
  // Every staged reservation is retired with the rows that claimed it.
  expect(await db.select().from(caseLawCorpusUploadIntents)).toHaveLength(0);
  expect(await ledger()).toEqual({
    nextRecord: size,
    inserted: size,
    excepted: 0,
  });
});

test("a replayed chunk, or one whose payloads did not land, commits nothing, and the load resumes where the ledger stands", async () => {
  const first = await decoded(0, 2);
  expect(refusalOf(await load(first))).toBe("loaded");
  const stored = await storedDocuments();

  // Replayed from the same position: the ledger has moved on.
  expect(refusalOf(await load(await decoded(0, 2)))).toBe("ledger-moved");
  // The next chunk, its pack lost in transfer: nothing of it is written, and
  // it is refused before it spends an observation order or waits on the gate.
  const observationOrder = async () =>
    (
      await db
        .select({ order: caseLawSources.observationOrder })
        .from(caseLawSources)
        .where(eq(caseLawSources.id, SOURCE_ID))
    ).at(0)?.order;
  const orderBefore = await observationOrder();
  const lost: typeof putCorpusPacks = async () =>
    await Promise.resolve(
      Result.err(new CorpusPackError({ message: "connection reset" })),
    );
  expect(refusalOf(await load(await decoded(2, 4), lost))).toBe(
    "payloads-unstaged",
  );
  expect(await observationOrder()).toBe(orderBefore);
  expect(await storedDocuments()).toEqual(stored);
  expect(await ledger()).toEqual({ nextRecord: 2, inserted: 2, excepted: 0 });

  // Its next attempt loads it from there.
  expect(refusalOf(await load(await decoded(2, 4)))).toBe("loaded");
  expect(await storedDocuments()).toHaveLength(4);
  expect(await ledger()).toEqual({ nextRecord: 4, inserted: 4, excepted: 0 });
});

test("a reservation cleanup takes after its pack landed aborts the chunk whole, and the next preparation loads it", async () => {
  const chunk = await decoded(0, 3);
  const taken = chunk.decisions.at(1) ?? expect.unreachable();
  // The pack lands; then cleanup takes one of its reservations before the gate.
  const cleanedUp: typeof putCorpusPacks = async () => {
    await db
      .update(caseLawCorpusUploadIntents)
      .set({
        status: CASE_LAW_CORPUS_UPLOAD_INTENT_STATUS.CLEANUP,
        nextCleanupAt: sql`now()`,
      })
      .where(eq(caseLawCorpusUploadIntents.decisionId, taken.decisionId));
    return Result.ok(undefined);
  };
  const outcome = await load(chunk, cleanedUp);
  expect(outcome.isErr() ? outcome.error.refusal : "loaded").toEqual({
    type: "payloads-unstaged",
    decisions: 1,
  });
  expect(await storedDocuments()).toEqual([]);
  expect(await ledger()).toEqual({ nextRecord: 0, inserted: 0, excepted: 0 });
  expect(await db.select().from(caseLawBulkLoadExceptions)).toHaveLength(0);

  expect(refusalOf(await load(await decoded(0, 3)))).toBe("loaded");
  expect(await ledger()).toEqual({ nextRecord: 3, inserted: 3, excepted: 0 });
});

test("a decision an online write stored while the chunk was staged is an exception, not a failure", async () => {
  const chunk = await decoded(0, 3);
  const taken = chunk.decisions.at(1) ?? expect.unreachable();
  // The online write lands between the pre-check outside the gate and the gate.
  const onlineWrite: typeof putCorpusPacks = async () => {
    await db.insert(caseLawDecisionSourceIdentities).values({
      sourceId: SOURCE_ID,
      sourceDocumentId: taken.record.sourceDocumentId,
      decisionId: ONLINE_DECISION_ID,
    });
    return Result.ok(undefined);
  };
  const outcome = (await load(chunk, onlineWrite)).unwrap("the chunk loads");
  expect(outcome.exceptions).toEqual([
    {
      line: taken.line,
      sourceDocumentId: taken.record.sourceDocumentId,
      kind: "identity-reserved",
    },
  ]);
  expect(outcome.inserted).toBe(2);
  expect(await ledger()).toEqual({ nextRecord: 3, inserted: 2, excepted: 1 });
});

test("an identity an online write reserves after the chunk's own pre-check aborts the chunk whole, and the retry sets it aside", async () => {
  const chunk = await decoded(0, 3);
  const taken = chunk.decisions.at(2) ?? expect.unreachable();
  // The online writer reserves the document once the chunk's rows are in,
  // after the pre-check inside the gate read it free.
  await db.execute(
    sql.raw(`
      CREATE OR REPLACE FUNCTION online_reservation() RETURNS trigger AS $$
      BEGIN
        IF NEW.source_document_id = '${taken.record.sourceDocumentId}' THEN
          INSERT INTO case_law_decision_source_identities (source_id, source_document_id, decision_id)
          VALUES (NEW.source_id, NEW.source_document_id, '${ONLINE_DECISION_ID}')
          ON CONFLICT DO NOTHING;
        END IF;
        RETURN NEW;
      END $$ LANGUAGE plpgsql
    `),
  );
  await db.execute(
    sql.raw(`
      CREATE TRIGGER online_reservation AFTER INSERT ON case_law_decisions
        FOR EACH ROW EXECUTE FUNCTION online_reservation()
    `),
  );
  const raced = await load(chunk);
  expect(raced.isErr() ? raced.error.refusal : "loaded").toEqual({
    type: "identity-raced",
    sourceDocumentIds: [taken.record.sourceDocumentId],
  });
  expect(await storedDocuments()).toEqual([]);
  expect(await db.select().from(caseLawDecisionSourceIdentities)).toEqual([]);
  expect(await ledger()).toEqual({ nextRecord: 0, inserted: 0, excepted: 0 });

  // The online write commits its reservation; the retry finds it held.
  await db.execute(sql`DROP TRIGGER online_reservation ON case_law_decisions`);
  await db.insert(caseLawDecisionSourceIdentities).values({
    sourceId: SOURCE_ID,
    sourceDocumentId: taken.record.sourceDocumentId,
    decisionId: ONLINE_DECISION_ID,
  });
  const retried = (await load(await decoded(0, 3))).unwrap("the retry loads");
  expect(retried.exceptions.map(({ kind }) => kind)).toEqual([
    "identity-reserved",
  ]);
  const [owner] = await db
    .select({ decisionId: caseLawDecisionSourceIdentities.decisionId })
    .from(caseLawDecisionSourceIdentities)
    .where(
      eq(
        caseLawDecisionSourceIdentities.sourceDocumentId,
        taken.record.sourceDocumentId,
      ),
    );
  expect(owner?.decisionId).toBe(ONLINE_DECISION_ID);
});

test("an online write that observes a loaded decision finds its document reserved for it", async () => {
  const chunk = await decoded(0, 2);
  (await load(chunk)).unwrap("the chunk loads");
  const loadedDecision = chunk.decisions.at(0) ?? expect.unreachable();
  // The online identity resolution's own insert: it keeps the loaded owner.
  await db
    .insert(caseLawDecisionSourceIdentities)
    .values({
      sourceId: SOURCE_ID,
      sourceDocumentId: loadedDecision.record.sourceDocumentId,
      decisionId: ONLINE_DECISION_ID,
    })
    .onConflictDoNothing();
  const [owner] = await db
    .select({ decisionId: caseLawDecisionSourceIdentities.decisionId })
    .from(caseLawDecisionSourceIdentities)
    .where(
      eq(
        caseLawDecisionSourceIdentities.sourceDocumentId,
        loadedDecision.record.sourceDocumentId,
      ),
    );
  expect(owner?.decisionId).toBe(loadedDecision.decisionId);
});
