import { panic, Result } from "better-result";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { and, eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import * as v from "valibot";

/**
 * Erasing a decision's raw objects: everything it owns goes, nothing another
 * decision names goes with it, and no write, retry or leftover of the older
 * source-wide layout brings any of it back.
 *
 * The store is a fake S3 speaking the wire protocol, and every assertion is
 * about the keys it holds, so a key format drifting between writer and
 * eraser is what these tests catch rather than what they assume away.
 */
import { plCourtsAdapter } from "@stll/case-law-adapters/pl-courts";
import {
  absentDecisionTextFields,
  TEXT_ABSENCE_REASON,
} from "@stll/case-law-ingestion-core/decision-text";
import {
  ADAPTER_KEYS,
  IMPORT_SOURCE_KEYS,
} from "@stll/case-law-ingestion-core/ingestion-constants";
import {
  decodeSourceRawEnvelopeObjects,
  EMPTY_AST,
  encodeSourceRawEnvelope,
  SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
} from "@stll/case-law-ingestion-core/ingestion-types";
import { plainTextIngestionResult } from "@stll/case-law-ingestion-core/plain-text-assembly";
import { getPublisherRequestGate } from "@stll/case-law-ingestion-core/publisher-request-gate-hook";
import { DECISION_IDENTIFIER_TYPES } from "@stll/legal-ast/decision-identifier";
import type { Block, DocumentAst } from "@stll/legal-ast/document-ast";
import { createSha256 } from "@stll/sha256/node";

import { authRelationsPart } from "@/api/db/auth-schema";
import type { ScopedDb } from "@/api/db/safe-db";
import {
  CASE_LAW_CORPUS_UPLOAD_INTENT_STATUS,
  CASE_LAW_DECISION_ALIAS_PAIR_KIND,
  caseLawCorpusPackRefs,
  caseLawCorpusTombstones,
  caseLawCorpusUploadIntents,
  caseLawDecisionAliases,
  caseLawDecisions,
  caseLawDecisionSourceIdentities,
  caseLawDecisionSupplements,
  caseLawHeldDecisionAttachments,
  caseLawIndexJobs,
  caseLawIsirAttachmentRaw,
  caseLawRawSweeps,
  caseLawSavedStates,
  caseLawSources,
  corpusAddressHolds,
  relations,
  schedulerJobs,
} from "@/api/db/schema";
import { envBase } from "@/api/env-base";
import { redactCaseLawDecision } from "@/api/handlers/case-law/erasure";
import { processDecision } from "@/api/handlers/case-law/ingestion/pipeline/decision";
import {
  sourceContractForAdapter,
  type SourceContractResolver,
} from "@/api/handlers/case-law/ingestion/pipeline/source-contract";
import { DECISION_REFRESH } from "@/api/handlers/case-law/ingestion/pipeline/types";
import { reconcilePublisherRemovals } from "@/api/handlers/case-law/ingestion/removal-reconciliation";
import {
  countReplayability,
  replayCaseLawSource,
  replayReadmissionInputPredicate,
} from "@/api/handlers/case-law/ingestion/replay";
import { REMOVAL_RECONCILIATION_CONFIG_KEY } from "@/api/handlers/case-law/ingestion/source-controls";
import { redactCaseLawDecisionWithSupplementHolders } from "@/api/handlers/case-law/ingestion/supplement-erasure";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { runExclusiveCitationGraphTransaction } from "@/api/lib/case-law/citation-graph-transaction";
import { legacyTrustedUsaCourts } from "@/api/lib/case-law/decision-court-identity";
import { analysisSentinel } from "@/api/lib/case-law/stored-analysis";
import {
  censusCaseLawRawObjectsPage,
  RAW_CENSUS_MODE,
  RAW_ORPHAN_GRACE_MS,
} from "@/api/lib/legal-search/case-law-raw-census";
import type { AskedRawKeyColumn } from "@/api/lib/legal-search/case-law-raw-key-columns";
import {
  RAW_LAYOUT_MODE,
  reconcileCaseLawRawLayoutPage,
} from "@/api/lib/legal-search/case-law-raw-layout";
import {
  LEGACY_RAW_SWEEP_MODE,
  legacyRawSweepRefusalLines,
  sweepCaseLawLegacyRawSource,
} from "@/api/lib/legal-search/case-law-raw-legacy";
import {
  enqueueCaseLawRawSweepTx,
  reconcileCaseLawRawSweeps,
} from "@/api/lib/legal-search/case-law-raw-sweeps";
import { acquireCaseLawSourceIngestionLease } from "@/api/lib/legal-search/case-law-source-ingestion-lease";
import {
  type CollectionDocumentPart,
  collectionDocumentPartSchema,
} from "@/api/lib/legal-search/collection-document-part";
import { lockActiveCorpusProjectionSourceTx } from "@/api/lib/legal-search/corpus-index-projection-desired-state";
import { formatCorpusLocation } from "@/api/lib/legal-search/corpus-location";
import { corpusKeys } from "@/api/lib/legal-search/corpus-storage";
import type { HeldDecisionAttachment } from "@/api/lib/legal-search/held-decision-attachment";
import {
  RAW_SOURCE_FAMILY,
  rawDocumentPrefix,
} from "@/api/lib/legal-search/raw-source-storage";
import { logger } from "@/api/lib/observability/logger";
import { DueSlot } from "@/api/lib/scheduler/due-slot";
import { createReconcileCaseLawRawRowsTask } from "@/api/lib/scheduler/tasks/case-law-raw-storage";
import type { SchedulerTaskContext } from "@/api/lib/scheduler/types";
import {
  applyRepublishedDecisionBatch,
  reverseRepublishedDecisionBatch,
} from "@/api/scripts/link-republished-decisions-plan";
import { DAMAGED_PAYLOADS } from "@/api/tests/helpers/damaged-payload";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import type { FakeS3 } from "@/api/tests/helpers/fake-s3";
import { createLeasedSchedulerJobFixture } from "@/api/tests/helpers/leased-scheduler-job";
import { publisherRemovalProbe } from "@/api/tests/helpers/publisher-removal-probe";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  interruptedScopedDb,
  testTransaction,
} from "@/api/tests/helpers/test-transaction";
import {
  createIngestionRoleScopedDb,
  createTestPglite,
} from "@/api/tests/pglite-test-db";

import {
  DOCUMENT_REMOVAL,
  withdrawCaseLawDecisionDocument,
} from "./withdraw-document";

const connect = (client: Awaited<ReturnType<typeof createTestPglite>>) =>
  drizzle({ client, relations: { ...relations, ...authRelationsPart } });

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof connect>;
let scopedDb: ScopedDb;
let fake: FakeS3;

beforeAll(async () => {
  client = await createTestPglite();
  db = connect(client);
  scopedDb = createIngestionRoleScopedDb(db);
}, 120_000);

afterAll(async () => {
  await client.close();
});

beforeEach(async () => {
  fake = startFakeS3();
  await db.delete(caseLawRawSweeps).where(sql`true`);
});

afterEach(() => {
  fake.stop();
});

const signal = () => AbortSignal.timeout(30_000);
const bucketId = (key: string): string => `${envBase.S3_BUCKET}/${key}`;
const stored = (key: string): boolean => fake.objects.has(bucketId(key));
/**
 * Keys of every stored object whose bytes contain the text: whatever layout
 * a payload was written in, if it still holds a decision's words it is
 * found.
 */
const holding = (text: string): string[] =>
  [...fake.objects.entries()]
    .filter(([, { bytes }]) => new TextDecoder().decode(bytes).includes(text))
    .map(([id]) => id);
const bytesOf = (text: string) => new TextEncoder().encode(text);
const sha256 = (data: Uint8Array | string): string =>
  createSha256().update(data).digest("hex");

const createSource = async (): Promise<SafeId<"caseLawSource">> => {
  const sourceId = createSafeId<"caseLawSource">();
  await db.insert(caseLawSources).values({
    id: sourceId,
    adapterKey: `raw-erasure-${sourceId}`,
    name: "raw erasure fixture",
  });
  return sourceId;
};

const prefixOf = (
  sourceId: SafeId<"caseLawSource">,
  decisionId: SafeId<"caseLawDecision">,
): string =>
  rawDocumentPrefix({
    family: RAW_SOURCE_FAMILY.CASE_LAW,
    sourceId,
    documentId: decisionId,
  });

const keysUnder = (prefix: string): string[] =>
  [...fake.objects.keys()]
    .filter((id) => id.startsWith(bucketId(prefix)))
    .map((id) => id.slice(envBase.S3_BUCKET.length + 1));

type ObserveOptions = {
  sourceId: SafeId<"caseLawSource">;
  caseNumber: string;
  /** Omitted for a source keyed on case number and language. */
  sourceDocumentId?: string;
  listing: string;
  /** The publisher's file; omitted for a decision served as text only. */
  file?: string;
  order: bigint;
  resolveSourceContract?: SourceContractResolver;
};

/** One observation of a decision, as a crawl feeds it. */
const observe = async ({
  sourceId,
  caseNumber,
  sourceDocumentId,
  listing,
  file,
  order,
  resolveSourceContract,
}: ObserveOptions) =>
  (
    await processDecision(
      {
        input: plainTextIngestionResult({
          caseNumber,
          ...(sourceDocumentId === undefined ? {} : { sourceDocumentId }),
          court: "Ústavný súd Slovenskej republiky",
          country: "SVK",
          language: "sk",
          fulltext: "Rozhodnutie o veci samej.",
          metadata: {},
          textFields: absentDecisionTextFields(
            TEXT_ABSENCE_REASON.NOT_PUBLISHED,
          ),
          rawHash: sha256(`${listing}|${file ?? ""}`),
          documentAst: EMPTY_AST,
          sourceRaw: encodeSourceRawEnvelope({ listing }),
          ...(file === undefined
            ? {}
            : {
                sourceRawObjects: {
                  "document-file": {
                    bytes: bytesOf(file),
                    contentType: "application/pdf",
                  },
                },
              }),
          sourceRawContentType: SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
        }),
        sourceId,
        scopedDb,
        observedAt: new Date(),
        observationOrder: order,
        refresh: DECISION_REFRESH.ALWAYS,
      },
      resolveSourceContract,
    )
  ).unwrap();

const rowOf = async (decisionId: SafeId<"caseLawDecision">) =>
  (
    await db
      .select({
        sourceRawS3Key: caseLawDecisions.sourceRawS3Key,
        redactedAt: caseLawDecisions.redactedAt,
      })
      .from(caseLawDecisions)
      .where(eq(caseLawDecisions.id, decisionId))
  ).at(0);

const decisionIdOf = async (
  sourceId: SafeId<"caseLawSource">,
  caseNumber: string,
): Promise<SafeId<"caseLawDecision">> => {
  const row = (
    await db
      .select({ id: caseLawDecisions.id })
      .from(caseLawDecisions)
      .where(
        sql`${caseLawDecisions.sourceId} = ${sourceId} AND ${caseLawDecisions.caseNumber} = ${caseNumber}`,
      )
  ).at(0);
  if (row === undefined) {
    throw new Error(`no decision ${caseNumber}`);
  }
  return row.id;
};

/** Every key a decision names: its pointer, and each file its payload names. */
const namedBy = async (
  decisionId: SafeId<"caseLawDecision">,
): Promise<string[]> => {
  const pointer = (await rowOf(decisionId))?.sourceRawS3Key ?? null;
  if (pointer === null) {
    return [];
  }
  const payload = fake.objects.get(bucketId(pointer));
  const files =
    payload === undefined
      ? []
      : Object.values(
          decodeSourceRawEnvelopeObjects(
            new TextDecoder().decode(payload.bytes),
          ),
        ).map(({ location }) => location);
  return [pointer, ...files];
};

const redact = async (decisionId: SafeId<"caseLawDecision">) => {
  const outcome = await redactCaseLawDecision({
    reason: "takedown",
    decisionId,
    scopedDb,
  });
  if (Result.isError(outcome)) {
    throw outcome.error;
  }
  return outcome.value;
};

/** Every entry due now, including those not yet past their settle time. */
const drainSweeps = async (): Promise<void> => {
  await db
    .update(caseLawRawSweeps)
    .set({
      nextAttemptAt: sql`now() - interval '1 second'`,
      settleAfter: sql`now() - interval '1 second'`,
    })
    .where(sql`true`);
  await reconcileCaseLawRawSweeps({
    scopedDb,
    limit: 100,
    signal: signal(),
  });
};

let linkedSources:
  | {
      canonicalSource: SafeId<"caseLawSource">;
      republisherSource: SafeId<"caseLawSource">;
    }
  | undefined;

