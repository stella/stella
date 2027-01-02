import { panic, Result } from "better-result";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  spyOn,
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
import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";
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
  caseLawHeldDecisionAttachments,
  caseLawIndexJobs,
  caseLawRawSweeps,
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
import {
  RAW_LAYOUT_MODE,
  reconcileCaseLawRawLayoutPage,
} from "@/api/lib/legal-search/case-law-raw-layout";
import {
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

const sweepLegacy = async (
  sourceId: SafeId<"caseLawSource">,
  onLegacyKey?: (key: string) => void,
) =>
  await sweepCaseLawLegacyRawSource({
    scopedDb,
    sourceId,
    signal: signal(),
    ...(onLegacyKey === undefined ? {} : { onLegacyKey }),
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

      // Dry run lists the older-layout objects without deleting them; A's
      // entry stays open until those older copies are removed from the bucket.
      const listed: string[] = [];
      expect(
        await sweepLegacy(sourceId, (key) => {
          listed.push(key);
        }),
      ).toMatchObject({ type: "listed" });
      expect(listed).toContain(a.payloadKey);
      expect(listed).toContain(a.fileKey);
      expect(listed).toContain(replacedKey);
      expect(stored(a.payloadKey) && stored(a.fileKey)).toBe(true);
      await drainSweeps();
      expect(await openSweeps()).toEqual([a.decisionId]);

      // Once older-layout objects are removed, the follow-up retires A's entry.
      for (const key of listed) {
        fake.objects.delete(bucketId(key));
      }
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

    const listed: string[] = [];
    expect(
      await sweepLegacy(sourceId, (key) => {
        listed.push(key);
      }),
    ).toMatchObject({ type: "listed", legacyObjects: 1 });
    expect(listed).toEqual([legacyFile]);
    expect(stored(legacyFile)).toBe(true);

    fake.objects.delete(bucketId(legacyFile));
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
    // Only the older-layout original is left; the dry run lists without deleting.
    expect(holding("moved-then-erased")).toEqual([bucketId(a.payloadKey)]);
    const listed: string[] = [];
    expect(
      await sweepLegacy(sourceId, (key) => {
        listed.push(key);
      }),
    ).toMatchObject({ type: "listed", legacyObjects: 2 });
    expect(listed).toContain(a.payloadKey);
    expect(holding("moved-then-erased")).toEqual([bucketId(a.payloadKey)]);
  });
});

