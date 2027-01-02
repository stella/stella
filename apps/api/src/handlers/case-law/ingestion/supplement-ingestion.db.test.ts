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
import { and, asc, eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import { DECISION_DOCUMENT_ROLE } from "@stll/api-contract/decision-document-role";
import {
  buildPlItem,
  normalizeSaosDumpItem,
  PL_COURTS_PRE_SUPPLEMENT_REASONS_DECISION_TYPE,
  PL_COURTS_STANDALONE_REASONS_DECISION_TYPE,
  plCourtsAdapter,
} from "@stll/case-law-adapters/pl-courts";
import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";
import {
  PUBLISHER_REQUEST,
  withSourceRawObjects,
} from "@stll/case-law-ingestion-core/ingestion-types";
import type {
  DecisionSupplement,
  IngestionResult,
  StoredRawResultReader,
} from "@stll/case-law-ingestion-core/ingestion-types";
import { plainTextIngestionResult } from "@stll/case-law-ingestion-core/plain-text-assembly";
import { getPublisherRequestGate } from "@stll/case-law-ingestion-core/publisher-request-gate-hook";
import { rejectionOf } from "@stll/property-testing/rejection";
import { sha256Hex } from "@stll/sha256/bun";

import { authRelationsPart } from "@/api/db/auth-schema";
import type { createScriptBackfillRuntime } from "@/api/db/backfill-runtime";
import type { ScopedDb } from "@/api/db/safe-db";
import {
  CASE_LAW_DECISION_ALIAS_PAIR_KIND,
  caseLawCitations,
  caseLawCorpusPackRefs,
  caseLawDecisionAliases,
  caseLawDecisions,
  caseLawDecisionSupplements,
  caseLawIndexJobs,
  caseLawIngestionFailureEvidence,
  caseLawIngestionFailures,
  caseLawRemovalReconciliationItems,
  caseLawSearchDocuments,
  caseLawSources,
  caseLawWithdrawalHolds,
  relations,
  schedulerJobs,
} from "@/api/db/schema";
import { envBase } from "@/api/env-base";
import { redactCaseLawDecision } from "@/api/handlers/case-law/erasure";
import {
  buildCzNsSbirkaDecision,
  czNsSbirkaAdapter,
} from "@/api/handlers/case-law/ingestion/adapters/cz-ns-sbirka";
import { runIngestionPipeline } from "@/api/handlers/case-law/ingestion/pipeline";
import { processDecision } from "@/api/handlers/case-law/ingestion/pipeline/decision";
import {
  PROCESS_DECISION_RETRY_REASON,
  PROCESS_DECISION_STATUS,
  SUPPLEMENT_RETRY_REASON,
} from "@/api/handlers/case-law/ingestion/pipeline/outcomes";
import { processSupplement } from "@/api/handlers/case-law/ingestion/pipeline/supplement";
import {
  absorbStandaloneSupplementRow,
  rehomeSupplementRaw,
} from "@/api/handlers/case-law/ingestion/supplement-absorption";
import { settleAbsorptionHold } from "@/api/handlers/case-law/ingestion/supplement-absorption-retry";
import { DOCUMENT_SUPPLEMENTS_METADATA_KEY } from "@/api/handlers/case-law/ingestion/supplement-composition";
import { redactCaseLawDecisionWithSupplementHolders } from "@/api/handlers/case-law/ingestion/supplement-erasure";
import { discoverDecisionSupplementHolders } from "@/api/handlers/case-law/ingestion/supplement-holder-discovery";
import {
  DOCUMENT_REMOVAL,
  withdrawCaseLawDecisionDocument,
  withdrawOwnedCaseLawDecisionDocument,
} from "@/api/handlers/case-law/withdraw-document";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { ABSORBED_INTO_METADATA_KEY } from "@/api/lib/case-law/decision-absorption";
import { decisionTextShown } from "@/api/lib/case-law/decision-text-availability";
import { publishedCaseLawDecisionFor } from "@/api/lib/case-law/published-decisions-sql";
import { createSealedRereadRunTx } from "@/api/lib/case-law/reread-store";
import { readCaseLawVisibilityRevisionTx } from "@/api/lib/case-law/visibility-revision";
import { timestampCasToken } from "@/api/lib/db/timestamp-cas";
import {
  UNPERSISTABLE_DECISION_FIELDS,
  UnpersistableDecisionFieldError,
} from "@/api/lib/errors/tagged-errors";
import {
  reconcileCaseLawCorpusUploadIntents,
  recordCorpusPackRefsTx,
} from "@/api/lib/legal-search/case-law-corpus-upload-intents";
import { sweepCaseLawRawDecision } from "@/api/lib/legal-search/case-law-raw-sweeps";
import { acquireCaseLawSourceIngestionLease } from "@/api/lib/legal-search/case-law-source-ingestion-lease";
import { formatCorpusLocation } from "@/api/lib/legal-search/corpus-location";
import { putCorpusPacks } from "@/api/lib/legal-search/corpus-pack-writer";
import { corpusKeys } from "@/api/lib/legal-search/corpus-storage";
import {
  eraseRawDocument,
  RAW_SOURCE_FAMILY,
  rawDocumentPrefix,
} from "@/api/lib/legal-search/raw-source-storage";
import {
  REMOVAL_PENDING_REASON,
  REMOVAL_RETRY_KIND,
} from "@/api/lib/legal-search/removal-reconciliation-state";
import {
  persistRemovalOutcomeTx,
  removalReconciliationCountsQuery,
  selectDueRemovalRetries,
} from "@/api/lib/legal-search/removal-reconciliation-store";
import {
  selectDueAbsorptionHolds,
  withdrawalHoldCensusQuery,
} from "@/api/lib/legal-search/withdrawal-hold-store";
import { logger } from "@/api/lib/observability/logger";
import { DueSlot } from "@/api/lib/scheduler/due-slot";
import {
  createReconcileAbsorptionHoldsTask,
  RECONCILE_ABSORPTION_HOLDS_TASK,
} from "@/api/lib/scheduler/tasks/case-law-absorption-holds";
import { czNsSbirkaRecordedPage } from "@/api/tests/helpers/case-law-enrolled-fixtures";
import { refuseObjectWrites } from "@/api/tests/helpers/corpus-transfer";
import { DAMAGED_PAYLOADS } from "@/api/tests/helpers/damaged-payload";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import type { FakeS3 } from "@/api/tests/helpers/fake-s3";
import { installRecordingLogger } from "@/api/tests/helpers/recording-telemetry";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  interruptedScopedDb,
  testTransaction,
} from "@/api/tests/helpers/test-transaction";
import {
  createIngestionRoleScopedDb,
  createTestPglite,
} from "@/api/tests/pglite-test-db";

// Written reasons SAOS publishes apart from their ruling, through the real
// adapter and the real pipeline: the ruling's payload lands in an in-process
// object store, and composing the reasons into it rebuilds the ruling from
// that stored payload, exactly as a production merge does.

/** Ids and citation texts compared as code units, not as words. */
const byCodeUnit = (left: string, right: string): number => {
  if (left < right) {
    return -1;
  }
  return left > right ? 1 : 0;
};

let fake: FakeS3;
let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof connect>;

const connect = (pglite: Awaited<ReturnType<typeof createTestPglite>>) =>
  drizzle({
    client: pglite,
    relations: { ...relations, ...authRelationsPart },
  });

const scopedDb: ScopedDb = async (callback) =>
  await createIngestionRoleScopedDb(db)(callback);

/** What the source's ingestion health says about withdrawals and their holds. */
const withdrawalCensusOf = async (sourceId: SafeId<"caseLawSource">) => {
  const census =
    (
      await scopedDb(
        async (tx) => await withdrawalHoldCensusQuery(tx, [sourceId]),
      )
    ).at(0) ?? panic("Missing the source's withdrawal census");
  const removals =
    (
      await scopedDb(
        async (tx) => await removalReconciliationCountsQuery(tx, [sourceId]),
      )
    ).at(0) ?? panic("Missing the source's removal counts");
  return {
    withdrawn: census.withdrawnDecisions,
    unowned: census.unownedWithdrawals,
    stale: census.staleHolds,
    pending: census.pendingHolds,
    cannotRebuild: census.cannotRebuildHolds,
    nextErasureRetry: removals.nextErasureRetryAt,
  };
};

/** The instant the row is withdrawn at; the caller expects it withdrawn. */
const instantOf = async (id: SafeId<"caseLawDecision">) =>
  (await withdrawalMarkOf(id)).token ?? panic(`${id} is not withdrawn`);

/** The holds on one decision, by owner, with the instant each names. */
const holdsOn = async (decisionId: SafeId<"caseLawDecision">) =>
  await db
    .select({
      ownerKind: caseLawWithdrawalHolds.ownerKind,
      ownerDecisionId: caseLawWithdrawalHolds.ownerDecisionId,
      since: timestampCasToken(caseLawWithdrawalHolds.since),
      state: caseLawWithdrawalHolds.state,
      cannotRebuildReason: caseLawWithdrawalHolds.cannotRebuildReason,
    })
    .from(caseLawWithdrawalHolds)
    .where(eq(caseLawWithdrawalHolds.decisionId, decisionId))
    .orderBy(asc(caseLawWithdrawalHolds.ownerDecisionId));

beforeAll(async () => {
  client = await createTestPglite();
  db = connect(client);
}, 120_000);

afterAll(async () => {
  await client.close();
});

beforeEach(() => {
  fake = startFakeS3();
});

afterEach(() => {
  fake.stop();
});

/** The key a decision's text is stored at, for content told apart by a name. */
const corpusTextKey = (
  documentId: SafeId<"caseLawDecision">,
  content: string,
): string =>
  corpusKeys({
    documentId,
    jurisdiction: "POL",
    contentHash: sha256Hex(content),
  }).textKey;

const withdrawalOf = async (id: SafeId<"caseLawDecision">) =>
  (
    await db
      .select({
        fulltext: caseLawDecisions.fulltext,
        textWithdrawn: sql<
          string | null
        >`${caseLawDecisions.textWithdrawnAt}::text`,
      })
      .from(caseLawDecisions)
      .where(eq(caseLawDecisions.id, id))
  ).at(0) ?? panic("the ruling is gone");

const readStoredRaw: StoredRawResultReader = async (key) =>
  await Promise.resolve(
    Result.ok(fake.objects.get(`${envBase.S3_BUCKET}/${key}`)?.bytes ?? null),
  );

const storedPayloadKeyOf = async (id: SafeId<"caseLawDecision">) =>
  (
    await db
      .select({ key: caseLawDecisions.sourceRawS3Key })
      .from(caseLawDecisions)
      .where(eq(caseLawDecisions.id, id))
  ).at(0)?.key ?? panic("the decision names no stored payload");

/** Replace the decision's stored payload under the key it keeps. */
const damageStoredPayload = async (
  id: SafeId<"caseLawDecision">,
  damage: (intact: Uint8Array) => Uint8Array,
) => {
  const key = await storedPayloadKeyOf(id);
  const stored =
    fake.objects.get(`${envBase.S3_BUCKET}/${key}`) ??
    panic("the decision's payload is not stored");
  fake.put(envBase.S3_BUCKET, key, damage(stored.bytes));
  return key;
};

const reparseStoredRaw =
  plCourtsAdapter.reparseStoredRaw ??
  panic("pl-courts declares no reparseStoredRaw");

const COURT = "Sąd Okręgowy we Wrocławiu";
const DOCKET = "IV Ka 95/18";
/** What only the reasons say, and a decision only the reasons cite. */
const REASONS_TEXT =
  "Apelacja nie zasługiwała na uwzględnienie, jak wskazał Sąd Najwyższy w wyroku z dnia 5 marca 2015 r., sygn. akt V CSK 293/14.";
const RULING_TEXT = "Sąd utrzymuje w mocy zaskarżony wyrok.";

type SaosRowOptions = {
  id: number;
  judgmentType: "SENTENCE" | "DECISION" | "REASONS";
  judgmentDate: string;
  caseNumber?: string;
  body: string;
};

/** One dump row as SAOS lists a common-court judgment with its court. */
const saosRow = ({
  id,
  judgmentType,
  judgmentDate,
  caseNumber = DOCKET,
  body,
}: SaosRowOptions): Record<string, unknown> => ({
  id,
  courtType: "COMMON",
  courtCases: [{ caseNumber }],
  judgmentType,
  judgmentDate,
  judges: [{ name: "Andrzej Szawel", function: null, specialRoles: [] }],
  division: { id: 1083, court: { id: 42, name: COURT } },
  source: {
    code: "COMMON_COURT",
    judgmentId: `152515000002006_${caseNumber.replaceAll(/\W+/gu, "_")}_Uz_${judgmentDate}_${String(id)}`,
  },
  textContent: `<p>Sygn. akt ${caseNumber}</p><div><h2>${
    judgmentType === "REASONS" ? "UZASADNIENIE" : "WYROK"
  }</h2><p>${body}</p></div>`,
});

const itemOf = (row: Record<string, unknown>) =>
  buildPlItem({
    listingItem: normalizeSaosDumpItem(row),
    detail: null,
    rawParts: { "listing-dump": JSON.stringify(row) },
  }) ?? panic("the row built nothing");

const decisionOf = (row: Record<string, unknown>): IngestionResult => {
  const item = itemOf(row);
  return item.type === "decision"
    ? item.decision
    : panic("expected the row to be a decision");
};

const supplementOf = (row: Record<string, unknown>): DecisionSupplement => {
  const item = itemOf(row);
  return item.type === "supplement"
    ? item.supplement
    : panic("expected the row to be a supplement");
};

type Fixture = {
  sourceId: SafeId<"caseLawSource">;
  nextObservationOrder: () => Promise<bigint>;
};

/** A docket-keyed source unless the test names a registered adapter. */
const newSource = async (adapterKey?: string): Promise<Fixture> => {
  const sourceId = createSafeId<"caseLawSource">();
  await db.insert(caseLawSources).values({
    id: sourceId,
    adapterKey: adapterKey ?? `${ADAPTER_KEYS.PL_COURTS}-${sourceId}`,
    name: "pl-courts supplement fixture",
  });
  let order = 0n;
  return {
    sourceId,
    nextObservationOrder: async () => {
      order += 1n;
      return await Promise.resolve(order);
    },
  };
};

/** An adapter has one source: the one an earlier test registered gives way. */
const freePlCourtsAdapter = async () => {
  await db
    .update(caseLawSources)
    .set({ adapterKey: sql`'retired-' || ${caseLawSources.id}` })
    .where(eq(caseLawSources.adapterKey, ADAPTER_KEYS.PL_COURTS));
};

const ingestDecision = async (
  { sourceId, nextObservationOrder }: Fixture,
  input: IngestionResult,
) => {
  const outcome = (
    await processDecision({
      input,
      sourceId,
      scopedDb,
      observedAt: new Date("2026-09-23T10:00:00.000Z"),
      observationOrder: await nextObservationOrder(),
    })
  ).unwrap();
  expect(outcome.status).toBe(PROCESS_DECISION_STATUS.COMPLETE);
  return outcome;
};

const ingestSupplement = async (
  { sourceId, nextObservationOrder }: Fixture,
  supplement: DecisionSupplement,
) =>
  (
    await processSupplement({
      supplement,
      sourceId,
      scopedDb,
      observedAt: new Date("2026-09-23T10:00:00.000Z"),
      nextObservationOrder,
      reparseStoredRaw,
      readStoredRaw,
    })
  ).unwrap();

const decisionRows = async (sourceId: SafeId<"caseLawSource">) =>
  await db
    .select({
      id: caseLawDecisions.id,
      sourceDocumentId: caseLawDecisions.sourceDocumentId,
      decisionType: caseLawDecisions.decisionType,
      fulltext: caseLawDecisions.fulltext,
      sourceHash: caseLawDecisions.sourceHash,
      citationKey: caseLawDecisions.citationKey,
      metadata: caseLawDecisions.metadata,
      sourceRawS3Key: caseLawDecisions.sourceRawS3Key,
      updatedAt: caseLawDecisions.updatedAt,
    })
    .from(caseLawDecisions)
    .where(eq(caseLawDecisions.sourceId, sourceId))
    .orderBy(asc(caseLawDecisions.sourceDocumentId));

const decisionBy = async (
  sourceId: SafeId<"caseLawSource">,
  sourceDocumentId: string,
) =>
  (await decisionRows(sourceId)).find(
    (row) => row.sourceDocumentId === sourceDocumentId,
  ) ?? panic(`no decision ${sourceDocumentId}`);

const observationOrderOf = async (id: SafeId<"caseLawDecision">) =>
  (
    await db
      .select({ order: caseLawDecisions.sourceObservationOrder })
      .from(caseLawDecisions)
      .where(eq(caseLawDecisions.id, id))
      .limit(1)
  ).at(0)?.order ?? panic(`no observation order for ${id}`);

/** The row's withdrawal from publication, as its instant and exact token. */
const withdrawalMarkOf = async (id: SafeId<"caseLawDecision">) =>
  (
    await db
      .select({
        at: caseLawDecisions.textWithdrawnAt,
        token: timestampCasToken(caseLawDecisions.textWithdrawnAt),
      })
      .from(caseLawDecisions)
      .where(eq(caseLawDecisions.id, id))
      .limit(1)
  ).at(0) ?? panic(`no decision ${id}`);

/** The row's document text: null once its document is taken back. */
const standingDocumentOf = async (id: SafeId<"caseLawDecision">) =>
  (
    await db
      .select({ fulltext: caseLawDecisions.fulltext })
      .from(caseLawDecisions)
      .where(eq(caseLawDecisions.id, id))
      .limit(1)
  ).at(0)?.fulltext ?? null;

const publishedIds = async (sourceId: SafeId<"caseLawSource">) =>
  (
    await db
      .select({ sourceDocumentId: caseLawDecisions.sourceDocumentId })
      .from(caseLawDecisions)
      .where(
        and(
          eq(caseLawDecisions.sourceId, sourceId),
          publishedCaseLawDecisionFor(caseLawDecisions),
        ),
      )
  ).map(({ sourceDocumentId }) => sourceDocumentId);