const seedLinkedPair = async () => {
  if (linkedSources === undefined) {
    linkedSources = {
      canonicalSource: createSafeId<"caseLawSource">(),
      republisherSource: createSafeId<"caseLawSource">(),
    };
    await db.insert(caseLawSources).values([
      {
        id: linkedSources.canonicalSource,
        adapterKey: ADAPTER_KEYS.PL_TK,
        name: "Raw owner court fixture",
      },
      {
        id: linkedSources.republisherSource,
        adapterKey: ADAPTER_KEYS.PL_COURTS,
        name: "Raw owner republisher fixture",
      },
    ]);
  }
  const { canonicalSource, republisherSource } = linkedSources;
  const canonicalId = createSafeId<"caseLawDecision">();
  const retiredId = createSafeId<"caseLawDecision">();
  const common = {
    country: "POL",
    court: "Trybunał Konstytucyjny",
    language: "pl",
    caseNumber: "K 1/26",
    // The pair's own ruling identity: linking accepts only an exclusive match.
    docketFamilyKey: `k:${canonicalId}`,
    decisionDate: "2026-01-01",
    decisionType: "wyrok",
  };
  await db.insert(caseLawDecisions).values([
    {
      ...common,
      id: canonicalId,
      sourceId: canonicalSource,
      sourceDocumentId: canonicalId,
      fulltext: "canonical retained payload",
    },
    {
      ...common,
      id: retiredId,
      sourceId: republisherSource,
      sourceDocumentId: retiredId,
      fulltext: "retired retained payload",
    },
  ]);
  await db.insert(caseLawDecisionSourceIdentities).values([
    {
      sourceId: canonicalSource,
      sourceDocumentId: canonicalId,
      decisionId: canonicalId,
    },
    {
      sourceId: republisherSource,
      sourceDocumentId: retiredId,
      decisionId: retiredId,
    },
  ]);
  await runExclusiveCitationGraphTransaction(
    db.transaction.bind(db),
    async (tx) =>
      await applyRepublishedDecisionBatch(
        tx,
        { type: "republished" },
        [
          {
            canonical: { id: canonicalId },
            duplicate: { id: retiredId },
          },
        ],
        async () => undefined,
      ),
  );
  return { canonicalId, canonicalSource, retiredId, republisherSource };
};

test("erasing a canonical decision removes raw objects under both original owners", async () => {
  const { canonicalId, canonicalSource, retiredId, republisherSource } =
    await seedLinkedPair();
  const canonicalKey = `${prefixOf(canonicalSource, canonicalId)}payloads/canonical`;
  const retiredKey = `${prefixOf(republisherSource, retiredId)}payloads/retired`;
  fake.put(envBase.S3_BUCKET, canonicalKey, "canonical");
  fake.put(envBase.S3_BUCKET, retiredKey, "retired");

  await redact(canonicalId);
  await drainSweeps();

  expect(stored(canonicalKey)).toBe(false);
  expect(stored(retiredKey)).toBe(false);
  expect(
    await db
      .select({ id: caseLawDecisions.id, fulltext: caseLawDecisions.fulltext })
      .from(caseLawDecisions)
      .where(sql`${caseLawDecisions.id} IN (${canonicalId}, ${retiredId})`),
  ).toEqual(
    expect.arrayContaining([
      { id: canonicalId, fulltext: null },
      { id: retiredId, fulltext: null },
    ]),
  );

  const reverseOutcome = await runExclusiveCitationGraphTransaction(
    db.transaction.bind(db),
    async (tx) =>
      await reverseRepublishedDecisionBatch(
        tx,
        CASE_LAW_DECISION_ALIAS_PAIR_KIND.republished,
        {
          type: "pairs",
          pairs: [
            {
              canonical: { id: canonicalId },
              duplicate: { id: retiredId },
            },
          ],
        },
        async () => undefined,
      ),
  );
  expect(reverseOutcome).toEqual([{ type: "refused_erased", retiredId }]);
  expect(
    await db
      .select()
      .from(caseLawDecisionAliases)
      .where(eq(caseLawDecisionAliases.retiredDecisionId, retiredId)),
  ).toEqual([
    expect.objectContaining({
      canonicalDecisionId: canonicalId,
      retiredDecisionId: retiredId,
    }),
  ]);
  expect(
    await db
      .select({ decisionId: caseLawDecisionSourceIdentities.decisionId })
      .from(caseLawDecisionSourceIdentities)
      .where(
        and(
          eq(caseLawDecisionSourceIdentities.sourceId, republisherSource),
          eq(caseLawDecisionSourceIdentities.sourceDocumentId, retiredId),
        ),
      ),
  ).toEqual([{ decisionId: canonicalId }]);
});

test("erasing a retired decision removes the canonical and retired copies", async () => {
  const { canonicalId, canonicalSource, retiredId, republisherSource } =
    await seedLinkedPair();
  const canonicalKey = `${prefixOf(canonicalSource, canonicalId)}payloads/canonical`;
  const retiredKey = `${prefixOf(republisherSource, retiredId)}payloads/retired`;
  fake.put(envBase.S3_BUCKET, canonicalKey, "canonical");
  fake.put(envBase.S3_BUCKET, retiredKey, "retired");

  const outcome = await redact(retiredId);
  await drainSweeps();

  expect(outcome.type).toBe("redacted");
  expect(stored(canonicalKey)).toBe(false);
  expect(stored(retiredKey)).toBe(false);
  expect(
    await db
      .select({ id: caseLawDecisions.id, fulltext: caseLawDecisions.fulltext })
      .from(caseLawDecisions)
      .where(sql`${caseLawDecisions.id} IN (${canonicalId}, ${retiredId})`),
  ).toEqual(
    expect.arrayContaining([
      { id: canonicalId, fulltext: null },
      { id: retiredId, fulltext: null },
    ]),
  );
});

test("a retired decision address acquires its canonical holder claim", async () => {
  const { canonicalId, retiredId } = await seedLinkedPair();
  await db.delete(caseLawDecisions).where(eq(caseLawDecisions.id, retiredId));
  expect(await rowOf(retiredId)).toBeUndefined();
  const result = await redactCaseLawDecisionWithSupplementHolders({
    reason: "takedown",
    decisionId: retiredId,
    scopedDb,
    leaseWaitMs: 0,
  });
  expect(result.unwrap()).toMatchObject({
    redaction: { type: "redacted" },
    holders: [],
  });
  expect((await rowOf(canonicalId))?.redactedAt).not.toBeNull();
});

test("erasing through a retired id whose row is gone still erases its canonical group", async () => {
  const { canonicalId, canonicalSource, retiredId } = await seedLinkedPair();
  const canonicalKey = `${prefixOf(canonicalSource, canonicalId)}payloads/canonical`;
  fake.put(envBase.S3_BUCKET, canonicalKey, "canonical");
  await db.delete(caseLawDecisions).where(eq(caseLawDecisions.id, retiredId));

  const outcome = await redact(retiredId);
  await drainSweeps();

  expect(outcome.type).toBe("redacted");
  expect(stored(canonicalKey)).toBe(false);
  expect(await rowOf(canonicalId)).toEqual(
    expect.objectContaining({ redactedAt: expect.any(Date) }),
  );
});

test("erasing an unknown decision remains missing", async () => {
  expect(await redact(createSafeId<"caseLawDecision">())).toEqual({
    type: "not-found",
  });
});

const withdrawGroup = async (
  decisionId: SafeId<"caseLawDecision">,
  run = scopedDb,
) =>
  (
    await withdrawCaseLawDecisionDocument({
      decisionId,
      scopedDb: run,
      removal: DOCUMENT_REMOVAL.SUPPLEMENT_ERASED,
      reason: "Supplement withdrawn",
      sendDeletes: async () => await Promise.resolve([]),
    })
  ).unwrap();

test.each(["withdrawal", "erasure"] as const)(
  "%s skips a missing retired row on both runs",
  async (event) => {
    const { canonicalId, canonicalSource, retiredId } = await seedLinkedPair();
    const goneId = createSafeId<"caseLawDecision">();
    await db.insert(caseLawDecisions).values({
      id: goneId,
      sourceId: canonicalSource,
      country: "POL",
      court: "Trybunał Konstytucyjny",
      language: "pl",
      caseNumber: "K 2/26",
    });
    await db.insert(caseLawDecisionAliases).values({
      retiredDecisionId: goneId,
      canonicalDecisionId: canonicalId,
      pairKind: CASE_LAW_DECISION_ALIAS_PAIR_KIND.republished,
    });
    await db.delete(caseLawDecisions).where(eq(caseLawDecisions.id, goneId));

    for (const attempt of [1, 2]) {
      const outcome =
        event === "withdrawal"
          ? await withdrawGroup(canonicalId)
          : await redact(canonicalId);
      expect(outcome.type, String(attempt)).toBe(
        event === "withdrawal" ? "withdrawn" : "redacted",
      );
      expect(
        await db
          .select({
            id: caseLawDecisions.id,
            fulltext: caseLawDecisions.fulltext,
          })
          .from(caseLawDecisions)
          .where(sql`${caseLawDecisions.id} IN (${canonicalId}, ${retiredId})`),
      ).toEqual(
        expect.arrayContaining([
          { id: canonicalId, fulltext: null },
          { id: retiredId, fulltext: null },
        ]),
      );
    }
  },
);

test("withdrawal retries when a retired address moves after the mark", async () => {
  const { canonicalId, retiredId } = await seedLinkedPair();
  const { textKey } = corpusKeys({
    documentId: retiredId,
    jurisdiction: "POL",
    contentHash: sha256("replacement"),
  });
  const interrupted = interruptedScopedDb(scopedDb, {
    nth: 2,
    between: async () => {
      await db
        .update(caseLawDecisions)
        .set({ textS3Key: textKey })
        .where(eq(caseLawDecisions.id, retiredId));
    },
  });
  expect((await withdrawGroup(canonicalId, interrupted)).type).toBe(
    "superseded",
  );
  expect(
    await db
      .select()
      .from(caseLawDecisions)
      .where(eq(caseLawDecisions.id, retiredId)),
  ).toMatchObject([{ textS3Key: textKey }]);
  expect((await withdrawGroup(canonicalId)).type).toBe("withdrawn");
  expect(
    await db
      .select()
      .from(corpusAddressHolds)
      .where(eq(corpusAddressHolds.address, textKey)),
  ).toHaveLength(1);
});

test("withdrawn retired members stay outside replay and readmission with retained raw", async () => {
  const { canonicalId, retiredId, republisherSource } = await seedLinkedPair();
  const sourceRawS3Key = `${prefixOf(republisherSource, retiredId)}payloads/retired`;
  await db
    .update(caseLawDecisions)
    .set({ sourceRawS3Key })
    .where(eq(caseLawDecisions.id, retiredId));
  expect((await withdrawGroup(canonicalId)).type).toBe("withdrawn");
  const read = async () =>
    await db
      .select()
      .from(caseLawDecisions)
      .where(eq(caseLawDecisions.id, retiredId));
  const before = await read();
  expect(before.at(0)).toMatchObject({
    sourceRawS3Key,
    fulltext: null,
    textWithdrawnAt: null,
  });
  const scope = { type: "decision", decisionId: retiredId } as const;
  const options = {
    scopedDb,
    sourceId: republisherSource,
    scope,
    bound: { type: "all" },
  } as const;
  const sourceLease =
    (await acquireCaseLawSourceIngestionLease({
      scopedDb,
      sourceId: republisherSource,
    })) ?? panic("Expected a free replay source");
  try {
    expect(
      await replayCaseLawSource({
        ...options,
        adapter: plCourtsAdapter,
        sourceLease,
        fieldPreview: false,
        pageSize: 1,
        readStoredRaw: () => panic("A retired member has no replay input"),
      }),
    ).toMatchObject({ type: "ran", report: { visited: 0 } });
  } finally {
    await sourceLease.release();
  }
  expect(await countReplayability({ ...options, after: null })).toMatchObject({
    type: "split",
    storedLocally: 0,
    needsRefetch: 0,
  });
  const readmitted = await db
    .select({ id: caseLawDecisions.id })
    .from(caseLawDecisions)
    .where(
      and(
        eq(caseLawDecisions.id, retiredId),
        replayReadmissionInputPredicate(2),
      ),
    );
  expect(readmitted).toHaveLength(0);
  expect(await read()).toEqual(before);
});

test("withdrawal empties retired payloads and fences their objects", async () => {
  const { canonicalId, retiredId } = await seedLinkedPair();
  const { textKey, sectionsKey, astKey } = corpusKeys({
    documentId: retiredId,
    jurisdiction: "POL",
    contentHash: sha256("retired"),
  });
  const packed = formatCorpusLocation({
    type: "packed",
    packKey: "case-law/packs/retired.stlpack",
    offset: 0,
    length: 10,
    sha256: sha256("packed"),
  });
  await db
    .update(caseLawDecisions)
    .set({
      textS3Key: textKey,
      normalizedS3Key: sectionsKey,
      astS3Key: packed,
      documentAst: EMPTY_AST,
      sections: [{ index: 0, type: "ruling", text: "Orzeczenie", title: null }],
      analysis: analysisSentinel(sha256("analysis"), new Date("2026-09-01")),
    })
    .where(eq(caseLawDecisions.id, retiredId));
  await db.insert(caseLawCorpusUploadIntents).values({
    decisionId: retiredId,
    textS3Key: textKey,
    normalizedS3Key: sectionsKey,
    astS3Key: astKey,
    leaseExpiresAt: new Date("2031-01-01"),
  });
  for (const attempt of [1, 2]) {
    expect((await withdrawGroup(canonicalId)).type, String(attempt)).toBe(
      "withdrawn",
    );
    expect(
      await db
        .select()
        .from(caseLawDecisions)
        .where(eq(caseLawDecisions.id, retiredId)),
    ).toMatchObject([
      {
        fulltext: null,
        sections: null,
        documentAst: null,
        analysis: null,
        textS3Key: null,
        normalizedS3Key: null,
        astS3Key: null,
      },
    ]);
    expect(
      await db
        .select()
        .from(caseLawCorpusUploadIntents)
        .where(eq(caseLawCorpusUploadIntents.decisionId, retiredId)),
    ).toMatchObject([{ status: CASE_LAW_CORPUS_UPLOAD_INTENT_STATUS.CLEANUP }]);
    expect(
      await db
        .select()
        .from(caseLawCorpusTombstones)
        .where(eq(caseLawCorpusTombstones.decisionId, retiredId)),
    ).toMatchObject([{ location: packed }]);
    expect(
      (await db.select().from(corpusAddressHolds)).map((row) => row.address),
    ).toEqual(expect.arrayContaining([textKey, sectionsKey]));
  }
});
test("a linked decision whose projection lock fails leaves every decision unredacted", async () => {
  const { canonicalId, retiredId } = await seedLinkedPair();
  const lockFailure = new Error("projection source lock failed");

  const outcome = await redactCaseLawDecision({
    reason: "takedown",
    decisionId: canonicalId,
    scopedDb,
    lockSource: async (tx, subject) =>
      subject.entityId === retiredId
        ? await Promise.reject(lockFailure)
        : await lockActiveCorpusProjectionSourceTx(tx, subject),
  });

  expect(Result.isError(outcome)).toBe(true);
  expect(
    await db
      .select({
        id: caseLawDecisions.id,
        fulltext: caseLawDecisions.fulltext,
        redactedAt: caseLawDecisions.redactedAt,
      })
      .from(caseLawDecisions)
      .where(sql`${caseLawDecisions.id} IN (${canonicalId}, ${retiredId})`),
  ).toEqual(
    expect.arrayContaining([
      {
        id: canonicalId,
        fulltext: "canonical retained payload",
        redactedAt: null,
      },
      { id: retiredId, fulltext: "retired retained payload", redactedAt: null },
    ]),
  );
});

