import { panic, Result } from "better-result";
import {
  afterAll,
  afterEach,
  beforeAll,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";
import {
  EMPTY_AST,
  encodeSourceRawEnvelope,
  SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
} from "@stll/case-law-ingestion-core/ingestion-types";
import { plainTextIngestionResult } from "@stll/case-law-ingestion-core/plain-text-assembly";
import { ConcurrentModificationError } from "@stll/errors/concurrent-modification-error";
import {
  CZ_ISIR_INSTANCE,
  CZ_ISIR_METADATA_KEY,
} from "@stll/legal-ast/cz-isir-decision";
import { rejectionOf } from "@stll/property-testing/rejection";
import { sha256Hex } from "@stll/sha256/bun";

import {
  caseLawDecisions,
  caseLawDecisionSourceIdentities,
  caseLawHeldDecisionAttachments,
  caseLawIsirAttachmentRaw,
  caseLawIsirStruckOffProceedings,
  caseLawRemovedDecisions,
  caseLawSources,
  relations,
} from "@/api/db/schema";
import { CZ_ISIR_DOCUMENT_REFERENCE } from "@/api/handlers/case-law/ingestion/adapters/cz-isir-feed";
import { scanHistoricalIsirAttachmentRaw } from "@/api/handlers/case-law/ingestion/cz-isir-attachment-raw-scan";
import { processDecision } from "@/api/handlers/case-law/ingestion/pipeline/decision";
import { PROCESS_DECISION_STATUS } from "@/api/handlers/case-law/ingestion/pipeline/outcomes";
import { sourceContractForAdapter } from "@/api/handlers/case-law/ingestion/pipeline/source-contract";
import { createSafeId } from "@/api/lib/branded-types";
import type {
  CaseLawPublicReadDb,
  CaseLawPublicReadTransaction,
} from "@/api/lib/case-law-public-read-db";
import {
  absentDecisionTextFields,
  TEXT_ABSENCE_REASON,
} from "@/api/lib/case-law/decision-text";
import { readWithdrawnDecisionIds } from "@/api/lib/case-law/withdrawn-copy-read";
import { sweepIsirAttachmentRaw } from "@/api/lib/legal-search/cz-isir-attachment-raw-sweep";
import {
  legacyCaseLawRawPrefix,
  RAW_SOURCE_FAMILY,
  rawSourcePayloadKey,
} from "@/api/lib/legal-search/raw-source-storage";
import { isPgConstraintError, PG_ERROR } from "@/api/lib/pg-error";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  createIngestionRoleScopedDb,
  createTestPglite,
  withPublicLawReaderRole,
} from "@/api/tests/pglite-test-db";

const ir = createSafeId<"caseLawSource">();
const hostSource = createSafeId<"caseLawSource">();
const host = createSafeId<"caseLawDecision">();
const fileMark = "INS 42/2020";
const courtCode = "KSSCEUL";
const docket = "29 NSČR 13/2020";
const decisionDate = "2021-08-03";
const hostText = "Independent publication";
const settledAt = new Date("2022-01-01T00:00:00.000Z");
const turnSignal = new AbortController().signal;

afterEach(() => {
  mock.restore();
});

const connect = (client: Awaited<ReturnType<typeof createTestPglite>>) =>
  drizzle({ client, relations });

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof connect>;
beforeAll(async () => {
  client = await createTestPglite();
  db = connect(client);
  await db.insert(caseLawSources).values([
    { id: ir, adapterKey: ADAPTER_KEYS.CZ_ISIR, name: "Register" },
    { id: hostSource, adapterKey: ADAPTER_KEYS.CZ_NS, name: "Court" },
  ]);
  await db.insert(caseLawDecisions).values({
    id: host,
    sourceId: hostSource,
    sourceDocumentId: "court-publication",
    court: "Nejvyšší soud",
    caseNumber: docket,
    country: "CZE",
    language: "cs",
    decisionDate,
    ecli: "ECLI:CZ:NS:2021:29.NSCR.13.2020.1",
    fulltext: hostText,
    sourceHash: sha256Hex(hostText),
  });
});
afterAll(async () => await client.close());

