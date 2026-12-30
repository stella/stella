import { panic, Result } from "better-result";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "bun:test";
import { and, asc, eq, getColumns, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import * as fc from "fast-check";
import * as v from "valibot";

import { PL_COURTS_METADATA_URL_SCHEMA } from "@stll/case-law-adapters/pl-courts.metadata-urls";
import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/case-law-consts";
import {
  PUBLISHER_REQUEST,
  SOURCE_DOCUMENT_ID_MAX_LENGTH,
} from "@stll/case-law-ingestion-core/ingestion-types";
import type { IngestionResult } from "@stll/case-law-ingestion-core/ingestion-types";
import {
  approveMetadataUrls,
  META_URL_DIAGNOSTICS,
} from "@stll/case-law-ingestion-core/metadata-urls";
import { plainTextIngestionResult } from "@stll/case-law-ingestion-core/plain-text-assembly";
import { getPublisherRequestGate } from "@stll/case-law-ingestion-core/publisher-request-gate-hook";
import { toMetadataUrl } from "@stll/case-law-parsers/sanitize-url";
import { compareCodeUnit } from "@stll/collation";
import { DECISION_IDENTIFIER_TYPES } from "@stll/legal-ast/decision-identifier";
import {
  CYCLE_OUTCOME,
  INGESTION_PAUSE_REASON,
  INGESTION_STOP_KIND,
} from "@stll/legal-atlas/ingestion-cycle";
import { assertProperty, propertyTestTimeout } from "@stll/property-testing";
import { sha256Hex } from "@stll/sha256/bun";

import { authRelationsPart } from "@/api/db/auth-schema";
import type { ScopedDb } from "@/api/db/safe-db";
import {
  CASE_LAW_CORPUS_MIRROR_STATUS,
  CASE_LAW_DECISION_ALIAS_PAIR_KIND,
  caseLawDecisionAliases,
  caseLawDecisions,
  caseLawDecisionSourceIdentities,
  caseLawFailureEvidenceRetryRecords,
  caseLawIngestionFailureEvidence,
  caseLawIngestionFailures,
  caseLawSources,
  corpusIndexGenerations,
  corpusIndexProjectionStates,
  relations,
} from "@/api/db/schema";
import { markRlsDatabase } from "@/api/db/scoped";
import { czNsAdapter } from "@/api/handlers/case-law/ingestion/adapters/cz-ns";
import { buildCzNsSbirkaDecision } from "@/api/handlers/case-law/ingestion/adapters/cz-ns-sbirka";
import { huBhgyAdapter } from "@/api/handlers/case-law/ingestion/adapters/hu-bhgy";
import { runIngestionPipeline } from "@/api/handlers/case-law/ingestion/pipeline";
import {
  applyCaseLawIngestionBatch,
  applyDecisionBatch,
  recordIngestionFailures,
} from "@/api/handlers/case-law/ingestion/pipeline/batch";
import {
  admitPageDecisions,
  type BoundedCaseLawIngestionBatch,
  CASE_LAW_BATCH_BOUNDS_REASON,
  CASE_LAW_BATCH_FAILURE,
  CASE_LAW_INGESTION_BATCH_LIMITS,
  DECISION_ADMISSION,
  encodedIngestionResultBytes,
  prepareCaseLawIngestionBatch,
  type RejectedCaseLawIngestionRecord,
} from "@/api/handlers/case-law/ingestion/pipeline/batch-types";
import { processDecision } from "@/api/handlers/case-law/ingestion/pipeline/decision";
import type { CaseLawCorpusDependencies } from "@/api/handlers/case-law/ingestion/pipeline/dependencies";
import {
  clearIngestionFailureEvidenceTx,
  parkIngestionFailureTx,
} from "@/api/handlers/case-law/ingestion/pipeline/failure-evidence-persistence";
import { ITEM_BUILD_FAILURE_HOLD_CONFIG_KEY } from "@/api/handlers/case-law/ingestion/pipeline/item-build-failure-hold";
import {
  PROCESS_DECISION_KEPT,
  PROCESS_DECISION_RETRY_REASON,
  PROCESS_DECISION_STATUS,
  processResultForCorpusOutcome,
} from "@/api/handlers/case-law/ingestion/pipeline/outcomes";
import {
  type SourceContract,
  sourceContractForAdapter,
} from "@/api/handlers/case-law/ingestion/pipeline/source-contract";
import { DECISION_REFRESH } from "@/api/handlers/case-law/ingestion/pipeline/types";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  absentDecisionTextFields,
  checkedDecisionMetadata,
  TEXT_ABSENCE_REASON,
} from "@/api/lib/case-law/decision-text";
import { parkAttachmentsOfErasedDecisionTx } from "@/api/lib/case-law/held-attachment-erasure";
import { readHeldDecisionAttachmentCensus } from "@/api/lib/case-law/held-decision-attachment-census";
import { toPlainTextMetadataObject } from "@/api/lib/case-law/plain-text";
import { acquireCaseLawSourceIngestionLease } from "@/api/lib/legal-search/case-law-source-ingestion-lease";
import {
  CORPUS_INDEX_MANIFESTS,
  corpusIndexManifestDigest,
} from "@/api/lib/legal-search/corpus-index-manifest";
import { CorpusPackError } from "@/api/lib/legal-search/corpus-pack";
import type { EncodedPack } from "@/api/lib/legal-search/corpus-pack";
import { heldDecisionAttachmentForAdapter } from "@/api/lib/legal-search/held-decision-attachment";
import { actBeforeStatement } from "@/api/tests/helpers/act-before-statement";
import {
  czNsSbirkaRecordedPage,
  plCourtsFixture,
} from "@/api/tests/helpers/case-law-enrolled-fixtures";
import { refuseObjectWrites } from "@/api/tests/helpers/corpus-transfer";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import { installRecordingLogger } from "@/api/tests/helpers/recording-telemetry";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import {
  createIngestionRoleScopedDb,
  createTestPglite,
} from "@/api/tests/pglite-test-db";
import type { TestDatabase } from "@/api/tests/security/test-utils";

// One batch application behind two callers: a crawl page and a caller that
// hands over records it already holds. Whatever stops a batch short of every
// record settling, neither may certify it (no receipt, no cursor movement),
// and applying the same records again converges.

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: TestDatabase;
let scopedDb: ScopedDb;

beforeAll(async () => {
  client = await createTestPglite();
  db = markRlsDatabase(
    drizzle({ client, relations: { ...relations, ...authRelationsPart } }),
  );
  scopedDb = createIngestionRoleScopedDb(db);
}, propertyTestTimeout(120_000));

afterAll(async () => {
  await client.close();
});

const originalFetchPage = czNsAdapter.fetchPage;

const originalHuFetchPage = huBhgyAdapter.fetchPage;

afterEach(() => {
  huBhgyAdapter.fetchPage = originalHuFetchPage;
  czNsAdapter.fetchPage = originalFetchPage;
});

type PutPacks = (packs: readonly EncodedPack[]) => Promise<void>;

type Transfer = {
  corpus: CaseLawCorpusDependencies;
  /** Every pack the transfer accepted. */
  landed: EncodedPack[];
};

/** A pack transfer that lands, after running `before` on the packs. */
const landingTransfer = (before?: PutPacks): Transfer => {
  const landed: EncodedPack[] = [];
  return {
    landed,
    corpus: {
      mode: "canonical",
      transfer: {
        layout: "packs",
        writeObjects: refuseObjectWrites,
        putPacks: async ({ packs }) => {
          await before?.(packs);
          landed.push(...packs);
          return Result.ok(undefined);
        },
      },
    },
  };
};

const failingTransfer = (): CaseLawCorpusDependencies => ({
  mode: "canonical",
  transfer: {
    layout: "packs",
    writeObjects: refuseObjectWrites,
    putPacks: async () =>
      await Promise.resolve(
        Result.err(new CorpusPackError({ message: "bucket unreachable" })),
      ),
  },
});

const record = (n: number): IngestionResult =>
  plainTextIngestionResult({
    caseNumber: `4 As ${n}/2008`,
    sourceDocumentId: `batch-record-${n}`,
    court: "Nejvyšší správní soud",
    country: "CZE",
    language: "cs",
    decisionDate: "2008-12-18",
    decisionType: "rozsudek",
    fulltext: `Nejvyšší správní soud rozhodl v právní věci žalobkyně č. ${n}.`,
    metadata: {},
    textFields: absentDecisionTextFields(TEXT_ABSENCE_REASON.NOT_PUBLISHED),
    rawHash: `batch-record-hash-${n}`,
    documentAst: {},
  });

const records = (count: number): IngestionResult[] =>
  Array.from({ length: count }, (_, n) => record(n + 1));

const syntheticAttachingContract = () =>
  ({
    ...sourceContractForAdapter("synthetic-collection"),
    heldDecisionAttachment: {
      hostAdapterKeys: ["synthetic-host"],
      metadataKey: "publisherEntry",
      metadataSchema: v.record(v.string(), v.unknown()),
      declaredIdentifierTypes: [DECISION_IDENTIFIER_TYPES.REPORTER_CITATION],
      docketHeldUnderOtherDate: "park-for-review",
    },
  }) as const satisfies SourceContract;

test("an unbacked reservation holds a park without treating its input as withdrawn", async () => {
  const sourceId = await recordSource();
  const decisionId = createSafeId<"caseLawDecision">();
  const input = plainTextIngestionResult({
    caseNumber: "No. 24-120",
    sourceDocumentId: "opinion-120",
    country: "USA",
    language: "en",
    court: "Supreme Court of the United States",
    courtId: "scotus",
    metadata: { publisherEntry: { number: 120 } },
    textFields: absentDecisionTextFields(TEXT_ABSENCE_REASON.NOT_PUBLISHED),
    sourceRaw: "publisher input retained while its owner is pending",
    rawHash: "synthetic-opinion-120",
    documentAst: {},
  });
  const initialObservation = {
    order: 1n,
    observedAt: new Date("2026-01-01T00:00:00Z"),
  };
  const park = async (observation = initialObservation) =>
    await scopedDb(
      async (tx) =>
        await parkIngestionFailureTx(tx, {
          sourceId,
          input,
          observation,
          errorType: "held-ambiguous",
          errorMessage: "Publisher identity needs review",
        }),
    );
  const evidence = async () =>
    await scopedDb(
      async (tx) =>
        await tx
          .select({
            ...getColumns(caseLawIngestionFailureEvidence),
            rowVersion: sql<string>`xmin::text`,
          })
          .from(caseLawIngestionFailureEvidence)
          .where(eq(caseLawIngestionFailureEvidence.sourceId, sourceId)),
    );
  expect(Result.isOk(await park())).toBe(true);
  const before = await evidence();
  await scopedDb(
    async (tx) =>
      await tx
        .insert(caseLawDecisionSourceIdentities)
        .values({ sourceId, sourceDocumentId: "opinion-120", decisionId }),
  );
  const unavailable = await park();
  expect(Result.isError(unavailable)).toBe(true);
  if (Result.isError(unavailable)) {
    expect(unavailable.error.reason).toBe("owner-unavailable");
  }
  expect(await evidence()).toEqual(before);
  const processed = await processDecision(
    {
      input: plainTextIngestionResult({
        ...input,
        court: "Unrecognized Court",
        courtId: "not-in-directory",
      }),
      sourceId,
      scopedDb,
      observedAt: new Date("2026-01-01T00:00:00Z"),
      observationOrder: 1n,
      corpus: landingTransfer().corpus,
    },
    async () => syntheticAttachingContract(),
  );
  expect(processed.unwrap()).toEqual({
    status: PROCESS_DECISION_STATUS.RETRYABLE,
    inserted: false,
    reason: PROCESS_DECISION_RETRY_REASON.CONTENTION,
  });
  expect(await evidence()).toEqual(before);
  await db.insert(caseLawDecisions).values({
    id: decisionId,
    sourceId,
    caseNumber: input.caseNumber,
    sourceDocumentId: input.sourceDocumentId,
    country: input.country,
    language: input.language,
    court: input.court,
    courtId: input.courtId,
  });
  const later = { order: 2n, observedAt: new Date("2026-01-02T00:00:00Z") };
  expect(
    Result.isOk(
      await withSerializationFault("evidence", async () => await park(later)),
    ),
  ).toBe(true);
  const latest = await evidence();
  expect(latest.at(0)?.observationOrder).toBe(2n);
  expect(latest.at(0)?.payload).toBe(before.at(0)?.payload);
  expect(latest.at(0)?.rowVersion).not.toBe(before.at(0)?.rowVersion);
  expect(
    Result.isOk(
      await withSerializationFault("evidence", async () => await park()),
    ),
  ).toBe(true);
  expect(await evidence()).toEqual(latest);
  expect(
    Result.isOk(
      await withSerializationFault("evidence", async () => await park(later)),
    ),
  ).toBe(true);
  expect(await evidence()).toEqual(latest);
});