type LegacyDecision = {
  decisionId: SafeId<"caseLawDecision">;
  payloadKey: string;
  fileKey: string;
};

/**
 * A decision stored the way every decision was before raw keys were per
 * decision: its envelope and its file under their digests, directly under
 * the source, where another decision served the same bytes names the same
 * objects.
 */
const legacyDecision = async ({
  sourceId,
  caseNumber,
  listing,
  file,
}: {
  sourceId: SafeId<"caseLawSource">;
  caseNumber: string;
  listing: string;
  file: string;
}): Promise<LegacyDecision> => {
  const fileBytes = bytesOf(file);
  const fileKey = `case-law/raw/${sourceId}/${sha256(fileBytes)}`;
  fake.put(envBase.S3_BUCKET, fileKey, fileBytes, "application/pdf");
  const envelope = encodeSourceRawEnvelope(
    { listing },
    {
      "document-file": {
        location: fileKey,
        sha256: sha256(fileBytes),
        contentType: "application/pdf",
        byteLength: fileBytes.byteLength,
      },
    },
  );
  const payloadKey = `case-law/raw/${sourceId}/${sha256(envelope)}`;
  fake.put(
    envBase.S3_BUCKET,
    payloadKey,
    envelope,
    SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
  );
  const decisionId = createSafeId<"caseLawDecision">();
  await db.insert(caseLawDecisions).values({
    id: decisionId,
    sourceId,
    caseNumber,
    court: "Ústavný súd Slovenskej republiky",
    country: "SVK",
    language: "sk",
    fulltext: "Rozhodnutie.",
    contentHash: sha256(caseNumber),
    sourceRawS3Key: payloadKey,
    sourceRawContentType: SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
  });
  return { decisionId, payloadKey, fileKey };
};

const openSweeps = async () =>
  (
    await db.select({ id: caseLawRawSweeps.decisionId }).from(caseLawRawSweeps)
  ).map(({ id }) => id);

const sweepLegacy = async (sourceId: SafeId<"caseLawSource">) =>
  await sweepCaseLawLegacyRawSource({
    scopedDb,
    sourceId,
    mode: LEGACY_RAW_SWEEP_MODE.APPLY,
    signal: signal(),
  });

const migrateSource = async (sourceId: SafeId<"caseLawSource">) =>
  await reconcileCaseLawRawLayoutPage({
    scopedDb,
    cursor: null,
    limit: 1000,
    mode: RAW_LAYOUT_MODE.APPLY,
    sourceId,
    signal: signal(),
  });

describe("erasing one decision's raw objects", () => {
  test.each([
    {
      name: "the same file and envelope",
      fileA: "%PDF same",
      fileB: "%PDF same",
    },
    {
      name: "the same envelope and no file",
      fileA: undefined,
      fileB: undefined,
    },
    { name: "different files", fileA: "%PDF a", fileB: "%PDF b" },
  ])(
    "leaves every object another decision names, when both were served $name",
    async ({ fileA, fileB }) => {
      const sourceId = await createSource();
      await observe({
        sourceId,
        caseNumber: "I. ÚS 1/2026",
        sourceDocumentId: "a",
        listing: "{}",
        ...(fileA === undefined ? {} : { file: fileA }),
        order: 1n,
      });
      await observe({
        sourceId,
        caseNumber: "I. ÚS 2/2026",
        sourceDocumentId: "b",
        listing: "{}",
        ...(fileB === undefined ? {} : { file: fileB }),
        order: 2n,
      });
      const a = await decisionIdOf(sourceId, "I. ÚS 1/2026");
      const b = await decisionIdOf(sourceId, "I. ÚS 2/2026");
      const keptForB = await namedBy(b);
      // Both decisions hold objects, or nothing below is at stake.
      expect(keysUnder(prefixOf(sourceId, a)).length).toBeGreaterThan(0);
      expect(keptForB.length).toBeGreaterThan(0);

      expect(await redact(a)).toMatchObject({
        type: "redacted",
        legacyRaw: "none",
      });

      expect(keysUnder(prefixOf(sourceId, a))).toEqual([]);
      expect(keptForB.filter((key) => !stored(key))).toEqual([]);
      await drainSweeps();
      expect(keptForB.filter((key) => !stored(key))).toEqual([]);
    },
  );

  test("removes every payload the decision was ever stored with, not only the current one", async () => {
    const sourceId = await createSource();
    for (const [order, listing] of [
      [1n, '{"v":1,"only":"erased-decision"}'],
      [2n, '{"v":2,"only":"erased-decision"}'],
    ] as const) {
      await observe({
        sourceId,
        caseNumber: "II. ÚS 1/2026",
        sourceDocumentId: "replaced",
        listing,
        file: "%PDF replaced",
        order,
      });
    }
    const a = await decisionIdOf(sourceId, "II. ÚS 1/2026");
    const pointer = (await rowOf(a))?.sourceRawS3Key;
    const payloads = keysUnder(`${prefixOf(sourceId, a)}payloads/`);
    // The earlier payload is still stored and no longer the pointer.
    expect(payloads).toHaveLength(2);
    expect(payloads.filter((key) => key !== pointer)).toHaveLength(1);

    expect(holding("erased-decision")).toHaveLength(2);

    await redact(a);

    expect(holding("erased-decision")).toEqual([]);
    expect(keysUnder(prefixOf(sourceId, a))).toEqual([]);
    expect(await rowOf(a)).toMatchObject({ sourceRawS3Key: null });
  });

  test.each([
    { name: "share one envelope and its file", sameEnvelope: true },
    { name: "share only a file", sameEnvelope: false },
  ])(
    "in the older layout, where two decisions $name, keeps A's erasure open until the source's older objects are swept, then leaves B whole",
    async ({ sameEnvelope }) => {
      const sourceId = await createSource();
      // An observation of A the row no longer points at: nothing names it.
      const replaced = encodeSourceRawEnvelope({
        listing: '{"only":"replaced"}',
      });
      const replacedKey = `case-law/raw/${sourceId}/${sha256(replaced)}`;
      fake.put(
        envBase.S3_BUCKET,
        replacedKey,
        replaced,
        SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
      );
      const a = await legacyDecision({
        sourceId,
        caseNumber: "III. ÚS 1/2026",
        listing: sameEnvelope ? '{"only":"shared"}' : '{"only":"erased"}',
        file: "%PDF shared",
      });
      const b = await legacyDecision({
        sourceId,
        caseNumber: "III. ÚS 2/2026",
        listing: sameEnvelope ? '{"only":"shared"}' : '{"other":true}',
        file: "%PDF shared",
      });
      // The fixture shares what it says it shares.
      expect(a.fileKey).toBe(b.fileKey);
      expect(a.payloadKey === b.payloadKey).toBe(sameEnvelope);

      expect(await redact(a.decisionId)).toMatchObject({
        type: "redacted",
        legacyRaw: "pending",
      });
      await drainSweeps();
      // B still names both objects; neither may go, and A's entry stays.
      expect(
        (await namedBy(b.decisionId)).filter((key) => !stored(key)),
      ).toEqual([]);
      expect(await openSweeps()).toEqual([a.decisionId]);
      expect(
        await db
          .select({ detail: caseLawIndexJobs.detail })
          .from(caseLawIndexJobs)
          .where(eq(caseLawIndexJobs.decisionId, a.decisionId)),
      ).toEqual([{ detail: "legacy raw pending" }]);

      // B moves into its own prefix; A's entry still waits for the sweep.
      expect((await migrateSource(sourceId)).counts.migrated).toBe(1);
      const keptForB = await namedBy(b.decisionId);
      expect(keptForB.every((key) => key.includes("/documents/"))).toBe(true);
      await drainSweeps();
      expect(await openSweeps()).toEqual([a.decisionId]);

      expect(await sweepLegacy(sourceId)).toMatchObject({ type: "swept" });
      await drainSweeps();

      // Nothing A was ever stored with remains; everything B names does.
      expect(holding('"replaced"')).toEqual([]);
      if (!sameEnvelope) {
        expect(holding('"erased"')).toEqual([]);
      }
      expect(stored(a.payloadKey) || stored(a.fileKey)).toBe(false);
      expect(keptForB.filter((key) => !stored(key))).toEqual([]);
      expect(await openSweeps()).toEqual([]);
    },
  );
});

describe("a sweep", () => {
  test("never touches a decision that is live, whatever queued it", async () => {
    const sourceId = await createSource();
    await observe({
      sourceId,
      caseNumber: "X. ÚS 1/2026",
      sourceDocumentId: "live",
      listing: "{}",
      file: "%PDF live",
      order: 1n,
    });
    const live = await decisionIdOf(sourceId, "X. ÚS 1/2026");
    const keys = keysUnder(prefixOf(sourceId, live));
    expect(keys.length).toBeGreaterThan(0);
    // What an insert that looked lost, but committed, records.
    await db.transaction(async (tx) => {
      await enqueueCaseLawRawSweepTx(testTransaction(tx), {
        decisionId: live,
        sourceId,
        firstAttemptAt: new Date(),
        settleAfter: new Date(),
      });
    });

    await drainSweeps();

    expect(keysUnder(prefixOf(sourceId, live))).toEqual(keys);
    expect(
      await db
        .select({ id: caseLawRawSweeps.decisionId })
        .from(caseLawRawSweeps),
    ).toEqual([]);
  });

  test("closes an erasure's entry only after its settle time, sweeping a late write each time", async () => {
    const sourceId = await createSource();
    await observe({
      sourceId,
      caseNumber: "X. ÚS 2/2026",
      sourceDocumentId: "settle",
      listing: "{}",
      file: "%PDF settle",
      order: 1n,
    });
    const a = await decisionIdOf(sourceId, "X. ÚS 2/2026");
    const redactedAfter = Date.now();
    await redact(a);
    // What a writer that died after its write landed leaves: nothing
    // recorded but the erasure's own entry.
    const late = `${prefixOf(sourceId, a)}payloads/${"a".repeat(64)}`;
    fake.put(envBase.S3_BUCKET, late, "late");
    await db
      .update(caseLawRawSweeps)
      .set({ nextAttemptAt: sql`now() - interval '1 second'` })
      .where(sql`true`);

    await reconcileCaseLawRawSweeps({ scopedDb, limit: 10, signal: signal() });

    expect(stored(late)).toBe(false);
    // Swept, but not retired: its settle time is still ahead, and the next
    // attempt is not before it.
    const [entry] = await db
      .select({
        settleAfter: caseLawRawSweeps.settleAfter,
        nextAttemptAt: caseLawRawSweeps.nextAttemptAt,
      })
      .from(caseLawRawSweeps);
    expect(entry?.settleAfter.getTime()).toBeGreaterThan(redactedAfter);
    expect(entry?.nextAttemptAt.getTime()).toBeGreaterThanOrEqual(
      entry?.settleAfter.getTime() ?? Number.POSITIVE_INFINITY,
    );

    fake.put(envBase.S3_BUCKET, late, "later still");
    await drainSweeps();

    expect(stored(late)).toBe(false);
    expect(await openSweeps()).toEqual([]);
  });
});

describe("a payload in its own prefix naming a file of the older layout", () => {
  test("keeps the erasure open until the source's older objects are swept", async () => {
    const sourceId = await createSource();
    await observe({
      sourceId,
      caseNumber: "XII. ÚS 1/2026",
      sourceDocumentId: "own",
      listing: "{}",
      order: 1n,
    });
    const a = await decisionIdOf(sourceId, "XII. ÚS 1/2026");
    const fileBytes = bytesOf("%PDF only named by an own envelope");
    const legacyFile = `case-law/raw/${sourceId}/${sha256(fileBytes)}`;
    fake.put(envBase.S3_BUCKET, legacyFile, fileBytes, "application/pdf");
    const pointer = (await rowOf(a))?.sourceRawS3Key ?? "";
    fake.put(
      envBase.S3_BUCKET,
      pointer,
      encodeSourceRawEnvelope(
        { listing: "{}" },
        {
          "document-file": {
            location: legacyFile,
            sha256: sha256(fileBytes),
            contentType: "application/pdf",
            byteLength: fileBytes.byteLength,
          },
        },
      ),
      SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
    );

    expect(await redact(a)).toMatchObject({ legacyRaw: "pending" });
    expect(keysUnder(prefixOf(sourceId, a))).toEqual([]);

    expect(await sweepLegacy(sourceId)).toMatchObject({ type: "swept" });
    await drainSweeps();

    expect(stored(legacyFile)).toBe(false);
    expect(await openSweeps()).toEqual([]);
  });
});