const keyOf = (data: string) =>
  rawSourcePayloadKey({
    owner: {
      family: RAW_SOURCE_FAMILY.CASE_LAW,
      sourceId: hostSource,
      documentId: host,
    },
    data,
  });

const actionOf = (
  event: number,
  proceeding = fileMark,
  sender = courtCode,
) => ({
  id: event,
  createdAt: null,
  publishedAt: null,
  documentId: "42",
  documentReference: CZ_ISIR_DOCUMENT_REFERENCE.DOCUMENT,
  fileMark: proceeding,
  courtCode: sender,
  eventType: 234,
  eventDescription: null,
  section: "B",
  sectionNumber: null,
  note: {
    sideDocument: false,
    sideEvent: false,
    fileState: null,
    finalOn: null,
    cancelledAt: null,
    correctedPublicationOn: null,
    struckOffOn: null,
  },
});

const rawOf = (action: ReturnType<typeof actionOf>, text: string) =>
  encodeSourceRawEnvelope({
    action: JSON.stringify(action),
    text: JSON.stringify([{ text, bold: false }]),
  });

const strike = async (proceeding: string) =>
  await createIngestionRoleScopedDb(db)(async (tx) => {
    await tx.insert(caseLawIsirStruckOffProceedings).values({
      sourceId: ir,
      fileMark: proceeding,
      courtCode,
      actionId: 99,
    });
  });

test("records exact ownership before an upload and sweeps a write that finishes after withdrawal", async () => {
  const scopedDb = createIngestionRoleScopedDb(db);
  const proceeding = "INS 43/2020";
  const action = actionOf(44, proceeding);
  const payload = rawOf(action, "Republished ruling");
  const key = keyOf(payload);
  const admitted = Promise.withResolvers<string>();
  const finish = Promise.withResolvers<undefined>();
  const present = new Set<string>();
  const input = plainTextIngestionResult({
    sourceDocumentId: action.documentId,
    court: "Nejvyšší soud",
    caseNumber: docket,
    country: "CZE",
    language: "cs",
    decisionDate,
    ecli: "ECLI:CZ:NS:2021:29.NSCR.13.2020.1",
    decisionType: "judgment",
    fulltext: "Republished ruling",
    documentAst: EMPTY_AST,
    rawHash: sha256Hex(payload),
    sourceRaw: payload,
    sourceRawContentType: SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
    textFields: absentDecisionTextFields(TEXT_ABSENCE_REASON.NOT_PUBLISHED),
    metadata: {
      [CZ_ISIR_METADATA_KEY]: {
        actionId: action.id,
        documentId: action.documentId,
        eventType: action.eventType,
        eventDescription: null,
        fileMark: proceeding,
        courtCode,
        section: "B",
        sectionNumber: null,
        publishedAt: null,
        instance: CZ_ISIR_INSTANCE.APPELLATE,
        insolvencyFile: null,
        filePosition: null,
      },
    },
  });
  const ingest = processDecision(
    {
      sourceId: ir,
      scopedDb,
      input,
      observationOrder: 1n,
      observedAt: settledAt,
      heldDecisionPayloadWriter: async ({ window, ownerId }) => {
        expect(ownerId).toBe(host);
        const admission = window.admission ?? panic("upload was not fenced");
        await admission.beforeUpload(key);
        admitted.resolve(key);
        await finish.promise;
        present.add(key);
        return Result.ok(key);
      },
    },
    async () =>
      await Promise.resolve(sourceContractForAdapter(ADAPTER_KEYS.CZ_ISIR)),
  );
  const deleteRaw = async (rawKey: string) => {
    present.delete(rawKey);
    await Promise.resolve();
  };
  try {
    expect(await Promise.race([admitted.promise, ingest])).toBe(key);
    const claims = await scopedDb(
      async (tx) =>
        await tx
          .select()
          .from(caseLawIsirAttachmentRaw)
          .where(eq(caseLawIsirAttachmentRaw.rawKey, key)),
    );
    expect(claims).toEqual([
      expect.objectContaining({
        rawKey: key,
        sourceId: ir,
        sourceDocumentId: action.documentId,
        hostDecisionId: host,
        courtCode,
        fileMark: proceeding,
      }),
    ]);
    await strike(proceeding);
    expect(
      await sweepIsirAttachmentRaw({ scopedDb, signal: turnSignal, deleteRaw }),
    ).toEqual({ claimed: 0, swept: 0 });
  } finally {
    finish.resolve(undefined);
  }
  expect((await ingest).unwrap().status).toBe(PROCESS_DECISION_STATUS.COMPLETE);
  expect(
    await scopedDb(
      async (tx) => await tx.select().from(caseLawHeldDecisionAttachments),
    ),
  ).toEqual([]);
  expect(present.has(key)).toBe(true);
  await scopedDb(async (tx) => {
    await tx
      .update(caseLawIsirAttachmentRaw)
      .set({ settleAfter: settledAt, nextAttemptAt: settledAt })
      .where(eq(caseLawIsirAttachmentRaw.rawKey, key));
  });
  expect(
    await sweepIsirAttachmentRaw({ scopedDb, signal: turnSignal, deleteRaw }),
  ).toEqual({ claimed: 1, swept: 1 });
  expect(present.has(key)).toBe(false);
  expect(
    await sweepIsirAttachmentRaw({ scopedDb, signal: turnSignal, deleteRaw }),
  ).toEqual({ claimed: 0, swept: 0 });
});