test("a known identity's takedown removes parked bytes and prevents their reintroduction", async () => {
  const sourceId = await recordSource();
  const decisionId = createSafeId<"caseLawDecision">();
  const sourceDocumentId = "opinion-110";
  const input = plainTextIngestionResult({
    caseNumber: "No. 24-110",
    sourceDocumentId,
    country: "USA",
    language: "en",
    court: "Supreme Court of the United States",
    courtId: "scotus",
    metadata: {},
    textFields: absentDecisionTextFields(TEXT_ABSENCE_REASON.NOT_PUBLISHED),
    sourceRaw: "publisher bytes to remove",
    rawHash: "synthetic-opinion-110",
    documentAst: {},
  });
  await db.insert(caseLawDecisions).values({
    id: decisionId,
    sourceId,
    caseNumber: input.caseNumber,
    sourceDocumentId: input.sourceDocumentId,
    country: input.country,
    language: input.language,
    court: input.court,
    courtId: input.courtId,
  });
  const park = async () =>
    await scopedDb(
      async (tx) =>
        await parkIngestionFailureTx(tx, {
          sourceId,
          input,
          observation: {
            order: 1n,
            observedAt: new Date("2026-01-01T00:00:00Z"),
          },
          errorType: "held-ambiguous",
          errorMessage: "Publisher identity needs review",
        }),
    );
  expect(Result.isOk(await park())).toBe(true);
  const evidence = async () =>
    await scopedDb(
      async (tx) =>
        await tx
          .select()
          .from(caseLawIngestionFailureEvidence)
          .where(eq(caseLawIngestionFailureEvidence.sourceId, sourceId)),
    );
  expect((await evidence()).at(0)?.payload).toContain(
    "publisher bytes to remove",
  );
  await scopedDb(async (tx) => {
    await tx
      .update(caseLawDecisions)
      .set({
        redactedAt: new Date("2026-01-02T00:00:00Z"),
        corpusMirrorStatus: CASE_LAW_CORPUS_MIRROR_STATUS.SETTLED,
      })
      .where(eq(caseLawDecisions.id, decisionId));
    await parkAttachmentsOfErasedDecisionTx(tx, decisionId);
  });
  expect(await evidence()).toEqual([]);
  expect(Result.isOk(await park())).toBe(true);
  expect(await evidence()).toEqual([]);
  const retryRecords = caseLawFailureEvidenceRetryRecords;
  expect(
    await scopedDb(
      async (tx) =>
        await tx
          .select({
            recordKey: retryRecords.recordKey,
            payloadHash: retryRecords.payloadHash,
            holdReason: retryRecords.holdReason,
          })
          .from(retryRecords)
          .where(eq(retryRecords.sourceId, sourceId)),
    ),
  ).toEqual([
    {
      recordKey: sha256Hex(sourceDocumentId),
      payloadHash: null,
      holdReason: "withdrawn",
    },
  ]);
});

test("an unrecognized attaching court parks the source post and exact replay input without a host", async () => {
  const sourceId = await recordSource();
  const decision = plainTextIngestionResult({
    caseNumber: "No. 24-100",
    sourceDocumentId: "collection-post-42",
    country: "USA",
    language: "en",
    court: "Unrecognized Court",
    courtId: "not-in-directory",
    metadata: { publisherEntry: { number: 42 } },
    textFields: absentDecisionTextFields(TEXT_ABSENCE_REASON.NOT_PUBLISHED),
    sourceRaw: "publisher\u0000detail",
    sourceRawBytes: Uint8Array.from([0, 255, 42]),
    sourceRawObjects: {
      opinion: {
        bytes: Uint8Array.from([1, 2, 255]),
        contentType: "application/pdf",
      },
    },
    rawHash: "synthetic-collection-42",
    documentAst: {},
  });
  const decisions = [
    decision,
    ...Array.from({ length: 11 }, (_, index) => ({
      ...decision,
      sourceDocumentId: `collection-post-${index}`,
    })),
  ];
  const batch = prepareCaseLawIngestionBatch({ decisions }).unwrap();
  const apply = async () =>
    await applyDecisionBatch(
      {
        batch,
        sourceId,
        scopedDb,
        observation: {
          order: 1n,
          observedAt: new Date("2026-01-01T00:00:00Z"),
        },
        refresh: DECISION_REFRESH.WHEN_SOURCE_CHANGED,
        corpus: landingTransfer().corpus,
        polarityRules: new Map(),
        context: { adapterKey: "synthetic-collection", cursor: "page-1" },
      },
      async () => syntheticAttachingContract(),
    );
  const failed = await withSerializationFault("evidence", apply);
  expect(failed.failureLedger).toEqual({ type: "transient", count: 1 });
  expect(failed.settlements).toEqual([
    { type: "unsettled", reason: CASE_LAW_BATCH_FAILURE.FAILURE_WRITE },
  ]);
  expect(await ledgerRows(sourceId)).toEqual([]);
  const applied = await apply();
  expect(applied.failureLedger).toEqual({ type: "written" });
  expect(applied.halt).toBeNull();
  expect(applied.settlements).toHaveLength(decisions.length);
  expect((await apply()).failureLedger).toEqual({ type: "written" });
  expect(
    await db
      .select()
      .from(caseLawDecisions)
      .where(eq(caseLawDecisions.sourceId, sourceId)),
  ).toEqual([]);
  expect(
    await scopedDb(
      async (tx) =>
        await tx
          .select()
          .from(caseLawDecisionSourceIdentities)
          .where(eq(caseLawDecisionSourceIdentities.sourceId, sourceId)),
    ),
  ).toEqual([]);
  expect(
    await db
      .select({
        identity: caseLawIngestionFailures.recordIdentity,
        kind: caseLawIngestionFailures.errorType,
      })
      .from(caseLawIngestionFailures)
      .where(eq(caseLawIngestionFailures.sourceId, sourceId))
      .orderBy(asc(caseLawIngestionFailures.recordIdentity)),
  ).toEqual(
    decisions
      .map(({ sourceDocumentId }) => ({
        identity: sourceDocumentId,
        kind: "court_unrecognized",
      }))
      .toSorted((a, b) => compareCodeUnit(a.identity, b.identity)),
  );
  const evidence = await scopedDb(
    async (tx) =>
      await tx
        .select()
        .from(caseLawIngestionFailureEvidence)
        .where(eq(caseLawIngestionFailureEvidence.sourceId, sourceId)),
  );
  expect(evidence).toHaveLength(decisions.length);
  const selected = evidence.find(
    ({ sourceDocumentId }) => sourceDocumentId === "collection-post-42",
  );
  expect(selected?.payload).toContain('"sourceRaw":"publisher\\u0000detail"');
  expect(selected?.payload).toContain('"sourceRawBytes":"AP8q"');
  expect(selected?.payload).toContain('"bytes":"AQL/"');
  expect(selected?.identityKind).toBe("source-document");
  expect(selected?.observationOrder).toBe(1n);
  const parked = await scopedDb(
    async (tx) =>
      await parkIngestionFailureTx(tx, {
        sourceId,
        input: decision,
        observation: {
          order: 2n,
          observedAt: new Date("2026-01-02T00:00:00Z"),
        },
        errorType: "held-ambiguous",
        errorMessage: "Several held decisions match the publisher record",
      }),
  );
  expect(Result.isOk(parked)).toBe(true);
  const kinds = await scopedDb(
    async (tx) =>
      await tx
        .select({ kind: caseLawIngestionFailureEvidence.errorType })
        .from(caseLawIngestionFailureEvidence)
        .where(
          and(
            eq(caseLawIngestionFailureEvidence.sourceId, sourceId),
            eq(
              caseLawIngestionFailureEvidence.sourceDocumentId,
              "collection-post-42",
            ),
          ),
        )
        .orderBy(asc(caseLawIngestionFailureEvidence.errorType)),
  );
  expect(kinds).toEqual([
    { kind: "court_unrecognized" },
    { kind: "held-ambiguous" },
  ]);
  await scopedDb(
    async (tx) =>
      await clearIngestionFailureEvidenceTx(tx, {
        sourceId,
        sourceDocumentId: "collection-post-42",
      }),
  );
  expect(
    await scopedDb(
      async (tx) =>
        await tx
          .select()
          .from(caseLawIngestionFailureEvidence)
          .where(eq(caseLawIngestionFailureEvidence.sourceId, sourceId)),
    ),
  ).toHaveLength(decisions.length - 1);
  await db.delete(caseLawSources).where(eq(caseLawSources.id, sourceId));
  expect(
    await scopedDb(
      async (tx) =>
        await tx
          .select()
          .from(caseLawIngestionFailureEvidence)
          .where(eq(caseLawIngestionFailureEvidence.sourceId, sourceId)),
    ),
  ).toEqual([]);
  expect(await ledgerRows(sourceId)).toEqual([]);
});

/** A record the ingestion boundary refuses: its identity cannot be stored. */
const rejectedRecord = (n = 99): IngestionResult =>
  plainTextIngestionResult({
    ...record(n),
    sourceDocumentId: "x".repeat(SOURCE_DOCUMENT_ID_MAX_LENGTH + 1),
  });

const sourceRejection = (n: number): RejectedCaseLawIngestionRecord => ({
  type: "rejected",
  recordKey: `source-record-${n}`,
  recordHash: `sha256-${n}`,
  language: "cs",
  primaryLabel: `Unparsed ${n}`,
  reason: "SourceRecordInvalid",
  message: `Source record ${n} cannot be parsed`,
});

/**
 * A source for the crawl. Its adapter key must name a registered adapter,
 * and the key is unique, so the source a previous test used gives it up.
 */
const crawlSource = async (): Promise<SafeId<"caseLawSource">> => {
  await db
    .update(caseLawSources)
    .set({ adapterKey: sql`'retired-' || ${caseLawSources.id}` })
    .where(eq(caseLawSources.adapterKey, ADAPTER_KEYS.CZ_NS));
  const sourceId = createSafeId<"caseLawSource">();
  await db.insert(caseLawSources).values({
    id: sourceId,
    adapterKey: ADAPTER_KEYS.CZ_NS,
    name: "batch application crawl fixture",
  });
  return sourceId;
};

const recordSource = async (): Promise<SafeId<"caseLawSource">> => {
  const sourceId = createSafeId<"caseLawSource">();
  await db.insert(caseLawSources).values({
    id: sourceId,
    adapterKey: `batch-application-${sourceId}`,
    name: "batch application fixture",
  });
  return sourceId;
};

const sourceCursor = async (
  sourceId: SafeId<"caseLawSource">,
): Promise<string | null> => {
  const row =
    (
      await db
        .select({ cursor: caseLawSources.syncCursor })
        .from(caseLawSources)
        .where(eq(caseLawSources.id, sourceId))
    ).at(0) ?? panic("the source row is gone");
  return row.cursor;
};