const citationsOf = async (decisionId: SafeId<"caseLawDecision">) =>
  (
    await db
      .select({ citationText: caseLawCitations.citationText })
      .from(caseLawCitations)
      .where(eq(caseLawCitations.citingDecisionId, decisionId))
  )
    .map(({ citationText }) => citationText)
    .toSorted(byCodeUnit);

const supplementRow = async (
  sourceId: SafeId<"caseLawSource">,
  sourceDocumentId: string,
) =>
  (
    await db
      .select({
        decisionId: caseLawDecisionSupplements.decisionId,
        sourceHash: caseLawDecisionSupplements.sourceHash,
        mergedSourceHash: caseLawDecisionSupplements.mergedSourceHash,
        sourceRawS3Key: caseLawDecisionSupplements.sourceRawS3Key,
        metadata: caseLawDecisionSupplements.metadata,
      })
      .from(caseLawDecisionSupplements)
      .where(
        and(
          eq(caseLawDecisionSupplements.sourceId, sourceId),
          eq(caseLawDecisionSupplements.sourceDocumentId, sourceDocumentId),
        ),
      )
  ).at(0) ?? panic(`no supplement ${sourceDocumentId}`);

/**
 * The fixture numbers observations itself; a write under the source's lease
 * takes the source's counter, which starts past them here.
 */
const advanceSourceCounter = async (sourceId: SafeId<"caseLawSource">) => {
  await db
    .update(caseLawSources)
    .set({ observationOrder: 1_000_000n })
    .where(eq(caseLawSources.id, sourceId));
};

/** The raw object keys stored under one decision's own prefix. */
const rawKeysUnder = (
  sourceId: SafeId<"caseLawSource">,
  documentId: SafeId<"caseLawDecision">,
): string[] => {
  const bucket = `${envBase.S3_BUCKET}/`;
  const prefix = rawDocumentPrefix({
    family: RAW_SOURCE_FAMILY.CASE_LAW,
    sourceId,
    documentId,
  });
  return [...fake.objects.keys()]
    .filter((id) => id.startsWith(`${bucket}${prefix}`))
    .map((id) => id.slice(bucket.length))
    .toSorted(byCodeUnit);
};

const RULING = saosRow({
  id: 339_002,
  judgmentType: "SENTENCE",
  judgmentDate: "2018-03-22",
  body: RULING_TEXT,
});
/** The same ruling, long enough that the middle of its payload is its text. */
const LONG_RULING = saosRow({
  id: 339_002,
  judgmentType: "SENTENCE",
  judgmentDate: "2018-03-22",
  body: `${RULING_TEXT} `.repeat(40),
});

const REASONS = saosRow({
  id: 339_001,
  judgmentType: "REASONS",
  judgmentDate: "2018-04-19",
  body: REASONS_TEXT,
});

/** The same reasons, corrected to a docket under which no ruling is stored. */
const UNRULED_REASONS = saosRow({
  id: 339_001,
  judgmentType: "REASONS",
  judgmentDate: "2018-04-19",
  caseNumber: "III Ca 512/18",
  body: REASONS_TEXT,
});

const recoveryCases = [
  "newer observation",
  "replay",
  "sealed",
  "seal during transfer",
  "withdraw pending",
  "withdraw settled",
  "withdraw during transfer",
] as const;

const recoverMirror = async (scenario: (typeof recoveryCases)[number]) => {
  const reader = db;
  let boundaries = 0;
  for (let cut = 0; cut <= boundaries; cut++) {
    const sealing =
      scenario === "sealed" || scenario === "seal during transfer";
    if (sealing) {
      await freePlCourtsAdapter();
    }
    const fixture = await newSource(
      sealing ? ADAPTER_KEYS.PL_COURTS : undefined,
    );
    await ingestDecision(fixture, decisionOf(RULING));
    const { id } = await decisionBy(fixture.sourceId, "339002");
    const merged = { disposition: { type: "merged", judgmentId: id } };
    const read = async () =>
      (await reader.query.caseLawDecisions.findFirst({
        where: { id: { eq: id } },
        columns: {
          corpusMirrorStatus: true,
          textS3Key: scenario !== "replay",
          normalizedS3Key: scenario !== "replay",
          astS3Key: scenario !== "replay",
          contentHash: scenario !== "replay",
          fulltext: true,
          sourceHash: true,
          documentAst: true,
          sections: true,
          sourceObservationOrder: true,
        },
      })) ?? panic("missing judgment");
    const status = async () => (await read()).corpusMirrorStatus;
    let uploads = 0;
    let duringTransfer: (() => Promise<unknown>) | undefined;
    const visit = async (
      connection: ScopedDb,
      supplement = supplementOf(REASONS),
      readRaw = readStoredRaw,
    ) =>
      (
        await processSupplement({
          ...fixture,
          supplement,
          scopedDb: connection,
          observedAt: new Date("2026-09-23T10:00:00Z"),
          reparseStoredRaw,
          readStoredRaw: readRaw,
          corpus: {
            mode: "dual-write",
            transfer: {
              layout: "packs",
              writeObjects: refuseObjectWrites,
              putPacks: async (options) => {
                uploads++;
                await duringTransfer?.();
                return await putCorpusPacks(options);
              },
            },
          },
        })
      ).unwrap();
    if (scenario === "newer observation") {
      const correction = supplementOf({
        ...REASONS,
        textContent: "<p>Sąd oddalił apelację w całości.</p>",
      });
      duringTransfer = async () => {
        const stopped = await rejectionOf(
          visit(scopedDb, correction, async () => {
            throw new TypeError("paused after placement");
          }),
        );
        expect(String(stopped)).toContain("paused after placement");
        expect(await supplementRow(fixture.sourceId, "339001")).toMatchObject({
          decisionId: id,
          mergedSourceHash: supplementOf(REASONS).document.rawHash,
          sourceHash: correction.document.rawHash,
        });
      };
      expect(await visit(scopedDb)).toMatchObject({
        status: PROCESS_DECISION_STATUS.RETRYABLE,
        reason: PROCESS_DECISION_RETRY_REASON.CONTENTION,
      });
      expect(uploads).toBe(1);
      expect(await decisionRows(fixture.sourceId)).toHaveLength(1);
      duringTransfer = undefined;
      expect(await visit(scopedDb, correction)).toMatchObject(merged);
      continue;
    }
    const lost = await rejectionOf(
      visit(async (operation) => {
        const value = await scopedDb(operation);
        if ((await status()) === "pending") {
          throw new TypeError("interrupted after commit");
        }
        return value;
      }),
    );
    expect(uploads).toBe(0);
    expect(String(lost)).toContain("interrupted after commit");
    const pending = await read();
    expect(pending.fulltext?.split(REASONS_TEXT)).toHaveLength(2);

    const seal = async () =>
      await scopedDb(
        async (tx) =>
          await createSealedRereadRunTx(tx, {
            sourceId: fixture.sourceId,
            parserVersion: 1,
            entries: [
              {
                decisionId: id,
                inputDigest: "input",
                outputDigest: "output",
              },
            ],
          }),
      );
    if (sealing) {
      if (scenario === "sealed") {
        await seal();
      } else {
        duringTransfer = seal;
      }
      await visit(scopedDb);
      expect(await read()).toEqual(pending);
      expect(uploads).toBe(scenario === "sealed" ? 0 : 1);
      continue;
    }
    if (scenario !== "replay") {
      await ingestStandaloneReasons(fixture);
      const corpusMirrorStatus =
        scenario === "withdraw settled" ? "settled" : "pending";
      const withdraw = async () =>
        await reader
          .update(caseLawDecisions)
          .set({
            textWithdrawnAt: new Date("2026-09-24T00:00:00Z"),
            corpusMirrorStatus,
          })
          .where(eq(caseLawDecisions.id, id));
      if (scenario === "withdraw during transfer") {
        duringTransfer = withdraw;
      } else {
        await withdraw();
      }
      expect(await visit(scopedDb)).toMatchObject(merged);
      expect(uploads).toBe(duringTransfer ? 1 : 0);
      expect(await read()).toEqual({ ...pending, corpusMirrorStatus });
      expect(
        (await decisionBy(fixture.sourceId, "339001")).fulltext,
      ).toBeNull();
      expect(rawKeysUnder(fixture.sourceId, id)).toContain(
        (await supplementRow(fixture.sourceId, "339001")).sourceRawS3Key ??
          panic("missing reasons raw key"),
      );
      continue;
    }
    let step = 0;
    const first = await visit(async (operation) => {
      const value = await scopedDb(operation);
      if (++step === cut) {
        const second = await visit(scopedDb);
        expect(second).toMatchObject(
          (await status()) === "pending"
            ? { reason: PROCESS_DECISION_RETRY_REASON.CORPUS_WRITE }
            : merged,
        );
      }
      return value;
    });
    if (cut === 0) {
      boundaries = step;
    }
    expect(step).toBeGreaterThanOrEqual(cut);
    expect(first).toMatchObject(merged);
    expect(await read()).toEqual({
      ...pending,
      corpusMirrorStatus: "settled",
    });
    expect(await decisionRows(fixture.sourceId)).toHaveLength(1);
  }
};

// timeout: repeat the committed merge at every transaction boundary of recovery.
test.each(recoveryCases)("merged mirror recovery %s", recoverMirror, 120_000);

describe("reasons published apart from their ruling", () => {
  test("merge into a ruling already stored, and its citations become the ruling's", async () => {
    const fixture = await newSource();
    await ingestDecision(fixture, decisionOf(RULING));
    const before = await decisionBy(fixture.sourceId, "339002");
    expect(await citationsOf(before.id)).toEqual([]);

    const placed = await ingestSupplement(fixture, supplementOf(REASONS));

    expect(placed).toEqual({
      status: PROCESS_DECISION_STATUS.COMPLETE,
      disposition: { type: "merged", judgmentId: before.id },
    });
    // One decision: the ruling, now carrying its reasons.
    const rows = await decisionRows(fixture.sourceId);
    expect(rows.map(({ sourceDocumentId }) => sourceDocumentId)).toEqual([
      "339002",
    ]);
    const ruling = await decisionBy(fixture.sourceId, "339002");
    expect(ruling.id).toBe(before.id);
    expect(ruling.fulltext).toContain(RULING_TEXT);
    expect(ruling.fulltext).toContain(REASONS_TEXT);
    expect(ruling.decisionType).toBe("wyrok");
    expect(ruling.metadata?.["documentRole"]).toBe(
      DECISION_DOCUMENT_ROLE.RULING,
    );
    expect(ruling.sourceHash).not.toBe(before.sourceHash);
    expect(ruling.metadata?.[DOCUMENT_SUPPLEMENTS_METADATA_KEY]).toEqual([
      expect.objectContaining({ kind: "reasons", sourceDocumentId: "339001" }),
    ]);
    expect(await citationsOf(ruling.id)).toEqual(["sygn. akt V CSK 293/14"]);
    const stored = await supplementRow(fixture.sourceId, "339001");
    expect(stored.decisionId).toBe(ruling.id);
    expect(stored.mergedSourceHash).toBe(stored.sourceHash);
    expect(stored.metadata["documentRole"]).toBe(
      DECISION_DOCUMENT_ROLE.REASONS,
    );
  });

  test("arriving before their ruling stand alone, then merge when it arrives", async () => {
    const fixture = await newSource();

    const parked = await ingestSupplement(fixture, supplementOf(REASONS));

    expect(parked).toEqual({
      status: PROCESS_DECISION_STATUS.COMPLETE,
      disposition: { type: "standalone", reason: "no-judgment" },
    });
    // Readable meanwhile, and typed as what it is.
    const standalone = await decisionBy(fixture.sourceId, "339001");
    const standaloneOrder = await observationOrderOf(standalone.id);
    expect(standalone.decisionType).toBe(
      PL_COURTS_STANDALONE_REASONS_DECISION_TYPE,
    );
    expect(standalone.metadata?.["documentRole"]).toBe(
      DECISION_DOCUMENT_ROLE.REASONS,
    );
    expect(standalone.fulltext).toContain(REASONS_TEXT);
    expect(await citationsOf(standalone.id)).toEqual([
      "sygn. akt V CSK 293/14",
    ]);
    expect(await publishedIds(fixture.sourceId)).toEqual(["339001"]);
    expect((await supplementRow(fixture.sourceId, "339001")).decisionId).toBe(
      null,
    );

    // The ruling's own write composes the parked reasons: no second look at
    // the reasons is needed.
    await ingestDecision(fixture, decisionOf(RULING));

    const ruling = await decisionBy(fixture.sourceId, "339002");
    expect(ruling.fulltext).toContain(REASONS_TEXT);
    expect(ruling.decisionType).toBe("wyrok");
    expect(ruling.metadata?.["documentRole"]).toBe(
      DECISION_DOCUMENT_ROLE.RULING,
    );
    expect(await citationsOf(ruling.id)).toEqual(["sygn. akt V CSK 293/14"]);
    const stored = await supplementRow(fixture.sourceId, "339001");
    expect(stored.decisionId).toBe(ruling.id);
    expect(stored.mergedSourceHash).toBe(stored.sourceHash);

    // The standalone row is absorbed: kept, unpublished, and no longer a
    // second holder of the docket or a second copy of the citations.
    const absorbed = await decisionBy(fixture.sourceId, "339001");
    expect(absorbed.id).toBe(standalone.id);
    expect(absorbed.sourceHash).toBeNull();
    expect(await observationOrderOf(absorbed.id)).toBeGreaterThan(
      standaloneOrder,
    );
    expect(absorbed.fulltext).toBeNull();
    expect(absorbed.citationKey).toBeNull();
    expect(absorbed.metadata?.[ABSORBED_INTO_METADATA_KEY]).toEqual({
      decisionId: ruling.id,
      kind: "reasons",
      sourceDocumentId: "339001",
    });
    // The absorption's hold names its withdrawal, which its revert ends.
    expect(await holdsOn(absorbed.id)).toEqual([
      {
        ownerKind: "absorption",
        ownerDecisionId: ruling.id,
        since: await instantOf(absorbed.id),
        state: "absorbed",
        cannotRebuildReason: null,
      },
    ]);
    expect(await citationsOf(absorbed.id)).toEqual([]);
    expect(await publishedIds(fixture.sourceId)).toEqual(["339002"]);
  });

  test("absorbed, then placed under a docket with no ruling, stand alone again and are shown", async () => {
    const fixture = await newSource();
    await ingestSupplement(fixture, supplementOf(REASONS));
    await ingestDecision(fixture, decisionOf(RULING));
    const absorbed = await decisionBy(fixture.sourceId, "339001");
    expect((await withdrawalMarkOf(absorbed.id)).at).not.toBeNull();
    const revision = BigInt(await scopedDb(readCaseLawVisibilityRevisionTx));

    const placed = await ingestSupplement(
      fixture,
      supplementOf(UNRULED_REASONS),
    );

    expect(placed).toEqual({
      status: PROCESS_DECISION_STATUS.COMPLETE,
      disposition: { type: "standalone", reason: "no-judgment" },
    });
    const reverted = await decisionBy(fixture.sourceId, "339001");
    expect(reverted.id).toBe(absorbed.id);
    expect(reverted.fulltext).toContain(REASONS_TEXT);
    expect(reverted.metadata?.[ABSORBED_INTO_METADATA_KEY]).toBeUndefined();
    expect((await withdrawalMarkOf(reverted.id)).at).toBeNull();
    expect(await scopedDb(readCaseLawVisibilityRevisionTx)).toBe(
      (revision + 1n).toString(),
    );
    // The revert's end released the absorption's hold with the withdrawal.
    expect(await holdsOn(reverted.id)).toEqual([]);
    expect(await publishedIds(fixture.sourceId)).toContain("339001");
  });

  test("a withdrawal at an instant no absorption holds outlasts the absorption's revert", async () => {
    const fixture = await newSource();
    await ingestSupplement(fixture, supplementOf(REASONS));
    await ingestDecision(fixture, decisionOf(RULING));
    const absorbed = await decisionBy(fixture.sourceId, "339001");
    const absorbedAt =
      (await withdrawalMarkOf(absorbed.id)).at ??
      panic("expected the absorption's withdrawal");
    const later = new Date(absorbedAt.getTime() + 1000);
    await db
      .update(caseLawDecisions)
      .set({ textWithdrawnAt: later })
      .where(eq(caseLawDecisions.id, absorbed.id));

    await ingestSupplement(fixture, supplementOf(UNRULED_REASONS));

    const after = await withdrawalMarkOf(absorbed.id);
    expect(after.at).toEqual(later);
    expect(
      decisionTextShown({ redactedAt: null, textWithdrawnAt: after.at }),
    ).toBe(false);
  });

  test("an unknown publisher role stays unknown in both supplement and standalone metadata", async () => {
    const fixture = await newSource();
    const reasons = supplementOf(REASONS);
    await ingestSupplement(fixture, {
      ...reasons,
      document: { ...reasons.document, documentRole: undefined },
    });
    const standalone = await decisionBy(fixture.sourceId, "339001");
    const stored = await supplementRow(fixture.sourceId, "339001");
    expect(standalone.metadata?.["documentRole"]).toBeUndefined();
    expect(stored.metadata["documentRole"]).toBeUndefined();
    expect(standalone.decisionType).toBe(
      PL_COURTS_STANDALONE_REASONS_DECISION_TYPE,
    );
  });

  test("a supplement kind cannot contradict a known publisher role", async () => {
    const fixture = await newSource();
    const reasons = supplementOf(REASONS);
    const rejected = await Result.tryPromise({
      try: async () =>
        await ingestSupplement(fixture, {
          ...reasons,
          document: {
            ...reasons.document,
            documentRole: DECISION_DOCUMENT_ROLE.RULING,
          },
        }),
      catch: (cause) => cause,
    });
    if (!Result.isError(rejected)) {
      expect.unreachable("A contradictory publisher role must be rejected");
    }
    expect(rejected.error).toHaveProperty(
      "message",
      "Supplement kind contradicts the publisher document role",
    );
    expect(await decisionRows(fixture.sourceId)).toEqual([]);
  });

  test("an absorption older than the standalone row's last observation leaves it alone", async () => {
    const fixture = await newSource();
    await ingestSupplement(fixture, supplementOf(REASONS));
    const before = await decisionBy(fixture.sourceId, "339001");
    const standaloneOrder = await observationOrderOf(before.id);

    const outcome = await absorbStandaloneSupplementRow({
      scopedDb,
      sourceId: fixture.sourceId,
      kind: "reasons",
      sourceDocumentId: "339001",
      judgmentId: createSafeId<"caseLawDecision">(),
      observationOrder: standaloneOrder,
    });

    expect(outcome).toEqual(
      Result.ok({ type: "superseded", decisionId: before.id }),
    );
    expect(await decisionBy(fixture.sourceId, "339001")).toEqual(before);
    expect(await observationOrderOf(before.id)).toBe(standaloneOrder);
    expect(await publishedIds(fixture.sourceId)).toEqual(["339001"]);
  });

  test("ingesting the same reasons or the same ruling again is a fixed point", async () => {
    const fixture = await newSource();
    await ingestDecision(fixture, decisionOf(RULING));
    await ingestSupplement(fixture, supplementOf(REASONS));
    const snapshot = async () => ({
      rows: await decisionRows(fixture.sourceId),
      citations: await citationsOf(
        (await decisionBy(fixture.sourceId, "339002")).id,
      ),
      supplement: await supplementRow(fixture.sourceId, "339001"),
      objects: [...fake.objects.keys()].toSorted(byCodeUnit),
    });
    const merged = await snapshot();
    expect(merged.rows.at(0)?.metadata?.["documentRole"]).toBe(
      DECISION_DOCUMENT_ROLE.RULING,
    );
    expect(merged.rows.at(0)?.decisionType).toBe("wyrok");
    expect(merged.supplement.metadata["documentRole"]).toBe(
      DECISION_DOCUMENT_ROLE.REASONS,
    );

    const again = await ingestSupplement(fixture, supplementOf(REASONS));
    expect(again.status).toBe(PROCESS_DECISION_STATUS.COMPLETE);
    expect(await snapshot()).toEqual(merged);

    const reobserved = await ingestDecision(fixture, decisionOf(RULING));
    expect(reobserved).toMatchObject({ inserted: false });
    expect(await snapshot()).toEqual(merged);
  });

  test("an edited version of the reasons replaces the one the ruling holds", async () => {
    const fixture = await newSource();
    await ingestDecision(fixture, decisionOf(RULING));
    await ingestSupplement(fixture, supplementOf(REASONS));

    const edited = "Sprostowane uzasadnienie, powołujące III KK 195/16.";
    await ingestSupplement(
      fixture,
      supplementOf(
        saosRow({
          id: 339_001,
          judgmentType: "REASONS",
          judgmentDate: "2018-04-19",
          body: edited,
        }),
      ),
    );

    const ruling = await decisionBy(fixture.sourceId, "339002");
    expect(ruling.fulltext).toContain(edited);
    expect(ruling.fulltext).not.toContain(REASONS_TEXT);
    expect(await citationsOf(ruling.id)).toEqual(["III KK 195/16"]);
    const stored = await supplementRow(fixture.sourceId, "339001");
    expect(stored.mergedSourceHash).toBe(stored.sourceHash);
  });

  test("reasons dated before the only ruling under their docket do not join it", async () => {
    const fixture = await newSource();
    await ingestDecision(fixture, decisionOf(RULING));

    const placed = await ingestSupplement(
      fixture,
      supplementOf(
        saosRow({
          id: 339_001,
          judgmentType: "REASONS",
          judgmentDate: "2018-01-05",
          body: REASONS_TEXT,
        }),
      ),
    );

    expect(placed).toEqual({
      status: PROCESS_DECISION_STATUS.COMPLETE,
      disposition: { type: "standalone", reason: "no-judgment" },
    });
    expect(
      (await decisionBy(fixture.sourceId, "339002")).fulltext,
    ).not.toContain(REASONS_TEXT);
  });
});