test("historical reads bind live hosts and admit only settled unreserved orphans", async () => {
  const removed = createSafeId<"caseLawDecision">();
  const redacted = createSafeId<"caseLawDecision">();
  const withdrawn = createSafeId<"caseLawDecision">();
  const wrongSource = createSafeId<"caseLawDecision">();
  const reserved = createSafeId<"caseLawDecision">();
  const oldOrphan = createSafeId<"caseLawDecision">();
  const recentOrphan = createSafeId<"caseLawDecision">();
  const now = new Date("2022-01-02T00:00:00.000Z");
  await db.insert(caseLawDecisions).values(
    [
      { id: redacted, sourceId: hostSource, redactedAt: settledAt },
      { id: withdrawn, sourceId: hostSource, textWithdrawnAt: settledAt },
      { id: wrongSource, sourceId: ir },
    ].map((row, index) => ({
      ...row,
      court: "Nejvyšší soud",
      caseNumber: `29 NSČR ${String(11 + index)}/2020`,
      country: "CZE",
      language: "cs",
    })),
  );
  await db.insert(caseLawRemovedDecisions).values({ decisionId: removed });
  await db.insert(caseLawDecisionSourceIdentities).values({
    sourceId: hostSource,
    decisionId: reserved,
    sourceDocumentId: "reserved-observation",
  });
  const payload = rawOf(actionOf(1), "Retained decision");
  const secondPayload = rawOf(actionOf(2), "Earlier retained decision");
  const keyFor = (documentId: typeof host, data = payload) =>
    rawSourcePayloadKey({
      owner: {
        family: RAW_SOURCE_FAMILY.CASE_LAW,
        sourceId: hostSource,
        documentId,
      },
      data,
    });
  const headKeys: string[] = [];
  const readKeys: string[] = [];
  let withdrawalReads = 0;
  const caseLawDb = asTestRaw<CaseLawPublicReadDb>(
    async <T>(read: (tx: CaseLawPublicReadTransaction) => Promise<T>) => {
      withdrawalReads += 1;
      return await withPublicLawReaderRole(
        db,
        async (tx) => await read(asTestRaw<CaseLawPublicReadTransaction>(tx)),
      );
    },
  );
  const secondOrphanKey = keyFor(oldOrphan, secondPayload);
  const payloadAt = (key: string) =>
    key === secondOrphanKey ? secondPayload : payload;
  const listedHosts = [
    host,
    removed,
    redacted,
    withdrawn,
    wrongSource,
    reserved,
    oldOrphan,
    recentOrphan,
  ];
  // The listing's budget runs out while the rows are read: the object reads
  // that follow have one of their own.
  const listing = new AbortController();
  spyOn(AbortSignal, "timeout").mockReturnValueOnce(listing.signal);
  const scan = await scanHistoricalIsirAttachmentRaw({
    scopedDb: createIngestionRoleScopedDb(db),
    hostSourceId: hostSource,
    signal: turnSignal,
    mode: "plan",
    now: () => now,
    readWithdrawnHostIds: async (ids) => {
      expect(ids.toSorted()).toEqual(
        [removed, oldOrphan, recentOrphan].toSorted(),
      );
      listing.abort();
      return await readWithdrawnDecisionIds(ids, caseLawDb);
    },
    io: {
      list: async ({ maxKeys, signal }) => {
        expect(maxKeys).toBe(16);
        expect(signal.aborted).toBe(false);
        return {
          objects: [
            ...listedHosts.map((id) => ({
              key: keyFor(id),
              lastModified: id === recentOrphan ? now : settledAt,
            })),
            { key: secondOrphanKey, lastModified: settledAt },
          ],
          truncated: false,
        };
      },
      head: async (key, signal) => {
        signal.throwIfAborted();
        headKeys.push(key);
        return {
          contentLength: Buffer.byteLength(payloadAt(key)),
          contentType: SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
        };
      },
      read: async (key) => {
        readKeys.push(key);
        return Result.ok(new TextEncoder().encode(payloadAt(key)));
      },
    },
  });
  const expected = [keyFor(host), keyFor(oldOrphan), secondOrphanKey];
  expect(new Set(expected).size).toBe(3);
  expect(withdrawalReads).toBe(1);
  expect(headKeys).toEqual(expected);
  expect(readKeys).toEqual(expected);
  expect(scan).toMatchObject({ type: "complete", inspected: 9, unresolved: 2 });
});