describe("the older layout's dry run", () => {
  test("lists blocking rows and older-layout keys while writing nothing and deleting nothing", async () => {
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

    const requestsBeforePointer = fake.requests.length;
    const objectsBeforePointer = [...fake.objects.keys()].toSorted();
    expect(await sweepLegacy(sourceId)).toMatchObject({
      type: "refused",
      reason: "pointer",
      references: [{ holder: "decision", id: a.decisionId, key: a.payloadKey }],
    });
    expect(
      fake.requests
        .slice(requestsBeforePointer)
        .filter(({ method }) => ["PUT", "DELETE", "COPY"].includes(method)),
    ).toEqual([]);
    expect([...fake.objects.keys()].toSorted()).toEqual(objectsBeforePointer);

    await migrateSource(sourceId);
    // A payload in its own prefix naming the older layout: the pointer alone
    // would call this source clean.
    const own = (await rowOf(current))?.sourceRawS3Key ?? "";
    const legacyFileBytes =
      fake.objects.get(bucketId(a.fileKey))?.bytes ??
      panic("The fixture stores the older-layout file");
    const namingLegacyEnvelope = encodeSourceRawEnvelope(
      { listing: "{}" },
      {
        "document-file": {
          location: a.fileKey,
          sha256: sha256(legacyFileBytes),
          contentType: "application/pdf",
          byteLength: legacyFileBytes.byteLength,
        },
      },
    );
    const namingLegacyKey = `${prefixOf(sourceId, current)}payloads/${sha256(namingLegacyEnvelope)}`;
    fake.put(
      envBase.S3_BUCKET,
      namingLegacyKey,
      namingLegacyEnvelope,
      SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
    );
    await db
      .update(caseLawDecisions)
      .set({ sourceRawS3Key: namingLegacyKey })
      .where(eq(caseLawDecisions.id, current));
    const requestsBeforePayload = fake.requests.length;
    expect(await sweepLegacy(sourceId)).toMatchObject({
      type: "refused",
      reason: "payload",
      census: { migrated: 1, unmovable: 0 },
    });
    expect(
      fake.requests
        .slice(requestsBeforePayload)
        .filter(({ method }) => ["PUT", "DELETE", "COPY"].includes(method)),
    ).toEqual([]);
    expect(stored(a.fileKey)).toBe(true);
    await db
      .update(caseLawDecisions)
      .set({ sourceRawS3Key: own })
      .where(eq(caseLawDecisions.id, current));
    fake.objects.delete(bucketId(namingLegacyKey));

    const rowsBefore = await db
      .select()
      .from(caseLawDecisions)
      .where(eq(caseLawDecisions.sourceId, sourceId));
    const objectsBeforeList = [...fake.objects.entries()].map(
      ([key, value]) => [key, Buffer.from(value.bytes).toString("hex")],
    );
    const requestsBeforeList = fake.requests.length;
    const listedKeys: string[] = [];
    const listed = await sweepLegacy(sourceId, (key) => {
      listedKeys.push(key);
    });
    expect(listed).toMatchObject({
      type: "listed",
      legacyObjects: 2,
      referencedAfter: false,
    });
    expect(listedKeys.toSorted()).toEqual([a.fileKey, a.payloadKey].toSorted());
    // Dry run writes nothing and deletes nothing in S3 or the database.
    expect(
      fake.requests
        .slice(requestsBeforeList)
        .filter(({ method }) => ["PUT", "DELETE", "COPY"].includes(method)),
    ).toEqual([]);
    expect(
      [...fake.objects.entries()].map(([key, value]) => [
        key,
        Buffer.from(value.bytes).toString("hex"),
      ]),
    ).toEqual(objectsBeforeList);
    expect(
      await db
        .select()
        .from(caseLawDecisions)
        .where(eq(caseLawDecisions.sourceId, sourceId)),
    ).toEqual(rowsBefore);
    expect(stored(a.payloadKey) && stored(a.fileKey)).toBe(true);
    expect(currentKeys.filter((key) => !stored(key))).toEqual([]);
  });

  /**
   * Two decisions of one source: a neighbor that names only its own objects,
   * and one whose payload, in its own prefix, names a source-wide file.
   */
  const sourceWithPayloadNamingLegacyFile = async () => {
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
    const ownKey = `${prefixOf(sourceId, held.decisionId)}payloads/${sha256(envelope)}`;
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
    "reports a payload that is $form without modifying storage",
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

  const storedKeys = () => [...fake.objects.keys()].toSorted();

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
    await db
      .update(caseLawDecisions)
      .set({
        textWithdrawnAt: new Date("2026-10-01T00:00:00Z"),
        fulltext: null,
      })
      .where(eq(caseLawDecisions.id, withdrawn.decisionId));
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

  test("marks a decision dangling when its own file has another length than its payload states", async () => {
    const sourceId = await createSource();
    const row = await legacyDecision({
      sourceId,
      caseNumber: "IX. ÚS 13/2026",
      listing: '{"id":13}',
      file: "%PDF full length",
    });
    await migrateSource(sourceId);
    const ownFile = (await namedBy(row.decisionId)).at(1) ?? panic("No file");
    fake.put(envBase.S3_BUCKET, ownFile, "%P", "application/pdf");

    expect((await migrateSource(sourceId)).counts).toMatchObject({
      current: 0,
      dangling: 1,
    });
  });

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

  test("keeps an existing attachment's intact pointer and logs the key when a target holds other bytes", async () => {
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
    const collectionAdapterKey = `raw-erasure-collection-b4-${collection}`;
    await db.insert(caseLawSources).values({
      id: collection,
      adapterKey: collectionAdapterKey,
      name: "raw erasure collection b4 fixture",
      config: { [REMOVAL_RECONCILIATION_CONFIG_KEY]: { status: "enabled" } },
    });
    const collectionContract = {
      ...sourceContractForAdapter(collectionAdapterKey),
      heldDecisionAttachment: {
        hostAdapterKeys: [hostAdapterKey],
        metadataKey: "collectionFixture",
        metadataSchema: v.object({}),
        declaredIdentifierTypes: [DECISION_IDENTIFIER_TYPES.REPORTER_CITATION],
        docketHeldUnderOtherDate: "park-for-review",
      } as const satisfies HeldDecisionAttachment<string>,
    };
    const ruling = (post: string, listingText: string, asCollection: boolean) =>
      plainTextIngestionResult({
        country: "USA",
        language: "en",
        court: court.name,
        courtId: court.courtId,
        caseNumber: "24-78",
        decisionDate: "2024-01-01",
        sourceDocumentId: post,
        sourceUrl: `https://example.test/${post}`,
        documentAst: EMPTY_AST,
        fulltext: "The ruling.",
        rawHash: sha256(`${post}:${listingText}`),
        metadata: asCollection ? { collectionFixture: {} } : {},
        textFields: absentDecisionTextFields(TEXT_ABSENCE_REASON.NOT_PUBLISHED),
        sourceRaw: encodeSourceRawEnvelope({ listing: listingText }),
        sourceRawContentType: SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
      });
    let order = 0n;
    const ingest = async (
      sourceId: SafeId<"caseLawSource">,
      post: string,
      listingText: string,
      resolveSourceContract?: SourceContractResolver,
    ) => {
      order += 1n;
      return (
        await processDecision(
          {
            input: ruling(
              post,
              listingText,
              resolveSourceContract !== undefined,
            ),
            sourceId,
            scopedDb,
            observedAt: new Date(Date.UTC(2026, 11, 17, 11, 0, Number(order))),
            observationOrder: order,
          },
          resolveSourceContract,
        )
      ).unwrap();
    };
    const asCollection: SourceContractResolver = async () =>
      await Promise.resolve(collectionContract);
    await ingest(hostSource, "host-78", '{"v":1}');
    const hostId = await decisionIdOf(hostSource, "24-78");
    await ingest(collection, "post-78", '{"v":1}', asCollection);
    const before =
      (
        await db
          .select({ raw: caseLawHeldDecisionAttachments.sourceRawS3Key })
          .from(caseLawHeldDecisionAttachments)
          .where(eq(caseLawHeldDecisionAttachments.sourceId, collection))
      ).at(0)?.raw ?? panic("Attachment raw key missing");
    const nextEnvelope = encodeSourceRawEnvelope({ listing: '{"v":2}' });
    const corruptedTarget = `${prefixOf(hostSource, hostId)}payloads/${sha256(nextEnvelope)}`;
    fake.put(
      envBase.S3_BUCKET,
      corruptedTarget,
      "corrupted-target",
      SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
    );

    const warned: unknown[] = [];
    const warnSpy = spyOn(logger, "warn").mockImplementation(
      (event, attributes) => {
        warned.push({ event, ...attributes });
      },
    );
    let outcome: Awaited<ReturnType<typeof ingest>>;
    try {
      outcome = await ingest(collection, "post-78", '{"v":2}', asCollection);
    } finally {
      warnSpy.mockRestore();
    }

    expect(outcome.status).toBe("complete");
    const after =
      (
        await db
          .select({ raw: caseLawHeldDecisionAttachments.sourceRawS3Key })
          .from(caseLawHeldDecisionAttachments)
          .where(eq(caseLawHeldDecisionAttachments.sourceId, collection))
      ).at(0)?.raw ?? null;
    expect(after).toBe(before);
    expect(warned).toContainEqual(
      expect.objectContaining({ key: corruptedTarget }),
    );
  });

  test("keeps an existing decision's intact pointer and logs the key when a re-observation target holds other bytes", async () => {
    const sourceId = await createSource();
    await observe({
      sourceId,
      caseNumber: "XVII. ÚS 1/2026",
      sourceDocumentId: "b4-decision",
      listing: '{"v":1}',
      order: 1n,
    });
    const decisionId = await decisionIdOf(sourceId, "XVII. ÚS 1/2026");
    const intactKey =
      (await rowOf(decisionId))?.sourceRawS3Key ?? panic("No initial raw key");
    const nextEnvelope = encodeSourceRawEnvelope({ listing: '{"v":2}' });
    const corruptedTarget = `${prefixOf(sourceId, decisionId)}payloads/${sha256(nextEnvelope)}`;
    fake.put(
      envBase.S3_BUCKET,
      corruptedTarget,
      "corrupted-decision-target",
      SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
    );

    const warned: unknown[] = [];
    const warnSpy = spyOn(logger, "warn").mockImplementation(
      (event, attributes) => {
        warned.push({ event, ...attributes });
      },
    );
    let outcome: Awaited<ReturnType<typeof observe>>;
    try {
      outcome = await observe({
        sourceId,
        caseNumber: "XVII. ÚS 1/2026",
        sourceDocumentId: "b4-decision",
        listing: '{"v":2}',
        order: 2n,
      });
    } finally {
      warnSpy.mockRestore();
    }

    expect(outcome.status).toBe("complete");
    expect((await rowOf(decisionId))?.sourceRawS3Key).toBe(intactKey);
    expect(
      new TextDecoder().decode(
        fake.objects.get(bucketId(corruptedTarget))?.bytes,
      ),
    ).toBe("corrupted-decision-target");
    expect(warned).toContainEqual(
      expect.objectContaining({ key: corruptedTarget }),
    );
  });
});