/**
 * The reasons stored as a decision of their own beside a stored ruling, as
 * every row stored before supplements existed is.
 */
const ingestStandaloneReasons = async (fixture: Fixture) => {
  const { document } = supplementOf(REASONS);
  return await ingestDecision(
    fixture,
    plainTextIngestionResult({
      ...document,
      decisionType: PL_COURTS_PRE_SUPPLEMENT_REASONS_DECISION_TYPE,
      metadata: {
        ...document.metadata,
        decisionType: PL_COURTS_PRE_SUPPLEMENT_REASONS_DECISION_TYPE,
      },
    }),
  );
};

describe("the standalone row of reasons already stored", () => {
  test("a textless unmarked row is absorbed when its supplement is placed", async () => {
    const fixture = await newSource();
    await ingestDecision(fixture, decisionOf(RULING));
    await ingestStandaloneReasons(fixture);
    const before = await decisionBy(fixture.sourceId, "339001");
    expect(before.fulltext).toContain(REASONS_TEXT);
    expect(before.metadata?.[ABSORBED_INTO_METADATA_KEY]).toBeUndefined();
    await db
      .update(caseLawDecisions)
      .set({
        contentHash: null,
        textS3Key: null,
        normalizedS3Key: null,
        astS3Key: null,
        fulltext: null,
        documentAst: null,
        sections: null,
      })
      .where(eq(caseLawDecisions.id, before.id));
    const textless = await decisionBy(fixture.sourceId, "339001");
    expect(textless.fulltext).toBeNull();
    expect(textless.sourceHash).toBe(before.sourceHash);
    expect(textless.sourceRawS3Key).toBe(before.sourceRawS3Key);
    const supplement = supplementOf(REASONS);
    await db.insert(caseLawDecisionSupplements).values({
      sourceId: fixture.sourceId,
      sourceDocumentId: supplement.document.sourceDocumentId,
      kind: supplement.kind,
      caseNumber: supplement.document.caseNumber,
      court: supplement.document.court,
      language: supplement.document.language,
      latestDecisionDate: supplement.target.latestDecisionDate ?? null,
      judgmentDecisionTypes: [...supplement.target.decisionTypes],
      fulltext: supplement.document.fulltext ?? null,
      documentAst: supplement.document.documentAst,
      sourceHash: supplement.document.rawHash,
      metadata: supplement.document.metadata,
      observedAt: new Date("2026-09-23T10:00:00.000Z"),
    });
    expect(
      (await supplementRow(fixture.sourceId, "339001")).decisionId,
    ).toBeNull();

    const placed = await ingestSupplement(fixture, supplement);
    const ruling = await decisionBy(fixture.sourceId, "339002");
    expect(placed).toEqual({
      status: PROCESS_DECISION_STATUS.COMPLETE,
      disposition: { type: "merged", judgmentId: ruling.id },
    });
    expect(ruling.fulltext).toContain(REASONS_TEXT);
    const absorbed = await decisionBy(fixture.sourceId, "339001");
    expect(absorbed.id).toBe(before.id);
    expect(absorbed.metadata?.[ABSORBED_INTO_METADATA_KEY]).toEqual({
      decisionId: ruling.id,
      kind: "reasons",
      sourceDocumentId: "339001",
    });
    expect(await holdsOn(absorbed.id)).toEqual([
      {
        ownerKind: "absorption",
        ownerDecisionId: ruling.id,
        since: await instantOf(absorbed.id),
        state: "absorbed",
        cannotRebuildReason: null,
      },
    ]);
    expect(await publishedIds(fixture.sourceId)).toEqual(["339002"]);
  });

  test("is taken down with a redacted ruling", async () => {
    const fixture = await newSource();
    await ingestDecision(fixture, decisionOf(RULING));
    const ruling = await decisionBy(fixture.sourceId, "339002");
    await db
      .update(caseLawDecisions)
      // A takedown erases the payload with it.
      .set({
        redactedAt: new Date("2026-09-23T09:00:00.000Z"),
        contentHash: null,
        documentAst: null,
        fulltext: null,
        sections: null,
      })
      .where(eq(caseLawDecisions.id, ruling.id));
    await ingestStandaloneReasons(fixture);
    expect(await publishedIds(fixture.sourceId)).toContain("339001");

    const placed = await ingestSupplement(fixture, supplementOf(REASONS));

    expect(placed).toEqual({
      status: PROCESS_DECISION_STATUS.COMPLETE,
      disposition: { type: "withheld", judgmentId: ruling.id },
    });
    expect(await publishedIds(fixture.sourceId)).not.toContain("339001");
    const standalone = await decisionBy(fixture.sourceId, "339001");
    expect(standalone.fulltext).toBeNull();
    expect(await citationsOf(standalone.id)).toEqual([]);
  });

  test("holds the placement until it is absorbed, then converges", async () => {
    const fixture = await newSource();
    await ingestDecision(fixture, decisionOf(RULING));
    // The ruling holds the reasons, and their standalone row still stands:
    // the state an absorption that failed after the merge leaves.
    await ingestSupplement(fixture, supplementOf(REASONS));
    await ingestStandaloneReasons(fixture);
    const standalone = await decisionBy(fixture.sourceId, "339001");
    const place = async (
      absorb?: Parameters<typeof processSupplement>[0]["absorb"],
    ) =>
      (
        await processSupplement({
          supplement: supplementOf(REASONS),
          sourceId: fixture.sourceId,
          scopedDb,
          observedAt: new Date("2026-09-23T10:00:00.000Z"),
          nextObservationOrder: fixture.nextObservationOrder,
          reparseStoredRaw,
          readStoredRaw,
          ...(absorb === undefined ? {} : { absorb }),
        })
      ).unwrap();

    // A corpus object outlived its delete: the row keeps its document.
    const held = await place(
      async () =>
        await Promise.resolve(
          Result.ok({
            type: "withdraw-incomplete" as const,
            decisionId: standalone.id,
          }),
        ),
    );

    expect(held).toEqual({
      status: PROCESS_DECISION_STATUS.RETRYABLE,
      reason: SUPPLEMENT_RETRY_REASON.ABSORB,
    });
    expect(await publishedIds(fixture.sourceId)).toContain("339001");

    const ruling = await decisionBy(fixture.sourceId, "339002");
    expect(await place()).toEqual({
      status: PROCESS_DECISION_STATUS.COMPLETE,
      disposition: { type: "merged", judgmentId: ruling.id },
    });
    expect(await publishedIds(fixture.sourceId)).toEqual(["339002"]);
  });
});

test("reasons a correction moves to another docket leave their former ruling for the new one", async () => {
  const fixture = await newSource();
  const OTHER_DOCKET = "IV Ka 96/18";
  await ingestDecision(fixture, decisionOf(RULING));
  await ingestDecision(
    fixture,
    decisionOf(
      saosRow({
        id: 339_003,
        judgmentType: "SENTENCE",
        judgmentDate: "2018-03-22",
        caseNumber: OTHER_DOCKET,
        body: RULING_TEXT,
      }),
    ),
  );
  await ingestSupplement(fixture, supplementOf(REASONS));
  const former = await decisionBy(fixture.sourceId, "339002");
  expect(former.fulltext).toContain(REASONS_TEXT);

  const placed = await ingestSupplement(
    fixture,
    supplementOf(
      saosRow({
        id: 339_001,
        judgmentType: "REASONS",
        judgmentDate: "2018-04-19",
        caseNumber: OTHER_DOCKET,
        body: REASONS_TEXT,
      }),
    ),
  );

  const corrected = await decisionBy(fixture.sourceId, "339003");
  expect(placed).toEqual({
    status: PROCESS_DECISION_STATUS.COMPLETE,
    disposition: { type: "merged", judgmentId: corrected.id },
  });
  expect(corrected.fulltext).toContain(REASONS_TEXT);
  expect((await decisionBy(fixture.sourceId, "339002")).fulltext).not.toContain(
    REASONS_TEXT,
  );
  expect((await supplementRow(fixture.sourceId, "339001")).decisionId).toBe(
    corrected.id,
  );
});

test("reasons an erasure removes while a correction moves them end the step, and the next observation places them from the start", async () => {
  const fixture = await newSource();
  const OTHER_DOCKET = "IV Ka 96/18";
  await ingestDecision(fixture, decisionOf(RULING));
  await ingestDecision(
    fixture,
    decisionOf(
      saosRow({
        id: 339_003,
        judgmentType: "SENTENCE",
        judgmentDate: "2018-03-22",
        caseNumber: OTHER_DOCKET,
        body: RULING_TEXT,
      }),
    ),
  );
  await ingestSupplement(fixture, supplementOf(REASONS));
  const former = await decisionBy(fixture.sourceId, "339002");
  expect((await supplementRow(fixture.sourceId, "339001")).decisionId).toBe(
    former.id,
  );
  const corrected = supplementOf(
    saosRow({
      id: 339_001,
      judgmentType: "REASONS",
      judgmentDate: "2018-04-19",
      caseNumber: OTHER_DOCKET,
      body: REASONS_TEXT,
    }),
  );

  // The step asks for an observation order right before it writes the
  // former ruling again. An erasure commits there: the delete erasure.ts
  // runs for the supplements its decision holds.
  let removals = 0;
  const removed = (
    await processSupplement({
      supplement: corrected,
      sourceId: fixture.sourceId,
      scopedDb,
      observedAt: new Date("2026-09-23T10:00:00.000Z"),
      nextObservationOrder: async () => {
        if (removals === 0) {
          removals += 1;
          await db
            .delete(caseLawDecisionSupplements)
            .where(eq(caseLawDecisionSupplements.decisionId, former.id));
        }
        return await fixture.nextObservationOrder();
      },
      reparseStoredRaw,
      readStoredRaw,
    })
  ).unwrap();

  // Terminal at once: no retry that would hold the source's cursor, and
  // nothing placed again.
  expect(removals).toBe(1);
  expect(removed).toEqual({
    status: PROCESS_DECISION_STATUS.COMPLETE,
    disposition: { type: "removed", formerJudgmentId: former.id },
  });
  const rows = async () =>
    await db
      .select({ id: caseLawDecisionSupplements.sourceDocumentId })
      .from(caseLawDecisionSupplements)
      .where(eq(caseLawDecisionSupplements.sourceId, fixture.sourceId));
  expect(await rows()).toEqual([]);
  expect((await decisionBy(fixture.sourceId, "339002")).fulltext).not.toContain(
    REASONS_TEXT,
  );

  // The publisher's next observation is new work, placed from the start.
  const placed = await ingestSupplement(fixture, corrected);
  const judgment = await decisionBy(fixture.sourceId, "339003");
  expect(placed).toEqual({
    status: PROCESS_DECISION_STATUS.COMPLETE,
    disposition: { type: "merged", judgmentId: judgment.id },
  });
});

test("reasons a concurrent placement moves while a correction moves them wait for the next observation", async () => {
  const fixture = await newSource();
  const OTHER_DOCKET = "IV Ka 96/18";
  await ingestDecision(fixture, decisionOf(RULING));
  await ingestDecision(
    fixture,
    decisionOf(
      saosRow({
        id: 339_003,
        judgmentType: "SENTENCE",
        judgmentDate: "2018-03-22",
        caseNumber: OTHER_DOCKET,
        body: RULING_TEXT,
      }),
    ),
  );
  await ingestSupplement(fixture, supplementOf(REASONS));
  const former = await decisionBy(fixture.sourceId, "339002");
  const other = await decisionBy(fixture.sourceId, "339003");
  const corrected = supplementOf(
    saosRow({
      id: 339_001,
      judgmentType: "REASONS",
      judgmentDate: "2018-04-19",
      caseNumber: OTHER_DOCKET,
      body: REASONS_TEXT,
    }),
  );

  // A concurrent placement commits where the erasure did above: the row
  // still exists, under another ruling.
  let moves = 0;
  const waited = (
    await processSupplement({
      supplement: corrected,
      sourceId: fixture.sourceId,
      scopedDb,
      observedAt: new Date("2026-09-23T10:00:00.000Z"),
      nextObservationOrder: async () => {
        if (moves === 0) {
          moves += 1;
          await db
            .update(caseLawDecisionSupplements)
            .set({ decisionId: other.id })
            .where(eq(caseLawDecisionSupplements.decisionId, former.id));
        }
        return await fixture.nextObservationOrder();
      },
      reparseStoredRaw,
      readStoredRaw,
    })
  ).unwrap();

  // Not placed over the concurrent placement, and not ended: it waits.
  expect(moves).toBe(1);
  expect(waited).toEqual({
    status: PROCESS_DECISION_STATUS.RETRYABLE,
    reason: PROCESS_DECISION_RETRY_REASON.CONTENTION,
  });
  expect((await supplementRow(fixture.sourceId, "339001")).decisionId).toBe(
    other.id,
  );
});

test("a ruling a correction dates after its reasons drops them and parks them again", async () => {
  const fixture = await newSource();
  await ingestDecision(fixture, decisionOf(RULING));
  await ingestSupplement(fixture, supplementOf(REASONS));
  const ruling = await decisionBy(fixture.sourceId, "339002");
  expect(ruling.fulltext).toContain(REASONS_TEXT);

  // Reasons may only join a ruling dated on or before them.
  await ingestDecision(
    fixture,
    decisionOf(
      saosRow({
        id: 339_002,
        judgmentType: "SENTENCE",
        judgmentDate: "2018-05-02",
        body: RULING_TEXT,
      }),
    ),
  );

  const corrected = await decisionBy(fixture.sourceId, "339002");
  expect(corrected.id).toBe(ruling.id);
  expect(corrected.fulltext).not.toContain(REASONS_TEXT);
  expect(await supplementRow(fixture.sourceId, "339001")).toMatchObject({
    decisionId: null,
    mergedSourceHash: null,
  });
});

