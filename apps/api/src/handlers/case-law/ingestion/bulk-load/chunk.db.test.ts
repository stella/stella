import { Result } from "better-result";
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { eq, inArray, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import { compareCodeUnit } from "@stll/collation";
import { DECISION_IDENTIFIER_TYPES } from "@stll/legal-ast/decision-identifier";
import { rejectionOf } from "@stll/property-testing/rejection";

import { authRelationsPart } from "@/api/db/auth-schema";
import type { ScopedDb } from "@/api/db/safe-db-types";
import {
  CASE_LAW_CORPUS_UPLOAD_INTENT_STATUS,
  caseLawBulkLoadExceptions,
  caseLawBulkLoadShards,
  caseLawCorpusPackRefs,
  caseLawCorpusTombstones,
  caseLawCorpusUploadIntents,
  caseLawDecisionIdentifiers,
  caseLawDecisionRetiredSlugs,
  caseLawDecisions,
  caseLawDecisionSourceIdentities,
  caseLawSources,
  relations,
} from "@/api/db/schema";
import { caseLawDecisionSlugLadder } from "@/api/handlers/case-law/decisions/slug";
import { courtListenerImport } from "@/api/handlers/case-law/ingestion/adapters/courtlistener/import";
import {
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
import { bulkRawMemberBytes } from "@/api/handlers/case-law/ingestion/bulk-transform/shard-reader";
import { decisionDocketColumns } from "@/api/handlers/case-law/ingestion/pipeline/decision-docket-columns";
import { toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  reconcileCaseLawCorpusUploadIntents,
  recordCorpusPackRefsTx,
  settleReservedCaseLawCorpusUpload,
} from "@/api/lib/legal-search/case-law-corpus-upload-intents";
import { parseCorpusLocation } from "@/api/lib/legal-search/corpus-location";
import { CorpusPackError } from "@/api/lib/legal-search/corpus-pack";
import { openCorpusPackBatch } from "@/api/lib/legal-search/corpus-pack-batch";
import type { CorpusPackBatchEntry } from "@/api/lib/legal-search/corpus-pack-batch";
import { putCorpusPacks } from "@/api/lib/legal-search/corpus-pack-writer";
import {
  CORPUS_TOMBSTONE_REASON,
  selectCorpusTombstones,
  writeCaseLawRedactionTombstonesTx,
} from "@/api/lib/legal-search/corpus-tombstones";
import { createStoredRawS3Reader } from "@/api/lib/legal-search/stored-raw";
import { quietChunkGrant } from "@/api/tests/helpers/bulk-chunk-grant";
import { refuseObjectWrites } from "@/api/tests/helpers/corpus-transfer";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import { transactionScopedDb } from "@/api/tests/helpers/test-transaction";
import { createTestPglite } from "@/api/tests/pglite-test-db";

/**
 * What a chunk must prove: its raw envelopes ride in their decisions' packs,
 * and it refuses a decision whose raw envelope has no pack to ride in; it
 * writes its decisions settled with what the online insert writes beside a
 * new row, and moves the ledger, in one transaction; and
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
      leftOutSha256: null,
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
  await db.execute(
    sql`DROP TRIGGER IF EXISTS online_slug_retirement ON case_law_decisions`,
  );
  await db.delete(caseLawBulkLoadExceptions).where(sql`true`);
  await db.delete(caseLawBulkLoadShards).where(sql`true`);
  await db.delete(caseLawCorpusUploadIntents).where(sql`true`);
  await db.delete(caseLawCorpusPackRefs).where(sql`true`);
  await db.delete(caseLawCorpusTombstones).where(sql`true`);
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
          writes: "insert",
          extract: TEST_EXTRACT,
          part: TEST_PART,
          shard,
          location: TEST_OUTPUT_PREFIX,
          versions: loaded.versions,
          quarantined: loaded.quarantined,
        }),
    )
  ).unwrap("the shard opens");
});

const recordsOf = (fromRecord: number, toRecord: number) =>
  loaded.decisions
    .slice(fromRecord, toRecord)
    .map((record, index) => ({ line: fromRecord + index, record }));

/** Lines of the shard prepared for loading, raw envelopes included. */
const prepared = async (
  fromRecord: number,
  toRecord: number,
): Promise<PreparedBulkChunk> =>
  (
    await prepareBulkChunk({
      members: loaded.members,
      records: recordsOf(fromRecord, toRecord),
      fromRecord,
      toRecord,
      jurisdiction: JURISDICTION,
    })
  ).unwrap("the recorded lines prepare");

const landing: typeof putCorpusPacks = async () =>
  await Promise.resolve(Result.ok(undefined));

const load = async (
  chunk: PreparedBulkChunk,
  putPacks: typeof putCorpusPacks = landing,
) =>
  await loadBulkChunk({
    grant: await quietChunkGrant(),
    scopedDb,
    putPacks,
    key,
    adapterKey: ADAPTER,
    jurisdiction: JURISDICTION,
    chunk,
    mode: "canonical",
    log: () => undefined,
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

/** The pack references these decisions hold, ordered by decision and kind. */
const packRefsOf = async (decisionIds: readonly SafeId<"caseLawDecision">[]) =>
  await db
    .select({
      decisionId: caseLawCorpusPackRefs.decisionId,
      kind: caseLawCorpusPackRefs.kind,
      packKey: caseLawCorpusPackRefs.packKey,
      location: caseLawCorpusPackRefs.location,
    })
    .from(caseLawCorpusPackRefs)
    .where(inArray(caseLawCorpusPackRefs.decisionId, [...decisionIds]))
    .orderBy(caseLawCorpusPackRefs.decisionId, caseLawCorpusPackRefs.kind);

/** The raw envelope reader, refusing what the tombstones refuse. */
const storedRawReader = () =>
  createStoredRawS3Reader(
    undefined,
    undefined,
    async (addresses) =>
      await scopedDb(async (tx) => await selectCorpusTombstones(tx, addresses)),
  );

test("a chunk holding a decision with no document is refused whole, since its raw envelope has no pack to ride in", async () => {
  const [first, ...rest] = recordsOf(0, 3);
  const { record } = first ?? expect.unreachable();
  const refusal = await prepareBulkChunk({
    members: loaded.members,
    records: [
      {
        line: 0,
        record: {
          ...record,
          payload: {
            type: "inline",
            text: null,
            sections: null,
            ast: null,
            fulltextBytes: null,
          },
        },
      },
      ...rest,
    ],
    fromRecord: 0,
    toRecord: 3,
    jurisdiction: JURISDICTION,
  });
  expect(refusal.isErr() ? refusal.error.refusal : "prepared").toEqual({
    type: "raw-unpackable",
    reason: "no-document",
  });
});

test("a loaded decision's raw envelope is a member of its pack, read back byte for byte from the address its row stores", async () => {
  const store = startFakeS3();
  try {
    const chunk = await prepared(0, 3);
    (await load(chunk, putCorpusPacks)).unwrap("the chunk loads");
    const rows = await db
      .select({
        id: caseLawDecisions.id,
        sourceRawS3Key: caseLawDecisions.sourceRawS3Key,
        sourceRaw: caseLawDecisions.sourceRaw,
        textS3Key: caseLawDecisions.textS3Key,
        normalizedS3Key: caseLawDecisions.normalizedS3Key,
        astS3Key: caseLawDecisions.astS3Key,
      })
      .from(caseLawDecisions);
    const read = storedRawReader();
    // Every member the row addresses is referenced from the chunk's commit,
    // the raw envelope as well as the payloads.
    expect(
      await packRefsOf(chunk.decisions.map(({ decisionId }) => decisionId)),
    ).toEqual(
      rows
        .toSorted((left, right) => compareCodeUnit(left.id, right.id))
        .flatMap((row) =>
          (
            [
              ["ast", row.astS3Key],
              ["raw", row.sourceRawS3Key],
              ["sections", row.normalizedS3Key],
              ["text", row.textS3Key],
            ] as const
          ).map(([kind, pointer]) => {
            const address = pointer ?? expect.unreachable();
            const location = parseCorpusLocation(address);
            return {
              decisionId: row.id,
              kind,
              packKey:
                location.type === "packed"
                  ? location.packKey
                  : expect.unreachable(),
              location: address,
            };
          }),
        ),
    );
    for (const { decisionId, record } of chunk.decisions) {
      const row =
        rows.find(({ id }) => id === decisionId) ?? expect.unreachable();
      expect(row.sourceRaw).toBeNull();
      const address = row.sourceRawS3Key ?? expect.unreachable();
      const location = parseCorpusLocation(address);
      const text = parseCorpusLocation(row.textS3Key ?? expect.unreachable());
      // The raw envelope rides in the pack that holds the decision's text.
      expect(location).toMatchObject({
        type: "packed",
        sha256: record.raw.member.sha256,
        packKey: text.type === "packed" ? text.packKey : expect.unreachable(),
      });
      expect((await read(address)).unwrap("the raw envelope reads")).toEqual(
        await bulkRawMemberBytes(loaded.members, record.raw.member),
      );
    }
    // Every object the load wrote is a pack: no raw envelope of its own.
    const puts = store.requests.filter(({ method }) => method === "PUT");
    expect(puts.length).toBeGreaterThan(0);
    expect(
      puts
        .map((put) => put.key)
        .filter((objectKey) => !objectKey.startsWith("legal-corpus/packs/")),
    ).toEqual([]);
  } finally {
    store.stop();
  }
});

test("a raw envelope keeps its pack alive after its decision's payloads move to another pack", async () => {
  const store = startFakeS3();
  try {
    const chunk = await prepared(0, 3);
    const taken = chunk.decisions.at(1) ?? expect.unreachable();
    // The pack lands; an online write then stores one of its decisions, so
    // that decision's share of the pack is set aside with its reservation.
    const onlineWrite: typeof putCorpusPacks = async (options) => {
      const landed = await putCorpusPacks(options);
      await db.insert(caseLawDecisionSourceIdentities).values({
        sourceId: SOURCE_ID,
        sourceDocumentId: taken.record.sourceDocumentId,
        decisionId: ONLINE_DECISION_ID,
      });
      return landed;
    };
    expect((await load(chunk, onlineWrite)).unwrap().inserted).toBe(2);
    const loadedDecisions = chunk.decisions.filter(
      ({ decisionId }) => decisionId !== taken.decisionId,
    );
    const pointers = async () =>
      await db
        .select({
          id: caseLawDecisions.id,
          textS3Key: caseLawDecisions.textS3Key,
          sourceRawS3Key: caseLawDecisions.sourceRawS3Key,
        })
        .from(caseLawDecisions)
        .where(
          inArray(
            caseLawDecisions.id,
            loadedDecisions.map(({ decisionId }) => decisionId),
          ),
        )
        .orderBy(caseLawDecisions.id);
    const loadedRows = await pointers();
    const packKeyOf = (address: string | null) => {
      const location = parseCorpusLocation(address ?? expect.unreachable());
      return location.type === "packed"
        ? location.packKey
        : expect.unreachable();
    };
    const packKey = packKeyOf(loadedRows.at(0)?.sourceRawS3Key ?? null);
    expect(
      loadedRows.flatMap(({ textS3Key, sourceRawS3Key }) => [
        packKeyOf(textS3Key),
        packKeyOf(sourceRawS3Key),
      ]),
    ).toEqual(Array.from({ length: 4 }, () => packKey));

    // A later rewrite of their payloads settles them into a pack of their
    // own through the reserved repoint; the raw envelopes stay where they are.
    const repointDb = scopedDb;
    const repoint = (
      decisionId: SafeId<"caseLawDecision">,
    ): CorpusPackBatchEntry => {
      const text = `Rozsudek ${decisionId}, znovu zpracovaný.`;
      return {
        decisionId,
        jurisdiction: JURISDICTION,
        payload: {
          text,
          sections: [{ index: 0, type: "ruling", title: null, text }],
          ast: null,
        },
        stored: null,
        settle: async ({ intentId, written }) => {
          const upload = await settleReservedCaseLawCorpusUpload({
            apply: async ({ tx, written: settled }) => {
              await tx
                .update(caseLawDecisions)
                .set({
                  textS3Key: settled?.textKey ?? null,
                  normalizedS3Key: settled?.sectionsKey ?? null,
                  astS3Key: settled?.astKey ?? null,
                  contentHash: settled?.contentHash ?? null,
                })
                .where(eq(caseLawDecisions.id, decisionId));
              return { type: "applied" };
            },
            decisionId,
            intentId,
            preflight: async () => await Promise.resolve(true),
            scopedDb: repointDb,
            written,
          });
          return upload.type === "applied"
            ? { type: "settled" }
            : { type: "retry" };
        },
      };
    };
    const batch = openCorpusPackBatch({
      scopedDb,
      transfer: {
        layout: "packs",
        putPacks: putCorpusPacks,
        writeObjects: refuseObjectWrites,
      },
    });
    for (const { decisionId } of loadedDecisions) {
      batch.enqueue(repoint(decisionId)).unwrap();
    }
    const repointed = await batch.flush();
    expect(
      repointed.isOk() ? [...repointed.value.values()] : repointed.error,
    ).toEqual([{ type: "settled" }, { type: "settled" }]);
    const movedRows = await pointers();
    expect(movedRows.map(({ sourceRawS3Key }) => sourceRawS3Key)).toEqual(
      loadedRows.map(({ sourceRawS3Key }) => sourceRawS3Key),
    );
    expect(
      movedRows.filter(({ textS3Key }) => packKeyOf(textS3Key) === packKey),
    ).toEqual([]);

    // The set-aside reservation, which names the pack, reaches cleanup once
    // its lease is over. The rows still read their raw envelopes out of that
    // pack, so the pack stays.
    const leaseOver = new Date("2020-01-01T00:00:00.000Z");
    await db
      .update(caseLawCorpusUploadIntents)
      .set({ leaseExpiresAt: leaseOver, nextCleanupAt: leaseOver })
      .where(eq(caseLawCorpusUploadIntents.packKey, packKey));
    const cleanup = await reconcileCaseLawCorpusUploadIntents({
      limit: 10,
      scopedDb,
      signal: new AbortController().signal,
    });
    expect(cleanup.claimed).toBe(1);
    expect(
      store.requests.filter(
        (request) => request.method === "DELETE" && request.key === packKey,
      ),
    ).toEqual([]);
    const read = storedRawReader();
    for (const { decisionId, record } of loadedDecisions) {
      const address =
        loadedRows.find(({ id }) => id === decisionId)?.sourceRawS3Key ??
        expect.unreachable();
      expect((await read(address)).unwrap("the raw envelope reads")).toEqual(
        await bulkRawMemberBytes(loaded.members, record.raw.member),
      );
    }
    expect(
      (
        await packRefsOf(loadedDecisions.map(({ decisionId }) => decisionId))
      ).filter(({ kind }) => kind === "raw"),
    ).toEqual(
      loadedRows.map(({ id, sourceRawS3Key }) => ({
        decisionId: id,
        kind: "raw",
        packKey,
        location: sourceRawS3Key ?? expect.unreachable(),
      })),
    );
  } finally {
    store.stop();
  }
});

test("a denied address gets no pack reference back, while the row's other packed pointers keep theirs", async () => {
  const chunk = await prepared(0, 2);
  (await load(chunk)).unwrap("the chunk loads");
  const [erased, stale] = chunk.decisions.map(({ decisionId }) => decisionId);
  const erasedId = erased ?? expect.unreachable();
  const staleId = stale ?? expect.unreachable();
  const rawOf = async (decisionId: SafeId<"caseLawDecision">) =>
    (
      await db
        .select({ address: caseLawDecisions.sourceRawS3Key })
        .from(caseLawDecisions)
        .where(eq(caseLawDecisions.id, decisionId))
    ).at(0)?.address ?? expect.unreachable();
  const erasedRaw = await rawOf(erasedId);
  const staleRaw = await rawOf(staleId);
  const kindsOf = async (decisionId: SafeId<"caseLawDecision">) =>
    (await packRefsOf([decisionId])).map(({ kind }) => kind);
  expect(await kindsOf(erasedId)).toEqual(["ast", "raw", "sections", "text"]);

  await scopedDb(async (tx) => {
    // Denied through the erasure writer, which drops the reference with it.
    await writeCaseLawRedactionTombstonesTx(tx, {
      decisionId: erasedId,
      addresses: [erasedRaw],
    });
    // Denied with its reference still standing.
    const location = parseCorpusLocation(staleRaw);
    await tx.insert(caseLawCorpusTombstones).values({
      location: staleRaw,
      packKey:
        location.type === "packed" ? location.packKey : expect.unreachable(),
      decisionId: staleId,
      reason: CORPUS_TOMBSTONE_REASON.REDACTION,
    });
  });
  expect(await kindsOf(erasedId)).toEqual(["ast", "sections", "text"]);
  expect(await kindsOf(staleId)).toEqual(["ast", "raw", "sections", "text"]);

  // A later write of either row records its references again.
  await scopedDb(
    async (tx) => await recordCorpusPackRefsTx(tx, [erasedId, staleId]),
  );
  expect(await kindsOf(erasedId)).toEqual(["ast", "sections", "text"]);
  expect(await kindsOf(staleId)).toEqual(["ast", "sections", "text"]);
  expect(
    (await packRefsOf([erasedId, staleId])).filter(({ location }) =>
      [erasedRaw, staleRaw].includes(location),
    ),
  ).toEqual([]);
});

test("a record whose members hash otherwise than it states, or whose loose fields the online write cannot store, refuses its chunk", async () => {
  const refusalOfRecord = async (
    change: (record: BulkDecisionRecord) => BulkDecisionRecord,
  ) => {
    const [first, ...rest] = recordsOf(0, 2);
    const changed = await prepareBulkChunk({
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
    return changed.isErr() ? changed.error.refusal.type : "prepared";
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
    wrongTextBytes: await refusalOfRecord((record) =>
      record.payload.type === "corpus" && record.payload.fulltextBytes !== null
        ? {
            ...record,
            payload: {
              ...record.payload,
              fulltextBytes: record.payload.fulltextBytes + 1,
            },
          }
        : expect.unreachable(),
    ),
    absentTextBytes: await refusalOfRecord((record) =>
      record.payload.type === "corpus"
        ? { ...record, payload: { ...record.payload, fulltextBytes: null } }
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
    asIs: "prepared",
    otherHash: "chunk-invalid",
    wrongTextBytes: "chunk-invalid",
    absentTextBytes: "chunk-invalid",
    unknownIdentifier: "chunk-invalid",
    unknownJudgeRole: "chunk-invalid",
  });
});

test("a jurisdiction whose citations the loader would have to write as a graph is never loaded", async () => {
  const chunk = await prepared(0, 1);
  expect(
    String(
      await rejectionOf(
        loadBulkChunk({
          grant: await quietChunkGrant(),
          scopedDb,
          putPacks: landing,
          key,
          adapterKey: ADAPTER,
          jurisdiction: "CZE",
          chunk,
          mode: "canonical",
          log: () => undefined,
        }),
      ),
    ),
  ).toContain("writes no citation graph rows");
  expect(await db.select().from(caseLawCorpusUploadIntents)).toHaveLength(0);
});

test("an annotation-only chunk with docket keys issues no citation probes or arrival inserts", async () => {
  const records = recordsOf(0, 3).map(({ line, record }) => ({
    line,
    record: {
      ...record,
      row: {
        ...record.row,
        ...decisionDocketColumns({
          caseNumber: `19-${41_000 + line}`,
          caseNumberType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
          country: JURISDICTION,
        }),
      },
    },
  }));
  const chunk = (
    await prepareBulkChunk({
      members: loaded.members,
      records,
      fromRecord: 0,
      toRecord: records.length,
      jurisdiction: JURISDICTION,
    })
  ).unwrap("the docket chunk prepares");
  const citationWork: string[] = [];
  const observed = drizzle({
    client,
    relations: { ...relations, ...authRelationsPart },
    logger: {
      logQuery(query) {
        if (/\bcase_law_cita(?:tions|tion_arrivals)\b/u.test(query)) {
          citationWork.push(query);
        }
      },
    },
  });
  const outcome = (
    await loadBulkChunk({
      grant: await quietChunkGrant(),
      scopedDb: transactionScopedDb(observed),
      putPacks: landing,
      key,
      adapterKey: ADAPTER,
      jurisdiction: JURISDICTION,
      chunk,
      mode: "canonical",
      log: () => undefined,
    })
  ).unwrap("the chunk loads");
  expect(citationWork).toEqual([]);
  expect(
    (
      await db
        .select({ key: caseLawDecisions.citationKey })
        .from(caseLawDecisions)
    ).some(({ key: stored }) => stored !== null),
  ).toBe(true);
  expect(outcome.inserted).toBe(3);
});

test("a committed chunk times each phase within the graph hold", async () => {
  // Distinct integer intervals expose swapped phases and need no rounding tolerance.
  let time = 0;
  let step = 0;
  const outcome = await loadBulkChunk({
    grant: await quietChunkGrant(),
    scopedDb,
    putPacks: landing,
    key,
    adapterKey: ADAPTER,
    jurisdiction: JURISDICTION,
    chunk: await prepared(0, 1),
    mode: "canonical",
    log: () => undefined,
    clock: () => {
      step += 1;
      time += step;
      return time;
    },
  });
  const { phases, gateHoldMs } = outcome.unwrap("the chunk commits").timings;
  expect(phases).toEqual({
    observationOrderMs: 4,
    claimMs: 7,
    projectionLockMs: 8,
    generationRefusalMs: 9,
    precheckMs: 10,
    writeMs: 12 + 13 + 14,
    dependentsMs: 13,
    recordMs: 16,
    commitMs: 17,
  });
  for (const duration of Object.values(phases)) {
    expect(Number.isFinite(duration)).toBe(true);
    expect(duration).toBeGreaterThanOrEqual(0);
  }
  expect(
    phases.claimMs +
      phases.projectionLockMs +
      phases.generationRefusalMs +
      phases.precheckMs +
      phases.writeMs +
      phases.recordMs +
      phases.commitMs,
  ).toBeLessThanOrEqual(gateHoldMs);
});

test("the reported graph hold includes transaction commit", async () => {
  let time = 0;
  const commitMs = 100;
  const timeCommits: ScopedDb = async (work) => {
    const result = await scopedDb(work);
    time += commitMs;
    return result;
  };
  const outcome = await loadBulkChunk({
    grant: await quietChunkGrant(),
    scopedDb: timeCommits,
    putPacks: landing,
    key,
    adapterKey: ADAPTER,
    jurisdiction: JURISDICTION,
    chunk: await prepared(0, 1),
    mode: "canonical",
    log: () => undefined,
    clock: () => time,
  });
  const { timings } = outcome.unwrap("the chunk commits");
  expect(timings.gateHoldMs).toBe(commitMs);
  expect(timings.phases.commitMs).toBe(commitMs);
});

test("a chunk writes its decisions settled, reserves their publisher documents, stores their identifiers and moves the ledger", async () => {
  const size = loaded.decisions.length;
  expect(size).toBeGreaterThan(3);
  const chunk = await prepared(0, size);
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
  const first = await prepared(0, 2);
  expect(refusalOf(await load(first))).toBe("loaded");
  const stored = await storedDocuments();

  // Replayed from the same position: the ledger has moved on.
  expect(refusalOf(await load(await prepared(0, 2)))).toBe("ledger-moved");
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
  expect(refusalOf(await load(await prepared(2, 4), lost))).toBe(
    "payloads-unstaged",
  );
  expect(await observationOrder()).toBe(orderBefore);
  expect(await storedDocuments()).toEqual(stored);
  expect(await ledger()).toEqual({ nextRecord: 2, inserted: 2, excepted: 0 });

  // Its next attempt loads it from there.
  expect(refusalOf(await load(await prepared(2, 4)))).toBe("loaded");
  expect(await storedDocuments()).toHaveLength(4);
  expect(await ledger()).toEqual({ nextRecord: 4, inserted: 4, excepted: 0 });
});

test("a reservation cleanup takes after its pack landed aborts the chunk whole, and the next preparation loads it", async () => {
  const chunk = await prepared(0, 3);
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

  expect(refusalOf(await load(await prepared(0, 3)))).toBe("loaded");
  expect(await ledger()).toEqual({ nextRecord: 3, inserted: 3, excepted: 0 });
});

test("a decision an online write stored while the chunk was staged is an exception, not a failure", async () => {
  const chunk = await prepared(0, 3);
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
  const chunk = await prepared(0, 3);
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
  const retried = (await load(await prepared(0, 3))).unwrap("the retry loads");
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

test("a slug a decision gives up while the chunk writes refuses the chunk as a race, and the retry lands the row under its next slug", async () => {
  const chunk = await prepared(0, 3);
  const racing = chunk.decisions.at(1) ?? expect.unreachable();
  const ladder = caseLawDecisionSlugLadder({
    sourceId: SOURCE_ID,
    caseNumber: racing.record.row.caseNumber,
    identity: {
      type: "document",
      sourceDocumentId: racing.record.sourceDocumentId,
    },
  });
  await db.insert(caseLawDecisions).values({
    id: ONLINE_DECISION_ID,
    sourceId: SOURCE_ID,
    caseNumber: "online giver",
    court: "Supreme Court of the United States",
    courtId: "scotus",
    country: JURISDICTION,
    language: "en",
    slug: "online-giver",
  });
  // An online write gives the row's slug up after the chunk's writer read
  // the retired slugs, before the row's own check runs.
  await db.execute(
    sql.raw(`
      CREATE OR REPLACE FUNCTION online_slug_retirement() RETURNS trigger AS $$
      BEGIN
        IF NEW.source_document_id = '${racing.record.sourceDocumentId}' THEN
          INSERT INTO case_law_decision_retired_slugs (slug, decision_id)
          VALUES (NEW.slug, '${ONLINE_DECISION_ID}');
        END IF;
        RETURN NEW;
      END $$ LANGUAGE plpgsql
    `),
  );
  await db.execute(
    sql.raw(`
      CREATE TRIGGER online_slug_retirement BEFORE INSERT ON case_law_decisions
        FOR EACH ROW EXECUTE FUNCTION online_slug_retirement()
    `),
  );
  const raced = await load(chunk);
  expect(raced.isErr() ? raced.error.refusal : "loaded").toEqual({
    type: "slug-raced",
  });
  expect(await ledger()).toEqual({ nextRecord: 0, inserted: 0, excepted: 0 });

  // The online write commits; the retry reads the slug as retired.
  await db.execute(
    sql`DROP TRIGGER online_slug_retirement ON case_law_decisions`,
  );
  await db.insert(caseLawDecisionRetiredSlugs).values({
    slug: ladder(0),
    decisionId: ONLINE_DECISION_ID,
  });
  const retried = (await load(await prepared(0, 3))).unwrap("the retry loads");
  expect(retried.inserted).toBe(3);
  expect(retried.exceptions).toEqual([]);
  // Each preparation draws new decision ids; the publisher document is stable.
  const [landed] = await db
    .select({ slug: caseLawDecisions.slug })
    .from(caseLawDecisions)
    .where(
      eq(caseLawDecisions.sourceDocumentId, racing.record.sourceDocumentId),
    );
  expect(landed?.slug).toBe(ladder(1));
});

test("an online write that observes a loaded decision finds its document reserved for it", async () => {
  const chunk = await prepared(0, 2);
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