describe("a write racing an erasure", () => {
  test.each(["unchanged", "changed"] as const)(
    "a raw write in flight when the erasure commits is swept with date basis %s",
    async (dateBasis) => {
      const sourceId = await createSource();
      await observe({
        sourceId,
        caseNumber: "IV. ÚS 1/2026",
        sourceDocumentId: "raced",
        listing: '{"v":1}',
        file: "%PDF v1",
        order: 1n,
      });
      const a = await decisionIdOf(sourceId, "IV. ÚS 1/2026");
      // The next observation's file write is held after the writer has seen
      // the row live, and released only once the erasure has swept.
      const held = fake.holdNext({
        method: "PUT",
        keyIncludes: prefixOf(sourceId, a),
      });
      const writing = observe({
        sourceId,
        caseNumber: "IV. ÚS 1/2026",
        sourceDocumentId: "raced",
        listing: '{"v":2}',
        file: "%PDF v2",
        order: 2n,
        ...(dateBasis === "changed"
          ? {
              resolveSourceContract: async () =>
                sourceContractForAdapter(ADAPTER_KEYS.HU_BHGY),
            }
          : {}),
      });
      await held.reached;

      try {
        if (dateBasis === "changed") {
          await db
            .update(caseLawDecisions)
            .set({ decisionDate: "2026-02-01" })
            .where(eq(caseLawDecisions.id, a));
        }
        await redact(a);
        expect(keysUnder(prefixOf(sourceId, a))).toEqual([]);
      } finally {
        held.release();
      }
      expect((await writing).status).toBe("complete");
      // The late write landed after the erasure's sweep: the bytes are back
      // until the entry its writer recorded is drained.
      expect(keysUnder(prefixOf(sourceId, a)).length).toBeGreaterThan(0);

      await reconcileCaseLawRawSweeps({
        scopedDb,
        limit: 100,
        signal: signal(),
      });

      expect(keysUnder(prefixOf(sourceId, a))).toEqual([]);
      // The erasure's own follow-up stays until its settle time.
      expect(
        await db
          .select({ id: caseLawRawSweeps.decisionId })
          .from(caseLawRawSweeps),
      ).toEqual([{ id: a }]);
    },
  );
});

describe("a refresh whose raw upload fails", () => {
  test("leaves the row's pointer as it is now, not as it was read", async () => {
    const sourceId = await createSource();
    await observe({
      sourceId,
      caseNumber: "XIV. ÚS 1/2026",
      sourceDocumentId: "moved",
      listing: '{"v":1}',
      file: "%PDF v1",
      order: 1n,
    });
    const a = await decisionIdOf(sourceId, "XIV. ÚS 1/2026");
    const held = fake.holdNext({
      method: "PUT",
      keyIncludes: prefixOf(sourceId, a),
    });
    fake.failNext({
      method: "PUT",
      code: "AccessDenied",
      status: 403,
      keyIncludes: "/payloads/",
    });
    const writing = observe({
      sourceId,
      caseNumber: "XIV. ÚS 1/2026",
      sourceDocumentId: "moved",
      listing: '{"v":2}',
      file: "%PDF v2",
      order: 2n,
    });
    await held.reached;
    // The pointer moves while the refresh is in flight, as the layout
    // backfill moves it.
    const movedTo = `${prefixOf(sourceId, a)}payloads/${"b".repeat(64)}`;
    await db
      .update(caseLawDecisions)
      .set({ sourceRawS3Key: movedTo })
      .where(eq(caseLawDecisions.id, a));
    held.release();
    await writing;

    expect((await rowOf(a))?.sourceRawS3Key).toBe(movedTo);
  });
});

describe("a write whose row never lands", () => {
  test("a lost insert does not leave objects under an id no row will ever have", async () => {
    const sourceId = await createSource();
    const caseNumber = "V. ÚS 1/2026";
    // Keyed on case number and language: the id the attempt proposes is
    // its own and is not reserved anywhere, so a retry picks another.
    const held = fake.holdNext({
      method: "PUT",
      keyIncludes: `case-law/raw/${sourceId}/documents/`,
    });
    const writing = observe({
      sourceId,
      caseNumber,
      listing: "{}",
      file: "%PDF lost",
      order: 1n,
    });
    await held.reached;
    // Another worker stores the same decision first.
    const winner = await observe({
      sourceId,
      caseNumber,
      listing: "{}",
      file: "%PDF lost",
      order: 2n,
    });
    expect(winner.status).toBe("complete");
    held.release();
    await writing;

    const owner = await decisionIdOf(sourceId, caseNumber);
    const prefixes = new Set(
      keysUnder(`case-law/raw/${sourceId}/documents/`).map(
        (key) => key.split("/documents/")[1]?.split("/")[0],
      ),
    );
    // The lost attempt did write under an id of its own.
    expect(prefixes.size).toBe(2);

    await drainSweeps();

    expect([
      ...new Set(
        keysUnder(`case-law/raw/${sourceId}/documents/`).map(
          (key) => key.split("/documents/")[1]?.split("/")[0],
        ),
      ),
    ]).toEqual([owner]);
    expect((await namedBy(owner)).filter((key) => !stored(key))).toEqual([]);
  });
});

describe("a new decision whose raw write fails partway", () => {
  test("has what did land swept, since a retry writes under another id", async () => {
    const sourceId = await createSource();
    // The file lands; the envelope naming it does not.
    fake.failNext({
      method: "PUT",
      code: "AccessDenied",
      status: 403,
      keyIncludes: "/payloads/",
    });
    const outcome = await observe({
      sourceId,
      caseNumber: "XIII. ÚS 1/2026",
      listing: "{}",
      file: "%PDF half written",
      order: 1n,
    });
    expect(outcome.status).toBe("retryable");
    const landed = keysUnder(`case-law/raw/${sourceId}/documents/`);
    expect(landed).toHaveLength(1);

    await drainSweeps();

    expect(keysUnder(`case-law/raw/${sourceId}/documents/`)).toEqual([]);
  });
});

describe("the raw object census", () => {
  const age = (key: string, ageMs: number) => {
    fake.modifiedAt.set(bucketId(key), new Date(Date.now() - ageMs));
  };

  test("queues what no live decision owns and leaves the rest", async () => {
    const sourceId = await createSource();
    const orphan = createSafeId<"caseLawDecision">();
    const recent = createSafeId<"caseLawDecision">();
    const reserved = createSafeId<"caseLawDecision">();
    for (const id of [orphan, recent, reserved]) {
      fake.put(envBase.S3_BUCKET, `${prefixOf(sourceId, id)}payloads/x`, "x");
    }
    age(`${prefixOf(sourceId, orphan)}payloads/x`, RAW_ORPHAN_GRACE_MS + 1);
    age(`${prefixOf(sourceId, recent)}payloads/x`, 0);
    age(`${prefixOf(sourceId, reserved)}payloads/x`, RAW_ORPHAN_GRACE_MS + 1);
    await db.insert(caseLawDecisionSourceIdentities).values({
      sourceId,
      sourceDocumentId: "reserved",
      decisionId: reserved,
    });
    await observe({
      sourceId,
      caseNumber: "VI. ÚS 1/2026",
      sourceDocumentId: "live",
      listing: "{}",
      file: "%PDF live",
      order: 1n,
    });
    await observe({
      sourceId,
      caseNumber: "VI. ÚS 2/2026",
      sourceDocumentId: "erased",
      listing: "{}",
      file: "%PDF erased",
      order: 2n,
    });
    const live = await decisionIdOf(sourceId, "VI. ÚS 1/2026");
    const erased = await decisionIdOf(sourceId, "VI. ÚS 2/2026");
    await redact(erased);
    // What a write racing the erasure left behind, with nothing recorded.
    fake.put(envBase.S3_BUCKET, `${prefixOf(sourceId, erased)}leftover`, "x");
    await db.delete(caseLawRawSweeps).where(sql`true`);
    const liveKeys = keysUnder(prefixOf(sourceId, live));

    const walk = async (
      cursor: Parameters<typeof censusCaseLawRawObjectsPage>[0]["cursor"],
    ) => {
      const page = await censusCaseLawRawObjectsPage({
        scopedDb,
        cursor,
        maxKeys: 2,
        mode: RAW_CENSUS_MODE.APPLY,
        signal: signal(),
      });
      if (page.next?.sourceId === sourceId) {
        await walk(page.next);
      }
    };
    await walk({ sourceId, startAfter: null });
    await drainSweeps();

    expect(keysUnder(prefixOf(sourceId, orphan))).toEqual([]);
    expect(keysUnder(prefixOf(sourceId, erased))).toEqual([]);
    expect(keysUnder(prefixOf(sourceId, recent))).toHaveLength(1);
    expect(keysUnder(prefixOf(sourceId, reserved))).toHaveLength(1);
    expect(keysUnder(prefixOf(sourceId, live))).toEqual(liveKeys);
  });
});

describe("moving decisions out of the older layout", () => {
  test("a layout move retires a stale raw pack reference", async () => {
    const sourceId = await createSource();
    const { decisionId } = await legacyDecision({
      sourceId,
      caseNumber: "VII. ÚS 74/2026",
      listing: "{}",
      file: "%PDF decision",
    });
    // The walk skips packed pointers. Model a ref left by a previous repoint.
    const packKey = "case-law/packs/legacy.stlpack";
    await db.insert(caseLawCorpusPackRefs).values({
      decisionId,
      kind: "raw",
      packKey,
      location: formatCorpusLocation({
        type: "packed",
        packKey,
        offset: 0,
        length: 10,
        sha256: "a".repeat(64),
      }),
    });
    const refs = async () =>
      await db
        .select()
        .from(caseLawCorpusPackRefs)
        .where(eq(caseLawCorpusPackRefs.decisionId, decisionId));
    expect(await refs()).toHaveLength(1);
    expect((await migrateSource(sourceId)).counts.migrated).toBe(1);
    expect(await refs()).toEqual([]);
  });

  test("gives each decision its own copy and moves its pointer, once", async () => {
    const sourceId = await createSource();
    const a = await legacyDecision({
      sourceId,
      caseNumber: "VII. ÚS 1/2026",
      listing: "{}",
      file: "%PDF shared",
    });
    const b = await legacyDecision({
      sourceId,
      caseNumber: "VII. ÚS 2/2026",
      listing: "{}",
      file: "%PDF shared",
    });

    let transactions = 0;
    const plan = await reconcileCaseLawRawLayoutPage({
      scopedDb: async (work) => {
        transactions += 1;
        return await scopedDb(work);
      },
      cursor: null,
      limit: 1000,
      mode: RAW_LAYOUT_MODE.PLAN,
      sourceId,
      signal: signal(),
    });
    expect(plan.counts.migrated).toBe(2);
    expect(transactions).toBe(1);
    expect((await rowOf(a.decisionId))?.sourceRawS3Key).toBe(a.payloadKey);

    expect((await migrateSource(sourceId)).counts.migrated).toBe(2);
    for (const { decisionId } of [a, b]) {
      const named = await namedBy(decisionId);
      expect(named).toHaveLength(2);
      expect(
        named.every((key) => key.startsWith(prefixOf(sourceId, decisionId))),
      ).toBe(true);
      expect(named.filter((key) => !stored(key))).toEqual([]);
    }
    // Nothing is deleted by the move.
    expect(stored(a.payloadKey) && stored(a.fileKey)).toBe(true);

    const versions = new Map(fake.versions);
    const again = await migrateSource(sourceId);
    expect(again.counts.current).toBe(2);
    expect(new Map(fake.versions)).toEqual(versions);
  });

  test("a cancelled page stops its object-storage calls and reports nothing", async () => {
    const sourceId = await createSource();
    const legacy = await legacyDecision({
      sourceId,
      caseNumber: "VII. ÚS 3/2026",
      listing: "{}",
      file: "%PDF cancelled",
    });
    const cancel = new AbortController();
    // The run's first call on the decision is still in flight when the run
    // is cancelled, as a shutdown or a runtime ceiling would leave it.
    const held = fake.holdNext({
      method: "HEAD",
      keyIncludes: legacy.payloadKey,
    });
    const page = reconcileCaseLawRawLayoutPage({
      scopedDb,
      cursor: null,
      limit: 1000,
      mode: RAW_LAYOUT_MODE.APPLY,
      sourceId,
      signal: cancel.signal,
    });
    const settled = Promise.allSettled([page]).then(([settlement]) =>
      settlement.status === "fulfilled" ? "resolved" : "rejected",
    );
    await held.reached;
    cancel.abort();
    held.release();

    expect(await settled).toBe("rejected");
    expect((await rowOf(legacy.decisionId))?.sourceRawS3Key).toBe(
      legacy.payloadKey,
    );
    expect(keysUnder(prefixOf(sourceId, legacy.decisionId))).toEqual([]);
  });

  test("a replayed envelope naming a file stored elsewhere is copied in", async () => {
    const sourceId = await createSource();
    const legacy = await legacyDecision({
      sourceId,
      caseNumber: "VIII. ÚS 1/2026",
      listing: "{}",
      file: "%PDF replayed",
    });
    const envelope = new TextDecoder().decode(
      fake.objects.get(bucketId(legacy.payloadKey))?.bytes,
    );
    await db
      .update(caseLawDecisions)
      .set({ sourceDocumentId: "replayed" })
      .where(eq(caseLawDecisions.id, legacy.decisionId));

    // What a replay hands the pipeline: the stored envelope, no bytes.
    (
      await processDecision({
        input: plainTextIngestionResult({
          caseNumber: "VIII. ÚS 1/2026",
          sourceDocumentId: "replayed",
          court: "Ústavný súd Slovenskej republiky",
          country: "SVK",
          language: "sk",
          fulltext: "Rozhodnutie o veci samej.",
          metadata: {},
          textFields: absentDecisionTextFields(
            TEXT_ABSENCE_REASON.NOT_PUBLISHED,
          ),
          rawHash: sha256(envelope),
          documentAst: EMPTY_AST,
          sourceRaw: envelope,
          sourceRawContentType: SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
        }),
        sourceId,
        scopedDb,
        observedAt: new Date(),
        observationOrder: 1n,
        refresh: DECISION_REFRESH.ALWAYS,
      })
    ).unwrap();

    const named = await namedBy(legacy.decisionId);
    expect(named).toHaveLength(2);
    expect(
      named.every((key) =>
        key.startsWith(prefixOf(sourceId, legacy.decisionId)),
      ),
    ).toBe(true);
    expect(named.filter((key) => !stored(key))).toEqual([]);
  });
});