test("reasons parked while their ruling is being written are composed by that write", async () => {
  const fixture = await newSource();
  const reasons = supplementOf(REASONS);
  // Parks the reasons between the ruling's composition read and its row
  // write, as a concurrent ingest of the reasons would.
  let transactions = 0;
  const racingDb: ScopedDb = async (work) => {
    transactions += 1;
    if (transactions === 2) {
      await db.insert(caseLawDecisionSupplements).values({
        sourceId: fixture.sourceId,
        sourceDocumentId: reasons.document.sourceDocumentId,
        kind: reasons.kind,
        caseNumber: reasons.document.caseNumber,
        court: reasons.document.court,
        language: reasons.document.language,
        latestDecisionDate: reasons.target.latestDecisionDate ?? null,
        judgmentDecisionTypes: [...reasons.target.decisionTypes],
        fulltext: reasons.document.fulltext ?? null,
        documentAst: reasons.document.documentAst,
        sourceHash: reasons.document.rawHash,
        metadata: reasons.document.metadata,
        observedAt: new Date("2026-09-23T10:00:00.000Z"),
      });
    }
    return await scopedDb(work);
  };

  const outcome = (
    await processDecision({
      input: decisionOf(RULING),
      sourceId: fixture.sourceId,
      scopedDb: racingDb,
      observedAt: new Date("2026-09-23T10:00:00.000Z"),
      observationOrder: await fixture.nextObservationOrder(),
    })
  ).unwrap();

  expect(outcome.status).toBe(PROCESS_DECISION_STATUS.COMPLETE);
  const ruling = await decisionBy(fixture.sourceId, "339002");
  expect(ruling.fulltext).toContain(REASONS_TEXT);
  expect((await supplementRow(fixture.sourceId, "339001")).decisionId).toBe(
    ruling.id,
  );
});

test("the crawl places a page's reasons after its decisions, from the payload it just stored", async () => {
  const sourceId = createSafeId<"caseLawSource">();
  await freePlCourtsAdapter();
  await db.insert(caseLawSources).values({
    id: sourceId,
    adapterKey: ADAPTER_KEYS.PL_COURTS,
    name: "pl-courts crawl fixture",
  });
  const source =
    (
      await db
        .select()
        .from(caseLawSources)
        .where(eq(caseLawSources.id, sourceId))
    ).at(0) ?? panic("the source row is gone");
  const sourceLease =
    (await acquireCaseLawSourceIngestionLease({ scopedDb, sourceId })) ??
    panic("expected the source lease to be free");
  const originalFetchPage = plCourtsAdapter.fetchPage;
  // The page lists the reasons ahead of their ruling, as the dump's id order
  // often does; the pipeline places supplements once the decisions are in.
  plCourtsAdapter.fetchPage = async () =>
    await Promise.resolve(
      Result.ok({
        decisions: [decisionOf(RULING)],
        supplements: [supplementOf(REASONS)],
        publisherRequest: PUBLISHER_REQUEST.ANSWERED,
        nextCursor: null,
      }),
    );
  try {
    const run = await runIngestionPipeline({
      publisherGate: getPublisherRequestGate(),
      checkPublisherProceedings: undefined,
      source,
      sourceLease,
      scopedDb,
      maxPages: 1,
    });
    expect(run.haltReason).toBeNull();
  } finally {
    plCourtsAdapter.fetchPage = originalFetchPage;
    await sourceLease.release();
  }

  const rows = await decisionRows(sourceId);
  expect(rows.map(({ sourceDocumentId }) => sourceDocumentId)).toEqual([
    "339002",
  ]);
  expect(rows.at(0)?.fulltext).toContain(REASONS_TEXT);
  expect((await supplementRow(sourceId, "339001")).decisionId).toBe(
    rows.at(0)?.id ?? null,
  );
});

const collectionDecision = (
  postId: Parameters<typeof czNsSbirkaRecordedPage>[0],
) =>
  buildCzNsSbirkaDecision({
    postId,
    detailHtml: czNsSbirkaRecordedPage(postId),
  }) ?? panic("Expected a recorded collection decision");

test.each([
  "decision",
  "own part",
  "supplement",
  "outage",
  "ledger outage",
  "missing file",
  "packed file",
] as const)(
  "a page advances only after accounting for a raw write failure (%s)",
  async (kind) => {
    const collection = kind === "own part";
    const adapter = collection ? czNsSbirkaAdapter : plCourtsAdapter;
    await db
      .update(caseLawSources)
      .set({ adapterKey: sql`'retired-' || ${caseLawSources.id}` })
      .where(eq(caseLawSources.adapterKey, adapter.key));
    const { sourceId } = await newSource(adapter.key);
    const source =
      (
        await db
          .select()
          .from(caseLawSources)
          .where(eq(caseLawSources.id, sourceId))
      ).at(0) ?? panic("Missing source");
    const pair = (id: number) => {
      const common = {
        caseNumber: `IV Ka ${id}/18`,
        judgmentDate: "2018-03-12",
      };
      return {
        ruling: decisionOf(
          saosRow({
            ...common,
            id,
            judgmentType: "SENTENCE",
            body: RULING_TEXT,
          }),
        ),
        reasons: supplementOf(
          saosRow({
            ...common,
            id: id + 100,
            judgmentType: "REASONS",
            body: REASONS_TEXT,
          }),
        ),
      };
    };
    const pairs = [301, 302, 303].map(pair);
    const storedFile = kind === "missing file" || kind === "packed file";
    const decisions = collection
      ? [
          collectionDecision("14085"),
          collectionDecision("14098"),
          collectionDecision("14095"),
        ]
      : pairs.map(({ ruling }, index) => {
          if (!storedFile || index !== 1) {
            return ruling;
          }
          const sha256 = sha256Hex("file");
          return {
            ...ruling,
            sourceRaw: withSourceRawObjects(
              ruling.sourceRaw ?? panic("Missing envelope"),
              {
                document: {
                  sha256,
                  byteLength: 4,
                  contentType: "application/pdf",
                  location:
                    kind === "packed file"
                      ? "pack:old"
                      : `case-law/raw/${sourceId}/files/${sha256}`,
                },
              },
            ),
          };
        });
    const supplements =
      kind === "supplement" ? pairs.map(({ reasons }) => reasons) : [];
    const newer = collection ? collectionDecision("14047") : pair(304).ruling;
    const middle =
      supplements.at(1)?.document ??
      decisions.at(1) ??
      panic("Missing middle record");
    const raw = middle.sourceRaw ?? panic("Missing raw envelope");
    const digest = sha256Hex(raw);
    let prefix: string | undefined;
    let target: string | undefined;
    fake.stop();
    fake = startFakeS3({
      isRefused: ({ key, method }) => {
        if (method !== "PUT") {
          return false;
        }
        if (key.endsWith(digest)) {
          prefix = key.slice(0, -digest.length);
        }
        // The collection stores the original page first and its encoded part second.
        if (
          prefix !== undefined &&
          key.startsWith(prefix) &&
          key.endsWith(digest) !== collection
        ) {
          if (kind === "outage") {
            return true;
          }
          target = key;
          fake.put(envBase.S3_BUCKET, key, "standing bytes");
        }
        return false;
      },
    });
    const sourceLease =
      (await acquireCaseLawSourceIngestionLease({ scopedDb, sourceId })) ??
      panic("Expected source lease");
    const originalFetchPage = adapter.fetchPage;
    if (kind === "ledger outage") {
      await client.exec(`
        CREATE FUNCTION pg_temp.refuse_evidence() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'Storage unavailable' USING ERRCODE = '55P03'; END $$;
        CREATE TRIGGER refuse_evidence BEFORE INSERT ON case_law_ingestion_failure_evidence
        FOR EACH ROW EXECUTE FUNCTION pg_temp.refuse_evidence();
      `);
    }
    const run = async (syncCursor: string | null) =>
      await runIngestionPipeline({
        publisherGate: getPublisherRequestGate(),
        checkPublisherProceedings: undefined,
        source: { ...source, syncCursor },
        sourceLease,
        scopedDb,
        maxPages: 1,
      });
    const logs = installRecordingLogger();
    try {
      adapter.fetchPage = async () =>
        Result.ok({
          decisions,
          supplements,
          publisherRequest: PUBLISHER_REQUEST.ANSWERED,
          nextCursor: "next",
        });
      const first = await run(null);
      if (kind === "outage" || kind === "ledger outage") {
        expect(first.haltReason).not.toBeNull();
        expect(first.nextCursor).toBeNull();
        if (kind === "ledger outage") {
          expect(first.haltReason).toMatch(/failure record/iu);
        }
        return;
      }
      expect(first.haltReason).toBeNull();
      expect(first.nextCursor).toBe("next");
      if (!storedFile) {
        const key = target ?? panic("Expected an occupied target");
        expect(
          new TextDecoder().decode(
            fake.objects.get(`${envBase.S3_BUCKET}/${key}`)?.bytes,
          ),
        ).toBe("standing bytes");
      }
      expect(
        await db
          .select({
            id: caseLawIngestionFailures.recordIdentity,
            tag: caseLawIngestionFailures.errorType,
          })
          .from(caseLawIngestionFailures)
          .where(eq(caseLawIngestionFailures.sourceId, sourceId)),
      ).toEqual([
        {
          id: middle.sourceDocumentId ?? panic("Missing publisher id"),
          tag: "RawSourceRecordError",
        },
      ]);
      expect(
        logs.records
          .filter(
            ({ attributes }) =>
              attributes?.["error.type"] === "RawSourceRecordError",
          )
          .map(({ message, severityText }) => ({ message, severityText })),
      ).toEqual([
        {
          message:
            kind === "supplement"
              ? "case_law.ingestion.supplement_failed"
              : "case_law.ingestion.decision_failed",
          severityText: "ERROR",
        },
      ]);
      const evidence = await scopedDb(
        async (tx) =>
          await tx
            .select()
            .from(caseLawIngestionFailureEvidence)
            .where(eq(caseLawIngestionFailureEvidence.sourceId, sourceId)),
      );
      expect(evidence).toHaveLength(1);
      expect(evidence.at(0)?.payload).toContain(JSON.stringify(raw));
      if (kind === "supplement") {
        expect(
          (await supplementRow(sourceId, "401")).sourceRawS3Key,
        ).not.toBeNull();
        expect(
          (await supplementRow(sourceId, "402")).sourceRawS3Key,
        ).toBeNull();
        expect(
          (await supplementRow(sourceId, "403")).sourceRawS3Key,
        ).not.toBeNull();
      } else {
        expect(evidence.at(0)?.retryClass).toBe("internal");
        expect(
          (await decisionRows(sourceId)).map((row) => row.sourceDocumentId),
        ).toEqual(
          decisions
            .filter((row) => row !== middle)
            .map((row) => row.sourceDocumentId ?? panic("Missing publisher id"))
            .toSorted(byCodeUnit),
        );
      }
      adapter.fetchPage = async () =>
        Result.ok({
          decisions: [newer],
          publisherRequest: PUBLISHER_REQUEST.ANSWERED,
          nextCursor: null,
        });
      expect((await run(first.nextCursor)).haltReason).toBeNull();
      expect(
        (await decisionRows(sourceId)).some(
          (row) => row.sourceDocumentId === newer.sourceDocumentId,
        ),
      ).toBe(true);
    } finally {
      logs.restore();
      adapter.fetchPage = originalFetchPage;
      await sourceLease.release();
      if (kind === "ledger outage") {
        await client.exec(
          "DROP TRIGGER refuse_evidence ON case_law_ingestion_failure_evidence; DROP FUNCTION pg_temp.refuse_evidence()",
        );
      }
    }
  },
);