const decisionRows = async (sourceId: SafeId<"caseLawSource">) =>
  await db
    .select({
      id: caseLawDecisions.id,
      sourceDocumentId: caseLawDecisions.sourceDocumentId,
      sourceHash: caseLawDecisions.sourceHash,
      corpusMirrorStatus: caseLawDecisions.corpusMirrorStatus,
      textKey: caseLawDecisions.textS3Key,
    })
    .from(caseLawDecisions)
    .where(eq(caseLawDecisions.sourceId, sourceId))
    .orderBy(asc(caseLawDecisions.sourceDocumentId));

/** One collection entry, read from its page with and without its own citation. */
const collectionEntry = async () => {
  // One source per adapter: an earlier test's goes with its entries.
  await db
    .delete(caseLawSources)
    .where(eq(caseLawSources.adapterKey, ADAPTER_KEYS.CZ_NS_SBIRKA));
  const sourceId = await recordSource();
  await db
    .update(caseLawSources)
    .set({ adapterKey: ADAPTER_KEYS.CZ_NS_SBIRKA })
    .where(eq(caseLawSources.id, sourceId));
  const transfer = landingTransfer();
  const page = czNsSbirkaRecordedPage("14098");
  const read = (detailHtml: string) =>
    buildCzNsSbirkaDecision({ postId: "14098", detailHtml }) ??
    panic("Expected the recorded entry");
  const inputs = {
    stated: read(page),
    // The heading names a court that cannot have decided this docket.
    unstated: read(page.replaceAll("Vrchního soudu v Praze", "")),
  };
  const apply = async (input: keyof typeof inputs, order: bigint) =>
    await applyDecisionBatch(
      {
        batch: prepareCaseLawIngestionBatch({
          decisions: [inputs[input]],
        }).unwrap(),
        sourceId,
        scopedDb,
        observation: {
          order,
          observedAt: new Date(`2026-01-0${order}T00:00:00Z`),
        },
        refresh: DECISION_REFRESH.WHEN_SOURCE_CHANGED,
        corpus: transfer.corpus,
        polarityRules: new Map(),
        context: { adapterKey: ADAPTER_KEYS.CZ_NS_SBIRKA, cursor: "page-1" },
      },
      async () => sourceContractForAdapter(ADAPTER_KEYS.CZ_NS_SBIRKA),
    );
  const rows = async () =>
    await db
      .select()
      .from(caseLawDecisions)
      .where(eq(caseLawDecisions.sourceId, sourceId));
  const courtCounts = async (readDb = scopedDb) => {
    const key = ADAPTER_KEYS.CZ_NS_SBIRKA;
    const declaration =
      heldDecisionAttachmentForAdapter(key) ?? panic("Expected a declaration");
    const [census] = await readDb(
      async (tx) =>
        await readHeldDecisionAttachmentCensus(tx, [[key, declaration]]),
    );
    return census?.courtUnrecognized;
  };
  return { apply, rows, courtCounts, sourceId, landed: transfer.landed };
};

test("court counts share one snapshot when an entry arrives during the census", async () => {
  const { sourceId, apply, courtCounts } = await collectionEntry();
  expect((await apply("unstated", 1n)).halt).toBeNull();
  const evidence = await db
    .delete(caseLawIngestionFailureEvidence)
    .where(eq(caseLawIngestionFailureEvidence.sourceId, sourceId))
    .returning();
  // Restore the entry immediately after the first court count reads its snapshot.
  let courtQuery = "";
  const cut = actBeforeStatement(db, {
    matches: (statement) => {
      if (courtQuery) {
        return true;
      }
      if (statement.includes('"court_unrecognized"')) {
        courtQuery = statement;
      }
      return false;
    },
    act: async (connection) =>
      await connection.insert(caseLawIngestionFailureEvidence).values(evidence),
  });
  const during = await courtCounts(createIngestionRoleScopedDb(cut.database));
  expect(cut.acted()).toBe(true);
  expect(during).toEqual({ waiting: 0, stored: 0 });
  expect(await courtCounts()).toEqual({ waiting: 1, stored: 0 });
  const reading = evidence.at(0) ?? panic("Expected court evidence");
  await db.insert(caseLawIngestionFailureEvidence).values([
    { ...reading, recordIdentity: "another-reading" },
    { ...reading, recordIdentity: "no-document", sourceDocumentId: null },
  ]);
  expect(await courtCounts()).toEqual({ waiting: 2, stored: 0 });
  // Probe ownership once per distinct source record, even with repeated evidence.
  expect(courtQuery).toMatch(
    /select distinct [^()]+ from "case_law_ingestion_failure_evidence"/iu,
  );
});

test("a stored collection entry keeps its row when a later page no longer states the court", async () => {
  const { apply, rows, courtCounts, landed } = await collectionEntry();
  const fakeS3 = startFakeS3();
  try {
    expect((await apply("stated", 1n)).halt).toBeNull();
    const stored = await rows();
    expect(stored.map(({ court }): string => court)).toEqual([
      "Vrchní soud v Praze",
    ]);
    expect(landed.length).toBeGreaterThan(0);
    expect(await courtCounts()).toEqual({ waiting: 0, stored: 0 });

    const uploads = [fakeS3.versions.size, landed.length];
    const waiting = await apply("unstated", 2n);
    expect(waiting.halt).toBeNull();
    expect(waiting.failureLedger).toEqual({ type: "written" });
    expect(await rows()).toEqual(stored);
    expect([fakeS3.versions.size, landed.length]).toEqual(uploads);
    expect(await courtCounts()).toEqual({ waiting: 0, stored: 1 });
  } finally {
    fakeS3.stop();
  }
});

test("a collection entry without a court is counted until a page states it", async () => {
  const { apply, rows, courtCounts } = await collectionEntry();
  const fakeS3 = startFakeS3();
  try {
    expect((await apply("unstated", 1n)).halt).toBeNull();
    expect(await rows()).toEqual([]);
    expect(await courtCounts()).toEqual({ waiting: 1, stored: 0 });

    expect((await apply("stated", 2n)).halt).toBeNull();
    expect(await rows()).toHaveLength(1);
    expect(await courtCounts()).toEqual({ waiting: 0, stored: 1 });
  } finally {
    fakeS3.stop();
  }
});

test("an ordinary write reports a takedown when text is withdrawn during transfer", async () => {
  const sourceId = await recordSource();
  const textWithdrawnAt = new Date("2026-01-02T00:00:00Z");
  const { corpus } = landingTransfer(async () => {
    await db
      .update(caseLawDecisions)
      .set({ textWithdrawnAt })
      .where(eq(caseLawDecisions.sourceId, sourceId));
  });
  const result = await processDecision({
    input: record(1),
    sourceId,
    scopedDb,
    observedAt: new Date("2026-01-01T00:00:00Z"),
    observationOrder: 1n,
    corpus,
  });
  expect(result.unwrap()).toMatchObject({
    status: PROCESS_DECISION_STATUS.COMPLETE,
    inserted: false,
    kept: PROCESS_DECISION_KEPT.TAKEN_DOWN,
  });
  expect(
    await db
      .select({
        textWithdrawnAt: caseLawDecisions.textWithdrawnAt,
        text: caseLawDecisions.textS3Key,
        normalized: caseLawDecisions.normalizedS3Key,
        ast: caseLawDecisions.astS3Key,
      })
      .from(caseLawDecisions)
      .where(eq(caseLawDecisions.sourceId, sourceId)),
  ).toEqual([{ textWithdrawnAt, text: null, normalized: null, ast: null }]);
});

const ledgerRows = async (sourceId: SafeId<"caseLawSource">) =>
  await db
    .select({ caseNumber: caseLawIngestionFailures.caseNumber })
    .from(caseLawIngestionFailures)
    .where(eq(caseLawIngestionFailures.sourceId, sourceId));

/** Take the source's lease away from whoever holds it. */
const loseLease = async (sourceId: SafeId<"caseLawSource">): Promise<void> => {
  await db
    .update(caseLawSources)
    .set({ ingestionLeaseToken: null, ingestionLeaseExpiresAt: null })
    .where(eq(caseLawSources.id, sourceId));
};

/** The tables a test makes unwritable. */
const SERIALIZATION_FAULT_TABLES = {
  ledger: "case_law_ingestion_failures",
  evidence: "case_law_ingestion_failure_evidence",
  decisions: "case_law_decisions",
} as const;

/**
 * Fail every insert into `table` the way a serialization conflict does, for
 * the duration of `run`.
 */
const withSerializationFault = async <T>(
  table: keyof typeof SERIALIZATION_FAULT_TABLES,
  run: () => Promise<T>,
): Promise<T> => {
  const name = SERIALIZATION_FAULT_TABLES[table];
  await db.execute(
    sql.raw(`
      CREATE FUNCTION batch_application_serialization_fault() RETURNS trigger
      LANGUAGE plpgsql AS $$
      BEGIN
        RAISE EXCEPTION 'could not serialize access' USING ERRCODE = '40001';
      END
      $$
    `),
  );
  await db.execute(
    sql.raw(`
      CREATE TRIGGER batch_application_serialization_fault
        BEFORE INSERT ON ${name}
        FOR EACH ROW EXECUTE FUNCTION batch_application_serialization_fault()
    `),
  );
  try {
    return await run();
  } finally {
    await db.execute(
      sql.raw(`DROP TRIGGER batch_application_serialization_fault ON ${name}`),
    );
    await db.execute(
      sql.raw("DROP FUNCTION batch_application_serialization_fault()"),
    );
  }
};

const withUnwritableLedger = async <T>(run: () => Promise<T>): Promise<T> =>
  await withSerializationFault("ledger", run);

type Applied =
  | { type: "certified"; applied: number | null }
  | { type: "held"; detail: string };

type ApplyOptions = {
  batchRecordLimit?: number;
  sourceId: SafeId<"caseLawSource">;
  decisions: readonly IngestionResult[];
  corpus: CaseLawCorpusDependencies;
};

type Caller = {
  name: string;
  source: () => Promise<SafeId<"caseLawSource">>;
  /** Apply the records once, under a lease of its own. */
  apply: (options: ApplyOptions) => Promise<Applied>;
  /** What a certification reports as applied, where the caller counts it. */
  appliedCount: (count: number) => number | null;
  /** How the caller names a failed pack and a lost lease. */
  heldFor: { pack: string; lease: string };
};

const leaseFor = async (sourceId: SafeId<"caseLawSource">) =>
  (await acquireCaseLawSourceIngestionLease({ scopedDb, sourceId })) ??
  panic("expected the source lease to be free");

/** Certified when the page's cursor was checkpointed. */
const crawlCaller: Caller = {
  name: "a crawl page",
  source: crawlSource,
  apply: async ({ sourceId, decisions, corpus, batchRecordLimit }) => {
    const sourceLease = await leaseFor(sourceId);
    const nextCursor = `${sourceLease.source.syncCursor ?? "page"}+`;
    const adapter =
      sourceLease.source.adapterKey === ADAPTER_KEYS.HU_BHGY
        ? huBhgyAdapter
        : czNsAdapter;
    adapter.fetchPage = async () =>
      await Promise.resolve(
        Result.ok({
          decisions: [...decisions],
          publisherRequest: PUBLISHER_REQUEST.ANSWERED,
          nextCursor,
        }),
      );
    const run = await Result.tryPromise({
      try: async () =>
        await runIngestionPipeline({
          publisherGate: getPublisherRequestGate(),
          checkPublisherProceedings: undefined,
          source: sourceLease.source,
          sourceLease,
          scopedDb,
          maxPages: 1,
          ...(batchRecordLimit === undefined ? {} : { batchRecordLimit }),
          corpus,
        }),
      catch: (cause) => cause,
    });
    await sourceLease.release();
    if (Result.isError(run)) {
      return { type: "held", detail: String(run.error) };
    }
    return (await sourceCursor(sourceId)) === nextCursor
      ? { type: "certified", applied: null }
      : { type: "held", detail: run.value.haltReason ?? "" };
  },
  appliedCount: () => null,
  heldFor: {
    pack: "corpus write failure(s); cursor held for retry",
    lease: "lease was lost",
  },
};