describe("a decision whose older-layout file is not what its envelope says", () => {
  test("is reported unmovable and its pointer left, never pointed at a bad copy", async () => {
    const sourceId = await createSource();
    const a = await legacyDecision({
      sourceId,
      caseNumber: "XV. ÚS 1/2026",
      listing: "{}",
      file: "%PDF as named",
    });
    // Same length, different bytes: only the digest tells them apart.
    expect("%PDF as nameX".length).toBe("%PDF as named".length);
    fake.put(envBase.S3_BUCKET, a.fileKey, "%PDF as nameX", "application/pdf");

    const page = await migrateSource(sourceId);

    expect(page.counts.unmovable).toBe(1);
    expect((await rowOf(a.decisionId))?.sourceRawS3Key).toBe(a.payloadKey);
    expect(keysUnder(prefixOf(sourceId, a.decisionId))).toEqual([]);
  });
});

describe("moving a decision while it changes", () => {
  test("a move overtaken by a newer observation leaves the newer pointer", async () => {
    const sourceId = await createSource();
    const a = await legacyDecision({
      sourceId,
      caseNumber: "XI. ÚS 1/2026",
      listing: "{}",
      file: "%PDF moving",
    });
    await db
      .update(caseLawDecisions)
      .set({ sourceDocumentId: "moving" })
      .where(eq(caseLawDecisions.id, a.decisionId));
    const held = fake.holdNext({
      method: "PUT",
      keyIncludes: `${prefixOf(sourceId, a.decisionId)}payloads/`,
    });
    const moving = migrateSource(sourceId);
    await held.reached;
    await observe({
      sourceId,
      caseNumber: "XI. ÚS 1/2026",
      sourceDocumentId: "moving",
      listing: '{"newer":true}',
      file: "%PDF newer",
      order: 5n,
    });
    const newer = (await rowOf(a.decisionId))?.sourceRawS3Key;
    held.release();

    expect((await moving).counts.overtaken).toBe(1);
    expect((await rowOf(a.decisionId))?.sourceRawS3Key).toBe(newer);
  });

  test("a move racing an erasure leaves nothing under the erased decision", async () => {
    const sourceId = await createSource();
    const a = await legacyDecision({
      sourceId,
      caseNumber: "XI. ÚS 2/2026",
      listing: '{"only":"moved-then-erased"}',
      file: "%PDF moved then erased",
    });
    const held = fake.holdNext({
      method: "PUT",
      keyIncludes: prefixOf(sourceId, a.decisionId),
    });
    const moving = migrateSource(sourceId);
    await held.reached;
    await redact(a.decisionId);
    held.release();
    expect((await moving).counts.overtaken).toBe(1);

    await reconcileCaseLawRawSweeps({ scopedDb, limit: 100, signal: signal() });

    expect(keysUnder(prefixOf(sourceId, a.decisionId))).toEqual([]);
    // Only the older-layout original is left, for the source's sweep.
    expect(holding("moved-then-erased")).toEqual([bucketId(a.payloadKey)]);
    await sweepLegacy(sourceId);
    expect(holding("moved-then-erased")).toEqual([]);
  });
});

describe("the older layout's sweep", () => {
  test("refuses while anything live names that layout, then deletes only its keys", async () => {
    const sourceId = await createSource();
    const a = await legacyDecision({
      sourceId,
      caseNumber: "IX. ÚS 1/2026",
      listing: "{}",
      file: "%PDF one",
    });
    await observe({
      sourceId,
      caseNumber: "IX. ÚS 2/2026",
      sourceDocumentId: "current",
      listing: "{}",
      file: "%PDF two",
      order: 1n,
    });
    const current = await decisionIdOf(sourceId, "IX. ÚS 2/2026");
    const currentKeys = keysUnder(prefixOf(sourceId, current));

    expect(
      await sweepCaseLawLegacyRawSource({
        scopedDb,
        sourceId,
        mode: LEGACY_RAW_SWEEP_MODE.APPLY,
        signal: signal(),
      }),
    ).toMatchObject({ type: "refused", reason: "pointer" });
    expect(stored(a.payloadKey) && stored(a.fileKey)).toBe(true);

    await migrateSource(sourceId);
    // A payload in its own prefix naming the older layout: the pointer alone
    // would call this source clean.
    const own = (await rowOf(current))?.sourceRawS3Key ?? "";
    const ownEnvelope = new TextDecoder().decode(
      fake.objects.get(bucketId(own))?.bytes,
    );
    fake.put(
      envBase.S3_BUCKET,
      own,
      ownEnvelope.replace(
        keysUnder(prefixOf(sourceId, current)).find(
          (key) => !key.includes("/payloads/"),
        ) ?? "",
        () => a.fileKey,
      ),
      SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
    );
    expect(
      await sweepCaseLawLegacyRawSource({
        scopedDb,
        sourceId,
        mode: LEGACY_RAW_SWEEP_MODE.APPLY,
        signal: signal(),
      }),
    ).toMatchObject({ type: "refused", reason: "payload" });
    expect(stored(a.fileKey)).toBe(true);
    fake.put(
      envBase.S3_BUCKET,
      own,
      ownEnvelope,
      SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
    );

    const plan = await sweepCaseLawLegacyRawSource({
      scopedDb,
      sourceId,
      mode: LEGACY_RAW_SWEEP_MODE.PLAN,
      signal: signal(),
    });
    expect(plan).toMatchObject({ type: "swept", legacyObjects: 2 });
    expect(stored(a.payloadKey)).toBe(true);

    expect(
      await sweepCaseLawLegacyRawSource({
        scopedDb,
        sourceId,
        mode: LEGACY_RAW_SWEEP_MODE.APPLY,
        signal: signal(),
      }),
    ).toMatchObject({
      type: "swept",
      legacyObjects: 2,
      referencedAfter: false,
    });
    expect(stored(a.payloadKey) || stored(a.fileKey)).toBe(false);
    expect(currentKeys.filter((key) => !stored(key))).toEqual([]);
    for (const decisionId of [a.decisionId, current]) {
      expect((await namedBy(decisionId)).filter((key) => !stored(key))).toEqual(
        [],
      );
    }
  });

  /**
   * Two decisions of one source: a neighbor that names only its own objects,
   * and one whose payload, in its own prefix, names a source-wide file.
   */
  const sourceWithPayloadNamingLegacyFile = async (
    payloadName: (digest: string) => string = (digest) => digest,
  ) => {
    const sourceId = await createSource();
    const neighbor = await legacyDecision({
      sourceId,
      caseNumber: "IX. ÚS 3/2026",
      listing: '{"id":3}',
      file: "%PDF neighbor",
    });
    const held = await legacyDecision({
      sourceId,
      caseNumber: "IX. ÚS 4/2026",
      listing: '{"id":4}',
      file: "%PDF named source-wide",
    });
    const envelope =
      fake.objects.get(bucketId(held.payloadKey))?.bytes ??
      panic("The fixture stores its envelope");
    const ownKey = `${prefixOf(sourceId, held.decisionId)}payloads/${payloadName(sha256(envelope))}`;
    fake.put(
      envBase.S3_BUCKET,
      ownKey,
      envelope,
      SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
    );
    await db
      .update(caseLawDecisions)
      .set({ sourceRawS3Key: ownKey })
      .where(eq(caseLawDecisions.id, held.decisionId));
    const neighborEnvelope = encodeSourceRawEnvelope({ listing: '{"id":3}' });
    const neighborKey = `${prefixOf(sourceId, neighbor.decisionId)}payloads/${sha256(neighborEnvelope)}`;
    fake.put(
      envBase.S3_BUCKET,
      neighborKey,
      neighborEnvelope,
      SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
    );
    await db
      .update(caseLawDecisions)
      .set({ sourceRawS3Key: neighborKey })
      .where(eq(caseLawDecisions.id, neighbor.decisionId));
    return { sourceId, ...held, envelope, ownKey };
  };

  test.each([...DAMAGED_PAYLOADS])(
    "refuses while a payload is $form, whatever the whole one names",
    async ({ damage }) => {
      const { sourceId, decisionId, envelope, fileKey, ownKey } =
        await sourceWithPayloadNamingLegacyFile();
      const damaged = damage(envelope);
      expect(sha256(damaged)).not.toBe(sha256(envelope));
      fake.put(
        envBase.S3_BUCKET,
        ownKey,
        damaged,
        SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
      );
      const before = [...fake.objects.keys()].toSorted();

      const outcome = await sweepLegacy(sourceId);

      expect([...fake.objects.keys()].toSorted()).toEqual(before);
      expect(stored(fileKey)).toBe(true);
      expect(outcome).toMatchObject({
        type: "refused",
        reason: "payload",
        census: { current: 1, unmovable: 1, migrated: 0, retry: 0 },
        reported: [{ decisionId, detail: expect.stringContaining(ownKey) }],
      });
    },
  );

  test("refuses while a payload's key names no digest to check it by", async () => {
    const { sourceId, fileKey, ownKey } =
      await sourceWithPayloadNamingLegacyFile(() => "first-layout");
    // Cut so that it names nothing: nothing can tell it was ever whole.
    fake.put(
      envBase.S3_BUCKET,
      ownKey,
      encodeSourceRawEnvelope({ listing: '{"id":4}' }),
      SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
    );

    expect(await sweepLegacy(sourceId)).toMatchObject({
      type: "refused",
      reason: "payload",
      census: { current: 1, unmovable: 1 },
    });
    expect(stored(fileKey)).toBe(true);
    // The recurring pass treats such a row as before: in place.
    expect((await migrateSource(sourceId)).counts).toMatchObject({
      current: 2,
      unmovable: 0,
    });
  });

  test("refuses while a payload is too large to read", async () => {
    const { sourceId, decisionId, fileKey } =
      await sourceWithPayloadNamingLegacyFile();
    const large = new Uint8Array(64 * 1024 * 1024 + 1);
    const largeKey = `${prefixOf(sourceId, decisionId)}payloads/${sha256(large)}`;
    fake.put(envBase.S3_BUCKET, largeKey, large, "application/json");
    await db
      .update(caseLawDecisions)
      .set({ sourceRawS3Key: largeKey })
      .where(eq(caseLawDecisions.id, decisionId));

    expect(await sweepLegacy(sourceId)).toMatchObject({
      type: "refused",
      reason: "payload",
      census: { current: 1, unmovable: 1 },
    });
    expect(stored(fileKey)).toBe(true);
  });

  const storedKeys = () => [...fake.objects.keys()].toSorted();

  test("refuses while a payload its row names is not stored, and names the row", async () => {
    const { sourceId, decisionId, payloadKey, fileKey, ownKey } =
      await sourceWithPayloadNamingLegacyFile();
    fake.objects.delete(bucketId(ownKey));
    const before = storedKeys();

    expect(await sweepLegacy(sourceId)).toMatchObject({
      type: "refused",
      reason: "payload",
      census: { current: 1, dangling: 1 },
      reported: [
        {
          decisionId,
          outcome: "dangling",
          detail: expect.stringContaining(ownKey),
        },
      ],
    });
    expect(storedKeys()).toEqual(before);
    // The source-wide copy of the same payload is what it can be restored from.
    expect(stored(payloadKey) && stored(fileKey)).toBe(true);
  });

  test("refuses while a file a payload names as its own is not stored", async () => {
    const sourceId = await createSource();
    const { decisionId, fileKey } = await legacyDecision({
      sourceId,
      caseNumber: "IX. ÚS 5/2026",
      listing: '{"id":5}',
      file: "%PDF moved",
    });
    await migrateSource(sourceId);
    const ownFile = (await namedBy(decisionId)).at(1) ?? panic("No file named");
    fake.objects.delete(bucketId(ownFile));

    expect(await sweepLegacy(sourceId)).toMatchObject({
      type: "refused",
      reason: "payload",
      census: { dangling: 1 },
      reported: [{ decisionId, detail: expect.stringContaining(ownFile) }],
    });
    expect(stored(fileKey)).toBe(true);
  });

  const withdrawText = async (decisionId: SafeId<"caseLawDecision">) => {
    await db
      .update(caseLawDecisions)
      .set({
        textWithdrawnAt: new Date("2026-10-01T00:00:00Z"),
        fulltext: null,
      })
      .where(eq(caseLawDecisions.id, decisionId));
  };

  test("refuses while a withdrawn decision's payload names a source-wide file", async () => {
    const { sourceId, decisionId, fileKey, ownKey } =
      await sourceWithPayloadNamingLegacyFile();
    await withdrawText(decisionId);
    const before = storedKeys();

    expect(await sweepLegacy(sourceId)).toMatchObject({
      type: "refused",
      reason: "payload",
      census: { current: 1, unmovable: 1 },
      reported: [{ decisionId, detail: expect.stringContaining(fileKey) }],
    });
    expect(storedKeys()).toEqual(before);

    // The recurring pass leaves a withdrawn decision alone, reading nothing.
    const requests = fake.requests.length;
    expect((await migrateSource(sourceId)).counts).toMatchObject({
      current: 2,
      unmovable: 0,
      migrated: 0,
    });
    expect(
      fake.requests.slice(requests).filter(({ key }) => key === ownKey),
    ).toEqual([]);
  });

  test.each([
    { form: "not stored", change: () => null },
    ...DAMAGED_PAYLOADS.map(({ form, damage }) => ({ form, change: damage })),
  ])(
    "refuses while a withdrawn decision's payload is $form",
    async ({ change }) => {
      const { sourceId, decisionId, envelope, fileKey, ownKey } =
        await sourceWithPayloadNamingLegacyFile();
      await withdrawText(decisionId);
      const changed = change(envelope);
      if (changed === null) {
        fake.objects.delete(bucketId(ownKey));
      } else {
        fake.put(
          envBase.S3_BUCKET,
          ownKey,
          changed,
          SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
        );
      }

      expect(await sweepLegacy(sourceId)).toMatchObject({
        type: "refused",
        reason: "payload",
        census: { current: 1, unmovable: 1 },
        reported: [{ decisionId, detail: expect.stringContaining(ownKey) }],
      });
      expect(stored(fileKey)).toBe(true);
    },
  );

  test("goes ahead over a withdrawn decision whose payload names only its own files", async () => {
    const sourceId = await createSource();
    const { decisionId, payloadKey, fileKey } = await legacyDecision({
      sourceId,
      caseNumber: "IX. ÚS 6/2026",
      listing: '{"id":6}',
      file: "%PDF withdrawn",
    });
    await migrateSource(sourceId);
    await withdrawText(decisionId);

    expect(await sweepLegacy(sourceId)).toMatchObject({
      type: "swept",
      census: { current: 1 },
      legacyObjects: 2,
    });
    expect(stored(payloadKey) || stored(fileKey)).toBe(false);
    expect((await namedBy(decisionId)).every(stored)).toBe(true);
  });

  test("names the rows whose pointer is source-wide, a withdrawn one apart", async () => {
    const sourceId = await createSource();
    const live = await legacyDecision({
      sourceId,
      caseNumber: "IX. ÚS 7/2026",
      listing: '{"id":7}',
      file: "%PDF live",
    });
    const withdrawn = await legacyDecision({
      sourceId,
      caseNumber: "IX. ÚS 8/2026",
      listing: '{"id":8}',
      file: "%PDF withdrawn",
    });
    await withdrawText(withdrawn.decisionId);
    const before = storedKeys();

    const both = await sweepLegacy(sourceId);
    expect(both).toMatchObject({ type: "refused", reason: "pointer" });
    expect(both).toHaveProperty(
      "references",
      expect.arrayContaining([
        { holder: "decision", id: live.decisionId, key: live.payloadKey },
        {
          holder: "withdrawn-decision",
          id: withdrawn.decisionId,
          key: withdrawn.payloadKey,
        },
      ]),
    );
    expect(storedKeys()).toEqual(before);

    await migrateSource(sourceId);
    const refusal = await sweepLegacy(sourceId);
    expect(refusal).toMatchObject({
      type: "refused",
      reason: "pointer",
      references: [{ holder: "withdrawn-decision", id: withdrawn.decisionId }],
    });
    const linesOf = (result: typeof refusal) =>
      result.type === "refused"
        ? legacyRawSweepRefusalLines(result).join("\n")
        : panic("The sweep was not refused");
    expect(linesOf(both)).toContain("Run `rows --apply` first");
    // That pass does not move a withdrawn decision, so it is not advised.
    expect(linesOf(refusal)).not.toContain("rows --apply");
    expect(linesOf(refusal)).toContain(
      `withdrawn-decision\t${withdrawn.decisionId}\t${withdrawn.payloadKey}`,
    );
    expect(stored(withdrawn.payloadKey) && stored(withdrawn.fileKey)).toBe(
      true,
    );
  });

  test("refuses while a publisher identity names a source-wide payload", async () => {
    const sourceId = await createSource();
    const { decisionId, payloadKey } = await legacyDecision({
      sourceId,
      caseNumber: "IX. ÚS 9/2026",
      listing: '{"id":9}',
      file: "%PDF identity",
    });
    await db.insert(caseLawDecisionSourceIdentities).values({
      sourceId,
      sourceDocumentId: "identity-9",
      decisionId,
      sourceRawS3Key: payloadKey,
    });
    await migrateSource(sourceId);

    expect(await sweepLegacy(sourceId)).toMatchObject({
      type: "refused",
      reason: "pointer",
      references: [{ holder: "identity", id: "identity-9", key: payloadKey }],
    });
    expect(stored(payloadKey)).toBe(true);

    await db
      .update(caseLawDecisionSourceIdentities)
      .set({ sourceRawS3Key: (await rowOf(decisionId))?.sourceRawS3Key })
      .where(eq(caseLawDecisionSourceIdentities.sourceId, sourceId));
    expect(await sweepLegacy(sourceId)).toMatchObject({ type: "swept" });
  });

  test("refuses while a supplement names a source-wide payload", async () => {
    const sourceId = await createSource();
    const reasons = bytesOf("Odôvodnenie.");
    const key = `case-law/raw/${sourceId}/${sha256(reasons)}`;
    fake.put(envBase.S3_BUCKET, key, reasons, "text/plain");
    await db.insert(caseLawDecisionSupplements).values({
      sourceId,
      sourceDocumentId: "supplement-1",
      kind: "reasons",
      caseNumber: "IX. ÚS 10/2026",
      court: "Ústavný súd Slovenskej republiky",
      language: "sk",
      judgmentDecisionTypes: [],
      documentAst: EMPTY_AST,
      sourceHash: sha256(reasons),
      metadata: {},
      sourceRawS3Key: key,
      observedAt: new Date("2026-10-01T00:00:00Z"),
    });

    expect(await sweepLegacy(sourceId)).toMatchObject({
      type: "refused",
      reason: "pointer",
      references: [{ holder: "supplement", id: "supplement-1", key }],
    });
    expect(stored(key)).toBe(true);
  });

  /** A move whose target address already holds something. */
  const movedThenReset = async () => {
    const sourceId = await createSource();
    const row = await legacyDecision({
      sourceId,
      caseNumber: "IX. ÚS 11/2026",
      listing: '{"id":11}',
      file: "%PDF as served",
    });
    await migrateSource(sourceId);
    const [ownPayload = panic("No payload"), ownFile = panic("No file")] =
      await namedBy(row.decisionId);
    await db
      .update(caseLawDecisions)
      .set({ sourceRawS3Key: row.payloadKey })
      .where(eq(caseLawDecisions.id, row.decisionId));
    return { sourceId, ...row, ownPayload, ownFile };
  };

  test.each([
    { part: "file", length: "the same", other: "%PDF as serveX" },
    { part: "file", length: "another", other: "%PDF" },
    { part: "payload", length: "another", other: "{}" },
  ] as const)(
    "never points a row at a $part that already stands at its address with other bytes of $length length",
    async ({ part, other }) => {
      const { sourceId, decisionId, payloadKey, fileKey, ownPayload, ownFile } =
        await movedThenReset();
      const target = part === "file" ? ownFile : ownPayload;
      if (part === "file") {
        fake.objects.delete(bucketId(ownPayload));
      }
      fake.put(envBase.S3_BUCKET, target, other, "application/pdf");

      const page = await migrateSource(sourceId);

      expect(page.counts).toMatchObject({ unmovable: 1, migrated: 0 });
      expect(page.reported).toMatchObject([
        { decisionId, detail: expect.stringContaining(target) },
      ]);
      expect((await rowOf(decisionId))?.sourceRawS3Key).toBe(payloadKey);
      expect(
        new TextDecoder().decode(fake.objects.get(bucketId(target))?.bytes),
      ).toBe(other);
      expect(await sweepLegacy(sourceId)).toMatchObject({ type: "refused" });
      expect(stored(payloadKey) && stored(fileKey)).toBe(true);
    },
  );

  test("takes up a move whose objects already stand, reading each once", async () => {
    const { sourceId, decisionId, ownPayload, ownFile } =
      await movedThenReset();
    const requests = fake.requests.length;

    expect((await migrateSource(sourceId)).counts.migrated).toBe(1);

    expect((await rowOf(decisionId))?.sourceRawS3Key).toBe(ownPayload);
    const reads = fake.requests
      .slice(requests)
      .filter(({ method }) => method === "GET")
      .map(({ key }) => key);
    expect(reads.filter((key) => key === ownFile)).toHaveLength(1);
    expect(reads.filter((key) => key === ownPayload)).toHaveLength(1);
  });

  test("the recurring pass asks the store for nothing more on healthy rows", async () => {
    const sourceId = await createSource();
    await legacyDecision({
      sourceId,
      caseNumber: "IX. ÚS 12/2026",
      listing: '{"id":12}',
      file: "%PDF counted",
    });
    const requestsOf = async () => {
      const start = fake.requests.length;
      await migrateSource(sourceId);
      const counts = new Map<string, number>();
      for (const { method } of fake.requests.slice(start)) {
        counts.set(method, (counts.get(method) ?? 0) + 1);
      }
      return Object.fromEntries(counts);
    };
    expect({ move: await requestsOf(), check: await requestsOf() }).toEqual({
      move: { GET: 2, HEAD: 3, PUT: 2 },
      check: { GET: 1, HEAD: 2 },
    });
  });
});