describe("the reasons' stored payload", () => {
  test("absorption releases the standalone decision's raw pack reference", async () => {
    const fixture = await newSource();
    await ingestSupplement(fixture, supplementOf(REASONS));
    const { id } = await decisionBy(fixture.sourceId, "339001");
    const location = formatCorpusLocation({
      type: "packed",
      packKey: "case-law/packs/reasons.stlpack",
      offset: 0,
      length: 10,
      sha256: "a".repeat(64),
    });
    await scopedDb(async (tx) => {
      await tx
        .update(caseLawDecisions)
        .set({ sourceRawS3Key: location })
        .where(eq(caseLawDecisions.id, id));
      await recordCorpusPackRefsTx(tx, [id]);
    });
    const rawRefs = async () =>
      await db
        .select({ location: caseLawCorpusPackRefs.location })
        .from(caseLawCorpusPackRefs)
        .where(
          and(
            eq(caseLawCorpusPackRefs.decisionId, id),
            eq(caseLawCorpusPackRefs.kind, "raw"),
          ),
        );
    expect(await rawRefs()).toEqual([{ location }]);

    await ingestDecision(fixture, decisionOf(RULING));

    expect(
      (await decisionBy(fixture.sourceId, "339001")).sourceRawS3Key,
    ).toBeNull();
    expect(await rawRefs()).toEqual([]);
  });

  test("a packed supplement keeps its address when rehomed", async () => {
    const fixture = await newSource();
    await ingestDecision(fixture, decisionOf(RULING));
    await ingestSupplement(fixture, supplementOf(REASONS));
    const ruling = await decisionBy(fixture.sourceId, "339002");
    const sourceDocumentId = "339001";
    const packed = formatCorpusLocation({
      type: "packed",
      packKey: "case-law/packs/supplement.stlpack",
      offset: 0,
      length: 10,
      sha256: "a".repeat(64),
    });
    await db
      .update(caseLawDecisionSupplements)
      .set({ sourceRawS3Key: packed })
      .where(
        and(
          eq(caseLawDecisionSupplements.sourceId, fixture.sourceId),
          eq(caseLawDecisionSupplements.sourceDocumentId, sourceDocumentId),
        ),
      );
    const before = fake.requests.length;

    expect(
      await rehomeSupplementRaw({
        scopedDb,
        sourceId: fixture.sourceId,
        sourceDocumentId,
        judgmentId: ruling.id,
      }),
    ).toMatchObject({ status: "ok" });
    expect(
      (await supplementRow(fixture.sourceId, sourceDocumentId)).sourceRawS3Key,
    ).toBe(packed);
    expect(fake.requests).toHaveLength(before);
  });

  test.each(["source", "target"] as const)(
    "a supplement keeps its address when the copy %s holds other bytes",
    async (side) => {
      const fixture = await newSource();
      await ingestDecision(fixture, decisionOf(RULING));
      await ingestSupplement(fixture, supplementOf(REASONS));
      const ruling = await decisionBy(fixture.sourceId, "339002");
      const sourceDocumentId = "339001";
      const target =
        (await supplementRow(fixture.sourceId, sourceDocumentId))
          .sourceRawS3Key ?? panic("no pointer");
      const { bytes } =
        fake.objects.get(`${envBase.S3_BUCKET}/${target}`) ??
        panic("no stored payload");
      const sourceWide = `case-law/raw/${fixture.sourceId}/${target.slice(target.lastIndexOf("/") + 1)}`;
      if (side === "source") {
        fake.put(envBase.S3_BUCKET, sourceWide, bytes.slice(1));
        fake.objects.delete(`${envBase.S3_BUCKET}/${target}`);
      } else {
        fake.put(envBase.S3_BUCKET, sourceWide, bytes);
        fake.put(envBase.S3_BUCKET, target, bytes.slice(1));
      }
      await db
        .update(caseLawDecisionSupplements)
        .set({ sourceRawS3Key: sourceWide })
        .where(
          and(
            eq(caseLawDecisionSupplements.sourceId, fixture.sourceId),
            eq(caseLawDecisionSupplements.sourceDocumentId, sourceDocumentId),
          ),
        );

      expect(
        await rehomeSupplementRaw({
          scopedDb,
          sourceId: fixture.sourceId,
          sourceDocumentId,
          judgmentId: ruling.id,
        }),
      ).toMatchObject({ status: "error" });
      expect(
        (await supplementRow(fixture.sourceId, sourceDocumentId))
          .sourceRawS3Key,
      ).toBe(sourceWide);
      expect(fake.objects.has(`${envBase.S3_BUCKET}/${sourceWide}`)).toBe(true);
    },
  );

  test("other bytes at the address a supplement would move to keep the intact pointer, log the key, and hold up no crawl", async () => {
    const fixture = await newSource();
    await ingestDecision(fixture, decisionOf(RULING));
    await ingestSupplement(fixture, supplementOf(REASONS));
    const target =
      (await supplementRow(fixture.sourceId, "339001")).sourceRawS3Key ??
      panic("no pointer");
    const { bytes } =
      fake.objects.get(`${envBase.S3_BUCKET}/${target}`) ??
      panic("no stored payload");
    const sourceWide = `case-law/raw/${fixture.sourceId}/${target.slice(target.lastIndexOf("/") + 1)}`;
    const corrupted = bytes.slice(1);
    fake.put(envBase.S3_BUCKET, sourceWide, bytes);
    fake.put(envBase.S3_BUCKET, target, corrupted);
    await db
      .update(caseLawDecisionSupplements)
      .set({ sourceRawS3Key: sourceWide })
      .where(
        and(
          eq(caseLawDecisionSupplements.sourceId, fixture.sourceId),
          eq(caseLawDecisionSupplements.sourceDocumentId, "339001"),
        ),
      );

    const warned: unknown[] = [];
    const warnSpy = spyOn(logger, "warn").mockImplementation(
      (event, attributes) => {
        warned.push({ event, ...attributes });
      },
    );
    try {
      // A step that is not complete makes the crawl read the page again.
      expect(await ingestDecision(fixture, decisionOf(RULING))).toMatchObject({
        status: PROCESS_DECISION_STATUS.COMPLETE,
      });
      expect(
        (await supplementRow(fixture.sourceId, "339001")).sourceRawS3Key,
      ).toBe(sourceWide);
      expect(
        await ingestSupplement(fixture, supplementOf(REASONS)),
      ).toMatchObject({ status: PROCESS_DECISION_STATUS.COMPLETE });
    } finally {
      warnSpy.mockRestore();
    }
    // The pointer stays on the intact object; the target is not overwritten.
    expect(
      (await supplementRow(fixture.sourceId, "339001")).sourceRawS3Key,
    ).toBe(sourceWide);
    expect(fake.objects.has(`${envBase.S3_BUCKET}/${sourceWide}`)).toBe(true);
    expect(
      Buffer.from(
        fake.objects.get(`${envBase.S3_BUCKET}/${target}`)?.bytes ?? [],
      ).equals(corrupted),
    ).toBe(true);
    expect(warned).toContainEqual(
      expect.objectContaining({
        key: target,
      }),
    );
  });

  test("stands under their own row while they stand alone", async () => {
    const fixture = await newSource();
    await ingestSupplement(fixture, supplementOf(REASONS));

    const standalone = await decisionBy(fixture.sourceId, "339001");
    const stored = await supplementRow(fixture.sourceId, "339001");
    expect(stored.sourceRawS3Key).not.toBeNull();
    expect(stored.sourceRawS3Key).toBe(standalone.sourceRawS3Key);
    expect(rawKeysUnder(fixture.sourceId, standalone.id)).toContain(
      stored.sourceRawS3Key ?? panic("no pointer"),
    );
  });

  test("moves under their ruling when they join it, and the row's copy goes", async () => {
    const fixture = await newSource();
    await ingestSupplement(fixture, supplementOf(REASONS));
    const standalone = await decisionBy(fixture.sourceId, "339001");

    await ingestDecision(fixture, decisionOf(RULING));

    const ruling = await decisionBy(fixture.sourceId, "339002");
    const stored = await supplementRow(fixture.sourceId, "339001");
    expect(stored.decisionId).toBe(ruling.id);
    expect(rawKeysUnder(fixture.sourceId, ruling.id)).toContain(
      stored.sourceRawS3Key ?? panic("no pointer"),
    );
    expect(rawKeysUnder(fixture.sourceId, standalone.id)).toEqual([]);
    expect(
      (await decisionBy(fixture.sourceId, "339001")).sourceRawS3Key,
    ).toBeNull();
  });

  test("merged on arrival are stored under their ruling alone", async () => {
    const fixture = await newSource();
    await ingestDecision(fixture, decisionOf(RULING));
    await ingestSupplement(fixture, supplementOf(REASONS));

    const ruling = await decisionBy(fixture.sourceId, "339002");
    const stored = await supplementRow(fixture.sourceId, "339001");
    expect(rawKeysUnder(fixture.sourceId, ruling.id)).toContain(
      stored.sourceRawS3Key ?? panic("no pointer"),
    );
  });

  test("moved by a correction leave nothing under their former ruling", async () => {
    const fixture = await newSource();
    const OTHER_DOCKET = "IV Ka 96/18";
    await ingestDecision(fixture, decisionOf(RULING));
    await ingestDecision(
      fixture,
      decisionOf(
        saosRow({
          id: 339_003,
          judgmentType: "SENTENCE",
          judgmentDate: "2018-03-22",
          caseNumber: OTHER_DOCKET,
          body: RULING_TEXT,
        }),
      ),
    );
    await ingestSupplement(fixture, supplementOf(REASONS));
    const former = await decisionBy(fixture.sourceId, "339002");
    const before = rawKeysUnder(fixture.sourceId, former.id);

    await ingestSupplement(
      fixture,
      supplementOf(
        saosRow({
          id: 339_001,
          judgmentType: "REASONS",
          judgmentDate: "2018-04-19",
          caseNumber: OTHER_DOCKET,
          body: REASONS_TEXT,
        }),
      ),
    );

    const corrected = await decisionBy(fixture.sourceId, "339003");
    const stored = await supplementRow(fixture.sourceId, "339001");
    expect(stored.decisionId).toBe(corrected.id);
    expect(rawKeysUnder(fixture.sourceId, corrected.id)).toContain(
      stored.sourceRawS3Key ?? panic("no pointer"),
    );
    // Only the former ruling's own payload stays under its prefix.
    const formerOwn =
      (await decisionBy(fixture.sourceId, "339002")).sourceRawS3Key ??
      panic("the former ruling lost its payload");
    expect(before.length).toBeGreaterThan(1);
    expect(rawKeysUnder(fixture.sourceId, former.id)).toEqual([formerOwn]);
  });

  test("go with an erasure of their own standalone row, and stay gone", async () => {
    const fixture = await newSource();
    await ingestSupplement(fixture, supplementOf(REASONS));
    const standalone = await decisionBy(fixture.sourceId, "339001");
    const supplementKey =
      (await supplementRow(fixture.sourceId, "339001")).sourceRawS3Key ??
      panic("no pointer");

    const erased = await redactCaseLawDecision({
      reason: "takedown",
      decisionId: standalone.id,
      scopedDb,
    });

    expect(Result.isOk(erased) && erased.value.type).toBe("redacted");
    const supplements = async () =>
      await db
        .select({ id: caseLawDecisionSupplements.sourceDocumentId })
        .from(caseLawDecisionSupplements)
        .where(eq(caseLawDecisionSupplements.sourceId, fixture.sourceId));
    expect(await supplements()).toEqual([]);
    expect(rawKeysUnder(fixture.sourceId, standalone.id)).toEqual([]);

    fake.put(envBase.S3_BUCKET, supplementKey, "late");
    await sweepCaseLawRawDecision({
      decisionId: standalone.id,
      sourceId: fixture.sourceId,
      scopedDb,
      signal: AbortSignal.timeout(10_000),
    });
    expect(rawKeysUnder(fixture.sourceId, standalone.id)).toEqual([]);

    // Observed again, even with their ruling stored since, the erased
    // reasons are neither kept nor composed into it.
    await ingestDecision(fixture, decisionOf(RULING));
    const again = await ingestSupplement(fixture, supplementOf(REASONS));
    expect(again).toEqual({
      status: PROCESS_DECISION_STATUS.COMPLETE,
      disposition: { type: "erased", decisionId: standalone.id },
    });
    expect(await supplements()).toEqual([]);
    expect(
      (await decisionBy(fixture.sourceId, "339002")).fulltext,
    ).not.toContain(REASONS_TEXT);
  });

  test("erased after joining their ruling leave its document, and stay out of it", async () => {
    const fixture = await newSource();
    await ingestSupplement(fixture, supplementOf(REASONS));
    await ingestDecision(fixture, decisionOf(RULING));
    const absorbed = await decisionBy(fixture.sourceId, "339001");
    const ruling = await decisionBy(fixture.sourceId, "339002");
    expect(ruling.fulltext).toContain(REASONS_TEXT);
    await advanceSourceCounter(fixture.sourceId);

    const erased = await redactCaseLawDecisionWithSupplementHolders({
      reason: "takedown",
      decisionId: absorbed.id,
      scopedDb,
      readStoredRaw,
      reparseStoredRaw,
      leaseWaitMs: 0,
      redactDecision: async (options) =>
        await redactCaseLawDecision({
          ...options,
          prepareSupplementHolders: async (claim) => {
            const prepare =
              options.prepareSupplementHolders ??
              panic("Missing holder preparation");
            const prepared = await prepare(claim);
            expect(
              (await decisionBy(fixture.sourceId, "339002")).fulltext,
            ).toBeNull();
            return prepared;
          },
        }),
    });

    expect(Result.isOk(erased) && erased.value.holders).toEqual([
      { type: "recomposed", judgmentId: ruling.id },
    ]);
    const rebuilt = async () =>
      (
        await db
          .select({
            fulltext: caseLawDecisions.fulltext,
            documentAst: caseLawDecisions.documentAst,
            metadata: caseLawDecisions.metadata,
          })
          .from(caseLawDecisions)
          .where(eq(caseLawDecisions.id, ruling.id))
      ).at(0) ?? panic("the ruling is gone");
    const after = await rebuilt();
    expect(after.fulltext).toContain(RULING_TEXT);
    expect(after.fulltext).not.toContain(REASONS_TEXT);
    expect(JSON.stringify(after.documentAst)).not.toContain(REASONS_TEXT);
    expect(after.metadata?.[DOCUMENT_SUPPLEMENTS_METADATA_KEY]).toBeUndefined();
    expect(await citationsOf(ruling.id)).toEqual([]);
    expect(await publishedIds(fixture.sourceId)).toEqual(["339002"]);

    // Neither document observed again brings the erased text back.
    await ingestSupplement(fixture, supplementOf(REASONS));
    await ingestDecision(
      fixture,
      plainTextIngestionResult({
        ...decisionOf(RULING),
        rawHash: "re-observed",
      }),
    );
    const again = await rebuilt();
    expect(again.fulltext).not.toContain(REASONS_TEXT);
    expect(JSON.stringify(again.documentAst)).not.toContain(REASONS_TEXT);
    expect(await citationsOf(ruling.id)).toEqual([]);
  });

  test("do not record the primary erasure while a holder remains public", async () => {
    const fixture = await newSource();
    await ingestSupplement(fixture, supplementOf(REASONS));
    await ingestDecision(fixture, decisionOf(RULING));
    const absorbed = await decisionBy(fixture.sourceId, "339001");
    const corpusBucket = envBase.LEGAL_CORPUS_S3_BUCKET ?? envBase.S3_BUCKET;
    const ownCorpusKey = corpusTextKey(absorbed.id, "own");
    const ownRawKey = `${rawDocumentPrefix({ family: RAW_SOURCE_FAMILY.CASE_LAW, sourceId: fixture.sourceId, documentId: absorbed.id })}payloads/retained`;
    fake.put(corpusBucket, ownCorpusKey, REASONS_TEXT);
    fake.put(envBase.S3_BUCKET, ownRawKey, REASONS_TEXT);
    const absorbedMark = (
      await db
        .select({ textWithdrawnAt: caseLawDecisions.textWithdrawnAt })
        .from(caseLawDecisions)
        .where(eq(caseLawDecisions.id, absorbed.id))
        .limit(1)
    ).at(0)?.textWithdrawnAt;
    // Place the corpus key on an unwithdrawn row, then restore the withdrawal
    // mark to simulate a stopped withdrawal before corpus emptying.
    await db
      .update(caseLawDecisions)
      .set({
        textWithdrawnAt: null,
        textS3Key: ownCorpusKey,
        sourceRawS3Key: ownRawKey,
      })
      .where(eq(caseLawDecisions.id, absorbed.id));
    if (absorbedMark !== null && absorbedMark !== undefined) {
      await db
        .update(caseLawDecisions)
        .set({ textWithdrawnAt: absorbedMark })
        .where(eq(caseLawDecisions.id, absorbed.id));
    }
    await db
      .insert(caseLawSearchDocuments)
      .values({ decisionId: absorbed.id, searchableText: REASONS_TEXT });
    let redactionStarted = false;

    const erased = await redactCaseLawDecisionWithSupplementHolders({
      reason: "takedown",
      decisionId: absorbed.id,
      scopedDb,
      readStoredRaw,
      reparseStoredRaw,
      leaseWaitMs: 0,
      withdrawDocument: async () =>
        await Promise.resolve(
          Result.ok({
            type: "corpus-objects-remain" as const,
            error: new Error("sentinel delete failure"),
          }),
        ),
      redactDecision: async (options) => {
        redactionStarted = true;
        return await redactCaseLawDecision(options);
      },
    });

    expect(fake.objects.has(`${corpusBucket}/${ownCorpusKey}`)).toBe(false);
    expect(fake.objects.has(`${envBase.S3_BUCKET}/${ownRawKey}`)).toBe(false);
    expect(
      await db.$count(
        caseLawSearchDocuments,
        eq(caseLawSearchDocuments.decisionId, absorbed.id),
      ),
    ).toBe(0);
    expect(Result.isError(erased)).toBe(true);
    expect(redactionStarted).toBe(true);
    expect(
      (
        await db
          .select({ redactedAt: caseLawDecisions.redactedAt })
          .from(caseLawDecisions)
          .where(eq(caseLawDecisions.id, absorbed.id))
          .limit(1)
      ).at(0)?.redactedAt,
    ).not.toBeNull();
    expect(
      await db
        .select({ id: caseLawIndexJobs.id })
        .from(caseLawIndexJobs)
        .where(
          and(
            eq(caseLawIndexJobs.decisionId, absorbed.id),
            eq(caseLawIndexJobs.operation, "redact"),
            eq(caseLawIndexJobs.status, "succeeded"),
          ),
        ),
    ).toEqual([]);
    expect(
      await db.$count(
        caseLawRemovalReconciliationItems,
        eq(caseLawRemovalReconciliationItems.decisionId, absorbed.id),
      ),
    ).toBe(1);
  });

  test("one accepted claim settles composed holders across canonical aliases", async () => {
    const fixture = await newSource();
    const aliasCaseNumber = "IV Ka 96/18";
    await ingestSupplement(fixture, supplementOf(REASONS));
    await ingestDecision(fixture, decisionOf(RULING));
    await ingestSupplement(
      fixture,
      supplementOf(
        saosRow({
          id: 339_003,
          judgmentType: "REASONS",
          judgmentDate: "2018-04-19",
          caseNumber: aliasCaseNumber,
          body: REASONS_TEXT,
        }),
      ),
    );
    await ingestDecision(
      fixture,
      decisionOf(
        saosRow({
          id: 339_004,
          judgmentType: "SENTENCE",
          judgmentDate: "2018-04-19",
          caseNumber: aliasCaseNumber,
          body: RULING_TEXT,
        }),
      ),
    );
    await advanceSourceCounter(fixture.sourceId);
    const canonicalReasons = await decisionBy(fixture.sourceId, "339001");
    const aliasReasons = await decisionBy(fixture.sourceId, "339003");
    const canonicalRuling = await decisionBy(fixture.sourceId, "339002");
    const aliasRuling = await decisionBy(fixture.sourceId, "339004");
    await db.insert(caseLawDecisionAliases).values({
      retiredDecisionId: aliasReasons.id,
      canonicalDecisionId: canonicalReasons.id,
      pairKind: CASE_LAW_DECISION_ALIAS_PAIR_KIND.republished,
    });
    const result = await redactCaseLawDecisionWithSupplementHolders({
      reason: "takedown",
      decisionId: canonicalReasons.id,
      scopedDb,
      readStoredRaw,
      reparseStoredRaw,
      leaseWaitMs: 0,
    });
    expect(
      result
        .unwrap()
        .holders.map(({ judgmentId }) => judgmentId)
        .toSorted(),
    ).toEqual([canonicalRuling.id, aliasRuling.id].toSorted());
    for (const identity of ["339002", "339004"]) {
      const rebuilt = await decisionBy(fixture.sourceId, identity);
      expect(rebuilt.fulltext).toContain(RULING_TEXT);
      expect(rebuilt.fulltext).not.toContain(REASONS_TEXT);
      expect(
        rebuilt.metadata?.[DOCUMENT_SUPPLEMENTS_METADATA_KEY],
      ).toBeUndefined();
    }
    expect(
      await db.$count(
        caseLawRemovalReconciliationItems,
        eq(caseLawRemovalReconciliationItems.decisionId, canonicalReasons.id),
      ),
    ).toBe(0);
  });

  test("superseded removal evidence leaves composed holders unchanged", async () => {
    const fixture = await newSource();
    await ingestSupplement(fixture, supplementOf(REASONS));
    await ingestDecision(fixture, decisionOf(RULING));
    const absorbed = await decisionBy(fixture.sourceId, "339001");
    const ruling = await decisionBy(fixture.sourceId, "339002");
    let withdrawals = 0;
    const result = await redactCaseLawDecisionWithSupplementHolders({
      reason: "takedown",
      decisionId: absorbed.id,
      scopedDb,
      readStoredRaw,
      reparseStoredRaw,
      leaseWaitMs: 0,
      evidence: {
        type: "publisher-absence",
        decisionId: absorbed.id,
        sourceId: fixture.sourceId,
        sourceDocumentId: "339001",
        observedAt: "2026-10-30T00:00:00.000Z",
        sourceObservedAt: "2026-09-23T10:00:00.000Z",
        sourceObservationOrder: (
          (await observationOrderOf(absorbed.id)) + 1n
        ).toString(),
        absence: "http-410",
      },
      withdrawDocument: async (options) => {
        withdrawals++;
        return await withdrawCaseLawDecisionDocument(options);
      },
    });
    expect(result.unwrap()).toMatchObject({
      redaction: { type: "superseded" },
      holders: [],
    });
    expect(withdrawals).toBe(0);
    expect(await decisionBy(fixture.sourceId, "339002")).toEqual(ruling);
    expect(
      await db.$count(
        caseLawRemovalReconciliationItems,
        eq(caseLawRemovalReconciliationItems.decisionId, absorbed.id),
      ),
    ).toBe(0);
  });

  test("a claimed erasure resumes from durable work and completed holders stay settled", async () => {
    const fixture = await newSource();
    await ingestSupplement(fixture, supplementOf(REASONS));
    await ingestDecision(fixture, decisionOf(RULING));
    const absorbed = await decisionBy(fixture.sourceId, "339001");
    const ruling = await decisionBy(fixture.sourceId, "339002");
    await advanceSourceCounter(fixture.sourceId);
    const priorRetryId = createSafeId<"caseLawRemovalReconciliationItem">();
    const priorAttempts = 3;
    await db.insert(caseLawRemovalReconciliationItems).values({
      id: priorRetryId,
      sourceId: fixture.sourceId,
      decisionId: absorbed.id,
      kind: REMOVAL_RETRY_KIND.PENDING,
      attempts: priorAttempts,
      payload: {
        type: "pending",
        operation: "probe",
        decisionId: absorbed.id,
        reason: REMOVAL_PENDING_REASON.PUBLISHER_UNAVAILABLE,
      },
      nextAttemptAt: new Date("2026-01-01T00:00:00.000Z"),
      lastAttemptAt: new Date("2026-01-01T00:00:00.000Z"),
      lastError: REMOVAL_PENDING_REASON.PUBLISHER_UNAVAILABLE,
    });
    const retryNow = new Date("2099-01-01T00:00:00.000Z");
    const retryOptions = {
      scopedDb,
      sourceId: fixture.sourceId,
      now: retryNow,
      perKindLimit: 10,
    };
    const staleItem =
      (await selectDueRemovalRetries(retryOptions)).items.at(0) ??
      panic("Missing prior retry");
    const interruption = await rejectionOf(
      redactCaseLawDecisionWithSupplementHolders({
        reason: "takedown",
        decisionId: absorbed.id,
        scopedDb,
        readStoredRaw,
        reparseStoredRaw,
        leaseWaitMs: 0,
        redactDecision: async (options) =>
          await redactCaseLawDecision({
            ...options,
            prepareSupplementHolders: async (claim) => {
              expect(claim.decisionId).toBe(absorbed.id);
              expect(
                await db.$count(
                  caseLawRemovalReconciliationItems,
                  eq(caseLawRemovalReconciliationItems.decisionId, absorbed.id),
                ),
              ).toBe(1);
              throw new TypeError("sentinel interruption after the claim");
            },
          }),
      }),
    );
    expect(interruption).toBeInstanceOf(TypeError);
    expect(interruption).toMatchObject({
      message: "sentinel interruption after the claim",
    });
    expect(await decisionBy(fixture.sourceId, "339002")).toEqual(ruling);
    expect(
      await scopedDb(
        async (tx) =>
          await persistRemovalOutcomeTx(tx, {
            sourceId: fixture.sourceId,
            decisionId: absorbed.id,
            outcome: { type: "settled" },
            now: retryNow,
            origin: { type: "retry", item: staleItem },
          }),
      ),
    ).toBe(false);
    const item =
      (await selectDueRemovalRetries(retryOptions)).items.at(0) ??
      panic("Missing durable erasure retry");
    expect(item.id).toBe(priorRetryId);
    expect(item.attempts).toBe(priorAttempts + 1);
    if (item.payload.type !== "pending" || item.payload.operation !== "erase") {
      panic("The accepted erasure must retain its evidence");
    }
    let withdrawals = 0;
    const resume = async () =>
      await redactCaseLawDecisionWithSupplementHolders({
        reason: "takedown",
        decisionId: absorbed.id,
        scopedDb,
        readStoredRaw,
        reparseStoredRaw,
        leaseWaitMs: 0,
        retryItem: item,
        evidence:
          item.payload.type === "pending" && item.payload.operation === "erase"
            ? item.payload.evidence
            : panic("Lost erasure payload"),
        withdrawDocument: async (options) => {
          withdrawals++;
          return await withdrawCaseLawDecisionDocument(options);
        },
      });
    expect((await resume()).unwrap().holders).toEqual([
      { type: "recomposed", judgmentId: ruling.id },
    ]);
    expect(withdrawals).toBeGreaterThan(0);
    expect(
      await scopedDb(
        async (tx) =>
          await persistRemovalOutcomeTx(tx, {
            sourceId: fixture.sourceId,
            decisionId: absorbed.id,
            outcome: { type: "settled" },
            now: retryNow,
            origin: { type: "retry", item },
          }),
      ),
    ).toBe(true);
    const count = withdrawals;
    expect((await resume()).unwrap().holders).toEqual([]);
    expect(withdrawals).toBe(count);
    expect(await selectDueRemovalRetries(retryOptions)).toEqual({
      items: [],
      invalid: [],
    });
  });

  test("erased while their ruling composes them leave the ruling written in between", async () => {
    const fixture = await newSource();
    await ingestSupplement(fixture, supplementOf(REASONS));
    const standalone = await decisionBy(fixture.sourceId, "339001");
    let rulingId: SafeId<"caseLawDecision"> | undefined;

    const erased = await redactCaseLawDecisionWithSupplementHolders({
      reason: "takedown",
      decisionId: standalone.id,
      scopedDb,
      readStoredRaw,
      reparseStoredRaw,
      leaseWaitMs: 0,
      redactDecision: async (options) => {
        // The ruling arrives after the holders were read and before the
        // reasons' row is tombstoned, and composes them.
        await ingestDecision(fixture, decisionOf(RULING));
        const ruling = await decisionBy(fixture.sourceId, "339002");
        expect(ruling.fulltext).toContain(REASONS_TEXT);
        rulingId = ruling.id;
        await advanceSourceCounter(fixture.sourceId);
        return await redactCaseLawDecision(options);
      },
    });

    if (rulingId === undefined) {
      return panic("the ruling was not written during the erasure");
    }
    expect(Result.isOk(erased) && erased.value.holders).toEqual([
      { type: "recomposed", judgmentId: rulingId },
    ]);
    const rebuilt = await decisionBy(fixture.sourceId, "339002");
    expect(rebuilt.fulltext).toContain(RULING_TEXT);
    expect(rebuilt.fulltext).not.toContain(REASONS_TEXT);
    expect(
      rebuilt.metadata?.[DOCUMENT_SUPPLEMENTS_METADATA_KEY],
    ).toBeUndefined();
    expect(await citationsOf(rulingId)).toEqual([]);
    expect(await publishedIds(fixture.sourceId)).toEqual(["339002"]);
    return undefined;
  });

  test("erased while their withheld ruling is republished withhold it again when it cannot be rebuilt", async () => {
    const fixture = await newSource();
    await ingestDecision(fixture, decisionOf(RULING));
    await ingestSupplement(fixture, supplementOf(REASONS));
    const ruling = await decisionBy(fixture.sourceId, "339002");
    await ingestStandaloneReasons(fixture);
    const standaloneId = (await decisionBy(fixture.sourceId, "339001")).id;
    let sourceLease:
      | Awaited<ReturnType<typeof acquireCaseLawSourceIngestionLease>>
      | undefined;

    const erased = await redactCaseLawDecisionWithSupplementHolders({
      reason: "takedown",
      decisionId: standaloneId,
      scopedDb,
      readStoredRaw,
      reparseStoredRaw,
      leaseWaitMs: 0,
      redactDecision: async (options) => {
        // The first pass withheld the ruling; ingestion republishes it with
        // the reasons before their row is tombstoned, then keeps the lease.
        await ingestDecision(fixture, decisionOf(RULING));
        expect(
          (await decisionBy(fixture.sourceId, "339002")).fulltext,
        ).toContain(REASONS_TEXT);
        sourceLease = await acquireCaseLawSourceIngestionLease({
          scopedDb,
          sourceId: fixture.sourceId,
        });
        return await redactCaseLawDecision(options);
      },
    });

    if (sourceLease === undefined || sourceLease === null) {
      return panic("the source lease was not held during the erasure");
    }
    await sourceLease.release();
    expect(Result.isOk(erased) && erased.value.holders).toEqual([
      {
        type: "withheld",
        judgmentId: ruling.id,
        reason: "the source's ingestion lease is held",
      },
    ]);
    const withheld = await decisionBy(fixture.sourceId, "339002");
    expect(withheld.fulltext).toBeNull();
    expect(await citationsOf(ruling.id)).toEqual([]);
    expect(await publishedIds(fixture.sourceId)).not.toContain("339002");
    return undefined;
  });

  test("supplement erasure persists the registered judgment URL spelling through the pipeline entry", async () => {
    const fixture = await newSource();
    await freePlCourtsAdapter();
    await db
      .update(caseLawSources)
      .set({ adapterKey: ADAPTER_KEYS.PL_COURTS })
      .where(eq(caseLawSources.id, fixture.sourceId));
    const rootUrl = "https://example.test/?root=&amp;amp;&encoded=%26";
    const nestedUrl = "https://example.test/?nested=&amp;lt;b&amp;gt;";
    const rulingRow = {
      ...RULING,
      href: rootUrl,
      division: { id: 1083, href: nestedUrl, court: { id: 42, name: COURT } },
    };
    await ingestSupplement(fixture, supplementOf(REASONS));
    await ingestDecision(fixture, decisionOf(rulingRow));
    const absorbed = await decisionBy(fixture.sourceId, "339001");
    const ruling = await decisionBy(fixture.sourceId, "339002");
    expect(ruling.fulltext).toContain(REASONS_TEXT);
    expect(ruling.metadata).toMatchObject({
      href: rootUrl,
      division: { href: nestedUrl },
    });
    await advanceSourceCounter(fixture.sourceId);

    const erased = await redactCaseLawDecisionWithSupplementHolders({
      reason: "takedown",
      decisionId: absorbed.id,
      scopedDb,
      readStoredRaw,
      reparseStoredRaw,
      leaseWaitMs: 0,
    });
    expect(Result.isOk(erased) && erased.value.holders).toEqual([
      { type: "recomposed", judgmentId: ruling.id },
    ]);
    const rebuilt = await decisionBy(fixture.sourceId, "339002");
    expect(rebuilt.fulltext).toContain(RULING_TEXT);
    expect(rebuilt.fulltext).not.toContain(REASONS_TEXT);
    expect(rebuilt.metadata).toMatchObject({
      href: rootUrl,
      division: { href: nestedUrl },
    });
    expect(
      rebuilt.metadata?.[DOCUMENT_SUPPLEMENTS_METADATA_KEY],
    ).toBeUndefined();
  });

  test("erased after joining a ruling with no stored payload leave it withdrawn, counted as one that cannot be rebuilt", async () => {
    const fixture = await newSource();
    await ingestDecision(fixture, decisionOf(RULING));
    await ingestSupplement(fixture, supplementOf(REASONS));
    const ruling = await decisionBy(fixture.sourceId, "339002");
    // The reasons stood alone once in this history too: erase the row a
    // standalone observation left behind.
    await ingestStandaloneReasons(fixture);
    const standaloneId = (await decisionBy(fixture.sourceId, "339001")).id;

    const erased = await redactCaseLawDecisionWithSupplementHolders({
      reason: "takedown",
      decisionId: standaloneId,
      scopedDb,
      readStoredRaw: async () => await Promise.resolve(Result.ok(null)),
      reparseStoredRaw,
      leaseWaitMs: 0,
    });

    expect(Result.isOk(erased) && erased.value.holders).toEqual([
      {
        type: "cannot-rebuild",
        judgmentId: ruling.id,
        reason: "no-stored-payload",
      },
    ]);
    const withheld = await decisionBy(fixture.sourceId, "339002");
    expect(withheld.fulltext).toBeNull();
    expect(await citationsOf(ruling.id)).toEqual([]);
    expect(await publishedIds(fixture.sourceId)).not.toContain("339002");
    // Typed and counted; the erasure is complete and does not retry it.
    expect(await holdsOn(ruling.id)).toEqual([
      {
        ownerKind: "erasure",
        ownerDecisionId: standaloneId,
        since: await instantOf(ruling.id),
        state: "cannot-rebuild",
        cannotRebuildReason: "no-stored-payload",
      },
    ]);
    expect(await withdrawalCensusOf(fixture.sourceId)).toEqual({
      withdrawn: 1,
      unowned: 0,
      stale: 0,
      pending: 0,
      cannotRebuild: 1,
      nextErasureRetry: null,
    });
  });

  test.each(DAMAGED_PAYLOADS)(
    "erased after joining a ruling whose stored payload is $form leave it withdrawn, counted as one that cannot be rebuilt",
    async ({ damage }) => {
      const fixture = await newSource();
      await ingestSupplement(fixture, supplementOf(REASONS));
      await ingestDecision(fixture, decisionOf(LONG_RULING));
      const absorbed = await decisionBy(fixture.sourceId, "339001");
      const ruling = await decisionBy(fixture.sourceId, "339002");
      await advanceSourceCounter(fixture.sourceId);
      const key = await damageStoredPayload(ruling.id, damage);

      const erased = await redactCaseLawDecisionWithSupplementHolders({
        reason: "takedown",
        decisionId: absorbed.id,
        scopedDb,
        readStoredRaw,
        reparseStoredRaw,
        leaseWaitMs: 0,
      });

      expect(Result.isOk(erased) && erased.value.holders).toEqual([
        {
          type: "cannot-rebuild",
          judgmentId: ruling.id,
          reason: "stored-payload-rejected",
        },
      ]);
      const withheld = await decisionBy(fixture.sourceId, "339002");
      expect(withheld.fulltext).toBeNull();
      expect(await publishedIds(fixture.sourceId)).not.toContain("339002");
      expect(await storedPayloadKeyOf(ruling.id)).toBe(key);
    },
  );

  test.each(DAMAGED_PAYLOADS)(
    "placed under a ruling whose stored payload is $form stand alone, and the ruling keeps what it holds",
    async ({ damage }) => {
      const fixture = await newSource();
      await ingestDecision(fixture, decisionOf(LONG_RULING));
      const ruling = await decisionBy(fixture.sourceId, "339002");
      const key = await damageStoredPayload(ruling.id, damage);

      expect(await ingestSupplement(fixture, supplementOf(REASONS))).toEqual({
        status: PROCESS_DECISION_STATUS.COMPLETE,
        disposition: { type: "standalone", reason: "judgment-unreadable" },
      });

      expect(await decisionBy(fixture.sourceId, "339002")).toEqual(ruling);
      expect(await storedPayloadKeyOf(ruling.id)).toBe(key);
      expect((await decisionBy(fixture.sourceId, "339001")).fulltext).toContain(
        REASONS_TEXT,
      );
    },
  );

  test("erased from a ruling whose source has no rebuilding adapter leave it withdrawn, counted with that reason", async () => {
    const fixture = await newSource();
    await ingestSupplement(fixture, supplementOf(REASONS));
    await ingestDecision(fixture, decisionOf(RULING));
    const absorbed = await decisionBy(fixture.sourceId, "339001");
    const ruling = await decisionBy(fixture.sourceId, "339002");
    await advanceSourceCounter(fixture.sourceId);

    // The fixture source's adapter key names no registered adapter.
    const erased = await redactCaseLawDecisionWithSupplementHolders({
      reason: "takedown",
      decisionId: absorbed.id,
      scopedDb,
      readStoredRaw,
      leaseWaitMs: 0,
    });

    expect(Result.isOk(erased) && erased.value.holders).toEqual([
      {
        type: "cannot-rebuild",
        judgmentId: ruling.id,
        reason: "no-rebuilding-adapter",
      },
    ]);
    expect((await withdrawalOf(ruling.id)).textWithdrawn).not.toBeNull();
    // The ruling and the absorbed reasons' own row.
    expect(await withdrawalCensusOf(fixture.sourceId)).toMatchObject({
      withdrawn: 2,
      unowned: 0,
      pending: 0,
      cannotRebuild: 1,
    });
  });

  test("a ruling already withdrawn is joined at its instant, and the erasure's rebuild ends that withdrawal", async () => {
    const fixture = await newSource();
    await ingestSupplement(fixture, supplementOf(REASONS));
    await ingestDecision(fixture, decisionOf(RULING));
    const absorbed = await decisionBy(fixture.sourceId, "339001");
    const ruling = await decisionBy(fixture.sourceId, "339002");
    await advanceSourceCounter(fixture.sourceId);
    // A withdrawal no owner names: the census counts it.
    await db
      .update(caseLawDecisions)
      .set({ textWithdrawnAt: new Date("2026-01-02T00:00:00.000Z") })
      .where(eq(caseLawDecisions.id, ruling.id));
    const earlier = await instantOf(ruling.id);
    expect(await withdrawalCensusOf(fixture.sourceId)).toMatchObject({
      withdrawn: 2,
      unowned: 1,
    });
    const instants: string[] = [];

    const erased = await redactCaseLawDecisionWithSupplementHolders({
      reason: "takedown",
      decisionId: absorbed.id,
      scopedDb,
      readStoredRaw,
      reparseStoredRaw: async (...args) => {
        // The erasure joined the withdrawal: the instant did not move, and
        // its hold names it.
        instants.push(await instantOf(ruling.id));
        expect(await holdsOn(ruling.id)).toEqual([
          {
            ownerKind: "erasure",
            ownerDecisionId: absorbed.id,
            since: earlier,
            state: "pending",
            cannotRebuildReason: null,
          },
        ]);
        return await reparseStoredRaw(...args);
      },
      leaseWaitMs: 0,
    });

    expect(instants).toEqual([earlier]);
    expect(Result.isOk(erased) && erased.value.holders).toEqual([
      { type: "recomposed", judgmentId: ruling.id },
    ]);
    const after = await withdrawalOf(ruling.id);
    expect(after.textWithdrawn).toBeNull();
    expect(after.fulltext).toContain(RULING_TEXT);
    expect(after.fulltext).not.toContain(REASONS_TEXT);
    expect(await holdsOn(ruling.id)).toEqual([]);
  });

  test("a second mark on the withdrawn ruling joins its instant, and the rebuild ends both", async () => {
    const fixture = await newSource();
    await ingestSupplement(fixture, supplementOf(REASONS));
    await ingestDecision(fixture, decisionOf(RULING));
    const absorbed = await decisionBy(fixture.sourceId, "339001");
    const ruling = await decisionBy(fixture.sourceId, "339002");
    await advanceSourceCounter(fixture.sourceId);
    const marks: unknown[] = [];
    const instants: string[] = [];

    const erased = await redactCaseLawDecisionWithSupplementHolders({
      reason: "takedown",
      decisionId: absorbed.id,
      scopedDb,
      readStoredRaw,
      // Another mark lands after the erasure's own, before its rebuild.
      reparseStoredRaw: async (...args) => {
        instants.push(await instantOf(ruling.id));
        const again = await withdrawCaseLawDecisionDocument({
          decisionId: ruling.id,
          removal: DOCUMENT_REMOVAL.SUPPLEMENT_ERASED,
          reason: "Fixture document state changed",
          scopedDb,
          recordMark: async (_tx, mark) => {
            marks.push(mark);
            await Promise.resolve();
          },
        });
        expect(again.isOk() && again.value.type).toBe("withdrawn");
        return await reparseStoredRaw(...args);
      },
      leaseWaitMs: 0,
    });

    expect(instants).toHaveLength(1);
    expect(marks).toEqual([{ joined: true, since: instants[0] }]);
    expect(Result.isOk(erased) && erased.value.holders).toEqual([
      { type: "recomposed", judgmentId: ruling.id },
    ]);
    const after = await withdrawalOf(ruling.id);
    expect(after.textWithdrawn).toBeNull();
    expect(after.fulltext).not.toContain(REASONS_TEXT);
  });

  test("their erasure starts again from its mark when the ruling changes before the emptying", async () => {
    const fixture = await newSource();
    await ingestSupplement(fixture, supplementOf(REASONS));
    await ingestDecision(fixture, decisionOf(RULING));
    const absorbed = await decisionBy(fixture.sourceId, "339001");
    const ruling = await decisionBy(fixture.sourceId, "339002");
    await advanceSourceCounter(fixture.sourceId);
    const corpusBucket = envBase.LEGAL_CORPUS_S3_BUCKET ?? envBase.S3_BUCKET;
    const firstKey = corpusTextKey(ruling.id, "first");
    fake.put(corpusBucket, firstKey, REASONS_TEXT);
    await db
      .update(caseLawDecisions)
      .set({ textS3Key: firstKey })
      .where(eq(caseLawDecisions.id, ruling.id));
    const outcomes: string[] = [];

    const erased = await redactCaseLawDecisionWithSupplementHolders({
      reason: "takedown",
      decisionId: absorbed.id,
      scopedDb,
      readStoredRaw,
      reparseStoredRaw,
      leaseWaitMs: 0,
      withdrawDocument: async (options) => {
        const ofRuling = options.decisionId === ruling.id;
        const first = ofRuling && outcomes.length === 0;
        const withdrawn = await withdrawCaseLawDecisionDocument({
          ...options,
          // The publisher corrects the ruling after the first attempt's mark:
          // the row no longer names what that attempt read.
          scopedDb: first
            ? interruptedScopedDb(options.scopedDb, {
                nth: 2,
                between: async () => {
                  await ingestDecision(fixture, decisionOf(EDITED_RULING));
                  // A write no longer composes reasons whose erasure began.
                  const corrected = await withdrawalOf(ruling.id);
                  expect(corrected.fulltext).toContain(EDITED_RULING_TEXT);
                  expect(corrected.fulltext).not.toContain(REASONS_TEXT);
                },
              })
            : options.scopedDb,
        });
        if (ofRuling) {
          outcomes.push(
            Result.isOk(withdrawn) ? withdrawn.value.type : "database-error",
          );
        }
        return withdrawn;
      },
    });

    // Superseded, then withdrawn from a new mark. After its tombstone the
    // erasure finds no ruling that still holds the reasons.
    expect(outcomes).toEqual(["superseded", "withdrawn"]);
    expect(Result.isOk(erased) && erased.value.holders).toEqual([
      { type: "recomposed", judgmentId: ruling.id },
    ]);
    // No attempt emptied a row that named the object. The write that replaced
    // it handed it to the cleanup, which removes it.
    await reconcileCaseLawCorpusUploadIntents({
      limit: 50,
      scopedDb,
      signal: new AbortController().signal,
    });
    expect(fake.objects.has(`${corpusBucket}/${firstKey}`)).toBe(false);
    const after = await withdrawalOf(ruling.id);
    expect(after.fulltext).not.toContain(REASONS_TEXT);
  });

  test("a resumed erasure rebuilds the ruling it withdrew in an earlier run", async () => {
    const fixture = await newSource();
    await ingestSupplement(fixture, supplementOf(REASONS));
    await ingestDecision(fixture, decisionOf(RULING));
    const absorbed = await decisionBy(fixture.sourceId, "339001");
    const ruling = await decisionBy(fixture.sourceId, "339002");
    await advanceSourceCounter(fixture.sourceId);

    const first = await redactCaseLawDecisionWithSupplementHolders({
      reason: "takedown",
      decisionId: absorbed.id,
      scopedDb,
      readStoredRaw,
      reparseStoredRaw: async () => {
        await Promise.resolve();
        throw new TypeError("synthetic rebuild interruption");
      },
      leaseWaitMs: 0,
    });
    expect(Result.isOk(first) && first.value.holders).toEqual([
      { type: "withheld", judgmentId: ruling.id, reason: expect.any(String) },
    ]);
    const withdrawn =
      (await withdrawalOf(ruling.id)).textWithdrawn ??
      panic("the first run left the ruling shown");
    const item =
      (
        await selectDueRemovalRetries({
          scopedDb,
          sourceId: fixture.sourceId,
          now: new Date("2099-01-01T00:00:00.000Z"),
          perKindLimit: 10,
        })
      ).items.at(0) ?? panic("Missing durable erasure retry");
    if (item.payload.type !== "pending" || item.payload.operation !== "erase") {
      return panic("The accepted erasure must retain its evidence");
    }
    // The erasure's hold names the ruling at its instant, and the ingestion
    // health shows it pending and when it is retried.
    expect(await holdsOn(ruling.id)).toEqual([
      {
        ownerKind: "erasure",
        ownerDecisionId: absorbed.id,
        since: await instantOf(ruling.id),
        state: "pending",
        cannotRebuildReason: null,
      },
    ]);
    expect(withdrawn).not.toBeNull();
    expect(await withdrawalCensusOf(fixture.sourceId)).toMatchObject({
      unowned: 0,
      stale: 0,
      pending: 1,
      nextErasureRetry: expect.any(Date),
    });

    const resumed = await redactCaseLawDecisionWithSupplementHolders({
      reason: "takedown",
      decisionId: absorbed.id,
      scopedDb,
      readStoredRaw,
      reparseStoredRaw,
      leaseWaitMs: 0,
      retryItem: item,
      evidence: item.payload.evidence,
    });

    expect(Result.isOk(resumed) && resumed.value.holders).toEqual([
      { type: "recomposed", judgmentId: ruling.id },
    ]);
    // Settled from its holds: the retry lane completes the item.
    expect(Result.isOk(resumed) && resumed.value.holdsSettled).toBe(true);
    const after = await withdrawalOf(ruling.id);
    expect(after.textWithdrawn).toBeNull();
    expect(after.fulltext).toContain(RULING_TEXT);
    expect(after.fulltext).not.toContain(REASONS_TEXT);
    expect(await holdsOn(ruling.id)).toEqual([]);
    expect(await withdrawalCensusOf(fixture.sourceId)).toMatchObject({
      unowned: 0,
      stale: 0,
      pending: 0,
    });
    return undefined;
  });

  test("go with an erasure of their ruling, and stay gone", async () => {
    const fixture = await newSource();
    await ingestDecision(fixture, decisionOf(RULING));
    await ingestSupplement(fixture, supplementOf(REASONS));
    const ruling = await decisionBy(fixture.sourceId, "339002");
    const supplementKey =
      (await supplementRow(fixture.sourceId, "339001")).sourceRawS3Key ??
      panic("no pointer");

    const erased = await redactCaseLawDecision({
      reason: "takedown",
      decisionId: ruling.id,
      scopedDb,
    });

    expect(Result.isOk(erased) && erased.value.type).toBe("redacted");
    const remaining = await db
      .select({ id: caseLawDecisionSupplements.sourceDocumentId })
      .from(caseLawDecisionSupplements)
      .where(eq(caseLawDecisionSupplements.sourceId, fixture.sourceId));
    expect(remaining).toEqual([]);
    expect(rawKeysUnder(fixture.sourceId, ruling.id)).toEqual([]);

    // A write that landed after the erasure's own sweep is caught by the
    // follow-up sweep of the same prefix.
    fake.put(envBase.S3_BUCKET, supplementKey, "late");
    await sweepCaseLawRawDecision({
      decisionId: ruling.id,
      sourceId: fixture.sourceId,
      scopedDb,
      signal: AbortSignal.timeout(10_000),
    });
    expect(rawKeysUnder(fixture.sourceId, ruling.id)).toEqual([]);

    // Observed again, the reasons of an erased ruling are not kept.
    const again = await ingestSupplement(fixture, supplementOf(REASONS));
    expect(again).toEqual({
      status: PROCESS_DECISION_STATUS.COMPLETE,
      disposition: { type: "withheld", judgmentId: ruling.id },
    });
    expect(
      await db
        .select({ id: caseLawDecisionSupplements.sourceDocumentId })
        .from(caseLawDecisionSupplements)
        .where(eq(caseLawDecisionSupplements.sourceId, fixture.sourceId)),
    ).toEqual([]);
    expect(rawKeysUnder(fixture.sourceId, ruling.id)).toEqual([]);
  });
});