type ApplyPreparedOptions = {
  sourceId: SafeId<"caseLawSource">;
  batch: BoundedCaseLawIngestionBatch;
  corpus: CaseLawCorpusDependencies;
};

const applyPrepared = async ({
  sourceId,
  batch,
  corpus,
}: ApplyPreparedOptions) => {
  const sourceLease = await leaseFor(sourceId);
  const applied = await applyCaseLawIngestionBatch({
    batch,
    sourceLease,
    scopedDb,
    signal: new AbortController().signal,
    refresh: DECISION_REFRESH.WHEN_SOURCE_CHANGED,
    corpus,
  });
  await sourceLease.release();
  return applied;
};

const prepared = (
  decisions: readonly IngestionResult[],
): BoundedCaseLawIngestionBatch => {
  const batch = prepareCaseLawIngestionBatch({ decisions });
  return Result.isOk(batch) ? batch.value : panic(batch.error.message);
};

test.each(["CL001", "55P03"])(
  "crawl settles the middle decision by SQLSTATE %s",
  async (code) => {
    const sourceId = await crawlSource();
    const apply = async () =>
      await crawlCaller.apply({
        sourceId,
        decisions: records(3),
        corpus: landingTransfer().corpus,
      });
    await client.exec(`
    CREATE FUNCTION pg_temp.refuse_decision() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'Publication unavailable' USING ERRCODE = '${code}'; END $$;
    CREATE TRIGGER refuse_decision AFTER INSERT ON case_law_decisions
      FOR EACH ROW WHEN (NEW.source_document_id = 'batch-record-2')
      EXECUTE FUNCTION pg_temp.refuse_decision();
  `);
    let result: Applied;
    try {
      result = await apply();
    } finally {
      await client.exec(
        "DROP TRIGGER refuse_decision ON case_law_decisions; DROP FUNCTION pg_temp.refuse_decision()",
      );
    }
    const persisted = async () =>
      (await decisionRows(sourceId)).map((row) => row.sourceDocumentId);
    expect(await ledgerRows(sourceId)).toEqual([]);
    expect(
      await db
        .select()
        .from(caseLawIngestionFailureEvidence)
        .where(eq(caseLawIngestionFailureEvidence.sourceId, sourceId)),
    ).toEqual([]);
    if (code === "CL001") {
      expect(result.type).toBe("certified");
      expect(await persisted()).toEqual(["batch-record-1", "batch-record-3"]);
    } else {
      expect(result.type).toBe("held");
      expect(await persisted()).not.toContain("batch-record-2");
      expect((await apply()).type).toBe("certified");
      expect(await persisted()).toEqual([
        "batch-record-1",
        "batch-record-2",
        "batch-record-3",
      ]);
    }
  },
);

describe("crawl cancellation", () => {
  test(
    "cancelled decisions remain reachable on replay",
    async () => {
      await assertProperty(
        "cancelled decisions remain reachable on replay",
        fc.property(fc.integer({ min: 3, max: 10 }), async (cancelAt) => {
          const sourceId = await crawlSource();
          const decisions = records(4);
          const transfer = landingTransfer();
          const drain = new AbortController();
          const logs = installRecordingLogger();
          let operations = 0;
          const interruptedDb: ScopedDb = async (operation) => {
            operations++;
            if (operations === cancelAt) {
              drain.abort();
              throw new TypeError("operation interrupted");
            }
            return await scopedDb(operation);
          };
          czNsAdapter.fetchPage = async () =>
            Result.ok({
              decisions,
              nextCursor: "next-page",
              publisherRequest: PUBLISHER_REQUEST.ANSWERED,
            });
          const sourceLease = await leaseFor(sourceId);
          try {
            const result = await runIngestionPipeline({
              publisherGate: getPublisherRequestGate(),
              checkPublisherProceedings: undefined,
              source: sourceLease.source,
              sourceLease,
              scopedDb: interruptedDb,
              corpus: transfer.corpus,
              maxPages: 1,
              cycle: { budgetMs: 60_000, abortEarlyOn: [drain.signal] },
            });
            expect(drain.signal.aborted).toBe(true);
            expect(result.stopKind).toBe(INGESTION_STOP_KIND.DEADLINE);
            expect(result.pagesProcessed).toBe(0);
            expect(result.nextCursor).toBe(sourceLease.source.syncCursor);
            expect(await sourceCursor(sourceId)).toBe(
              sourceLease.source.syncCursor,
            );
            expect(await ledgerRows(sourceId)).toEqual([]);
            expect(
              logs.records.filter(
                ({ message }) =>
                  message === "case_law.ingestion.decision_failed" ||
                  message === "case_law.ingestion.failure_records_not_written",
              ),
            ).toEqual([]);
          } finally {
            await sourceLease.release();
            logs.restore();
          }
          const replay = await crawlCaller.apply({
            sourceId,
            decisions,
            corpus: transfer.corpus,
          });
          expect(replay.type).toBe("certified");
          expect(
            (await decisionRows(sourceId)).map(
              ({ sourceDocumentId }) => sourceDocumentId,
            ),
          ).toEqual(
            decisions.map(({ sourceDocumentId }) => sourceDocumentId ?? null),
          );
          expect(await ledgerRows(sourceId)).toEqual([]);
        }),
        { numRuns: 8 },
      );
    },
    propertyTestTimeout(120_000),
  );

  test.each([1, 2])(
    "certifies %i reported build failures only when every input was retained",
    async (reported) => {
      const sourceId = await crawlSource();
      const sourceLease = await leaseFor(sourceId);
      const input = await plCourtsFixture().buildDecision();
      const failed = plainTextIngestionResult({
        ...input,
        sourceDocumentId: "failed-publisher-entry",
        caseNumber: "{\\rtf1 invalid label}",
        sourceRaw: "original publisher listing for a failed label",
      });
      expect(failed.country).toBe("POL");
      expect(failed.plainTextOutcome.type).toBe("item_build_failed");
      czNsAdapter.fetchPage = async () =>
        Result.ok({
          decisions: [failed],
          itemBuildFailures: Array.from({ length: reported }, () => ({
            kind: "refused_typed" as const,
            reference: "failed-publisher-entry",
          })),
          nextCursor: "next-page",
          publisherRequest: PUBLISHER_REQUEST.ANSWERED,
        });
      try {
        const result = await runIngestionPipeline({
          publisherGate: getPublisherRequestGate(),
          checkPublisherProceedings: undefined,
          source: sourceLease.source,
          sourceLease,
          scopedDb,
          corpus: landingTransfer().corpus,
          maxPages: 1,
        });
        const evidence = await db
          .select()
          .from(caseLawIngestionFailureEvidence)
          .where(eq(caseLawIngestionFailureEvidence.sourceId, sourceId));
        expect(evidence).toHaveLength(1);
        expect(evidence.at(0)?.sourceDocumentId).toBe("failed-publisher-entry");
        expect(evidence.at(0)?.errorType).toBe("PlainTextError");
        expect(evidence.at(0)?.payload).toContain(
          "original publisher listing for a failed label",
        );
        expect(await ledgerRows(sourceId)).toHaveLength(1);
        expect(
          await db
            .select()
            .from(caseLawDecisions)
            .where(eq(caseLawDecisions.sourceId, sourceId)),
        ).toEqual([]);
        if (reported === 1) {
          expect(result.haltReason).toBeNull();
          expect(await sourceCursor(sourceId)).toBe("next-page");
        } else {
          expect(result.stopKind).toBe(INGESTION_STOP_KIND.ADAPTER_ERROR);
          expect(result.haltReason).toBe(
            "1 listed item(s) not built for 1 of 3 consecutive cycles; cursor held for retry",
          );
          expect(await sourceCursor(sourceId)).toBe(
            sourceLease.source.syncCursor,
          );
          // The held cycle is durable, so the next run counts on from it.
          const [stored] = await db
            .select({ config: caseLawSources.config })
            .from(caseLawSources)
            .where(eq(caseLawSources.id, sourceId));
          expect(stored?.config?.[ITEM_BUILD_FAILURE_HOLD_CONFIG_KEY]).toEqual({
            sourceCursor: sourceLease.source.syncCursor,
            cycles: 1,
          });
        }
      } finally {
        await sourceLease.release();
      }
    },
  );

  test("a mid-page decision allowance pauses durably and resumes the same page", async () => {
    const sourceId = await crawlSource();
    const sourceLease = await leaseFor(sourceId);
    const decisions = records(3);
    czNsAdapter.fetchPage = async () =>
      Result.ok({
        decisions,
        nextCursor: "next-page",
        publisherRequest: PUBLISHER_REQUEST.ANSWERED,
      });
    try {
      const paused = await runIngestionPipeline({
        publisherGate: getPublisherRequestGate(),
        checkPublisherProceedings: undefined,
        source: sourceLease.source,
        sourceLease,
        scopedDb,
        corpus: landingTransfer().corpus,
        maxDecisions: 1,
        maxPages: 1,
      });
      expect(paused.outcome).toBe(CYCLE_OUTCOME.PAUSED);
      expect(paused.pauseReason).toBe(
        INGESTION_PAUSE_REASON.DECISION_ALLOWANCE_EXHAUSTED,
      );
      expect(paused.stopKind).toBeUndefined();
      expect(paused.inserted).toBe(1);
      expect(paused.pagesProcessed).toBe(0);
      expect(paused.nextCursor).toBe(sourceLease.source.syncCursor);
      expect(await sourceCursor(sourceId)).toBe(sourceLease.source.syncCursor);
      expect(await ledgerRows(sourceId)).toEqual([]);
      const resumed = await runIngestionPipeline({
        publisherGate: getPublisherRequestGate(),
        checkPublisherProceedings: undefined,
        source: sourceLease.source,
        sourceLease,
        scopedDb,
        corpus: landingTransfer().corpus,
        maxPages: 1,
      });
      expect(resumed.outcome).toBe(CYCLE_OUTCOME.COMPLETED);
      expect(await sourceCursor(sourceId)).toBe("next-page");
      expect(
        await db
          .select()
          .from(caseLawDecisions)
          .where(eq(caseLawDecisions.sourceId, sourceId)),
      ).toHaveLength(3);
    } finally {
      await sourceLease.release();
    }
  });

  test("a decision allowance cannot mask a failed corpus write", async () => {
    const sourceId = await crawlSource();
    const sourceLease = await leaseFor(sourceId);
    czNsAdapter.fetchPage = async () =>
      Result.ok({
        decisions: records(3),
        nextCursor: "next-page",
        publisherRequest: PUBLISHER_REQUEST.ANSWERED,
      });
    try {
      const result = await runIngestionPipeline({
        publisherGate: getPublisherRequestGate(),
        checkPublisherProceedings: undefined,
        source: sourceLease.source,
        sourceLease,
        scopedDb,
        corpus: failingTransfer(),
        maxDecisions: 1,
        maxPages: 1,
      });
      expect(result.outcome).toBe(CYCLE_OUTCOME.FAILED);
      expect(result.stopKind).toBe(INGESTION_STOP_KIND.INTERNAL_ERROR);
      expect(result.pauseReason).toBeUndefined();
      expect(result.s3UploadFailures).toBeGreaterThan(0);
      expect(result.nextCursor).toBe(sourceLease.source.syncCursor);
      expect(await sourceCursor(sourceId)).toBe(sourceLease.source.syncCursor);
    } finally {
      await sourceLease.release();
    }
  });

  test("an admission pause holds the page without recording failures", async () => {
    const sourceId = await crawlSource();
    const sourceLease = await leaseFor(sourceId);
    czNsAdapter.fetchPage = async () =>
      Result.ok({
        decisions: records(3),
        nextCursor: "next-page",
        publisherRequest: PUBLISHER_REQUEST.ANSWERED,
      });
    let batches = 0;
    try {
      const result = await runIngestionPipeline({
        publisherGate: getPublisherRequestGate(),
        checkPublisherProceedings: undefined,
        source: sourceLease.source,
        sourceLease,
        scopedDb,
        corpus: landingTransfer().corpus,
        batchRecordLimit: 1,
        maxPages: 1,
        acquireBatchAdmission: async () =>
          ++batches === 1 ? "granted" : "paused",
      });
      expect(result.stopKind).toBe(INGESTION_STOP_KIND.DEADLINE);
      expect(result.inserted).toBe(1);
      expect(await sourceCursor(sourceId)).toBe(sourceLease.source.syncCursor);
      expect(await ledgerRows(sourceId)).toEqual([]);
    } finally {
      await sourceLease.release();
    }
  });

  test("an operation error without cancellation records a decision failure", async () => {
    const sourceId = await crawlSource();
    const sourceLease = await leaseFor(sourceId);
    const logs = installRecordingLogger();
    let operations = 0;
    const failedDb: ScopedDb = async (operation) => {
      if (++operations === 3) {
        throw new TypeError("operation interrupted");
      }
      return await scopedDb(operation);
    };
    czNsAdapter.fetchPage = async () =>
      Result.ok({
        decisions: records(1),
        nextCursor: "next-page",
        publisherRequest: PUBLISHER_REQUEST.ANSWERED,
      });
    try {
      const result = await runIngestionPipeline({
        publisherGate: getPublisherRequestGate(),
        checkPublisherProceedings: undefined,
        source: sourceLease.source,
        sourceLease,
        scopedDb: failedDb,
        corpus: landingTransfer().corpus,
        maxPages: 1,
      });
      expect(result.stopKind).not.toBe(INGESTION_STOP_KIND.DEADLINE);
      expect(await ledgerRows(sourceId)).toHaveLength(1);
      expect(
        logs.records.filter(
          ({ message }) => message === "case_law.ingestion.decision_failed",
        ),
      ).toHaveLength(1);
    } finally {
      await sourceLease.release();
      logs.restore();
    }
  });
});