describe("the older layout's sweep, over every row that can name its objects", () => {
  /** A source moved into the current layout, its older objects still stored. */
  const movedSource = async () => {
    const sourceId = await createSource();
    const row = await legacyDecision({
      sourceId,
      caseNumber: `XVI. ÚS ${sourceId}`,
      listing: '{"id":16}',
      file: `%PDF ${sourceId}`,
    });
    const envelope =
      fake.objects.get(bucketId(row.payloadKey))?.bytes ??
      panic("The fixture stores its envelope");
    await migrateSource(sourceId);
    const [ownPayload = panic("No payload"), ownFile = panic("No file")] =
      await namedBy(row.decisionId);
    return { sourceId, ...row, envelope, ownPayload, ownFile };
  };
  type MovedSource = Awaited<ReturnType<typeof movedSource>>;

  /** Store bytes under the decision's own prefix, as its payload. */
  const putOwnPayload = (
    { sourceId, decisionId }: MovedSource,
    bytes: Uint8Array | string,
    name: string = sha256(bytes),
  ): string => {
    const key = `${prefixOf(sourceId, decisionId)}payloads/${name}`;
    fake.put(envBase.S3_BUCKET, key, bytes, SOURCE_RAW_ENVELOPE_CONTENT_TYPE);
    return key;
  };

  const packedAddress = (bytes: Uint8Array): string =>
    formatCorpusLocation({
      type: "packed",
      packKey: "case-law/packs/held.stlpack",
      offset: 0,
      length: 10,
      sha256: sha256(bytes),
    });

  /** An envelope as JSON, for a test to malform. */
  type EnvelopeJson = {
    version: number;
    parts: Record<string, unknown>;
    objects: Record<string, unknown>;
  };

  type PlantOptions = {
    /** The source the planted row belongs to. */
    rowSourceId: SafeId<"caseLawSource">;
    decisionId: SafeId<"caseLawDecision">;
    key: string;
  };
  const OBSERVED_AT = new Date("2026-12-01T00:00:00Z");
  const plantSupplement = async ({
    rowSourceId,
    decisionId,
    key,
  }: PlantOptions) => {
    await db.insert(caseLawDecisionSupplements).values({
      sourceId: rowSourceId,
      sourceDocumentId: "held",
      decisionId,
      kind: "reasons",
      caseNumber: "XVI. ÚS 1/2026",
      court: "Ústavný súd Slovenskej republiky",
      language: "sk",
      judgmentDecisionTypes: [],
      documentAst: EMPTY_AST,
      sourceHash: "b".repeat(64),
      mergedSourceHash: "b".repeat(64),
      metadata: {},
      sourceRawS3Key: key,
      observedAt: OBSERVED_AT,
    });
  };
  const plantIdentity = async ({
    rowSourceId,
    decisionId,
    key,
  }: PlantOptions) => {
    await db.insert(caseLawDecisionSourceIdentities).values({
      sourceId: rowSourceId,
      sourceDocumentId: "held",
      decisionId,
      sourceRawS3Key: key,
    });
  };
  const plantAttachment = async ({
    rowSourceId,
    decisionId,
    key,
  }: PlantOptions) => {
    await db.insert(caseLawHeldDecisionAttachments).values({
      sourceId: rowSourceId,
      sourceDocumentId: "held",
      hostDecisionId: decisionId,
      matchBasis: "ecli",
      sourceHash: "a".repeat(64),
      sourceRawS3Key: key,
      observedAt: OBSERVED_AT,
      observationOrder: 1n,
    });
  };
  const HOLDERS = [
    { holder: "supplement", plant: plantSupplement },
    { holder: "identity", plant: plantIdentity },
    { holder: "attachment", plant: plantAttachment },
  ] as const;

  /** The sweep refuses and every object that was stored still is. */
  const expectRefused = async (sourceId: SafeId<"caseLawSource">) => {
    const before = [...fake.objects.keys()].toSorted();
    const outcome = await sweepLegacy(sourceId);
    expect([...fake.objects.keys()].toSorted()).toEqual(before);
    return expect(outcome);
  };

  test("refuses while a supplement in its judgment's prefix names a source-wide file", async () => {
    const moved = await movedSource();
    const key = putOwnPayload(moved, moved.envelope);
    await plantSupplement({
      rowSourceId: moved.sourceId,
      decisionId: moved.decisionId,
      key,
    });

    (await expectRefused(moved.sourceId)).toMatchObject({
      type: "refused",
      reason: "payload",
      held: [
        {
          holder: "supplement",
          id: "held",
          detail: expect.stringContaining(moved.fileKey),
        },
      ],
    });
  });

  describe.each([...HOLDERS])("$holder", ({ holder, plant }) => {
    test.each([{ rows: "its own" }, { rows: "another" }] as const)(
      "refuses while one of $rows source names a source-wide payload",
      async ({ rows }) => {
        const moved = await movedSource();
        await plant({
          rowSourceId:
            rows === "its own" ? moved.sourceId : await createSource(),
          decisionId: moved.decisionId,
          key: moved.payloadKey,
        });

        (await expectRefused(moved.sourceId)).toMatchObject({
          type: "refused",
          reason: "pointer",
          references: [{ holder, id: "held", key: moved.payloadKey }],
        });
      },
    );

    test("refuses while the payload one of another source holds names a source-wide file", async () => {
      const moved = await movedSource();
      await plant({
        rowSourceId: await createSource(),
        decisionId: moved.decisionId,
        key: putOwnPayload(moved, moved.envelope),
      });

      (await expectRefused(moved.sourceId)).toMatchObject({
        type: "refused",
        reason: "payload",
        held: [{ holder, detail: expect.stringContaining(moved.fileKey) }],
      });
    });

    test.each([
      { form: "not stored", change: () => null },
      ...DAMAGED_PAYLOADS.map(({ form, damage }) => ({ form, change: damage })),
    ])("refuses while its payload is $form", async ({ change }) => {
      const moved = await movedSource();
      const key = putOwnPayload(
        moved,
        encodeSourceRawEnvelope({ listing: '{"held":1}' }),
      );
      await plant({
        rowSourceId: moved.sourceId,
        decisionId: moved.decisionId,
        key,
      });
      const intact =
        fake.objects.get(bucketId(key))?.bytes ?? panic("No payload");
      const changed = change(intact);
      if (changed === null) {
        fake.objects.delete(bucketId(key));
      } else {
        fake.put(
          envBase.S3_BUCKET,
          key,
          changed,
          SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
        );
      }

      (await expectRefused(moved.sourceId)).toMatchObject({
        type: "refused",
        reason: "payload",
        held: [{ holder, detail: expect.stringContaining(key) }],
      });
    });

    test("refuses while its payload's key names no digest, or a pack holds it", async () => {
      const moved = await movedSource();
      const key = putOwnPayload(
        moved,
        encodeSourceRawEnvelope({ listing: "{}" }),
        "first-layout",
      );
      await plant({
        rowSourceId: moved.sourceId,
        decisionId: moved.decisionId,
        key,
      });
      (await expectRefused(moved.sourceId)).toMatchObject({
        type: "refused",
        held: [{ holder, detail: expect.stringContaining(key) }],
      });

      const packed = await movedSource();
      const address = packedAddress(packed.envelope);
      await plant({
        rowSourceId: packed.sourceId,
        decisionId: packed.decisionId,
        key: address,
      });
      (await expectRefused(packed.sourceId)).toMatchObject({
        type: "refused",
        held: [{ holder, detail: expect.stringContaining(address) }],
      });
    });

    test("goes ahead over a payload that names only its decision's files, read once", async () => {
      const moved = await movedSource();
      await plant({
        rowSourceId: moved.sourceId,
        decisionId: moved.decisionId,
        key: moved.ownPayload,
      });
      const control = await movedSource();
      const requestsOf = async (sourceId: SafeId<"caseLawSource">) => {
        const start = fake.requests.length;
        expect(await sweepLegacy(sourceId)).toMatchObject({
          type: "swept",
          legacyObjects: 2,
        });
        const requests = fake.requests.slice(start);
        return {
          payloads: requests.filter(({ key }) => key.includes("/payloads/"))
            .length,
          all: requests.length,
        };
      };
      const bare = await requestsOf(control.sourceId);
      const withHolder = await requestsOf(moved.sourceId);

      expect(withHolder.payloads - bare.payloads).toBe(1);
      // The payload, then for its one file: its HEAD, its twin's and its read.
      expect(withHolder.all - bare.all).toBe(4);
      expect(stored(moved.ownPayload) && stored(moved.ownFile)).toBe(true);
    });
  });

  const plantAttachmentBody = async (moved: MovedSource) => {
    await db.insert(caseLawHeldDecisionAttachments).values({
      sourceId: await createSource(),
      sourceDocumentId: "held-body",
      hostDecisionId: moved.decisionId,
      matchBasis: "ecli",
      matchEvidence: {
        status: "matched",
        basis: "ecli",
        ecliDiscrepancy: null,
      },
      documentPart: {
        extent: "unclassified",
        legalSentence: "A headnote",
        keywords: [],
      },
      documentBodyS3Key: moved.payloadKey,
      documentBodySha256: sha256(moved.envelope),
      sourceHash: "a".repeat(64),
      observedAt: OBSERVED_AT,
      observationOrder: 1n,
    });
  };

  test("refuses while an attachment's document lies in the older layout", async () => {
    const moved = await movedSource();
    await plantAttachmentBody(moved);

    (await expectRefused(moved.sourceId)).toMatchObject({
      type: "refused",
      reason: "pointer",
      references: [
        { holder: "attachment", id: "held-body", key: moved.payloadKey },
      ],
    });
  });

  const updateDecision = async (
    { decisionId }: MovedSource,
    values: Partial<typeof caseLawDecisions.$inferInsert>,
  ) => {
    await db
      .update(caseLawDecisions)
      .set(values)
      .where(eq(caseLawDecisions.id, decisionId));
  };
  const plantedKey = (moved: MovedSource): PlantOptions => ({
    rowSourceId: moved.sourceId,
    decisionId: moved.decisionId,
    key: moved.payloadKey,
  });
  const ISIR_KEY_CHECK = "case_law_isir_attachment_raw_payload_key";

  /**
   * One row that holds an older key, for every column listed as asked: a
   * column the list says is asked and the sweep does not ask fails here.
   */
  const PLANTED = {
    "case_law_decisions.source_raw_s3_key": async (moved) =>
      await updateDecision(moved, { sourceRawS3Key: moved.payloadKey }),
    "case_law_decisions.source_raw": async (moved) =>
      await updateDecision(moved, {
        sourceRaw: new TextDecoder().decode(moved.envelope),
      }),
    "case_law_decisions.parsed_source_raw_s3_key": async (moved) =>
      await updateDecision(moved, {
        parsedSourceHash: "c".repeat(64),
        parsedSourceHashVersion: 1,
        parsedSourceRawS3Key: moved.payloadKey,
      }),
    "case_law_decision_source_identities.source_raw_s3_key": async (moved) =>
      await plantIdentity(plantedKey(moved)),
    "case_law_decision_supplements.source_raw_s3_key": async (moved) =>
      await plantSupplement(plantedKey(moved)),
    "case_law_held_decision_attachments.source_raw_s3_key": async (moved) =>
      await plantAttachment(plantedKey(moved)),
    "case_law_held_decision_attachments.document_body_s3_key":
      plantAttachmentBody,
    "case_law_isir_attachment_raw.raw_key": async (moved) => {
      // The CHECK admits no such key, so the row is planted without it.
      await client.exec(
        `ALTER TABLE case_law_isir_attachment_raw DROP CONSTRAINT IF EXISTS ${ISIR_KEY_CHECK}`,
      );
      await db.insert(caseLawIsirAttachmentRaw).values({
        rawKey: moved.payloadKey,
        sourceId: moved.sourceId,
        sourceDocumentId: "held",
        hostDecisionId: moved.decisionId,
        fileMark: "INS 1/2026",
        settleAfter: OBSERVED_AT,
      });
    },
    "case_law_saved_states.save_key": async ({ decisionId }) => {
      await db
        .insert(caseLawSavedStates)
        .values({ decisionId, saveKey: "case-law/saves/planted.json" });
    },
  } as const satisfies Record<
    AskedRawKeyColumn,
    (moved: MovedSource) => Promise<void>
  >;

  test.each(
    Object.entries(PLANTED).map(([column, plant]) => ({ column, plant })),
  )("asks $column", async ({ plant }) => {
    const moved = await movedSource();
    await plant(moved);
    (await expectRefused(moved.sourceId)).toMatchObject({ type: "refused" });
  });

  test("refuses while a decision of another source names a key under the source", async () => {
    const sourceId = await createSource();
    const { decisionId, payloadKey } = await legacyDecision({
      sourceId,
      caseNumber: "XVI. ÚS 2/2026",
      listing: '{"id":2}',
      file: "%PDF changed its source",
    });
    await db
      .update(caseLawDecisions)
      .set({ sourceId: await createSource() })
      .where(eq(caseLawDecisions.id, decisionId));

    (await expectRefused(sourceId)).toMatchObject({
      type: "refused",
      reason: "pointer",
      references: [{ holder: "decision", id: decisionId, key: payloadKey }],
    });
  });

  test("refuses while a decision was parsed from a source-wide payload it no longer points at", async () => {
    const moved = await movedSource();
    await db
      .update(caseLawDecisions)
      .set({
        parsedSourceHash: "c".repeat(64),
        parsedSourceHashVersion: 1,
        parsedSourceRawS3Key: moved.payloadKey,
      })
      .where(eq(caseLawDecisions.id, moved.decisionId));

    (await expectRefused(moved.sourceId)).toMatchObject({
      type: "refused",
      reason: "pointer",
      references: [
        {
          holder: "parsed-decision",
          id: moved.decisionId,
          key: moved.payloadKey,
        },
      ],
    });
  });

  test("refuses while a replacing load keeps an earlier state of a decision", async () => {
    const moved = await movedSource();
    const saveKey = "case-law/saves/held.json";
    await db
      .insert(caseLawSavedStates)
      .values({ decisionId: moved.decisionId, saveKey });

    (await expectRefused(moved.sourceId)).toMatchObject({
      type: "refused",
      reason: "pointer",
      references: [
        { holder: "saved-state", id: moved.decisionId, key: saveKey },
      ],
    });
  });

  test("refuses while a pack holds a payload, unless the source's writer names no files", async () => {
    const pack = async (moved: MovedSource) => {
      await db
        .update(caseLawDecisions)
        .set({ sourceRawS3Key: packedAddress(moved.envelope) })
        .where(eq(caseLawDecisions.id, moved.decisionId));
    };
    const moved = await movedSource();
    await pack(moved);
    (await expectRefused(moved.sourceId)).toMatchObject({
      type: "refused",
      reason: "payload",
      census: { packed: 0, unmovable: 1 },
      reported: [
        {
          decisionId: moved.decisionId,
          detail: expect.stringContaining("pack:"),
        },
      ],
    });

    const bulk = await movedSource();
    await pack(bulk);
    await db
      .update(caseLawSources)
      .set({ adapterKey: IMPORT_SOURCE_KEYS.COURTLISTENER })
      .where(eq(caseLawSources.id, bulk.sourceId));
    expect(await sweepLegacy(bulk.sourceId)).toMatchObject({
      type: "swept",
      census: { packed: 1 },
    });
    await db
      .update(caseLawSources)
      .set({ adapterKey: `raw-erasure-${bulk.sourceId}` })
      .where(eq(caseLawSources.id, bulk.sourceId));
  });

  test.each([{ withdrawn: false }, { withdrawn: true }])(
    "refuses while a payload kept in its row names a source-wide file (withdrawn: $withdrawn)",
    async ({ withdrawn }) => {
      const moved = await movedSource();
      await db
        .update(caseLawDecisions)
        .set({
          sourceRawS3Key: null,
          sourceRaw: new TextDecoder().decode(moved.envelope),
          ...(withdrawn
            ? { textWithdrawnAt: OBSERVED_AT, fulltext: null }
            : {}),
        })
        .where(eq(caseLawDecisions.id, moved.decisionId));

      (await expectRefused(moved.sourceId)).toMatchObject({
        type: "refused",
        reason: "payload",
        census: { unmovable: 1 },
        reported: [
          {
            decisionId: moved.decisionId,
            detail: expect.stringContaining(moved.fileKey),
          },
        ],
      });
    },
  );

  test("refuses while a decision's own file has another length than its payload states", async () => {
    const moved = await movedSource();
    fake.put(envBase.S3_BUCKET, moved.ownFile, "%P", "application/pdf");

    // The recurring pass sees it too, by the request it makes anyway.
    expect((await migrateSource(moved.sourceId)).counts).toMatchObject({
      current: 0,
      dangling: 1,
    });
    (await expectRefused(moved.sourceId)).toMatchObject({
      type: "refused",
      reason: "payload",
      census: { dangling: 1 },
      reported: [{ detail: expect.stringContaining(moved.ownFile) }],
    });
  });

  test("refuses while a decision's own file holds other bytes of the same length beside a source-wide twin", async () => {
    const moved = await movedSource();
    const intact =
      fake.objects.get(bucketId(moved.ownFile))?.bytes ?? panic("No file");
    fake.put(
      envBase.S3_BUCKET,
      moved.ownFile,
      intact.map((byte, index) => (index === 0 ? byte + 1 : byte)),
      "application/pdf",
    );

    (await expectRefused(moved.sourceId)).toMatchObject({
      type: "refused",
      reason: "payload",
      census: { dangling: 1 },
      reported: [{ detail: expect.stringContaining(moved.ownFile) }],
    });

    // With no twin to restore it from, the sweep takes nothing from it.
    fake.objects.delete(bucketId(moved.fileKey));
    expect(await sweepLegacy(moved.sourceId)).toMatchObject({ type: "swept" });
  });

  test.each([
    {
      form: "one malformed reference",
      change: (envelope: EnvelopeJson, key: string) => ({
        ...envelope,
        objects: { ...envelope.objects, broken: { location: key } },
      }),
    },
    {
      form: "references that are no map",
      change: (envelope: EnvelopeJson, key: string) => ({
        ...envelope,
        objects: key,
      }),
    },
    {
      form: "a null where references go",
      change: (envelope: EnvelopeJson) => ({ ...envelope, objects: null }),
    },
    {
      form: "a number where references go",
      change: (envelope: EnvelopeJson) => ({ ...envelope, objects: 1 }),
    },
    {
      form: "a later version",
      change: (envelope: EnvelopeJson) => ({ ...envelope, version: 2 }),
    },
    {
      form: "a part that is not text",
      change: (envelope: EnvelopeJson) => ({ ...envelope, parts: { a: 1 } }),
    },
  ])("refuses while a whole envelope has $form", async ({ change }) => {
    const moved = await movedSource();
    const envelope: EnvelopeJson = JSON.parse(
      new TextDecoder().decode(moved.envelope),
    );
    const key = putOwnPayload(
      moved,
      JSON.stringify(change(envelope, moved.fileKey)),
    );
    await db
      .update(caseLawDecisions)
      .set({ sourceRawS3Key: key })
      .where(eq(caseLawDecisions.id, moved.decisionId));

    (await expectRefused(moved.sourceId)).toMatchObject({
      type: "refused",
      reason: "payload",
      census: { unmovable: 1 },
      reported: [{ detail: expect.stringContaining(key) }],
    });
  });

  test("names each row it refuses for, and what an operator can do", async () => {
    const moved = await movedSource();
    await plantIdentity({
      rowSourceId: await createSource(),
      decisionId: moved.decisionId,
      key: putOwnPayload(moved, moved.envelope),
    });
    const refusal = await sweepLegacy(moved.sourceId);
    const lines =
      refusal.type === "refused"
        ? legacyRawSweepRefusalLines(refusal).join("\n")
        : panic("The sweep was not refused");
    expect(lines).toContain("identity\theld\t");
    expect(lines).toContain(moved.fileKey);
  });
});