test("a supplement and its standalone decision share one persisted source schema lookup", async () => {
  const fixture = await newSource();
  let schemaReads = 0;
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
          schemaReads += 1;
        }
      },
    },
  });
  const countedScopedDb: ScopedDb = async (callback) =>
    await countedDb.transaction(
      async (tx) => await callback(testTransaction(tx)),
    );
  const placed = (
    await processSupplement({
      supplement: supplementOf(REASONS),
      sourceId: fixture.sourceId,
      scopedDb: countedScopedDb,
      observedAt: new Date("2026-09-23T10:00:00.000Z"),
      nextObservationOrder: fixture.nextObservationOrder,
      reparseStoredRaw,
      readStoredRaw,
    })
  ).unwrap();
  expect(placed).toMatchObject({
    status: PROCESS_DECISION_STATUS.COMPLETE,
    disposition: { type: "standalone", reason: "no-judgment" },
  });
  expect((await decisionBy(fixture.sourceId, "339001")).fulltext).toContain(
    REASONS_TEXT,
  );
  expect(schemaReads).toBe(1);
});

test("a source keyed by publisher document takes no docket-keyed supplement", async () => {
  // The same supplement a docket-keyed source places, at a source whose
  // manifest groups language versions by publisher document.
  const fixture = await newSource(ADAPTER_KEYS.CZ_UOHS);

  const placed: unknown = await rejectionOf(
    ingestSupplement(fixture, supplementOf(REASONS)),
  );

  expect(placed).toBeInstanceOf(UnpersistableDecisionFieldError);
  expect(placed).toMatchObject({
    field: UNPERSISTABLE_DECISION_FIELDS.SUPPLEMENT,
  });
  expect(await decisionRows(fixture.sourceId)).toEqual([]);
  expect(
    await db
      .select({ id: caseLawDecisionSupplements.sourceDocumentId })
      .from(caseLawDecisionSupplements)
      .where(eq(caseLawDecisionSupplements.sourceId, fixture.sourceId)),
  ).toEqual([]);
});