test("the registered batch clones and persists declared URL scalars and diagnostics without display-text decoding", async () => {
  const rootUrl = "https://example.test/?root=&amp;amp;&encoded=%26";
  const nestedUrl = "https://example.test/?nested=&amp;lt;b&amp;gt;";
  const fixtureDecision = await plCourtsFixture().buildDecision();
  const metadata = approveMetadataUrls(
    checkedDecisionMetadata({
      ...fixtureDecision.metadata,
      href: toMetadataUrl(rootUrl, "transport-json"),
      division: {
        href: toMetadataUrl(nestedUrl, "transport-json"),
        court: { href: toMetadataUrl(null, "transport-json") },
        chamber: undefined,
      },
      chambers: [{ href: toMetadataUrl(null, "transport-json") }],
      source: {
        judgmentUrl: toMetadataUrl(
          "ftp://example.test/rejected",
          "transport-json",
        ),
      },
    }),
    PL_COURTS_METADATA_URL_SCHEMA,
  );
  const decision = {
    ...fixtureDecision,
    metadata: toPlainTextMetadataObject(
      metadata,
      PL_COURTS_METADATA_URL_SCHEMA,
    ).unwrap(),
  };
  const sourceId = createSafeId<"caseLawSource">();
  await db
    .update(caseLawSources)
    .set({ adapterKey: sql`'retired-' || ${caseLawSources.id}` })
    .where(eq(caseLawSources.adapterKey, ADAPTER_KEYS.PL_COURTS));
  await db.insert(caseLawSources).values({
    id: sourceId,
    adapterKey: ADAPTER_KEYS.PL_COURTS,
    name: "Declared URL batch fixture",
  });
  const batch = prepared([decision]);
  const originalBatch = structuredClone(batch);
  const transfer = landingTransfer();
  const fakeS3 = startFakeS3();
  try {
    const applied = await applyPrepared({
      sourceId,
      batch,
      corpus: transfer.corpus,
    });
    expect(applied.isOk()).toBe(true);
    const row = (
      await db
        .select({ metadata: caseLawDecisions.metadata })
        .from(caseLawDecisions)
        .where(eq(caseLawDecisions.sourceId, sourceId))
    ).at(0);
    expect(row?.metadata).toMatchObject({
      href: rootUrl,
      division: { href: nestedUrl, court: { href: null } },
      chambers: [{ href: null }],
      source: {},
      [META_URL_DIAGNOSTICS]: {
        entries: [{ address: "source.judgmentUrl", reason: "unsafe-protocol" }],
        overflowCount: 0,
      },
    });
    expect(row?.metadata?.["source"]).toEqual({});
    expect(row?.metadata?.[META_URL_DIAGNOSTICS]).toEqual({
      entries: [{ address: "source.judgmentUrl", reason: "unsafe-protocol" }],
      overflowCount: 0,
    });
    const replayed = await applyPrepared({
      sourceId,
      batch,
      corpus: transfer.corpus,
    });
    expect(replayed.isOk()).toBe(true);
    const afterReplay = (
      await db
        .select({ metadata: caseLawDecisions.metadata })
        .from(caseLawDecisions)
        .where(eq(caseLawDecisions.sourceId, sourceId))
    ).at(0);
    expect(afterReplay?.metadata).toEqual(row?.metadata);
    // structuredClone drops Symbol keys, so clone both sides before comparing.
    expect(structuredClone(batch)).toEqual(originalBatch);
  } finally {
    fakeS3.stop();
  }
});

test.each([ADAPTER_KEYS.PL_COURTS, ADAPTER_KEYS.CZ_NS])(
  "one batch resolves the persisted source schema once for every decision (%s)",
  async (adapterKey) => {
    const sourceId = createSafeId<"caseLawSource">();
    await db
      .update(caseLawSources)
      .set({ adapterKey: sql`'retired-' || ${caseLawSources.id}` })
      .where(eq(caseLawSources.adapterKey, adapterKey));
    await db.insert(caseLawSources).values({
      id: sourceId,
      adapterKey,
      name: "One schema lookup per batch fixture",
    });
    const stated = "https://example.test/?stated=&amp;amp;&encoded=%26";
    const decisions = [901, 902, 903].map((number) =>
      plainTextIngestionResult(
        {
          ...record(number),
          country: adapterKey === ADAPTER_KEYS.PL_COURTS ? "POL" : "CZE",
          language: adapterKey === ADAPTER_KEYS.PL_COURTS ? "pl" : "cs",
          court:
            adapterKey === ADAPTER_KEYS.PL_COURTS
              ? "Sąd Rejonowy"
              : "Nejvyšší správní soud",
          caseNumber:
            adapterKey === ADAPTER_KEYS.PL_COURTS
              ? `II K ${number}/26`
              : `4 As ${number}/2008`,
          metadata:
            adapterKey === ADAPTER_KEYS.PL_COURTS
              ? checkedDecisionMetadata(
                  {
                    href: toMetadataUrl(stated, "transport-json"),
                    division: { href: toMetadataUrl(stated, "transport-json") },
                  },
                  PL_COURTS_METADATA_URL_SCHEMA,
                )
              : {},
        },
        PL_COURTS_METADATA_URL_SCHEMA,
      ),
    );
    const sourceReads: string[] = [];
    const countedDb = drizzle({
      client,
      relations: { ...relations, ...authRelationsPart },
      logger: {
        logQuery(query) {
          if (
            query.startsWith("select ") &&
            query.includes('"adapter_key"') &&
            query.includes('from "case_law_sources"')
          ) {
            sourceReads.push(query);
          }
        },
      },
    });
    const countedScopedDb: ScopedDb = async (callback) =>
      await countedDb.transaction(
        async (tx) => await callback(testTransaction(tx)),
      );
    const sourceLease = await leaseFor(sourceId);
    const fakeS3 = startFakeS3();
    try {
      const applied = await applyCaseLawIngestionBatch({
        batch: prepared(decisions),
        sourceLease,
        scopedDb: countedScopedDb,
        signal: new AbortController().signal,
        refresh: DECISION_REFRESH.WHEN_SOURCE_CHANGED,
        corpus: landingTransfer().corpus,
      });
      expect(applied.isOk()).toBe(true);
      const rows = await db
        .select({ metadata: caseLawDecisions.metadata })
        .from(caseLawDecisions)
        .where(eq(caseLawDecisions.sourceId, sourceId));
      expect(rows).toHaveLength(decisions.length);
      expect(sourceReads).toHaveLength(1);
      if (adapterKey === ADAPTER_KEYS.PL_COURTS) {
        for (const row of rows) {
          expect(row.metadata).toMatchObject({
            href: stated,
            division: { href: stated },
          });
        }
      }
    } finally {
      fakeS3.stop();
      await sourceLease.release();
    }
  },
);

/** Certified by the receipt. */
const directCaller: Caller = {
  name: "records applied directly",
  source: recordSource,
  apply: async ({ sourceId, decisions, corpus }) => {
    const applied = await applyPrepared({
      sourceId,
      batch: prepared(decisions),
      corpus,
    });
    return Result.isOk(applied)
      ? { type: "certified", applied: applied.value.applied }
      : { type: "held", detail: applied.error.reason };
  },
  appliedCount: (count) => count,
  heldFor: {
    pack: CASE_LAW_BATCH_FAILURE.PACK_WRITE,
    lease: CASE_LAW_BATCH_FAILURE.LEASE_LOST,
  },
};

test.each([
  "stored unchanged",
  "date policy",
  "replaced anchors",
  "mirror pending",
])("a retired document completes the page with %s", async (kind) => {
  const sourceId = await crawlSource();
  const { corpus, landed } = landingTransfer();
  const original = record(1);
  const owner = record(2);
  const { sourceDocumentId: _id, ...fallback } = original;
  const listed = kind === "date policy" ? original : fallback;
  expect(
    await crawlCaller.apply({
      sourceId,
      decisions: [owner],
      corpus: { ...corpus, mode: "off" },
    }),
  ).toMatchObject({ type: "certified" });
  expect(
    await crawlCaller.apply({
      sourceId,
      decisions: [listed],
      corpus,
    }),
  ).toMatchObject({ type: "certified" });
  const rows = await decisionRows(sourceId);
  const retired = rows.find(
    (row) => row.sourceDocumentId !== owner.sourceDocumentId,
  );
  const canonical = rows.find(
    (row) => row.sourceDocumentId === owner.sourceDocumentId,
  );
  if (!retired || !canonical) {
    panic("expected two documents");
  }
  // The fallback row has no publisher claim. The dated row predates reservations.
  await db
    .delete(caseLawDecisionSourceIdentities)
    .where(eq(caseLawDecisionSourceIdentities.decisionId, retired.id));
  if (kind === "mirror pending" || kind === "date policy") {
    await db
      .update(caseLawDecisions)
      .set({
        corpusMirrorStatus:
          kind === "mirror pending"
            ? CASE_LAW_CORPUS_MIRROR_STATUS.PENDING
            : CASE_LAW_CORPUS_MIRROR_STATUS.SETTLED,
        textS3Key: null,
        normalizedS3Key: null,
        astS3Key: null,
        contentHash: null,
      })
      .where(eq(caseLawDecisions.id, retired.id));
  }
  await db.insert(caseLawDecisionAliases).values({
    retiredDecisionId: retired.id,
    canonicalDecisionId: canonical.id,
    pairKind: CASE_LAW_DECISION_ALIAS_PAIR_KIND.sourceTwin,
  });
  if (kind === "date policy") {
    await db
      .update(caseLawSources)
      .set({ adapterKey: ADAPTER_KEYS.HU_BHGY })
      .where(eq(caseLawSources.id, sourceId));
    // Change the policy basis between the identity read and the locked snapshot.
    await db.execute(sql`CREATE FUNCTION move_date_basis() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          UPDATE case_law_decisions
          SET decision_date = CASE WHEN decision_date = '2008-12-17'
            THEN DATE '2008-12-18' ELSE DATE '2008-12-17' END
          WHERE id = NEW.decision_id;
          -- Keep the lookup unclaimed across reconciliation attempts.
          RETURN NULL;
        END $$`);
    await db.execute(sql`CREATE TRIGGER move_date_basis BEFORE INSERT ON case_law_decision_source_identities
        FOR EACH ROW EXECUTE FUNCTION move_date_basis()`);
  }
  const read = async () =>
    await db
      .select()
      .from(caseLawDecisions)
      .where(eq(caseLawDecisions.sourceId, sourceId))
      .orderBy(asc(caseLawDecisions.caseNumber));
  const before = await read();
  expect(before).toHaveLength(2);
  expect(before[0]?.fulltext).toBeNull();
  expect(before[0]?.retiredAt).toBeTruthy();
  const page = async () =>
    await crawlCaller.apply({
      sourceId,
      decisions: [{ ...listed, rawHash: "revised-listing" }],
      corpus: kind === "replaced anchors" ? { ...corpus, mode: "off" } : corpus,
    });
  try {
    expect(await page()).toEqual({ type: "certified", applied: null });
  } finally {
    if (kind === "date policy") {
      await db.execute(sql`DROP FUNCTION move_date_basis() CASCADE`);
    }
  }
  const after = await read();
  if (!before[0] || !before[1] || !after[0]) {
    panic("expected the linked pair");
  }
  expect(after).toEqual(
    kind === "date policy"
      ? [
          {
            ...before[0],
            decisionDate: "2008-12-17",
            contentChangedAt: after[0].contentChangedAt,
          },
          before[1],
        ]
      : before,
  );
  expect(await page()).toEqual({ type: "certified", applied: null });
  expect(await read()).toEqual(after);
  expect(landed).toHaveLength(1);
  expect(await ledgerRows(sourceId)).toEqual([]);

  // The canonical document still accepts its own next publisher revision.
  const revision = plainTextIngestionResult({
    ...owner,
    fulltext: "Nejvyšší správní soud po doplnění podkladů návrhu vyhověl.",
    rawHash: "revised-owner",
  });
  expect(
    await crawlCaller.apply({
      sourceId,
      decisions: [revision],
      corpus: { ...corpus, mode: "off" },
    }),
  ).toEqual({ type: "certified", applied: null });
  const updated = await read();
  expect(updated).toHaveLength(2);
  expect(updated[0]).toEqual(after[0]);
  expect(updated[1]).toMatchObject({
    id: canonical.id,
    fulltext: revision.fulltext,
  });
});