test("resumes a bounded historical scan and deletes only unreferenced objects of the struck proceeding", async () => {
  const scopedDb = createIngestionRoleScopedDb(db);
  const revisionOne = rawOf(actionOf(1), "First version");
  const revisionTwo = rawOf(actionOf(2), "Second version");
  const liveReference = rawOf(actionOf(3), "Referenced version");
  const otherCourt = rawOf(actionOf(4, fileMark, "KSBR"), "Different court");
  const oversized = rawOf(actionOf(6), "Object over the inspection limit");
  const corrupted = rawOf(actionOf(7), "Changed stored bytes");
  const foreign = encodeSourceRawEnvelope({
    action: JSON.stringify(actionOf(5)),
    notes: "Unrelated envelope",
  });
  const raw = new Map(
    [
      revisionOne,
      revisionTwo,
      liveReference,
      otherCourt,
      foreign,
      oversized,
      hostText,
    ].map((payload) => [keyOf(payload), payload]),
  );
  raw.set(keyOf(corrupted), `\uFEFF${corrupted}`);
  // S3 supplies a page in key order. The fake splits that order across calls.
  const keys = [...raw.keys()].toSorted();
  const pivot = keys.at(0) ?? panic("expected stored keys");
  const paths: (string | null)[] = [];
  const scan = async (
    mode: "apply" | "plan" | "restart",
    afterListing?: () => Promise<void>,
  ) =>
    await scanHistoricalIsirAttachmentRaw({
      scopedDb,
      hostSourceId: hostSource,
      signal: turnSignal,
      mode,
      readWithdrawnHostIds: async () =>
        panic("Expected only live attachment hosts"),
      io: {
        list: async ({ startAfter }) => {
          paths.push(startAfter);
          const listed = [...raw.keys()].toSorted();
          const page =
            startAfter === null
              ? listed.slice(0, 1)
              : listed.filter((key) => key > startAfter);
          await afterListing?.();
          return {
            objects: page.map((key) => ({ key, lastModified: settledAt })),
            truncated: startAfter === null,
          };
        },
        head: async (key) =>
          await Promise.resolve({
            contentLength:
              key === keyOf(oversized)
                ? 128 * 1024 * 1024
                : (raw.get(key)?.length ?? 0),
            contentType:
              key === keyOf(hostText)
                ? "text/plain"
                : SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
          }),
        read: async (key) => {
          expect(key).not.toBe(keyOf(oversized));
          const payload = raw.get(key);
          return await Promise.resolve(
            Result.ok(
              payload === undefined ? null : new TextEncoder().encode(payload),
            ),
          );
        },
      },
    });
  await strike(fileMark);
  // The equivalent payload is already staged at the new key. The live
  // pointer still names the source object until layout's compare-and-set.
  const oldPointer = `${legacyCaseLawRawPrefix(hostSource)}${sha256Hex(liveReference)}`;
  await db
    .update(caseLawDecisions)
    .set({
      sourceRawS3Key: oldPointer,
      sourceRawContentType: SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
    })
    .where(eq(caseLawDecisions.id, host));
  expect((await scan("plan")).type).toBe("more");
  expect(
    await scopedDb(
      async (tx) => await tx.select().from(caseLawIsirAttachmentRaw),
    ),
  ).toEqual([]);
  expect((await scan("apply")).type).toBe("more");
  expect(await scan("restart")).toEqual({ type: "restart-unavailable" });
  const listed = Promise.withResolvers<string>();
  const resume = Promise.withResolvers<undefined>();
  const oldApply = scan("apply", async () => {
    listed.resolve(pivot);
    await resume.promise;
  });
  const staleWrite = rejectionOf(oldApply);
  const lateCopy = rawOf(actionOf(8), "Late layout copy");
  const lateKey = keyOf(lateCopy);
  try {
    expect(await Promise.race([listed.promise, oldApply])).toBe(pivot);
    expect((await scan("apply")).type).toBe("complete");
    expect(lateKey > pivot).toBe(true);
    raw.set(lateKey, lateCopy);
    expect(await scan("apply")).toEqual({
      type: "complete",
      inspected: 0,
      owned: 0,
      unresolved: 1,
    });
    expect((await scan("restart")).type).toBe("more");
  } finally {
    resume.resolve(undefined);
  }
  expect(ConcurrentModificationError.is(await staleWrite)).toBe(true);
  expect((await scan("apply")).type).toBe("complete");
  expect(await scan("apply")).toEqual({
    type: "complete",
    inspected: 0,
    owned: 0,
    unresolved: 1,
  });
  expect(paths).toEqual([null, null, pivot, pivot, null, pivot]);

  const removed: string[] = [];
  const deleteRaw = async (key: string) => {
    raw.delete(key);
    removed.push(key);
    await Promise.resolve();
  };
  expect(
    await sweepIsirAttachmentRaw({ scopedDb, signal: turnSignal, deleteRaw }),
  ).toEqual({ claimed: 3, swept: 3 });
  expect(removed.toSorted()).toEqual(
    [keyOf(revisionOne), keyOf(revisionTwo), lateKey].toSorted(),
  );
  expect([...raw.keys()].toSorted()).toEqual(
    [liveReference, otherCourt, foreign, oversized, corrupted, hostText]
      .map(keyOf)
      .toSorted(),
  );
  await db
    .update(caseLawDecisions)
    .set({ sourceRawS3Key: keyOf(liveReference) })
    .where(eq(caseLawDecisions.id, host));
  expect(
    await sweepIsirAttachmentRaw({ scopedDb, signal: turnSignal, deleteRaw }),
  ).toEqual({ claimed: 0, swept: 0 });

  const live = (
    await db
      .select({ id: caseLawDecisions.id, fulltext: caseLawDecisions.fulltext })
      .from(caseLawDecisions)
      .where(eq(caseLawDecisions.id, host))
  ).at(0);
  expect(live).toEqual({ id: host, fulltext: hostText });
});

test("withdrawal ownership cannot contain a key outside its host payload prefix", async () => {
  const scopedDb = createIngestionRoleScopedDb(db);
  const wrongHost = createSafeId<"caseLawDecision">();
  const rejected = await rejectionOf(
    scopedDb(
      async (tx) =>
        await tx.insert(caseLawIsirAttachmentRaw).values({
          rawKey: keyOf(hostText),
          hostDecisionId: wrongHost,
          sourceId: ir,
          sourceDocumentId: "42",
          courtCode,
          fileMark,
          settleAfter: settledAt,
        }),
    ),
  );
  expect(
    isPgConstraintError(
      rejected,
      PG_ERROR.CHECK_VIOLATION,
      "case_law_isir_attachment_raw_payload_key",
    ),
  ).toBe(true);
});