test("snapshot discovery and erasure discover the same composed fixture holder", async () => {
  const fixture = await newSource();
  await ingestSupplement(fixture, supplementOf(REASONS));
  await ingestDecision(fixture, decisionOf(RULING));
  const absorbed = await decisionBy(fixture.sourceId, "339001");
  const ruling = await decisionBy(fixture.sourceId, "339002");
  const discovered = await discoverDecisionSupplementHolders({
    decisionId: absorbed.id,
    scopedDb,
    consistency: "snapshot",
  });
  expect(discovered.map((row) => row.id)).toEqual([ruling.id]);
  await advanceSourceCounter(fixture.sourceId);
  const erased = await redactCaseLawDecisionWithSupplementHolders({
    reason: "takedown",
    decisionId: absorbed.id,
    scopedDb,
    readStoredRaw,
    reparseStoredRaw,
    leaseWaitMs: 0,
  });
  expect(
    Result.isOk(erased) && erased.value.holders.map((row) => row.judgmentId),
  ).toEqual(discovered.map((row) => row.id));
});

/** Later reasons under the same docket: the ruling composes both. */
const LATER_REASONS_TEXT =
  "Sąd odwoławczy podzielił ustalenia faktyczne poczynione w pierwszej instancji.";
const LATER_REASONS = saosRow({
  id: 339_003,
  judgmentType: "REASONS",
  judgmentDate: "2018-05-10",
  body: LATER_REASONS_TEXT,
});

/** The ruling as the publisher serves it after an edit of its own. */
const EDITED_RULING_TEXT = `${RULING_TEXT} Kosztami postępowania obciąża oskarżonego.`;
const EDITED_RULING = saosRow({
  id: 339_002,
  judgmentType: "SENTENCE",
  judgmentDate: "2018-03-22",
  body: EDITED_RULING_TEXT,
});

/** The source's erasure retry for one erased decision, due far ahead. */
const erasureRetryOf = async (
  sourceId: SafeId<"caseLawSource">,
  decisionId: SafeId<"caseLawDecision">,
) =>
  (
    await selectDueRemovalRetries({
      scopedDb,
      sourceId,
      now: new Date("2099-01-01T00:00:00.000Z"),
      perKindLimit: 10,
    })
  ).items.find((item) => item.decisionId === decisionId);

/** Resume an erasure from its durable retry item. */
const resumeErasure = async (
  sourceId: SafeId<"caseLawSource">,
  decisionId: SafeId<"caseLawDecision">,
) => {
  const item =
    (await erasureRetryOf(sourceId, decisionId)) ??
    panic("Missing durable erasure retry");
  if (item.payload.type !== "pending" || item.payload.operation !== "erase") {
    return panic("The accepted erasure must retain its evidence");
  }
  return await redactCaseLawDecisionWithSupplementHolders({
    reason: "takedown",
    decisionId,
    scopedDb,
    readStoredRaw,
    reparseStoredRaw,
    leaseWaitMs: 0,
    retryItem: item,
    evidence: item.payload.evidence,
  });
};

const interrupted: NonNullable<
  Parameters<
    typeof redactCaseLawDecisionWithSupplementHolders
  >[0]["reparseStoredRaw"]
> = async () => {
  await Promise.resolve();
  throw new TypeError("synthetic rebuild interruption");
};

describe("two erasures of reasons one ruling composes", () => {
  const twoReasons = async () => {
    const fixture = await newSource();
    await ingestSupplement(fixture, supplementOf(REASONS));
    await ingestSupplement(fixture, supplementOf(LATER_REASONS));
    await ingestDecision(fixture, decisionOf(RULING));
    const ruling = await decisionBy(fixture.sourceId, "339002");
    expect(ruling.fulltext).toContain(REASONS_TEXT);
    expect(ruling.fulltext).toContain(LATER_REASONS_TEXT);
    await advanceSourceCounter(fixture.sourceId);
    return {
      fixture,
      ruling,
      first: await decisionBy(fixture.sourceId, "339001"),
      second: await decisionBy(fixture.sourceId, "339003"),
    };
  };

  /** The ruling shown again, composed without either erased reasons. */
  const expectRulingSettled = async (
    sourceId: SafeId<"caseLawSource">,
    rulingId: SafeId<"caseLawDecision">,
  ) => {
    const after = await withdrawalOf(rulingId);
    expect(after.textWithdrawn).toBeNull();
    expect(after.fulltext).toContain(RULING_TEXT);
    expect(after.fulltext).not.toContain(REASONS_TEXT);
    expect(after.fulltext).not.toContain(LATER_REASONS_TEXT);
    expect(await holdsOn(rulingId)).toEqual([]);
    expect(await withdrawalCensusOf(sourceId)).toMatchObject({
      unowned: 0,
      stale: 0,
      pending: 0,
      cannotRebuild: 0,
    });
  };

  for (const order of [
    ["339001", "339003"],
    ["339003", "339001"],
  ] as const) {
    test(`erased one after the other (${order.join(" then ")}) leave the ruling shown without both`, async () => {
      const { fixture, ruling } = await twoReasons();
      for (const sourceDocumentId of order) {
        const erased = await redactCaseLawDecisionWithSupplementHolders({
          reason: "takedown",
          decisionId: (await decisionBy(fixture.sourceId, sourceDocumentId)).id,
          scopedDb,
          readStoredRaw,
          reparseStoredRaw,
          leaseWaitMs: 0,
        });
        expect(Result.isOk(erased) && erased.value.holders).toEqual([
          { type: "recomposed", judgmentId: ruling.id },
        ]);
        expect((await withdrawalOf(ruling.id)).textWithdrawn).toBeNull();
      }
      await expectRulingSettled(fixture.sourceId, ruling.id);
    });
  }

  for (const [label, outer, inner] of [
    ["the earlier reasons' erasure first", "first", "second"],
    ["the later reasons' erasure first", "second", "first"],
  ] as const) {
    test(`the second erasure joins the first's instant while it rebuilds, and the first's rebuild ends both (${label})`, async () => {
      const reasons = await twoReasons();
      const { fixture, ruling } = reasons;
      const outerId = reasons[outer].id;
      const innerId = reasons[inner].id;
      let nested = false;

      const erased = await redactCaseLawDecisionWithSupplementHolders({
        reason: "takedown",
        decisionId: outerId,
        scopedDb,
        readStoredRaw,
        reparseStoredRaw: async (...args) => {
          if (!nested) {
            nested = true;
            const instant = await instantOf(ruling.id);
            // The first erasure holds the source's lease: the second's
            // rebuild waits, and its hold joins the same instant.
            const waiting = await redactCaseLawDecisionWithSupplementHolders({
              reason: "takedown",
              decisionId: innerId,
              scopedDb,
              readStoredRaw,
              reparseStoredRaw,
              leaseWaitMs: 0,
            });
            expect(Result.isOk(waiting) && waiting.value.holders).toEqual([
              {
                type: "withheld",
                judgmentId: ruling.id,
                reason: "the source's ingestion lease is held",
              },
            ]);
            expect((await withdrawalMarkOf(ruling.id)).token).toBe(instant);
            expect(
              (await holdsOn(ruling.id)).map(
                ({ ownerDecisionId, since, state }) => ({
                  ownerDecisionId,
                  since,
                  state,
                }),
              ),
            ).toEqual(
              [outerId, innerId]
                .toSorted(byCodeUnit)
                .map((ownerDecisionId) => ({
                  ownerDecisionId,
                  since: instant,
                  state: "pending",
                })),
            );
          }
          return await reparseStoredRaw(...args);
        },
        leaseWaitMs: 0,
      });

      expect(Result.isOk(erased) && erased.value.holders).toEqual([
        { type: "recomposed", judgmentId: ruling.id },
      ]);
      // One rebuild, composed without both, ended the withdrawal and both
      // holds; the second erasure's retry finds nothing left and completes.
      expect(await holdsOn(ruling.id)).toEqual([]);
      const resumed = await resumeErasure(fixture.sourceId, innerId);
      expect(Result.isOk(resumed) && resumed.value.holders).toEqual([]);
      expect(Result.isOk(resumed) && resumed.value.holdsSettled).toBe(true);
      await expectRulingSettled(fixture.sourceId, ruling.id);
    });

    test(`the first erasure's rebuild deferred, the second joins its instant and its rebuild ends both (${label})`, async () => {
      const reasons = await twoReasons();
      const { fixture, ruling } = reasons;
      const deferredId = reasons[outer].id;
      const laterId = reasons[inner].id;

      const deferred = await redactCaseLawDecisionWithSupplementHolders({
        reason: "takedown",
        decisionId: deferredId,
        scopedDb,
        readStoredRaw,
        reparseStoredRaw: interrupted,
        leaseWaitMs: 0,
      });
      expect(Result.isOk(deferred) && deferred.value.holders).toEqual([
        { type: "withheld", judgmentId: ruling.id, reason: expect.any(String) },
      ]);
      const instant = await instantOf(ruling.id);

      const instants: string[] = [];
      const later = await redactCaseLawDecisionWithSupplementHolders({
        reason: "takedown",
        decisionId: laterId,
        scopedDb,
        readStoredRaw,
        reparseStoredRaw: async (...args) => {
          instants.push(await instantOf(ruling.id));
          expect((await holdsOn(ruling.id)).map(({ since }) => since)).toEqual([
            instant,
            instant,
          ]);
          return await reparseStoredRaw(...args);
        },
        leaseWaitMs: 0,
      });
      expect(instants).toEqual([instant]);
      expect(Result.isOk(later) && later.value.holders).toEqual([
        { type: "recomposed", judgmentId: ruling.id },
      ]);
      expect(await holdsOn(ruling.id)).toEqual([]);

      const resumed = await resumeErasure(fixture.sourceId, deferredId);
      expect(Result.isOk(resumed) && resumed.value.holders).toEqual([]);
      expect(Result.isOk(resumed) && resumed.value.holdsSettled).toBe(true);
      await expectRulingSettled(fixture.sourceId, ruling.id);
    });
  }
});