/** An asymmetric matcher standing in for each settled decision row. */
const settledRows = (count: number) =>
  Array.from({ length: count }, () => {
    const row: Awaited<ReturnType<typeof decisionRows>>[number] =
      expect.objectContaining({
        corpusMirrorStatus: CASE_LAW_CORPUS_MIRROR_STATUS.SETTLED,
      });
    return row;
  });

describe.each([crawlCaller, directCaller])("$name", (caller) => {
  test("settles every record, and applying them again is a fixed point", async () => {
    const sourceId = await caller.source();
    const { corpus, landed } = landingTransfer();

    expect(
      await caller.apply({ sourceId, decisions: records(3), corpus }),
    ).toEqual({ type: "certified", applied: caller.appliedCount(3) });
    const first = await decisionRows(sourceId);
    expect(first).toEqual(settledRows(3));
    expect(landed).toHaveLength(1);

    const again = await caller.apply({
      sourceId,
      decisions: records(3),
      corpus,
    });

    expect(again).toEqual({
      type: "certified",
      applied: caller.appliedCount(0),
    });
    expect(await decisionRows(sourceId)).toEqual(first);
  });

  test("a pack that fails after the rows are written certifies nothing, and a replay settles it", async () => {
    const sourceId = await caller.source();

    const failed = await caller.apply({
      sourceId,
      decisions: records(3),
      corpus: failingTransfer(),
    });

    expect(failed).toEqual({
      type: "held",
      detail: expect.stringContaining(caller.heldFor.pack),
    });
    // The rows were written; only their payloads are unsettled.
    const written = await decisionRows(sourceId);
    expect(written).toHaveLength(3);
    for (const row of written) {
      expect(row.corpusMirrorStatus).toBe(
        CASE_LAW_CORPUS_MIRROR_STATUS.PENDING,
      );
    }

    const { corpus } = landingTransfer();
    const replayed = await caller.apply({
      sourceId,
      decisions: records(3),
      corpus,
    });

    expect(replayed.type).toBe("certified");
    expect(await decisionRows(sourceId)).toEqual(settledRows(3));
  });

  test("a lease lost while the batch settles certifies nothing, and the next holder's replay converges", async () => {
    const sourceId = await caller.source();
    const { corpus } = landingTransfer(async () => {
      await loseLease(sourceId);
    });

    const lost = await caller.apply({
      sourceId,
      decisions: records(2),
      corpus,
    });

    expect(lost).toEqual({
      type: "held",
      detail: expect.stringContaining(caller.heldFor.lease),
    });
    expect(await sourceCursor(sourceId)).toBeNull();

    const replayed = await caller.apply({
      sourceId,
      decisions: records(2),
      corpus: landingTransfer().corpus,
    });

    expect(replayed.type).toBe("certified");
    expect(await decisionRows(sourceId)).toEqual(settledRows(2));
  });
});

describe("a rejected record whose ledger row cannot be written", () => {
  test("holds the crawl's cursor until a replay records it", async () => {
    const sourceId = await crawlSource();
    const decisions = [record(1), rejectedRecord()];
    const { corpus } = landingTransfer();

    const held = await withUnwritableLedger(
      async () => await crawlCaller.apply({ sourceId, decisions, corpus }),
    );

    expect(held).toEqual({
      type: "held",
      detail: "1 failure record(s) not written; cursor held for retry",
    });
    expect(await ledgerRows(sourceId)).toEqual([]);

    // A rejected record the ledger holds is the crawl's terminal outcome.
    expect(
      (await crawlCaller.apply({ sourceId, decisions, corpus })).type,
    ).toBe("certified");
    expect(await ledgerRows(sourceId)).toEqual([
      { caseNumber: "4 As 99/2008" },
    ]);
    expect(await decisionRows(sourceId)).toEqual(settledRows(1));
  });

  test("earns no receipt when applied directly, and a batch without it settles", async () => {
    const sourceId = await recordSource();
    const decisions = [record(1), rejectedRecord()];
    const { corpus } = landingTransfer();

    const held = await withUnwritableLedger(
      async () => await directCaller.apply({ sourceId, decisions, corpus }),
    );

    expect(held).toEqual({
      type: "held",
      detail: CASE_LAW_BATCH_FAILURE.FAILURE_WRITE,
    });
    expect(await ledgerRows(sourceId)).toEqual([]);

    // Recorded now, and still not a settled record.
    expect(await directCaller.apply({ sourceId, decisions, corpus })).toEqual({
      type: "held",
      detail: CASE_LAW_BATCH_FAILURE.RECORD_REJECTED,
    });
    expect(await ledgerRows(sourceId)).toEqual([
      { caseNumber: "4 As 99/2008" },
    ]);

    expect(
      await directCaller.apply({ sourceId, decisions: [record(1)], corpus }),
    ).toEqual({ type: "certified", applied: 0 });
    expect(await decisionRows(sourceId)).toEqual(settledRows(1));
  });
});