describe("a payload of the older layout that is not what its key names", () => {
  /** A damaged decision and, after it in the walk, an intact one. */
  const damagedThenIntact = async () => {
    const sourceId = await createSource();
    const rows = [
      await legacyDecision({
        sourceId,
        caseNumber: "XV. ÚS 2/2026",
        listing: '{"id":2}',
        file: "%PDF two",
      }),
      await legacyDecision({
        sourceId,
        caseNumber: "XV. ÚS 3/2026",
        listing: '{"id":3}',
        file: "%PDF three",
      }),
    ].toSorted((a, b) => (a.decisionId < b.decisionId ? -1 : 1));
    return {
      sourceId,
      damaged: rows[0] ?? panic("Two decisions are seeded"),
      intact: rows[1] ?? panic("Two decisions are seeded"),
    };
  };

  /** One run of the scheduled pass over a source, and what it reported. */
  const runScheduledPass = async (sourceId: SafeId<"caseLawSource">) => {
    const jobId = `raw-rows-${sourceId}`;
    await db.insert(schedulerJobs).values(
      createLeasedSchedulerJobFixture({
        id: jobId,
        task: jobId,
        nextRunAt: new Date("2026-01-01T00:00:00Z"),
        payload: { cursor: null },
      }),
    );
    const readJob = async () =>
      (
        await db.select().from(schedulerJobs).where(eq(schedulerJobs.id, jobId))
      ).at(0) ?? panic("The job row is missing");
    const job = await readJob();
    const warned: unknown[] = [];
    await createReconcileCaseLawRawRowsTask({
      scopedDb,
      reconcilePage: async (options) =>
        await reconcileCaseLawRawLayoutPage({ ...options, sourceId }),
    })(
      asTestRaw<SchedulerTaskContext>({
        db,
        dueAt: DueSlot.of(job),
        job,
        logger: {
          ...logger,
          warn: (event: string, attributes?: Record<string, unknown>) => {
            warned.push({ event, ...attributes });
          },
        },
        payload: job.payload,
        runId: createSafeId<"schedulerJobRun">(),
        scheduleContinuation: () => undefined,
        signal: signal(),
      }),
    );
    return { warned, payload: (await readJob()).payload };
  };

  test.each([...DAMAGED_PAYLOADS])(
    "is named, left as it is and passed by the scheduled pass when $form",
    async ({ damage }) => {
      const { sourceId, damaged, intact } = await damagedThenIntact();
      const envelope =
        fake.objects.get(bucketId(damaged.payloadKey))?.bytes ??
        panic("The fixture stores its envelope");
      fake.put(
        envBase.S3_BUCKET,
        damaged.payloadKey,
        damage(envelope),
        SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
      );

      const requestsBefore = fake.requests.length;
      const { warned, payload } = await runScheduledPass(sourceId);
      const readsOf = (key: string) =>
        fake.requests
          .slice(requestsBefore)
          .filter((request) => request.method === "GET" && request.key === key)
          .length;
      // Checking a payload costs no further read, damaged or not.
      expect(readsOf(damaged.payloadKey)).toBe(1);
      expect(readsOf(intact.payloadKey)).toBe(1);

      // Nothing is written for it, under no key.
      expect(keysUnder(prefixOf(sourceId, damaged.decisionId))).toEqual([]);
      expect((await rowOf(damaged.decisionId))?.sourceRawS3Key).toBe(
        damaged.payloadKey,
      );
      expect(warned).toEqual([
        {
          event: "case_law.raw_storage.row_unreconciled",
          decisionId: damaged.decisionId,
          outcome: "unmovable",
          detail: expect.stringContaining(damaged.payloadKey),
        },
      ]);
      // The walk goes past it: the next decision moves and the lap ends.
      expect((await rowOf(intact.decisionId))?.sourceRawS3Key).toStartWith(
        prefixOf(sourceId, intact.decisionId),
      );
      expect(payload).toEqual({ cursor: null });
    },
  );

  test.each([...DAMAGED_PAYLOADS])(
    "is refused by the copy of a payload that names no files when $form",
    async ({ damage }) => {
      const { sourceId, damaged } = await damagedThenIntact();
      const page = bytesOf("<html><p>Rozhodnutie o veci samej.</p></html>");
      const pageKey = `case-law/raw/${sourceId}/${sha256(page)}`;
      fake.put(envBase.S3_BUCKET, pageKey, damage(page), "text/html");
      await db
        .update(caseLawDecisions)
        .set({ sourceRawS3Key: pageKey, sourceRawContentType: "text/html" })
        .where(eq(caseLawDecisions.id, damaged.decisionId));

      expect((await migrateSource(sourceId)).counts).toMatchObject({
        migrated: 1,
        unmovable: 1,
      });
      expect((await rowOf(damaged.decisionId))?.sourceRawS3Key).toBe(pageKey);
      expect(keysUnder(prefixOf(sourceId, damaged.decisionId))).toEqual([]);
    },
  );
});