describe("an erasure's retry", () => {
  test("works from its holds when a publisher write replaced the ruling's composition meanwhile", async () => {
    const fixture = await newSource();
    await ingestSupplement(fixture, supplementOf(REASONS));
    await ingestDecision(fixture, decisionOf(RULING));
    const absorbed = await decisionBy(fixture.sourceId, "339001");
    const ruling = await decisionBy(fixture.sourceId, "339002");
    await advanceSourceCounter(fixture.sourceId);

    // The rebuild fails; the ruling stays withdrawn under the erasure's hold.
    const first = await redactCaseLawDecisionWithSupplementHolders({
      reason: "takedown",
      decisionId: absorbed.id,
      scopedDb,
      readStoredRaw,
      reparseStoredRaw: interrupted,
      leaseWaitMs: 0,
    });
    expect(Result.isOk(first) && first.value.holders).toEqual([
      { type: "withheld", judgmentId: ruling.id, reason: expect.any(String) },
    ]);
    const instant = await instantOf(ruling.id);

    // The publisher's edited ruling is written meanwhile: composed without
    // the erased reasons, stored, and still withdrawn.
    await ingestDecision(fixture, decisionOf(EDITED_RULING));
    const rewritten = await withdrawalOf(ruling.id);
    expect(rewritten.fulltext).toContain(EDITED_RULING_TEXT);
    expect(rewritten.fulltext).not.toContain(REASONS_TEXT);
    expect((await withdrawalMarkOf(ruling.id)).token).toBe(instant);
    expect(
      await discoverDecisionSupplementHolders({
        decisionId: absorbed.id,
        scopedDb,
        consistency: "docket-fenced",
      }),
    ).toEqual([]);

    // Discovery finds nothing; the retry works the hold it recorded.
    const resumed = await resumeErasure(fixture.sourceId, absorbed.id);
    expect(Result.isOk(resumed) && resumed.value.holders).toEqual([
      { type: "recomposed", judgmentId: ruling.id },
    ]);
    const after = await withdrawalOf(ruling.id);
    expect(after.textWithdrawn).toBeNull();
    expect(after.fulltext).toContain(EDITED_RULING_TEXT);
    expect(Result.isOk(resumed) && resumed.value.holdsSettled).toBe(true);
    expect(await withdrawalCensusOf(fixture.sourceId)).toMatchObject({
      unowned: 0,
      stale: 0,
      pending: 0,
    });
  });

  test("stays while a hold is pending, however empty discovery is", async () => {
    const fixture = await newSource();
    await ingestSupplement(fixture, supplementOf(REASONS));
    await ingestDecision(fixture, decisionOf(RULING));
    const absorbed = await decisionBy(fixture.sourceId, "339001");
    const ruling = await decisionBy(fixture.sourceId, "339002");
    await advanceSourceCounter(fixture.sourceId);

    await redactCaseLawDecisionWithSupplementHolders({
      reason: "takedown",
      decisionId: absorbed.id,
      scopedDb,
      readStoredRaw,
      reparseStoredRaw: interrupted,
      leaseWaitMs: 0,
    });
    await ingestDecision(fixture, decisionOf(EDITED_RULING));
    const item =
      (await erasureRetryOf(fixture.sourceId, absorbed.id)) ??
      panic("Missing durable erasure retry");
    if (item.payload.type !== "pending" || item.payload.operation !== "erase") {
      return panic("The accepted erasure must retain its evidence");
    }

    // The rebuild fails again: the item stays, the hold stays pending.
    const resumed = await redactCaseLawDecisionWithSupplementHolders({
      reason: "takedown",
      decisionId: absorbed.id,
      scopedDb,
      readStoredRaw,
      reparseStoredRaw: interrupted,
      leaseWaitMs: 0,
      retryItem: item,
      evidence: item.payload.evidence,
    });
    expect(Result.isOk(resumed) && resumed.value.holders).toEqual([
      { type: "withheld", judgmentId: ruling.id, reason: expect.any(String) },
    ]);
    expect(Result.isOk(resumed) && resumed.value.holdsSettled).toBe(false);
    expect(await erasureRetryOf(fixture.sourceId, absorbed.id)).toBeDefined();
    expect((await holdsOn(ruling.id)).map(({ state }) => state)).toEqual([
      "pending",
    ]);
    expect((await withdrawalOf(ruling.id)).textWithdrawn).not.toBeNull();
    return undefined;
  });
});

describe("an absorption stopped part way", () => {
  const standing = async () => {
    const fixture = await newSource();
    await ingestDecision(fixture, decisionOf(RULING));
    // The ruling holds the reasons, and their standalone row still stands.
    await ingestSupplement(fixture, supplementOf(REASONS));
    await ingestStandaloneReasons(fixture);
    const ruling = await decisionBy(fixture.sourceId, "339002");
    const standalone = await decisionBy(fixture.sourceId, "339001");
    await advanceSourceCounter(fixture.sourceId);
    const absorb = async (
      seams: Pick<
        Parameters<typeof absorbStandaloneSupplementRow>[0],
        "withdraw" | "eraseRaw"
      >,
    ) =>
      await absorbStandaloneSupplementRow({
        scopedDb,
        sourceId: fixture.sourceId,
        kind: "reasons",
        sourceDocumentId: "339001",
        judgmentId: ruling.id,
        observationOrder: await fixture.nextObservationOrder(),
        ...seams,
      });
    /** The source's due absorption hold on the standalone row, worked once. */
    const retry = async () => {
      const now = new Date("2099-01-01T00:00:00.000Z");
      const hold =
        (
          await selectDueAbsorptionHolds({
            scopedDb,
            now,
            after: null,
            limit: 1000,
          })
        ).find(({ decisionId }) => decisionId === standalone.id) ??
        panic("Missing the absorption's pending hold");
      return await settleAbsorptionHold({
        scopedDb,
        hold,
        now,
        leaseWaitMs: 0,
      });
    };
    return { fixture, ruling, standalone, absorb, retry };
  };

  const expectPendingHold = async (
    sourceId: SafeId<"caseLawSource">,
    rowId: SafeId<"caseLawDecision">,
    judgmentId: SafeId<"caseLawDecision">,
  ) => {
    const instant = await instantOf(rowId);
    expect(await holdsOn(rowId)).toEqual([
      {
        ownerKind: "absorption",
        ownerDecisionId: judgmentId,
        since: instant,
        state: "pending",
        cannotRebuildReason: null,
      },
    ]);
    expect(await withdrawalCensusOf(sourceId)).toMatchObject({
      unowned: 0,
      stale: 0,
      pending: 1,
    });
  };

  const expectAbsorbed = async (
    sourceId: SafeId<"caseLawSource">,
    rowId: SafeId<"caseLawDecision">,
    judgmentId: SafeId<"caseLawDecision">,
  ) => {
    const row = (await decisionRows(sourceId)).find(({ id }) => id === rowId);
    expect(row?.fulltext).toBeNull();
    expect(row?.metadata?.[ABSORBED_INTO_METADATA_KEY]).toEqual({
      decisionId: judgmentId,
      kind: "reasons",
      sourceDocumentId: "339001",
    });
    expect((await holdsOn(rowId)).map(({ state }) => state)).toEqual([
      "absorbed",
    ]);
    expect(await withdrawalCensusOf(sourceId)).toMatchObject({
      unowned: 0,
      stale: 0,
      pending: 0,
    });
  };

  test("by a raw delete that fails is held, and its retry completes it", async () => {
    const { fixture, ruling, standalone, absorb, retry } = await standing();

    const outcome = await absorb({
      eraseRaw: async () => {
        await Promise.resolve();
        throw new TypeError("synthetic raw delete failure");
      },
    });

    expect(Result.isOk(outcome) && outcome.value.type).toBe("raw-incomplete");
    await expectPendingHold(fixture.sourceId, standalone.id, ruling.id);
    expect(await retry()).toEqual({ type: "absorbed" });
    await expectAbsorbed(fixture.sourceId, standalone.id, ruling.id);
  });

  test("the scheduled absorption hold task completes the one due hold and asks for no further run", async () => {
    const { fixture, ruling, standalone, absorb } = await standing();
    await absorb({
      eraseRaw: async () => {
        await Promise.resolve();
        throw new TypeError("synthetic raw delete failure");
      },
    });
    await expectPendingHold(fixture.sourceId, standalone.id, ruling.id);
    const claimedAt = new Date("2099-01-01T00:00:00.000Z");
    const jobId = `absorption-holds-${fixture.sourceId}`;
    const job =
      (
        await db
          .insert(schedulerJobs)
          .values({
            id: jobId,
            task: RECONCILE_ABSORPTION_HOLDS_TASK,
            schedule: { type: "interval", everyMs: 60_000 },
            nextRunAt: claimedAt,
            lockedAt: claimedAt,
            lockedBy: "absorption-holds-fixture",
            lockedUntil: new Date(claimedAt.getTime() + 60_000),
          })
          .returning()
      ).at(0) ?? panic("Missing the absorption hold job");
    // The in-process database has one session, so the batch's own
    // transaction is the database handle; the hold's retry runs its own.
    const task = createReconcileAbsorptionHoldsTask({
      scopedDb,
      createRuntime: () =>
        asTestRaw<ReturnType<typeof createScriptBackfillRuntime>>({
          step: async (
            work: (options: {
              tx: typeof db;
              size: number;
              cursor: string | null;
            }) => Promise<{ value: unknown }>,
          ) => ({
            value: (await work({ tx: db, size: 1, cursor: null })).value,
          }),
          close: async () => await Promise.resolve(),
        }),
    });
    const continuations: Date[] = [];
    try {
      const result = await task(
        asTestRaw<Parameters<typeof task>[0]>({
          db,
          job,
          payload: job.payload,
          dueAt: DueSlot.of(job),
          logger,
          runId: createSafeId<"schedulerJobRun">(),
          signal: AbortSignal.timeout(30_000),
          scheduleContinuation: (at: Date) => continuations.push(at),
        }),
      );

      expect(result?.isOk()).toBe(true);
      await expectAbsorbed(fixture.sourceId, standalone.id, ruling.id);
      expect(continuations).toEqual([]);
      const [stored] = await db
        .select({ payload: schedulerJobs.payload })
        .from(schedulerJobs)
        .where(eq(schedulerJobs.id, jobId));
      expect(stored?.payload).toBeNull();
    } finally {
      await db.delete(schedulerJobs).where(eq(schedulerJobs.id, jobId));
    }
  });

  test("a pending absorption hold whose supplement is placed in no judgment waits for its next placement", async () => {
    const { fixture, ruling, standalone, absorb, retry } = await standing();
    await absorb({
      eraseRaw: async () => {
        await Promise.resolve();
        throw new TypeError("synthetic raw delete failure");
      },
    });
    await expectPendingHold(fixture.sourceId, standalone.id, ruling.id);
    // The supplement leaves its judgment before the retry runs.
    await db
      .update(caseLawDecisionSupplements)
      .set({ decisionId: null })
      .where(
        and(
          eq(caseLawDecisionSupplements.sourceId, fixture.sourceId),
          eq(caseLawDecisionSupplements.sourceDocumentId, "339001"),
        ),
      );

    expect(await retry()).toEqual({
      type: "deferred",
      reason:
        "the supplement is placed in no judgment; its next placement writes the row",
    });
    const [hold] = await db
      .select({
        state: caseLawWithdrawalHolds.state,
        attempts: caseLawWithdrawalHolds.attempts,
        nextAttemptAt: caseLawWithdrawalHolds.nextAttemptAt,
        lastError: caseLawWithdrawalHolds.lastError,
      })
      .from(caseLawWithdrawalHolds)
      .where(eq(caseLawWithdrawalHolds.decisionId, standalone.id));
    expect(hold).toMatchObject({
      state: "pending",
      attempts: 1,
      lastError: expect.stringContaining("placed in no judgment"),
    });
    // The second delay of the schedule, after the retry's instant.
    expect(hold?.nextAttemptAt).toEqual(
      new Date(new Date("2099-01-01T00:00:00.000Z").getTime() + 5 * 60_000),
    );
    expect((await withdrawalOf(standalone.id)).textWithdrawn).not.toBeNull();
    expect(await withdrawalCensusOf(fixture.sourceId)).toMatchObject({
      unowned: 0,
      pending: 1,
    });
  });

  test("refused inside the mark's transaction when its owner's claim has ended", async () => {
    const { standalone } = await standing();
    const marks: unknown[] = [];
    const markedWhenAsked: (string | null)[] = [];

    const outcome = await withdrawOwnedCaseLawDecisionDocument({
      decisionId: standalone.id,
      removal: DOCUMENT_REMOVAL.SUPPLEMENT_ABSORBED,
      reason: "Fixture owner's claim ended",
      scopedDb,
      ownsRow: async (tx) => {
        // Asked in the mark's transaction, before the mark is written.
        const [row] = await tx
          .select({
            token: timestampCasToken(caseLawDecisions.textWithdrawnAt),
          })
          .from(caseLawDecisions)
          .where(eq(caseLawDecisions.id, standalone.id));
        markedWhenAsked.push(row?.token ?? null);
        return false;
      },
      recordMark: (_tx, mark) => {
        marks.push(mark);
      },
    });

    expect(outcome.unwrap()).toEqual({ type: "refused" });
    expect(markedWhenAsked).toEqual([null]);
    expect(marks).toEqual([]);
    expect((await withdrawalMarkOf(standalone.id)).token).toBeNull();
    expect(await holdsOn(standalone.id)).toEqual([]);
    expect(await standingDocumentOf(standalone.id)).not.toBeNull();
  });

  test("a later observation landing between the owner check and the mark refuses the mark", async () => {
    const { standalone, absorb } = await standing();

    const outcome = await absorb({
      // The caller's own ownership check has passed; a later observation of
      // the row lands before the mark's transaction opens.
      withdraw: async (options) => {
        await db
          .update(caseLawDecisions)
          .set({ sourceObservationOrder: 999_999n })
          .where(eq(caseLawDecisions.id, standalone.id));
        return await withdrawOwnedCaseLawDecisionDocument(options);
      },
    });

    expect(outcome.unwrap()).toEqual({
      type: "superseded",
      decisionId: standalone.id,
    });
    expect((await withdrawalMarkOf(standalone.id)).token).toBeNull();
    expect(await holdsOn(standalone.id)).toEqual([]);
    expect(await standingDocumentOf(standalone.id)).not.toBeNull();
  });

  test("superseded after its mark is held, and its retry completes it", async () => {
    const { fixture, ruling, standalone, absorb, retry } = await standing();

    const outcome = await absorb({
      // A later observation of the row lands between the mark and the write.
      eraseRaw: async (options) => {
        await db
          .update(caseLawDecisions)
          .set({ sourceObservationOrder: 999_999n })
          .where(eq(caseLawDecisions.id, standalone.id));
        return await eraseRawDocument(options);
      },
    });

    expect(Result.isOk(outcome) && outcome.value.type).toBe("superseded");
    await expectPendingHold(fixture.sourceId, standalone.id, ruling.id);
    expect(await retry()).toEqual({ type: "absorbed" });
    await expectAbsorbed(fixture.sourceId, standalone.id, ruling.id);
  });

  test("by a stop inside the mark's transaction leaves neither mark nor hold", async () => {
    const { standalone, absorb } = await standing();

    const stopped = absorb({
      withdraw: async (options) =>
        await withdrawCaseLawDecisionDocument({
          ...options,
          recordMark: async (tx, mark) => {
            await options.recordMark?.(tx, mark);
            throw new TypeError("synthetic stop in the mark's transaction");
          },
        }),
    });

    expect(await rejectionOf(stopped)).toMatchObject({
      message: "synthetic stop in the mark's transaction",
    });
    expect((await withdrawalMarkOf(standalone.id)).token).toBeNull();
    expect(await holdsOn(standalone.id)).toEqual([]);
  });

  test("by a stop after the mark's transaction is held, and its retry completes it", async () => {
    const { fixture, ruling, standalone, absorb, retry } = await standing();

    const stopped = absorb({
      withdraw: async (options) => {
        await withdrawCaseLawDecisionDocument(options);
        throw new TypeError("synthetic stop after the mark");
      },
    });

    expect(await rejectionOf(stopped)).toMatchObject({
      message: "synthetic stop after the mark",
    });
    await expectPendingHold(fixture.sourceId, standalone.id, ruling.id);
    expect(await retry()).toEqual({ type: "absorbed" });
    await expectAbsorbed(fixture.sourceId, standalone.id, ruling.id);
  });
});