describe("source-rejected batch records", () => {
  test("admission keeps only serializable DTO fields and rechecks mutations before clone", async () => {
    const sourceId = await recordSource();
    const rejection = { ...sourceRejection(12), cause: new Error("private") };
    const batch = prepareCaseLawIngestionBatch({ records: [rejection] });
    if (Result.isError(batch)) {
      throw new TypeError(batch.error.message);
    }
    expect(batch.value.batchRecords.at(0)).toEqual(sourceRejection(12));

    Object.assign(batch.value.batchRecords.at(0) ?? expect.unreachable(), {
      message: new Error("must not be cloned"),
    });
    const applied = await applyPrepared({
      sourceId,
      batch: batch.value,
      corpus: landingTransfer().corpus,
    });
    expect(Result.isError(applied) ? applied.error.reason : null).toBe(
      CASE_LAW_BATCH_FAILURE.OUT_OF_BOUNDS,
    );
    expect(await ledgerRows(sourceId)).toEqual([]);
    expect(await decisionRows(sourceId)).toEqual([]);
  });

  test("a mixed batch keeps original indexes and replayed decisions converge", async () => {
    const sourceId = await recordSource();
    const rejection = sourceRejection(7);
    const batch = prepareCaseLawIngestionBatch({
      records: [
        { type: "decision", decision: record(1) },
        rejection,
        { type: "decision", decision: record(2) },
      ],
    });
    if (Result.isError(batch)) {
      throw new TypeError(batch.error.message);
    }
    const { corpus } = landingTransfer();
    const first = await applyPrepared({ sourceId, batch: batch.value, corpus });
    if (Result.isOk(first)) {
      throw new Error("expected a ledger-backed rejection");
    }
    expect(first.error.reason).toBe(CASE_LAW_BATCH_FAILURE.RECORD_REJECTED);
    expect(first.error.records).toEqual([
      {
        index: 1,
        reason: CASE_LAW_BATCH_FAILURE.RECORD_REJECTED,
        caseNumber: "Unparsed 7",
        sourceDocumentId: null,
      },
    ]);
    expect(await decisionRows(sourceId)).toEqual(settledRows(2));
    expect(await ledgerRows(sourceId)).toEqual([{ caseNumber: "Unparsed 7" }]);

    const replayed = await applyPrepared({
      sourceId,
      batch: batch.value,
      corpus,
    });
    expect(
      Result.isError(replayed) ? replayed.error.records[0]?.index : null,
    ).toBe(1);
    expect(await decisionRows(sourceId)).toEqual(settledRows(2));
    const ledger = await db
      .select({
        errorType: caseLawIngestionFailures.errorType,
        errorMessage: caseLawIngestionFailures.errorMessage,
        cursor: caseLawIngestionFailures.cursor,
      })
      .from(caseLawIngestionFailures)
      .where(eq(caseLawIngestionFailures.sourceId, sourceId));
    expect(ledger).toEqual([
      {
        errorType: rejection.reason,
        errorMessage: rejection.message,
        cursor: `${rejection.recordKey}:${rejection.recordHash}`,
      },
    ]);
  });

  test("a mixed ledger write absorbs only the identity conflict", async () => {
    const sourceId = await recordSource();
    const failure = (
      recordIdentity: string | undefined,
      id = createSafeId<"caseLawIngestionFailure">(),
    ) => ({
      id,
      sourceId,
      caseNumber: `mixed ${recordIdentity ?? "anonymous"}`,
      language: "cs",
      errorType: "SourceRecordInvalid",
      errorMessage: "cannot be parsed",
      cursor: null,
      ...(recordIdentity === undefined ? {} : { recordIdentity }),
    });
    const write = async (failures: ReturnType<typeof failure>[]) =>
      await recordIngestionFailures({
        scopedDb,
        failures,
        adapterKey: "mixed-ledger",
      });
    const rows = async () =>
      (
        await db
          .select({
            id: caseLawIngestionFailures.id,
            recordIdentity: caseLawIngestionFailures.recordIdentity,
          })
          .from(caseLawIngestionFailures)
          .where(eq(caseLawIngestionFailures.sourceId, sourceId))
      ).map(({ recordIdentity }) => recordIdentity ?? "anonymous");

    const anonymous = failure(undefined);
    expect(await write([anonymous, failure("import:m:1")])).toEqual({
      type: "unreplayable",
    });

    // An identity-less row keeps the plain insert: its own conflict is not
    // absorbed because an identified row shares its batch.
    expect(
      await write([failure(undefined, anonymous.id), failure("import:m:1")]),
    ).toEqual({ type: "rejected" });
    // Nor is any conflict of an identified row other than its identity's.
    expect(await write([failure("import:m:9", anonymous.id)])).toEqual({
      type: "rejected",
    });

    expect(
      await write([
        failure(undefined),
        failure("import:m:1"),
        failure("import:m:2"),
      ]),
    ).toEqual({ type: "unreplayable" });
    expect((await rows()).toSorted()).toEqual([
      "anonymous",
      "anonymous",
      "import:m:1",
      "import:m:2",
    ]);
  });

  test("records that name their identity keep one ledger row across replays", async () => {
    const sourceId = await recordSource();
    const rejection = { ...sourceRejection(9), recordIdentity: "import:e1:1" };
    const failing = {
      type: "decision" as const,
      decision: rejectedRecord(91),
      recordIdentity: "import:e1:2",
    };
    const settled = {
      type: "decision" as const,
      decision: record(3),
      recordIdentity: "import:e1:0",
    };
    const whole = prepareCaseLawIngestionBatch({
      records: [settled, rejection, failing],
    });
    // The same failing record again, alone, as a caller replays it.
    const alone = prepareCaseLawIngestionBatch({ records: [failing] });
    if (Result.isError(whole) || Result.isError(alone)) {
      throw new TypeError("fixture batch refused");
    }
    const { corpus } = landingTransfer();
    for (const batch of [whole.value, whole.value, alone.value]) {
      const applied = await applyPrepared({ sourceId, batch, corpus });
      expect(Result.isError(applied) ? applied.error.reason : null).toBe(
        CASE_LAW_BATCH_FAILURE.RECORD_REJECTED,
      );
    }
    const ledger = await db
      .select({
        recordIdentity: caseLawIngestionFailures.recordIdentity,
        cursor: caseLawIngestionFailures.cursor,
      })
      .from(caseLawIngestionFailures)
      .where(eq(caseLawIngestionFailures.sourceId, sourceId))
      .orderBy(asc(caseLawIngestionFailures.recordIdentity));
    expect(ledger).toEqual([
      {
        recordIdentity: "import:e1:1",
        cursor: `${rejection.recordKey}:${rejection.recordHash}`,
      },
      { recordIdentity: "import:e1:2", cursor: null },
    ]);
    expect(await decisionRows(sourceId)).toHaveLength(1);

    // The identity is bounded like the column that stores it.
    for (const recordIdentity of ["", "x".repeat(257)]) {
      const refused = prepareCaseLawIngestionBatch({
        records: [{ ...settled, recordIdentity }],
      });
      expect(Result.isError(refused) ? refused.error.reason : null).toBe(
        CASE_LAW_BATCH_BOUNDS_REASON.INVALID_RECORD,
      );
    }
  });

  test("live decision failures derive one bounded ledger identity across replays", async () => {
    const sourceId = await recordSource();
    const decision = rejectedRecord(92);
    const first = prepareCaseLawIngestionBatch({ decisions: [decision] });
    const replay = prepareCaseLawIngestionBatch({ decisions: [decision] });
    if (Result.isError(first) || Result.isError(replay)) {
      throw new TypeError("fixture batch refused");
    }
    const { corpus } = landingTransfer();
    for (const batch of [first.value, replay.value]) {
      const applied = await applyPrepared({ sourceId, batch, corpus });
      expect(Result.isError(applied) ? applied.error.reason : null).toBe(
        CASE_LAW_BATCH_FAILURE.RECORD_REJECTED,
      );
    }

    // The replay lands on the first run's row: one ledger row, keyed by the
    // captured input's hash because the publisher id is over its bound.
    const rows = await db
      .select({ recordIdentity: caseLawIngestionFailures.recordIdentity })
      .from(caseLawIngestionFailures)
      .where(eq(caseLawIngestionFailures.sourceId, sourceId));
    expect(rows).toHaveLength(1);
    expect(rows.at(0)?.recordIdentity).toMatch(/^input:[0-9a-f]{64}$/u);
  });

  test("unwritten failures outrank rejected records, with no decision identity", async () => {
    const sourceId = await recordSource();
    const batch = prepareCaseLawIngestionBatch({
      records: [sourceRejection(8)],
    });
    if (Result.isError(batch)) {
      throw new TypeError(batch.error.message);
    }
    const { corpus } = landingTransfer();
    const held = await withUnwritableLedger(
      async () => await applyPrepared({ sourceId, batch: batch.value, corpus }),
    );
    expect(Result.isError(held) ? held.error.reason : null).toBe(
      CASE_LAW_BATCH_FAILURE.FAILURE_WRITE,
    );
    expect(await decisionRows(sourceId)).toEqual([]);
    expect(await ledgerRows(sourceId)).toEqual([]);
  });

  test("lease loss outranks a persisted source rejection", async () => {
    const sourceId = await recordSource();
    const batch = prepareCaseLawIngestionBatch({
      records: [{ type: "decision", decision: record(1) }, sourceRejection(9)],
    });
    if (Result.isError(batch)) {
      throw new TypeError(batch.error.message);
    }
    const { corpus } = landingTransfer(async () => await loseLease(sourceId));
    const applied = await applyPrepared({
      sourceId,
      batch: batch.value,
      corpus,
    });
    expect(Result.isError(applied) ? applied.error.reason : null).toBe(
      CASE_LAW_BATCH_FAILURE.LEASE_LOST,
    );
    expect(await ledgerRows(sourceId)).toEqual([{ caseNumber: "Unparsed 9" }]);
    expect(await decisionRows(sourceId)).toEqual(settledRows(1));
  });

  test("a failed pack outranks a persisted source rejection", async () => {
    const sourceId = await recordSource();
    const batch = prepareCaseLawIngestionBatch({
      records: [{ type: "decision", decision: record(1) }, sourceRejection(10)],
    });
    if (Result.isError(batch)) {
      throw new TypeError(batch.error.message);
    }
    const applied = await applyPrepared({
      sourceId,
      batch: batch.value,
      corpus: failingTransfer(),
    });
    expect(Result.isError(applied) ? applied.error.reason : null).toBe(
      CASE_LAW_BATCH_FAILURE.PACK_WRITE,
    );
    expect(await ledgerRows(sourceId)).toEqual([{ caseNumber: "Unparsed 10" }]);
    expect(await decisionRows(sourceId)).toHaveLength(1);
  });

  test("consecutive source rejections do not prevent later records", async () => {
    const sourceId = await recordSource();
    const batch = prepareCaseLawIngestionBatch({
      records: [
        ...Array.from({ length: 10 }, (_, index) => sourceRejection(index)),
        { type: "decision", decision: record(11) },
      ],
    });
    if (Result.isError(batch)) {
      throw new TypeError(batch.error.message);
    }
    const applied = await applyPrepared({
      sourceId,
      batch: batch.value,
      corpus: landingTransfer().corpus,
    });
    if (Result.isOk(applied)) {
      throw new Error("expected recorded source rejections");
    }
    expect(applied.error.reason).toBe(CASE_LAW_BATCH_FAILURE.RECORD_REJECTED);
    expect(applied.error.unsettled).toBe(10);
    expect(applied.error.records.map(({ index }) => index)).toEqual(
      Array.from({ length: 10 }, (_, index) => index),
    );
    expect(applied.error.records.map(({ reason }) => reason)).toEqual(
      Array.from({ length: 10 }, () => CASE_LAW_BATCH_FAILURE.RECORD_REJECTED),
    );
    expect(await ledgerRows(sourceId)).toHaveLength(10);
    expect(await decisionRows(sourceId)).toEqual(settledRows(1));
  });
});

describe("the batch bounds", () => {
  test("rejected records count toward both bounds", () => {
    const rejection = sourceRejection(1);
    const tooMany = prepareCaseLawIngestionBatch({
      records: Array.from(
        { length: CASE_LAW_INGESTION_BATCH_LIMITS.records + 1 },
        () => rejection,
      ),
    });
    expect(Result.isError(tooMany) ? tooMany.error.reason : null).toBe(
      CASE_LAW_BATCH_BOUNDS_REASON.TOO_MANY_RECORDS,
    );
    const tooLarge = prepareCaseLawIngestionBatch({
      records: [
        {
          ...rejection,
          message: "x".repeat(CASE_LAW_INGESTION_BATCH_LIMITS.encodedBytes),
        },
      ],
    });
    expect(Result.isError(tooLarge) ? tooLarge.error.reason : null).toBe(
      CASE_LAW_BATCH_BOUNDS_REASON.RECORD_TOO_LARGE,
    );
  });
  test("a smaller record bound admits exactly the bound and splits the next record", () => {
    const recordLimit = 2;
    const admitted = prepareCaseLawIngestionBatch({
      decisions: records(recordLimit),
      recordLimit,
    });
    expect(Result.isOk(admitted) ? admitted.value.decisions : null).toEqual(
      records(recordLimit),
    );
    const refused = prepareCaseLawIngestionBatch({
      decisions: records(recordLimit + 1),
      recordLimit,
    });
    expect(Result.isError(refused) ? refused.error.reason : null).toBe(
      CASE_LAW_BATCH_BOUNDS_REASON.TOO_MANY_RECORDS,
    );
    expect(
      admitPageDecisions(records(recordLimit + 1), recordLimit).map(
        ({ decisions }) => decisions.map(({ caseNumber }) => caseNumber),
      ),
    ).toEqual([
      records(recordLimit).map(({ caseNumber }) => caseNumber),
      [record(recordLimit + 1).caseNumber],
    ]);
  });

  test(
    "a crawl page over the record bound is applied in bounded batches",
    async () => {
      const sourceId = await crawlSource();
      const { corpus, landed } = landingTransfer();
      const batchRecordLimit = 2;
      const count = batchRecordLimit + 1;

      const applied = await crawlCaller.apply({
        sourceId,
        batchRecordLimit,
        decisions: records(count),
        corpus,
      });

      expect(applied.type).toBe("certified");
      // One pack per bounded batch: the page did not travel as one.
      expect(landed).toHaveLength(2);
      expect(await decisionRows(sourceId)).toEqual(settledRows(count));
      // Both parts were written under the page's one observation.
      const observations = await db
        .selectDistinct({ order: caseLawDecisions.sourceObservationOrder })
        .from(caseLawDecisions)
        .where(eq(caseLawDecisions.sourceId, sourceId));
      expect(observations).toHaveLength(1);
    },
    propertyTestTimeout(120_000),
  );

  test("a page is admitted in parts, and a record over the byte bound is a part of its own", () => {
    const oversized = plainTextIngestionResult({
      ...record(2),
      fulltext: "a".repeat(CASE_LAW_INGESTION_BATCH_LIMITS.encodedBytes + 1),
    });

    const parts = admitPageDecisions([record(1), oversized, record(3)]);

    expect(
      Bun.deepEquals(
        parts.map(({ admission, decisions }) => ({
          admission,
          caseNumbers: decisions.map(({ caseNumber }) => caseNumber),
        })),
        [
          {
            admission: DECISION_ADMISSION.WITHIN_BOUNDS,
            caseNumbers: ["4 As 1/2008"],
          },
          {
            admission: DECISION_ADMISSION.OVERSIZED_RECORD,
            caseNumbers: ["4 As 2/2008"],
          },
          {
            admission: DECISION_ADMISSION.WITHIN_BOUNDS,
            caseNumbers: ["4 As 3/2008"],
          },
        ],
      ),
    ).toBe(true);
    // The same contract refuses it for a prepared batch.
    const refused = prepareCaseLawIngestionBatch({ decisions: [oversized] });
    expect(Result.isError(refused) ? refused.error.reason : null).toBe(
      CASE_LAW_BATCH_BOUNDS_REASON.RECORD_TOO_LARGE,
    );
  });

  test("a binary payload weighs its byte length, as a Buffer or a Uint8Array", async () => {
    await assertProperty(
      "a binary payload weighs its byte length, as a Buffer or a Uint8Array",
      fc.property(fc.uint8Array({ maxLength: 4096 }), (bytes) => {
        const asBuffer = Buffer.from(bytes);
        // The fixture reaches the fault: a Buffer serializes as a JSON array.
        expect(JSON.stringify(asBuffer)).toStartWith('{"type":"Buffer"');
        const measured = (payload: Uint8Array) =>
          encodedIngestionResultBytes(
            plainTextIngestionResult({
              ...record(1),
              sourceRawBytes: payload,
              sourceRawObjects: {
                "document-file": {
                  bytes: payload,
                  contentType: "application/pdf",
                },
              },
            }),
          );
        expect(measured(asBuffer)).toBe(measured(bytes));
        expect(measured(bytes)).toBe(
          measured(new Uint8Array()) + 2 * bytes.length,
        );
      }),
      { numRuns: 100 },
    );

    const payload = Buffer.alloc(8 * 1024 * 1024, 255);
    expect(
      Result.isOk(
        prepareCaseLawIngestionBatch({
          decisions: [
            plainTextIngestionResult({ ...record(1), sourceRawBytes: payload }),
          ],
        }),
      ),
    ).toBe(true);
  });

  test("structure weighs something even when every value is empty", () => {
    const measured = (aliases: number) =>
      encodedIngestionResultBytes(
        plainTextIngestionResult({
          ...record(1),
          sourceDocumentIdAliases: Array.from({ length: aliases }, () => ""),
        }),
      );

    expect(measured(1000) - measured(0)).toBeGreaterThanOrEqual(1000);
  });

  test("a prepared batch refuses what it cannot carry before any write", () => {
    const { records: maxRecords, encodedBytes } =
      CASE_LAW_INGESTION_BATCH_LIMITS;
    const heavy = (n: number, bytes: number): IngestionResult =>
      plainTextIngestionResult({
        ...record(n),
        fulltext: "a".repeat(bytes),
      });
    const refusal = (decisions: readonly IngestionResult[]) => {
      const admitted = prepareCaseLawIngestionBatch({ decisions });
      return Result.isError(admitted)
        ? { reason: admitted.error.reason, index: admitted.error.index }
        : null;
    };

    expect(refusal([])).toEqual({
      reason: CASE_LAW_BATCH_BOUNDS_REASON.EMPTY,
      index: null,
    });
    expect(refusal(records(maxRecords + 1))).toEqual({
      reason: CASE_LAW_BATCH_BOUNDS_REASON.TOO_MANY_RECORDS,
      index: null,
    });
    expect(refusal([record(1), heavy(2, encodedBytes)])).toEqual({
      reason: CASE_LAW_BATCH_BOUNDS_REASON.RECORD_TOO_LARGE,
      index: 1,
    });
    expect(
      refusal([heavy(1, encodedBytes / 2), heavy(2, encodedBytes / 2)]),
    ).toEqual({
      reason: CASE_LAW_BATCH_BOUNDS_REASON.TOO_MANY_BYTES,
      index: null,
    });
    expect(refusal(records(maxRecords))).toBeNull();
  });

  test("records changed after preparation are measured again before any write", async () => {
    const sourceId = await recordSource();
    const decision = record(1);
    const batch = prepared([decision]);

    decision.fulltext = "a".repeat(
      CASE_LAW_INGESTION_BATCH_LIMITS.encodedBytes + 1,
    );
    const applied = await applyPrepared({
      sourceId,
      batch,
      corpus: landingTransfer().corpus,
    });

    expect(Result.isError(applied) ? applied.error.reason : null).toBe(
      CASE_LAW_BATCH_FAILURE.OUT_OF_BOUNDS,
    );
    expect(await decisionRows(sourceId)).toEqual([]);
  });
});