describe("an attachment its publisher removed", () => {
  test("keeps its objects under the host's prefix, reuses them unchanged, and leaves with the host's erasure", async () => {
    const court =
      legacyTrustedUsaCourts().at(0) ?? panic("USA fixture court is absent");
    const hostSource = await createSource();
    const hostAdapterKey =
      (
        await db
          .select({ adapterKey: caseLawSources.adapterKey })
          .from(caseLawSources)
          .where(eq(caseLawSources.id, hostSource))
      ).at(0)?.adapterKey ?? panic("Host source is absent");
    const collection = createSafeId<"caseLawSource">();
    const collectionAdapterKey = `raw-erasure-collection-${collection}`;
    await db.insert(caseLawSources).values({
      id: collection,
      adapterKey: collectionAdapterKey,
      name: "raw erasure collection fixture",
      config: { [REMOVAL_RECONCILIATION_CONFIG_KEY]: { status: "enabled" } },
    });
    const metadataSchema = v.object({ part: collectionDocumentPartSchema });
    const collectionContract = {
      ...sourceContractForAdapter(collectionAdapterKey),
      heldDecisionAttachment: {
        hostAdapterKeys: [hostAdapterKey],
        metadataKey: "collectionFixture",
        metadataSchema,
        documentPartSchema: v.pipe(
          metadataSchema,
          v.transform(({ part }) => part),
        ),
        declaredIdentifierTypes: [DECISION_IDENTIFIER_TYPES.REPORTER_CITATION],
        docketHeldUnderOtherDate: "park-for-review",
      } as const satisfies HeldDecisionAttachment<string>,
    };
    const part = {
      extent: "section",
      sectionNumber: 1,
      firstBlock: 1,
      afterLastBlock: 2,
      collectionLabel: "No. 7",
      legalSentence: null,
      keywords: ["Subject"],
    } as const satisfies CollectionDocumentPart;
    // The host and the collection's post print one ruling: its court,
    // docket and date name the host.
    const ruling = (post: string, withPart: boolean) => {
      const blocks = ["Report prefix", "The ruling", "Report suffix"].map(
        (plainText, n) =>
          ({
            type: "paragraph",
            id: `p${String(n)}`,
            anchorId: `a${String(n)}`,
            number: n + 1,
            plainText,
            inlines: [{ type: "text", text: plainText }],
          }) satisfies Block,
      );
      return plainTextIngestionResult({
        country: "USA",
        language: "en",
        court: court.name,
        courtId: court.courtId,
        caseNumber: "24-77",
        decisionDate: "2024-01-01",
        sourceDocumentId: post,
        sourceUrl: `https://example.test/${post}`,
        documentAst: {
          version: 1,
          source: {
            system: "raw-erasure",
            documentId: post,
            webUrl: `https://example.test/${post}`,
            printUrl: `https://example.test/${post}`,
          },
          metadata: {
            caseNumber: "24-77",
            ecli: null,
            court: court.name,
            decisionDate: "2024-01-01",
            decisionType: "Judgment",
            keywords: [],
            statutes: [],
          },
          blocks,
        } satisfies DocumentAst,
        fulltext: blocks.map(({ plainText }) => plainText).join("\n"),
        rawHash: sha256(post),
        metadata: withPart ? { collectionFixture: { part } } : {},
        textFields: absentDecisionTextFields(TEXT_ABSENCE_REASON.NOT_PUBLISHED),
        sourceRaw: encodeSourceRawEnvelope({ listing: `{"post":"${post}"}` }),
        sourceRawContentType: SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
      });
    };
    let order = 0n;
    const ingest = async (
      sourceId: SafeId<"caseLawSource">,
      post: string,
      resolveSourceContract?: SourceContractResolver,
    ) => {
      order += 1n;
      return (
        await processDecision(
          {
            input: ruling(post, resolveSourceContract !== undefined),
            sourceId,
            scopedDb,
            observedAt: new Date(Date.UTC(2026, 11, 17, 10, 0, Number(order))),
            observationOrder: order,
          },
          resolveSourceContract,
        )
      ).unwrap();
    };
    const asCollection: SourceContractResolver = async () =>
      await Promise.resolve(collectionContract);
    await ingest(hostSource, "host-77");
    const hostId = await decisionIdOf(hostSource, "24-77");
    const prefix = prefixOf(hostSource, hostId);
    await ingest(collection, "post-7", asCollection);
    const attached = async () =>
      await db
        .select({
          hostId: caseLawHeldDecisionAttachments.hostDecisionId,
          raw: caseLawHeldDecisionAttachments.sourceRawS3Key,
          body: caseLawHeldDecisionAttachments.documentBodyS3Key,
        })
        .from(caseLawHeldDecisionAttachments)
        .where(eq(caseLawHeldDecisionAttachments.sourceId, collection));
    const first =
      (await attached()).at(0) ?? panic("The post was not attached");
    const raw = first.raw ?? panic("The post stored no raw payload");
    const body = first.body ?? panic("The post stored no document body");
    expect(first.hostId).toBe(hostId);
    expect([raw, body].filter((key) => !key.startsWith(prefix))).toEqual([]);
    expect([stored(raw), stored(body)]).toEqual([true, true]);

    // Observed again unchanged, the post writes nothing and keeps its keys.
    const writesUnder = () =>
      fake.requests.filter(
        ({ method, key }) => method === "PUT" && key.startsWith(prefix),
      ).length;
    const writesBefore = writesUnder();
    expect(writesBefore).toBeGreaterThan(0);
    await ingest(collection, "post-7", asCollection);
    expect(await attached()).toEqual([first]);
    expect(writesUnder()).toBe(writesBefore);

    // The publisher stops serving it: the row goes, no object is deleted.
    const removal = await reconcilePublisherRemovals({
      publisherGate: getPublisherRequestGate(),
      scopedDb,
      sourceId: collection,
      signal: signal(),
      probe: publisherRemovalProbe(async (identity) => {
        await Promise.resolve();
        return identity === "post-7"
          ? { type: "absent", evidence: "http-404" }
          : { type: "present", value: null };
      }),
    });
    expect(removal.isOk()).toBe(true);
    expect(await attached()).toEqual([]);
    expect(fake.requests.filter(({ method }) => method === "DELETE")).toEqual(
      [],
    );
    expect([stored(raw), stored(body)]).toEqual([true, true]);

    // The host's erasure deletes its whole prefix, these objects with it.
    await redact(hostId);
    await drainSweeps();
    expect(keysUnder(prefix)).toEqual([]);
  });
});