describe("why a batch is not certified", () => {
  test("rejections whose ledger rows are not written name the ledger", async () => {
    const decisions = Array.from({ length: 10 }, (_, n) =>
      rejectedRecord(90 + n),
    );
    const { corpus } = landingTransfer();

    const recordsSourceId = await recordSource();
    const applied = await withUnwritableLedger(
      async () =>
        await applyPrepared({
          sourceId: recordsSourceId,
          batch: prepared(decisions),
          corpus,
        }),
    );
    if (Result.isOk(applied)) {
      throw new Error("expected no receipt");
    }
    expect(applied.error.reason).toBe(CASE_LAW_BATCH_FAILURE.FAILURE_WRITE);
    expect(new Set(applied.error.records.map(({ reason }) => reason))).toEqual(
      new Set([CASE_LAW_BATCH_FAILURE.FAILURE_WRITE]),
    );
    expect(await ledgerRows(recordsSourceId)).toEqual([]);

    // A transient ledger write failure still holds the cursor for retry.
    const crawlSourceId = await crawlSource();
    const held = await withUnwritableLedger(
      async () =>
        await crawlCaller.apply({ sourceId: crawlSourceId, decisions, corpus }),
    );
    expect(held).toEqual({
      type: "held",
      detail: "10 failure record(s) not written; cursor held for retry",
    });
    expect(await sourceCursor(crawlSourceId)).toBeNull();
  });

  test("a transient failure writing a valid record is retryable, never a rejection", async () => {
    const { corpus } = landingTransfer();
    const decisions = [record(1), record(2)];

    const recordsSourceId = await recordSource();
    const applied = await withSerializationFault(
      "decisions",
      async () =>
        await applyPrepared({
          sourceId: recordsSourceId,
          batch: prepared(decisions),
          corpus,
        }),
    );
    if (Result.isOk(applied)) {
      throw new Error("expected no receipt");
    }
    expect(applied.error.reason).toBe(CASE_LAW_BATCH_FAILURE.TRANSIENT);
    // The first transient failure stops the batch: the second record is
    // unreached, never called rejected.
    expect(applied.error.unsettled).toBe(2);
    expect(applied.error.records.map(({ reason }) => reason)).toEqual([
      CASE_LAW_BATCH_FAILURE.TRANSIENT,
    ]);

    const replayed = await applyPrepared({
      sourceId: recordsSourceId,
      batch: prepared(decisions),
      corpus,
    });
    expect(Result.isOk(replayed) ? replayed.value.applied : null).toBe(2);
    expect(await decisionRows(recordsSourceId)).toEqual(settledRows(2));

    // The crawl holds its cursor too, and reads the page again.
    const crawlSourceId = await crawlSource();
    const crawled = await withSerializationFault(
      "decisions",
      async () =>
        await crawlCaller.apply({ sourceId: crawlSourceId, decisions, corpus }),
    );
    expect(crawled).toEqual({
      type: "held",
      detail: expect.stringContaining("cursor held for retry"),
    });
    expect(await sourceCursor(crawlSourceId)).toBeNull();
    expect(
      (await crawlCaller.apply({ sourceId: crawlSourceId, decisions, corpus }))
        .type,
    ).toBe("certified");
    expect(await decisionRows(crawlSourceId)).toEqual(settledRows(2));
  });

  test("rejection runs still reach later valid records", async () => {
    const sourceId = await recordSource();
    const decisions = [
      ...Array.from({ length: 10 }, (_, n) => rejectedRecord(70 + n)),
      record(1),
      record(2),
    ];

    const applied = await applyPrepared({
      sourceId,
      batch: prepared(decisions),
      corpus: landingTransfer().corpus,
    });

    if (Result.isOk(applied)) {
      throw new Error("expected no receipt");
    }
    expect(applied.error.reason).toBe(CASE_LAW_BATCH_FAILURE.RECORD_REJECTED);
    expect(applied.error.unsettled).toBe(10);
    expect(await ledgerRows(sourceId)).toHaveLength(10);
    expect(await decisionRows(sourceId)).toEqual(settledRows(2));

    // A streak that ends on the last record leaves nothing unreached.
    const rejectedOnlySourceId = await recordSource();
    const rejectedOnly = await applyPrepared({
      sourceId: rejectedOnlySourceId,
      batch: prepared(decisions.slice(0, 10)),
      corpus: landingTransfer().corpus,
    });
    expect(
      Result.isError(rejectedOnly) ? rejectedOnly.error.reason : null,
    ).toBe(CASE_LAW_BATCH_FAILURE.RECORD_REJECTED);
  });

  test("an unclassified fault renewing the lease holds the batch before any write", async () => {
    const sourceId = await recordSource();
    const decisions = [record(1), record(2)];
    const { corpus } = landingTransfer();
    const sourceLease = await leaseFor(sourceId);

    const applied = await applyCaseLawIngestionBatch({
      batch: prepared(decisions),
      sourceLease: {
        ...sourceLease,
        beforeDatabaseMark: async () => {
          await Promise.resolve();
          throw new Error("lease store unreachable");
        },
      },
      scopedDb,
      signal: new AbortController().signal,
      refresh: DECISION_REFRESH.WHEN_SOURCE_CHANGED,
      corpus,
    });
    await sourceLease.release();

    if (Result.isOk(applied)) {
      throw new Error("expected no receipt");
    }
    expect(applied.error.reason).toBe(CASE_LAW_BATCH_FAILURE.UNCLASSIFIED);
    expect(applied.error.unsettled).toBe(2);
    expect(await decisionRows(sourceId)).toEqual([]);

    const replayed = await applyPrepared({
      sourceId,
      batch: prepared(decisions),
      corpus,
    });
    expect(Result.isOk(replayed) ? replayed.value.applied : null).toBe(2);
  });

  test("a queued payload the pack did not answer for has not settled", () => {
    const settlement = processResultForCorpusOutcome(undefined, {
      decisionId: createSafeId<"caseLawDecision">(),
    });

    expect(settlement).toEqual({
      status: PROCESS_DECISION_STATUS.RETRYABLE,
      inserted: true,
      reason: PROCESS_DECISION_RETRY_REASON.CORPUS_WRITE,
    });
  });
});

describe("a decision a writer cannot project into every generation", () => {
  test("holds the crawl's cursor, and lands when the page is read again", async () => {
    const known = {
      family: "case_law",
      generation: "case_law_v5",
      cluster: "q09",
      manifestDigest: corpusIndexManifestDigest(
        CORPUS_INDEX_MANIFESTS.case_law_v5,
      ),
      status: "building",
    } as const;
    // A generation a newer release registered: this process has no manifest.
    const unknown = {
      family: "case_law",
      generation: "case_law_v99",
      cluster: "q09",
      manifestDigest: "f".repeat(64),
      status: "building",
    } as const;
    await db.insert(corpusIndexGenerations).values(known);
    try {
      const sourceId = await crawlSource();
      const decisions = [record(1)];
      const { corpus } = landingTransfer();
      expect(
        (await crawlCaller.apply({ sourceId, decisions, corpus })).type,
      ).toBe("certified");
      const cursor = await sourceCursor(sourceId);
      const settled = await decisionRows(sourceId);

      await db.insert(corpusIndexGenerations).values(unknown);
      const held = await crawlCaller.apply({ sourceId, decisions, corpus });

      expect(held).toEqual({
        type: "held",
        detail: expect.stringContaining(
          "cursor held for retry: [CorpusIndexGenerationUnknownError]",
        ),
      });
      expect(await sourceCursor(sourceId)).toBe(cursor);
      expect(await decisionRows(sourceId)).toEqual(settled);

      // Once no writer is asked for a generation it does not know, the same
      // page is read again and the existing row settles as before.
      await db
        .update(corpusIndexGenerations)
        .set({ status: "retired" })
        .where(eq(corpusIndexGenerations.generation, unknown.generation));
      expect(
        (await crawlCaller.apply({ sourceId, decisions, corpus })).type,
      ).toBe("certified");
      expect(await sourceCursor(sourceId)).not.toBe(cursor);
      expect(await decisionRows(sourceId)).toEqual(settledRows(1));
    } finally {
      await db
        .delete(corpusIndexProjectionStates)
        .where(eq(corpusIndexProjectionStates.family, "case_law"));
      await db
        .delete(corpusIndexGenerations)
        .where(eq(corpusIndexGenerations.family, "case_law"));
    }
  });
});
