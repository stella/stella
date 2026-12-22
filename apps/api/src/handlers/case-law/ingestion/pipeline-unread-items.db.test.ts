import { panic, Result } from "better-result";
import {
  beforeAll,
  describe,
  expect,
  setSystemTime,
  spyOn,
  test,
} from "bun:test";
import { and, eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import { atCourtsAdapter } from "@stll/case-law-adapters/at-courts";
import { readPublisherCooldown } from "@stll/case-law-adapters/publisher-policy";
import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/case-law-consts";
import {
  decodeSourceRawEnvelope,
  LISTING_EXCLUSION_EVIDENCE,
  LISTING_EXCLUSION_REASON,
  listingIdentityKey,
  PUBLISHER_REQUEST,
} from "@stll/case-law-ingestion-core/ingestion-types";
import type {
  IngestionResult,
  SyncPage,
} from "@stll/case-law-ingestion-core/ingestion-types";
import { ITEM_BUILD_FAILURE_KIND } from "@stll/case-law-ingestion-core/item-build-failure";
import {
  MAX_DOCUMENT_CANARY_SKIPS,
  ORDERED_DOCUMENT_HOLD_KEY,
  orderedDocumentFailure,
  orderedDocumentHoldState,
} from "@stll/case-law-ingestion-core/ordered-document-hold";
import { storedPublisherRefusalDeadline } from "@stll/case-law-ingestion-core/publisher-refusal-hold";
import { getPublisherRequestGate } from "@stll/case-law-ingestion-core/publisher-request-gate-hook";
import { ZipArchive } from "@stll/docx-core/zip";
import { createTestClock } from "@stll/test-kit";

import { authRelationsPart } from "@/api/db/auth-schema";
import type { ScopedDb } from "@/api/db/safe-db";
import {
  CASE_LAW_CORPUS_MIRROR_STATUS,
  caseLawCoverageSlices,
  caseLawDecisions,
  caseLawHeldDecisionAttachments,
  caseLawIngestionEvents,
  caseLawIngestionFailureEvidence,
  caseLawIngestionFailures,
  caseLawReconciliationItems,
  caseLawSources,
  RECONCILIATION_ITEM_STATUS,
  relations,
} from "@/api/db/schema";
import {
  ADAPTER_PARK_ATTEMPT_INTERVAL_MS,
  ADAPTER_PARK_MIN_CYCLES,
  adapterParkOf,
  readAdapterFailureRunsIn,
} from "@/api/handlers/case-law/ingestion/adapter-park";
import {
  assembleAtFindokDecision,
  atFindokAdapter,
  type AtFindokDecisionPayloads,
  createAtFindokAdapter,
  parseFindokManifest,
} from "@/api/handlers/case-law/ingestion/adapters/at-findok";
import { czIsirAdapter } from "@/api/handlers/case-law/ingestion/adapters/cz-isir";
import {
  CZ_ISIR_FEED_URL,
  readCzIsirActionPage,
} from "@/api/handlers/case-law/ingestion/adapters/cz-isir-feed";
import { czNsAdapter } from "@/api/handlers/case-law/ingestion/adapters/cz-ns";
import {
  buildCzNsSbirkaDecision,
  czNsSbirkaAdapter,
} from "@/api/handlers/case-law/ingestion/adapters/cz-ns-sbirka";
import { resetCzNssSessionForTests } from "@/api/handlers/case-law/ingestion/adapters/cz-nss";
import {
  czRegionalAdapter,
  isCzRegionalApiItem,
} from "@/api/handlers/case-law/ingestion/adapters/cz-regional";
import {
  type EcjSparqlBinding,
  euEcjAdapter,
  readEcjNoticeCapture,
} from "@/api/handlers/case-law/ingestion/adapters/eu-ecj";
import {
  registerSharedPublisherGate,
  resetPublisherGateFixtures,
} from "@/api/handlers/case-law/ingestion/adapters/publisher-request-gate";
import {
  SLICE_LISTING_UNFINISHED,
  SLICE_NEVER_READ_AT,
} from "@/api/handlers/case-law/ingestion/coverage-ledger";
import { runIngestionPipeline } from "@/api/handlers/case-law/ingestion/pipeline";
import { processDecision } from "@/api/handlers/case-law/ingestion/pipeline/decision";
import { parkIngestionFailureTx } from "@/api/handlers/case-law/ingestion/pipeline/failure-evidence-persistence";
import {
  isHeldPublisherPartDeferral,
  withPublisherPartSourceKey,
} from "@/api/handlers/case-law/ingestion/pipeline/held-publisher-part";
import { UNAVAILABLE_ITEMS_CONFIG_KEY } from "@/api/handlers/case-law/ingestion/pipeline/unread-items";
import { runReconciliationWorkUnit } from "@/api/handlers/case-law/ingestion/reconciliation-engine";
import {
  RECONCILIATION_SLICE_STALE_MS,
  SLICE_WALK_REASON,
} from "@/api/handlers/case-law/ingestion/reconciliation-plan";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { readHeldDecisionAttachmentCensus } from "@/api/lib/case-law/held-decision-attachment-census";
import { INGESTION_PARK_KIND } from "@/api/lib/case-law/ingestion-failure-identity";
import { CASE_LAW_LOCK_NAMESPACE } from "@/api/lib/db/aggregate-lock";
import { loadDocxArchive } from "@/api/lib/docx-archive";
import {
  isReadRefusal,
  READ_OUTCOME_METADATA_KEY,
  UNAVAILABLE_CYCLES_BEFORE_MARKING,
} from "@/api/lib/errors/read-outcome";
import { AdapterFetchError } from "@/api/lib/errors/tagged-errors";
import { acquireCaseLawSourceIngestionLease } from "@/api/lib/legal-search/case-law-source-ingestion-lease";
import { heldDecisionAttachmentForAdapter } from "@/api/lib/legal-search/held-decision-attachment";
import { partialObservationFromMetadata } from "@/api/lib/legal-search/ingestion-normalization";
import { OBSERVATION_DETAIL } from "@/api/lib/legal-search/partial-observation-sql";
import {
  fingerprintReconciliationPayload,
  reconciliationRevisionFingerprint,
} from "@/api/lib/legal-search/reconciliation-payload";
import {
  countReconciliationItems,
  RECONCILIATION_PART_RETRY,
  refreshTrackedReconciliationItems,
  selectDueReconciliationItems,
} from "@/api/lib/legal-search/reconciliation-store";
import { readStoredRawFromS3 } from "@/api/lib/legal-search/stored-raw";
import { isRecord, isUnknownArray } from "@/api/lib/type-guards";
import {
  AT_FINDOK_DECISION_XML,
  AT_FINDOK_HEADNOTE_XML,
  AT_FINDOK_MANIFEST,
  atRisListingItem,
  CZ_NS_SBIRKA_HEADING_ONLY_FIXTURE,
  czNsSbirkaRecordedPage,
  EU_ECJ_BINDING,
} from "@/api/tests/helpers/case-law-enrolled-fixtures";
import {
  CZ_ISIR_FIXTURE_CURSOR,
  czIsirFixtureDocuments,
} from "@/api/tests/helpers/cz-isir-fixture";
import {
  BASE,
  emptyServerError,
  fixtureText,
  forbidden,
  fullDecision,
  listingOf,
  noContent,
  postgresOnly,
  registerIngestionCycleFixture,
  withLogicalPublisherWaits,
} from "@/api/tests/helpers/ingestion-cycle-fixture";
import { readOfResponse } from "@/api/tests/helpers/publisher-read";
import { asFetchMock } from "@/api/tests/helpers/test-tool-set";
import {
  testTransaction,
  transactionScopedDb,
} from "@/api/tests/helpers/test-transaction";
import { createIngestionRoleScopedDb } from "@/api/tests/pglite-test-db";

registerSharedPublisherGate();

// A listed item whose read stays unavailable holds its page for a bounded
// number of consecutive cycles, then the page advances: a stored row keeps
// its detail and gains the typed outcome, a never-stored item is kept as a
// listing-only row with it. A refusal is stored typed at once.
const cycles = registerIngestionCycleFixture();
const {
  testFetchState,
  storeDecision,
  crawlSource,
  cycle,
  runSourceCycle,
  insertCanary,
  sourceState,
  decisionRow,
  corpus,
} = cycles;

type IngestionCycleDatabase = ReturnType<typeof cycles.database>;
let client: IngestionCycleDatabase["client"];
let db: IngestionCycleDatabase["db"];
let scopedDb: ScopedDb;

beforeAll(() => {
  ({ client, db } = cycles.database());
  scopedDb = createIngestionRoleScopedDb(db);
});

test.each([
  "recorded target",
  "legacy identity",
  "withdrawn",
  "changed Formex revision",
  "refused",
] as const)(
  "an exhausted reconciliation hold probes its oldest held part once with %s",
  withLogicalPublisherWaits(async (address) => {
    const now = new Date("2023-12-07T12:00:00Z");
    setSystemTime(now);
    const binding = EU_ECJ_BINDING;
    const documentId = `${binding.celex.value}:en`;
    const sourceId = await crawlSource(ADAPTER_KEYS.EU_ECJ, "2023-12-07");
    const changedFormex = address === "changed Formex revision";
    const oldFormexUri = `${binding.manifestation.value}.1`;
    const newFormexUri = `${binding.manifestation.value}.2`;
    const payload = {
      celex: binding.celex.value,
      language: "EN",
      manifestations: [{ type: "fmx4", uri: oldFormexUri }],
    };
    const reconciliation = euEcjAdapter.reconciliation;
    const partProbeRevision = reconciliationRevisionFingerprint(
      reconciliation,
      payload,
    );
    const partProbeTarget = changedFormex
      ? { type: "formex", manifestationUri: oldFormexUri }
      : {
          type: "notice",
          celex: binding.celex.value,
          languageUri: binding.language.value,
        };
    await db
      .update(caseLawSources)
      .set({
        config: {
          [ORDERED_DOCUMENT_HOLD_KEY]: {
            origin: "reconciliation",
            documentId,
            canaryPart: changedFormex ? "formex" : "notice",
            ...(address === "legacy identity"
              ? {}
              : { partProbeTarget, partProbeRevision }),
            marker: {
              type: "document-held",
              scope: "document",
              stopKind: "source_unreachable",
              consecutiveCycles: 1,
              reason: "Notice unread",
            },
            skippedCanaries: Array.from(
              { length: MAX_DOCUMENT_CANARY_SKIPS },
              () => ({
                id: createSafeId<"caseLawDecision">(),
                reason: "removed",
              }),
            ),
            nextCanaryAt: now.toISOString(),
          },
        },
      })
      .where(eq(caseLawSources.id, sourceId));
    const pending = {
      id: createSafeId<"caseLawReconciliationItem">(),
      sourceId,
      identityKey: `document:${documentId}`,
      slice: "2023",
      payload,
      payloadHash: partProbeRevision,
      attempts: 0,
      lastError: RECONCILIATION_PART_RETRY.HELD,
      nextAttemptAt: now,
    };
    await db.insert(caseLawReconciliationItems).values(pending);
    const publishedSlice = "0000pub:2023-12-07";
    const preferredPayload = changedFormex
      ? { ...payload, manifestations: [{ type: "fmx4", uri: newFormexUri }] }
      : payload;
    if (address === "withdrawn" || changedFormex) {
      const lease =
        (await acquireCaseLawSourceIngestionLease({ scopedDb, sourceId })) ??
        panic("Expected the fixture lease");
      try {
        expect(
          await refreshTrackedReconciliationItems(scopedDb, {
            sourceId,
            leaseToken: lease.leaseToken,
            revisionOf: reconciliation.revisionOf,
            revisionCompatibility: reconciliation.revisionCompatibility,
            items: [
              {
                identityKey: pending.identityKey,
                slice: publishedSlice,
                payload: preferredPayload,
              },
            ],
            now,
            listingObservedAt: now,
            onlyDeferredParts: true,
            includeSourceHeldParts: true,
          }),
        ).toMatchObject({ outcome: "refreshed" });
      } finally {
        await lease.release();
      }
    }
    const notice = await fixtureText("eu-ecj-notice-en.xml.gz");
    const requests: string[] = [];
    const other = {
      ...binding,
      celex: { ...binding.celex, value: "62022CJ0129" },
      ecli: { ...binding.ecli, value: "ECLI:EU:C:2023:952" },
      date: { ...binding.date, value: "2023-12-07" },
    };
    let nextCycle = false;
    testFetchState.set(
      asFetchMock(async (input: string | URL | Request) => {
        const { pathname } = new URL(
          input instanceof Request ? input.url : input,
        );
        if (pathname.endsWith("/sparql")) {
          requests.push("listing");
          return Response.json({
            results: { bindings: nextCycle ? [other] : [] },
          });
        }
        if (nextCycle && pathname.endsWith("/DOC_1")) {
          requests.push("other Formex");
          return new Response(
            await fixtureText(
              `eu-ecj/${binding.celex.value}.en.fmx.xml.gz`,
              "parsers",
            ),
            { headers: { "Content-Type": "application/xml" } },
          );
        }
        if (nextCycle && pathname.includes("/resource/cellar/")) {
          requests.push("other primary");
          return new Response(
            await fixtureText(
              `eu-ecj/${binding.celex.value}.en.html.gz`,
              "parsers",
            ),
            { headers: { "Content-Type": "application/xhtml+xml" } },
          );
        }
        if (nextCycle) {
          expect(pathname).toBe(`/resource/celex/${other.celex.value}`);
          requests.push("other notice");
          const xml = notice
            .replaceAll(binding.celex.value, () => other.celex.value)
            .replaceAll(binding.ecli.value, () => other.ecli.value);
          return new Response(xml, {
            headers: { "Content-Type": "application/xml" },
          });
        }
        if (changedFormex) {
          expect(pathname).toBe(`${new URL(oldFormexUri).pathname}/DOC_1`);
          requests.push("old Formex");
          return new Response(null, { status: 410 });
        }
        expect(pathname).toBe(`/resource/celex/${binding.celex.value}`);
        requests.push("held notice");
        if (address === "withdrawn") {
          return new Response(null, { status: 410 });
        }
        if (address === "refused") {
          return new Response(null, {
            status: 429,
            headers: { "Retry-After": "60" },
          });
        }
        return new Response(notice, {
          headers: { "Content-Type": "application/xml" },
        });
      }),
    );
    if (address === "withdrawn") {
      const capture = await withPublisherPartSourceKey(
        scopedDb,
        ADAPTER_KEYS.EU_ECJ,
        async () =>
          await readEcjNoticeCapture({
            celex: binding.celex.value,
            cellarLanguage: "ENG",
            publisherGate: getPublisherRequestGate(),
            signal: new AbortController().signal,
          }),
      );
      expect(
        capture.isErr() && isHeldPublisherPartDeferral(capture.error),
      ).toBe(true);
      expect(requests).toEqual([]);
    }
    if (address === "refused") {
      expect(await runSourceCycle(sourceId)).toMatchObject({
        nextCursor: "2023-12-07",
      });
      expect(requests.splice(0)).toEqual(["held notice", "listing"]);
      const marker = orderedDocumentHoldState(
        (await sourceState(sourceId)).config,
      );
      expect(marker).toMatchObject({
        origin: "reconciliation",
        recoveryProbe: "held-part",
        recoveryProbeOutcome: "refused",
        nextCanaryAt: new Date(now.getTime() + 6 * 3_600_000).toISOString(),
      });
      setSystemTime(now.getTime() + 3_600_000);
      expect(await runSourceCycle(sourceId)).toMatchObject({
        outcome: "completed",
      });
      expect(requests.splice(0)).toEqual(["listing"]);
      expect(
        orderedDocumentHoldState((await sourceState(sourceId)).config),
      ).toEqual(marker);
      return;
    }
    expect(await runSourceCycle(sourceId)).toMatchObject({
      outcome: "completed",
      nextCursor: "2023-12-07",
    });
    expect(requests).toEqual([
      changedFormex ? "old Formex" : "held notice",
      "listing",
    ]);
    expect(
      orderedDocumentHoldState((await sourceState(sourceId)).config),
    ).toBeUndefined();
    const [retry] = await db
      .select()
      .from(caseLawReconciliationItems)
      .where(eq(caseLawReconciliationItems.id, pending.id));
    if (changedFormex) {
      expect(retry).toMatchObject({
        slice: publishedSlice,
        payload: preferredPayload,
        attempts: 0,
        status: "parked",
        lastError: RECONCILIATION_PART_RETRY.PENDING,
      });
      expect(
        await selectDueReconciliationItems(scopedDb, {
          sourceId,
          now,
          limit: 1,
        }),
      ).toEqual([
        {
          id: pending.id,
          slice: publishedSlice,
          identityKey: pending.identityKey,
          payload: preferredPayload,
          payloadHash: reconciliationRevisionFingerprint(
            reconciliation,
            preferredPayload,
          ),
          attempts: 0,
          lastError: RECONCILIATION_PART_RETRY.PENDING,
        },
      ]);
      return;
    }
    if (address === "withdrawn") {
      expect(retry).toMatchObject({
        slice: publishedSlice,
        attempts: 0,
        nextAttemptAt: now,
        status: "parked",
        lastError: RECONCILIATION_PART_RETRY.HELD,
      });
      nextCycle = true;
      requests.length = 0;
      expect(await runSourceCycle(sourceId)).toMatchObject({
        outcome: "completed",
      });
      expect(requests).toEqual([
        "listing",
        "other primary",
        "other notice",
        "other Formex",
      ]);
      return;
    }
    expect(retry).toMatchObject({
      attempts: pending.attempts,
      lastError: pending.lastError,
      nextAttemptAt: pending.nextAttemptAt,
    });
  }),
);

test("a direct notice absence wakes the retry that completes a stored partial decision", async () =>
  await withLogicalPublisherWaits(async () => {
    const now = new Date("2023-12-07T12:00:00Z");
    setSystemTime(now);
    const binding = EU_ECJ_BINDING;
    const documentId = `${binding.celex.value}:en`;
    const sourceId = await crawlSource(ADAPTER_KEYS.EU_ECJ, binding.date.value);
    const nextCanaryAt = new Date(now.getTime() + 6 * 3_600_000);
    await db
      .update(caseLawSources)
      .set({
        config: {
          [ORDERED_DOCUMENT_HOLD_KEY]: {
            origin: "reconciliation",
            documentId,
            canaryPart: "notice",
            marker: {
              type: "document-held",
              scope: "document",
              stopKind: "source_unreachable",
              consecutiveCycles: 1,
              reason: "Notice unread",
            },
            nextCanaryAt: nextCanaryAt.toISOString(),
          },
        },
      })
      .where(eq(caseLawSources.id, sourceId));
    const document = await fixtureText(
      `eu-ecj/${binding.celex.value}.en.html.gz`,
      "parsers",
    );
    const requests: string[] = [];
    let phase: "publish" | "probe" | "retry" = "publish";
    testFetchState.set(
      asFetchMock(async (input: string | URL | Request, init?: RequestInit) => {
        const { pathname } = new URL(
          input instanceof Request ? input.url : input,
        );
        if (pathname.endsWith("/sparql")) {
          const query =
            new URLSearchParams(
              typeof init?.body === "string" ? init.body : "",
            ).get("query") ?? "";
          if (query.includes("VALUES ?celex")) {
            requests.push("identity");
            return Response.json({ results: { bindings: [binding] } });
          }
          requests.push("listing");
          return Response.json({
            results: { bindings: phase === "publish" ? [binding] : [] },
          });
        }
        if (pathname.includes("/resource/cellar/")) {
          requests.push("primary");
          return new Response(document, {
            headers: { "Content-Type": "application/xhtml+xml" },
          });
        }
        expect(pathname).toBe(`/resource/celex/${binding.celex.value}`);
        requests.push("notice");
        return new Response(null, { status: 410 });
      }),
    );
    const run = async () =>
      await runSourceCycle(sourceId, {
        caseLawCorpus: {
          ...corpus,
          mode: "off",
        },
      });
    expect(await run()).toMatchObject({
      outcome: "completed",
      nextCursor: "2023-12-06",
    });
    expect(requests.splice(0)).toEqual(["listing", "primary"]);
    const partial = await decisionRow(sourceId, documentId);
    expect(partial?.fulltext).toBeTruthy();
    expect(partialObservationFromMetadata(partial?.metadata).detail).toBe(
      OBSERVATION_DETAIL.SECONDARY_PENDING,
    );
    expect(partial?.metadata?.[READ_OUTCOME_METADATA_KEY]).toMatchObject({
      type: "unavailable",
      scope: "part",
    });

    phase = "probe";
    setSystemTime(nextCanaryAt);
    expect(await run()).toMatchObject({
      outcome: "completed",
    });
    expect(requests.splice(0)).toEqual(["notice", "listing"]);
    expect(
      orderedDocumentHoldState((await sourceState(sourceId)).config),
    ).toBeUndefined();
    expect(await decisionRow(sourceId, documentId)).toEqual(partial);
    const due = await selectDueReconciliationItems(scopedDb, {
      sourceId,
      now: nextCanaryAt,
      limit: 1,
    });
    expect(
      due.map(({ identityKey, attempts }) => ({ identityKey, attempts })),
    ).toEqual([{ identityKey: `document:${documentId}`, attempts: 0 }]);

    phase = "retry";
    expect(
      (
        await runReconciliationWorkUnit({
          publisherGate: getPublisherRequestGate(),
          adapterKey: ADAPTER_KEYS.EU_ECJ,
          sourceId,
          reconciliation: euEcjAdapter.reconciliation,
          reparseStoredRaw: euEcjAdapter.reparseStoredRaw,
          scopedDb,
          now: () => nextCanaryAt,
          fetchDelayMs: 0,
          sleep: async () => {},
          sliceRetries: new Map(),
        })
      ).type,
    ).toBe("worked");
    expect(requests.filter((request) => request !== "listing")).toEqual([
      "identity",
      "primary",
      "notice",
    ]);
    const completed = await decisionRow(sourceId, documentId);
    expect(completed?.id).toBe(partial?.id);
    expect(completed?.fulltext).toBe(partial?.fulltext);
    expect(partialObservationFromMetadata(completed?.metadata).detail).toBe(
      OBSERVATION_DETAIL.COMPLETE,
    );
    expect(completed?.sourceRawPartPresence?.notice).toBe("absent");
    expect(completed?.metadata?.[READ_OUTCOME_METADATA_KEY]).toBeUndefined();
    expect(await countReconciliationItems(scopedDb, sourceId)).toEqual({
      parked: 0,
      owed: 0,
      terminal: 0,
    });
  })(undefined));

test.each(["crawl", "reconciliation", "both", "formex", "isolated"] as const)(
  "EU reconciliation keeps the primary walk open under %s holds",
  withLogicalPublisherWaits(async (origin) => {
    const now = new Date("2023-12-07T12:00:00Z");
    setSystemTime(now);
    const binding = EU_ECJ_BINDING;
    const sourceId = await crawlSource(ADAPTER_KEYS.EU_ECJ, "2023-12-07");
    const documentId = `${binding.celex.value}:en`;
    const second = {
      ...binding,
      celex: { ...binding.celex, value: "62022CJ0129" },
      ecli: { ...binding.ecli, value: "ECLI:EU:C:2023:952" },
    };
    if (origin !== "both") {
      await db
        .update(caseLawSources)
        .set({
          config: {
            [ORDERED_DOCUMENT_HOLD_KEY]: {
              origin: origin === "crawl" ? "crawl" : "reconciliation",
              documentId: `${second.celex.value}:en`,
              canaryPart: origin === "formex" ? "formex" : "notice",
              nextCanaryAt: now.toISOString(),
              marker: {
                type: "document-held",
                scope: "document",
                stopKind: "source_unreachable",
                consecutiveCycles: 1,
                reason: "Notice unread",
              },
            },
          },
        })
        .where(eq(caseLawSources.id, sourceId));
    }
    if (origin === "isolated") {
      await db.insert(caseLawReconciliationItems).values({
        id: createSafeId<"caseLawReconciliationItem">(),
        sourceId,
        identityKey: `document:${documentId}`,
        slice: "2023",
        payload: { celex: binding.celex.value, language: "EN" },
        attempts: 2,
        lastError: RECONCILIATION_PART_RETRY.NOTICE_ISOLATED,
        nextAttemptAt: now,
      });
    }
    const document = await fixtureText(
      `eu-ecj/${binding.celex.value}.en.html.gz`,
      "parsers",
    );
    const variants = origin === "both" ? [binding, second] : [binding];
    let primaryReads = 0;
    let partReads = 0;
    let generalRefusals = 0;
    testFetchState.set(
      asFetchMock(async (input: string | URL | Request, init?: RequestInit) => {
        const { pathname } = new URL(
          input instanceof Request ? input.url : input,
        );
        if (pathname.endsWith("/sparql")) {
          const query =
            new URLSearchParams(
              typeof init?.body === "string" ? init.body : "",
            ).get("query") ?? "";
          if (query.includes("VALUES ?celex")) {
            if (query.includes(second.celex.value)) {
              generalRefusals++;
              return new Response(null, {
                status: 429,
                headers: { "Retry-After": "60" },
              });
            }
            return Response.json({ results: { bindings: [binding] } });
          }
          const rows = query.includes('"2023-12-01"') ? variants : [];
          return Response.json({ results: { bindings: rows } });
        }
        if (pathname.includes("/resource/celex/")) {
          partReads++;
          return new Response(
            "<html><body>Temporarily unavailable</body></html>",
            { headers: { "Content-Type": "text/html" } },
          );
        }
        expect(pathname).toContain("/resource/cellar/");
        primaryReads++;
        return new Response(document, {
          headers: { "Content-Type": "application/xhtml+xml" },
        });
      }),
    );
    const reconciliation = euEcjAdapter.reconciliation;
    const reconcile = async () =>
      await runReconciliationWorkUnit({
        publisherGate: getPublisherRequestGate(),
        adapterKey: ADAPTER_KEYS.EU_ECJ,
        sourceId,
        reconciliation:
          origin === "both"
            ? { ...reconciliation, publisherRefusalHoldMs: 60_000 }
            : reconciliation,
        reparseStoredRaw: euEcjAdapter.reparseStoredRaw,
        scopedDb,
        now: () => now,
        fetchDelayMs: 0,
        sleep: async () => {},
        sliceRetries: new Map(),
      });
    let outcome = await reconcile();
    if (
      outcome.type === "worked" &&
      outcome.summary.unit !== "parked-retries"
    ) {
      // The walk lists and owes the variants; it reads no document.
      expect(outcome).toMatchObject({
        summary: {
          unit: "slice",
          scheduled: variants.length,
          written: 0,
          parked: 0,
        },
      });
      expect(primaryReads).toBe(0);
      outcome = await reconcile();
    }
    expect(outcome).toMatchObject({
      // The due-retry turn writes the primary and parks the pending part. A
      // refused variant is parked on the retry schedule too, so a document
      // refused for ever cannot hold back the rest, and the hold stops the
      // turn with nothing left to defer.
      type: "worked",
      summary: {
        unit: "parked-retries",
        written: 1,
        parked: origin === "both" ? 2 : 1,
        deferred: 0,
      },
    });
    expect(primaryReads).toBe(1);
    expect(partReads).toBe(origin === "both" || origin === "formex" ? 1 : 0);
    expect(generalRefusals).toBe(origin === "both" ? 1 : 0);
    const primary = await decisionRow(sourceId, documentId);
    expect(primary?.fulltext).toBeTruthy();
    expect(partialObservationFromMetadata(primary?.metadata).detail).toBe(
      "secondary-pending",
    );
    const source = await sourceState(sourceId);
    expect(source.cursor).toBe("2023-12-07");
    expect(orderedDocumentHoldState(source.config)).toMatchObject({
      origin: origin === "crawl" ? "crawl" : "reconciliation",
      canaryPart: origin === "formex" ? "formex" : "notice",
    });
    if (origin === "formex") {
      expect(orderedDocumentHoldState(source.config)).toMatchObject({
        documentId: `${second.celex.value}:en`,
        nextCanaryAt: now.toISOString(),
      });
    }
    if (origin === "isolated") {
      const [retry] = await db
        .select()
        .from(caseLawReconciliationItems)
        .where(eq(caseLawReconciliationItems.sourceId, sourceId));
      expect(retry).toMatchObject({
        status: "parked",
        attempts: 2,
        lastError: RECONCILIATION_PART_RETRY.NOTICE_ISOLATED,
      });
    }

    if (origin === "both") {
      expect(storedPublisherRefusalDeadline(source.config)).toBe(
        now.getTime() + 60_000,
      );
      expect(await readPublisherCooldown("cellar-eu")).not.toBeNull();
    }
  }),
);

test("an earlier EU variant cannot consume the held crawl row's notice permit", async () =>
  await withLogicalPublisherWaits(async () => {
    setSystemTime(new Date("2023-12-07T12:00:00Z"));
    const binding = EU_ECJ_BINDING;
    const earlier = {
      ...binding,
      celex: { ...binding.celex, value: "62022CJ0127" },
      ecli: { ...binding.ecli, value: "ECLI:EU:C:2023:950" },
    };
    const sourceId = await crawlSource(ADAPTER_KEYS.EU_ECJ, binding.date.value);
    const heldId = `${binding.celex.value}:en`;
    await db
      .update(caseLawSources)
      .set({
        config: {
          [ORDERED_DOCUMENT_HOLD_KEY]: {
            origin: "crawl",
            documentId: heldId,
            canaryPart: "notice",
            marker: {
              type: "document-held",
              scope: "document",
              stopKind: "source_unreachable",
              consecutiveCycles: 1,
              reason: "Notice unread",
            },
          },
        },
      })
      .where(eq(caseLawSources.id, sourceId));
    const document = await fixtureText(
      `eu-ecj/${binding.celex.value}.en.html.gz`,
      "parsers",
    );
    const notice = await fixtureText("eu-ecj-notice-en.xml.gz");
    const formex = await fixtureText(
      `eu-ecj/${binding.celex.value}.en.fmx.xml.gz`,
      "parsers",
    );
    const reads: string[] = [];
    testFetchState.set(
      asFetchMock(async (input: string | URL | Request) => {
        const { pathname } = new URL(
          input instanceof Request ? input.url : input,
        );
        if (pathname.endsWith("/sparql")) {
          return Response.json({ results: { bindings: [earlier, binding] } });
        }
        if (pathname.includes("/resource/celex/")) {
          reads.push(pathname);
          return new Response(notice, {
            headers: { "Content-Type": "application/xml" },
          });
        }
        if (pathname.endsWith("/DOC_1")) {
          return new Response(formex, {
            headers: { "Content-Type": "application/xml" },
          });
        }
        return new Response(document, {
          headers: { "Content-Type": "application/xhtml+xml" },
        });
      }),
    );
    expect(await runSourceCycle(sourceId)).toMatchObject({
      outcome: "completed",
      nextCursor: "2023-12-06",
    });
    expect(reads).toEqual([`/resource/celex/${binding.celex.value}`]);
    expect(
      orderedDocumentHoldState((await sourceState(sourceId)).config),
    ).toBeUndefined();
    expect(
      (await decisionRow(sourceId, heldId))?.sourceRawPartPresence,
    ).toEqual({ notice: "present", formex: "present" });
    expect(
      partialObservationFromMetadata(
        (await decisionRow(sourceId, `${earlier.celex.value}:en`))?.metadata,
      ).detail,
    ).toBe("secondary-pending");
  })(undefined));

test.each(["gone", "not-located", "prerequisite-unread"] as const)(
  "a held EU Formex part settles only from exact evidence: %s",
  withLogicalPublisherWaits(async (shape) => {
    setSystemTime(new Date("2023-12-07T12:00:00Z"));
    const binding = EU_ECJ_BINDING;
    const second = {
      ...binding,
      celex: { ...binding.celex, value: "62022CJ0127" },
      ecli: { ...binding.ecli, value: "ECLI:EU:C:2023:950" },
    };
    const canary = {
      ...binding,
      celex: { ...binding.celex, value: "62022CJ0129" },
      ecli: { ...binding.ecli, value: "ECLI:EU:C:2023:952" },
    };
    const sourceId = await crawlSource(ADAPTER_KEYS.EU_ECJ, binding.date.value);
    const heldId = `${binding.celex.value}:en`;
    const onlyCanaryProvesRecovery = shape === "prerequisite-unread";
    const document = await fixtureText(
      `eu-ecj/${binding.celex.value}.en.html.gz`,
      "parsers",
    );
    const notice = await fixtureText("eu-ecj-notice-en.xml.gz");
    const formex = await fixtureText(
      `eu-ecj/${binding.celex.value}.en.fmx.xml.gz`,
      "parsers",
    );
    if (onlyCanaryProvesRecovery) {
      await insertCanary({
        sourceId,
        documentId: `${canary.celex.value}:en`,
        payload: canary,
        createdAt: new Date("2023-12-06"),
        parts: { notice, formex },
        partPresence: { notice: "present", formex: "present" },
      });
    }
    await db
      .update(caseLawSources)
      .set({
        config: {
          [ORDERED_DOCUMENT_HOLD_KEY]: {
            origin: "crawl",
            documentId: heldId,
            canaryPart: "formex",
            marker: {
              type: "document-held",
              scope: "document",
              stopKind: "source_unreachable",
              consecutiveCycles: onlyCanaryProvesRecovery
                ? UNAVAILABLE_CYCLES_BEFORE_MARKING
                : 1,
              reason: "Formex unread",
            },
          },
        },
      })
      .where(eq(caseLawSources.id, sourceId));
    let formexRequests = 0;
    testFetchState.set(
      asFetchMock(async (input: string | URL | Request, init?: RequestInit) => {
        const { pathname } = new URL(
          input instanceof Request ? input.url : input,
        );
        if (pathname.endsWith("/sparql")) {
          const query =
            new URLSearchParams(
              typeof init?.body === "string" ? init.body : "",
            ).get("query") ?? "";
          const walk = onlyCanaryProvesRecovery ? [second, binding] : [binding];
          const bindings = query.includes("VALUES ?celex") ? [canary] : walk;
          return Response.json({ results: { bindings } });
        }
        if (pathname.includes("/resource/celex/")) {
          if (
            onlyCanaryProvesRecovery &&
            pathname.endsWith(binding.celex.value)
          ) {
            return new Response(
              "<html><body>Temporarily unavailable</body></html>",
              { headers: { "Content-Type": "text/html" } },
            );
          }
          const variants = [second, canary];
          const variant =
            variants.find(({ celex }) => pathname.endsWith(celex.value)) ??
            binding;
          const xml = notice
            .replaceAll(binding.celex.value, () => variant.celex.value)
            .replaceAll(binding.ecli.value, () => variant.ecli.value);
          return new Response(
            shape === "not-located"
              ? xml.replaceAll("fmx4", "other-rendition")
              : xml,
            { headers: { "Content-Type": "application/xml" } },
          );
        }
        if (pathname.endsWith("/DOC_1")) {
          formexRequests++;
          return shape === "gone"
            ? new Response(null, { status: 410 })
            : new Response(formex, {
                headers: { "Content-Type": "application/xml" },
              });
        }
        return new Response(document, {
          headers: { "Content-Type": "application/xhtml+xml" },
        });
      }),
    );
    expect(
      await runSourceCycle(sourceId, {
        caseLawCorpus: {
          ...corpus,
          mode: "off",
        },
      }),
    ).toMatchObject({
      outcome: "completed",
      nextCursor: "2023-12-06",
    });
    expect(formexRequests).toBe(shape === "not-located" ? 0 : 1);
    expect(
      orderedDocumentHoldState((await sourceState(sourceId)).config),
    ).toBeUndefined();
    if (onlyCanaryProvesRecovery) {
      const retries = await db
        .select({
          identity: caseLawReconciliationItems.identityKey,
          attempts: caseLawReconciliationItems.attempts,
          lastError: caseLawReconciliationItems.lastError,
        })
        .from(caseLawReconciliationItems)
        .where(eq(caseLawReconciliationItems.sourceId, sourceId))
        .orderBy(caseLawReconciliationItems.identityKey);
      expect(retries).toEqual([
        {
          identity: `document:${second.celex.value}:en`,
          attempts: 0,
          lastError: RECONCILIATION_PART_RETRY.HELD,
        },
        {
          identity: `document:${heldId}`,
          attempts: 1,
          lastError: RECONCILIATION_PART_RETRY.FORMEX_ISOLATED,
        },
      ]);
    } else {
      const stored = await decisionRow(sourceId, heldId);
      expect(stored?.fulltext).toBeTruthy();
      const rawKey =
        stored?.sourceRawS3Key ?? panic("Expected retained EU bytes");
      const bytes =
        (await readStoredRawFromS3(rawKey)).unwrap() ??
        panic("Expected the retained EU envelope");
      const raw = decodeSourceRawEnvelope(new TextDecoder().decode(bytes));
      expect(raw?.["formex-state"]).toBe(`formex:${shape}`);
    }
  }),
);

test("affirmative absence releases a held EU notice without a decision row", async () =>
  await withLogicalPublisherWaits(async () => {
    setSystemTime(new Date("2023-12-07T12:00:00Z"));
    const base = EU_ECJ_BINDING;
    const binding = {
      ...base,
      ecli: { ...base.ecli, value: "ECLI:EU:X:2023:951" },
    };
    const sourceId = await crawlSource(ADAPTER_KEYS.EU_ECJ, binding.date.value);
    const documentId = `${binding.celex.value}:en`;
    const hold = {
      origin: "crawl",
      documentId,
      canaryPart: "notice",
      marker: {
        type: "document-held",
        scope: "document",
        stopKind: "source_unreachable",
        consecutiveCycles: 1,
        reason: "Notice unread",
      },
    };
    await db
      .update(caseLawSources)
      .set({
        config: { [ORDERED_DOCUMENT_HOLD_KEY]: hold },
      })
      .where(eq(caseLawSources.id, sourceId));
    const document = await fixtureText(
      `eu-ecj/${base.celex.value}.en.html.gz`,
      "parsers",
    );
    const requests: string[] = [];
    testFetchState.set(
      asFetchMock(async (input: string | URL | Request) => {
        const { pathname } = new URL(
          input instanceof Request ? input.url : input,
        );
        if (pathname.endsWith("/sparql")) {
          requests.push("listing");
          return Response.json({ results: { bindings: [binding] } });
        }
        if (pathname.includes("/resource/celex/")) {
          requests.push("notice");
          return new Response(null, { status: 410 });
        }
        requests.push("primary");
        return new Response(document, {
          headers: { "Content-Type": "application/xhtml+xml" },
        });
      }),
    );
    expect(await runSourceCycle(sourceId)).toMatchObject({
      outcome: "completed",
      nextCursor: "2023-12-06",
    });
    expect(requests).toEqual(["listing", "primary", "notice"]);
    expect(await decisionRow(sourceId, documentId)).toBeUndefined();
    expect(
      orderedDocumentHoldState((await sourceState(sourceId)).config),
    ).toBeUndefined();
  })(undefined));

test("a saved EU hold starts fresh when the unavailable surface changes", () => {
  const listing = listingOf("62022CJ0128:en");
  const error = new AdapterFetchError({
    adapterKey: ADAPTER_KEYS.EU_ECJ,
    cursor: "2023-12-05",
    httpStatus: 503,
    message: "Optional part unavailable",
  });
  const held =
    orderedDocumentFailure({
      prior: undefined,
      listing,
      error,
      canaryPart: "formex",
    }) ?? panic("Expected an ordered Formex hold");
  const saved = orderedDocumentHoldState({
    [ORDERED_DOCUMENT_HOLD_KEY]: {
      documentId: held.state.documentId,
      canaryPart: held.state.canaryPart,
      marker: { ...held.state.marker, consecutiveCycles: 3 },
      removedCanaryIds: ["candidate-with-notice-only"],
    },
  });
  expect(saved).toMatchObject({
    origin: "crawl",
    canaryPart: "formex",
    skippedCanaries: [{ id: "candidate-with-notice-only", reason: "removed" }],
  });
  expect(
    orderedDocumentFailure({
      prior: saved,
      listing,
      error,
      canaryPart: "formex",
    })?.state,
  ).toEqual(saved);
  expect(
    orderedDocumentFailure({
      prior: saved,
      listing,
      error,
      canaryPart: "notice",
    })?.state,
  ).toEqual({
    documentId: listing.sourceDocumentId,
    origin: "crawl",
    canaryPart: "notice",
    marker: { ...held.state.marker, consecutiveCycles: 1 },
  });
});

describe("a page's excluded records", () => {
  const exclusion = {
    reason: LISTING_EXCLUSION_REASON.NON_COURT_LISTING,
    evidence: LISTING_EXCLUSION_EVIDENCE.COURT_CODE_NONE,
  } as const;
  const excludedRecord = (id: string) => ({
    identityKey:
      listingIdentityKey({ type: "document", sourceDocumentId: id }) ??
      panic("An excluded record keys on its publisher id"),
    slice: BASE.decisionDate,
    payload: { id },
    ...exclusion,
  });

  test("are retired with their reason and evidence as the page advances, and never stored", async () => {
    const sourceId = await crawlSource();
    const record = excludedRecord("notice-1");

    const advanced = await cycle(sourceId, {
      decisions: [fullDecision("kept")],
      excludedItems: [record],
    });

    expect(advanced.haltReason).toBeNull();
    expect((await sourceState(sourceId)).cursor).toBe("page-2");
    expect(
      await db
        .select({
          identityKey: caseLawReconciliationItems.identityKey,
          slice: caseLawReconciliationItems.slice,
          status: caseLawReconciliationItems.status,
          lastError: caseLawReconciliationItems.lastError,
        })
        .from(caseLawReconciliationItems)
        .where(eq(caseLawReconciliationItems.sourceId, sourceId)),
    ).toEqual([
      {
        identityKey: record.identityKey,
        slice: record.slice,
        status: RECONCILIATION_ITEM_STATUS.TERMINAL,
        lastError: "non_court_listing:court_code_none",
      },
    ]);
    expect(await decisionRow(sourceId, "notice-1")).toBeUndefined();
    expect(await decisionRow(sourceId, "kept")).toBeDefined();
  });

  test("an empty list opens no store transaction", async () => {
    const transactionsFor = async (
      page: Omit<SyncPage, "nextCursor" | "publisherRequest">,
    ) => {
      const sourceId = await crawlSource();
      const sourceLease =
        (await acquireCaseLawSourceIngestionLease({ scopedDb, sourceId })) ??
        panic("expected the source lease to be free");
      let opened = 0;
      const counted: ScopedDb = async (callback) => {
        opened += 1;
        return await scopedDb(callback);
      };
      czNsAdapter.fetchPage = async () =>
        await Promise.resolve(
          Result.ok({
            ...page,
            publisherRequest: PUBLISHER_REQUEST.ANSWERED,
            nextCursor: "page-2",
          }),
        );
      try {
        await runIngestionPipeline({
          publisherGate: getPublisherRequestGate(),
          checkPublisherProceedings: undefined,
          source: sourceLease.source,
          sourceLease,
          scopedDb: counted,
          maxPages: 1,
          corpus,
        });
      } finally {
        await sourceLease.release();
      }
      return opened;
    };

    expect(
      await transactionsFor({
        decisions: [fullDecision("listed-a")],
        excludedItems: [],
      }),
    ).toBe(await transactionsFor({ decisions: [fullDecision("listed-b")] }));
  });
});

describe("regional recovery from a parked crawl", () => {
  const slice = "2025-06-11";
  const cursor = `${slice}:0`;
  const documentId = "e53d0e6b-949a-44b1-8224-5a3d63a27571";

  const parkedSource = async (now: Date) => {
    const sourceId = await crawlSource(ADAPTER_KEYS.CZ_REGIONAL, cursor);
    // The old worker persisted failed cycles and its cursor, without a
    // per-item hold. The next daily probe must work from that state alone.
    await db.insert(caseLawIngestionEvents).values(
      Array.from({ length: ADAPTER_PARK_MIN_CYCLES }, (_, index) => {
        const at = new Date(
          now.getTime() - (index + 1) * ADAPTER_PARK_ATTEMPT_INTERVAL_MS,
        );
        return {
          id: createSafeId<"caseLawIngestionEvent">(),
          sourceId,
          status: "failed" as const,
          durationMs: 1,
          errorMessage:
            "1 adapter item build failure(s) lack replayable per-item outcomes; cursor held for retry",
          startedAt: at,
          finishedAt: at,
        };
      }),
    );
    const runs = await transactionScopedDb(db)(
      async (tx) => await readAdapterFailureRunsIn(tx, [sourceId]),
    );
    const park = runs.get(sourceId)?.park ?? panic("Expected a parked source");
    expect(adapterParkOf(park, now.getTime() - 1)?.untilMs).toBe(now.getTime());
    expect(adapterParkOf(park, now.getTime())).toBeNull();
    return sourceId;
  };

  const appellateItem = async () => {
    const page: unknown = JSON.parse(
      await fixtureText("cz-regional-listing.json.gz"),
    );
    const listed = isRecord(page) ? page["items"] : undefined;
    const item = isUnknownArray(listed)
      ? listed
          .filter(isCzRegionalApiItem)
          .find((row) => row.odkaz?.endsWith(documentId))
      : undefined;
    if (!item?.odkaz) {
      return panic("Expected the appellate document on the regional listing");
    }
    return { ...item, odkaz: item.odkaz };
  };

  const documentWithCourt = async (courtCode: string | number) => {
    const doc: unknown = JSON.parse(
      await fixtureText("cz-regional-finaldoc-appellate.json.gz"),
    );
    if (!isRecord(doc) || !isRecord(doc["metadata"])) {
      return panic("Expected regional document metadata");
    }
    return JSON.stringify({
      ...doc,
      metadata: { ...doc["metadata"], ecli: null, courtCode },
    });
  };

  test("a ministry document retires its listing even without a docket", async () => {
    const sourceId = await crawlSource(ADAPTER_KEYS.CZ_REGIONAL, cursor);
    const item = {
      ...(await appellateItem()),
      soud: "(nezadán)",
      jednaciCislo: null,
      ecli: null,
    };
    const document = await documentWithCourt("NONE");
    testFetchState.set(
      asFetchMock(async (input: string) =>
        input === item.odkaz
          ? new Response(document)
          : Response.json({ items: [item], totalPages: 1 }),
      ),
    );
    expect(
      (await runSourceCycle(sourceId, { caseLawCorpus: postgresOnly }))
        .haltReason,
    ).toBeNull();
    expect((await sourceState(sourceId)).cursor).toBe("2025-06-12:0");
    expect(await decisionRow(sourceId, documentId)).toBeUndefined();
    expect(
      await db
        .select({
          identityKey: caseLawReconciliationItems.identityKey,
          status: caseLawReconciliationItems.status,
          lastError: caseLawReconciliationItems.lastError,
        })
        .from(caseLawReconciliationItems)
        .where(eq(caseLawReconciliationItems.sourceId, sourceId)),
    ).toEqual([
      {
        identityKey: `document:${documentId}`,
        status: RECONCILIATION_ITEM_STATUS.TERMINAL,
        lastError: "non_court_listing:court_code_none",
      },
    ]);
  });

  test.each([
    { kind: "unknown codes", listed: false, first: "ZZZZ", second: "YYYY" },
    {
      kind: "malformed codes without a listed court",
      listed: false,
      first: 7,
      second: 7,
    },
    {
      kind: "malformed codes with a listed court",
      listed: true,
      first: 7,
      second: 7,
    },
  ])(
    "distinct regional documents on one docket keep both failure records on replay for $kind",
    async ({ listed, first, second }) => {
      const sourceId = await crawlSource(ADAPTER_KEYS.CZ_REGIONAL, cursor);
      const item = await appellateItem();
      const ids = [documentId, "f53d0e6b-949a-44b1-8224-5a3d63a27571"];
      const items = ids.map((id) => ({
        ...item,
        ...(listed ? {} : { soud: "(nezadán)", ecli: null }),
        odkaz: item.odkaz.replace(documentId, () => id),
      }));
      const documents = new Map([
        [items[0]?.odkaz, await documentWithCourt(first)],
        [items[1]?.odkaz, await documentWithCourt(second)],
      ]);
      testFetchState.set(
        asFetchMock(
          async (input: string) =>
            new Response(
              documents.get(input) ?? JSON.stringify({ items, totalPages: 1 }),
            ),
        ),
      );
      for (const replay of [false, true]) {
        if (replay) {
          // db-await-in-loop: replay the same page after losing the checkpoint
          await db
            .update(caseLawSources)
            .set({ syncCursor: cursor })
            .where(eq(caseLawSources.id, sourceId));
        }
        for (
          let attempt = 0;
          attempt < UNAVAILABLE_CYCLES_BEFORE_MARKING;
          attempt++
        ) {
          // db-await-in-loop: reacquire the source for each attempt
          await runSourceCycle(sourceId, { caseLawCorpus: postgresOnly });
        }
        // db-await-in-loop: check the ledger after each pass
        expect(
          await db
            .select({ reference: caseLawIngestionFailures.caseNumber })
            .from(caseLawIngestionFailures)
            .where(eq(caseLawIngestionFailures.sourceId, sourceId))
            .orderBy(caseLawIngestionFailures.caseNumber),
        ).toEqual(ids.map((reference) => ({ reference })));
      }
    },
  );

  test.each([
    "listed court",
    "court only in document",
    "ministry record",
  ] as const)(
    "a parked regional page advances and reconciliation recovers the %s",
    withLogicalPublisherWaits(async (identity) => {
      const now = new Date("2025-06-12T12:00:00Z");
      setSystemTime(now);
      const sourceId = await parkedSource(now);
      const item = await appellateItem();
      const identified = identity === "listed court";
      const ministry = identity === "ministry record";
      const row = identified
        ? item
        : {
            ...item,
            soud: "(nezadán)",
            ecli: null,
            ...(ministry ? { jednaciCislo: "0 OINS 9/2018" } : {}),
          };
      const document = ministry
        ? await documentWithCourt("NONE")
        : await fixtureText("cz-regional-finaldoc-appellate.json.gz");
      if (!identified) {
        // A recently settled day outside the tip has no reason to run again
        // unless the crawl records the unread listing.
        await db.insert(caseLawCoverageSlices).values({
          id: createSafeId<"caseLawCoverageSlice">(),
          sourceId,
          slice,
          reported: 1,
          collected: 1,
          checkedAt: now,
        });
      }
      let available = false;
      let reads = 0;
      testFetchState.set(
        asFetchMock(async (input: string) => {
          if (input === item.odkaz) {
            reads += 1;
            return available
              ? new Response(document)
              : new Response("unavailable", { status: 503 });
          }
          return new Response(
            JSON.stringify({
              items: input.endsWith("/opendata/2025/6/11?page=0") ? [row] : [],
              totalPages: 1,
            }),
          );
        }),
      );

      const day = async () =>
        (
          await db
            .select()
            .from(caseLawCoverageSlices)
            .where(
              and(
                eq(caseLawCoverageSlices.sourceId, sourceId),
                eq(caseLawCoverageSlices.slice, slice),
              ),
            )
        ).at(0);
      for (let n = 1; n < UNAVAILABLE_CYCLES_BEFORE_MARKING; n += 1) {
        // db-await-in-loop: each attempt reacquires the source from the stored cursor
        const result = await runSourceCycle(sourceId, {
          caseLawCorpus: postgresOnly,
        });
        expect(result.haltReason).toContain("cursor held for retry");
        if (n === 1) {
          // db-await-in-loop: the runner records the first new attempt before rescheduling
          await db.insert(caseLawIngestionEvents).values({
            id: createSafeId<"caseLawIngestionEvent">(),
            sourceId,
            status: "failed",
            errorMessage: result.haltReason,
            pagesProcessed: result.pagesProcessed,
            durationMs: 1,
            startedAt: now,
            finishedAt: now,
          });
          // db-await-in-loop: read the new streak from the production function
          const runs = await transactionScopedDb(db)(
            async (tx) => await readAdapterFailureRunsIn(tx, [sourceId]),
          );
          const run =
            runs.get(sourceId) ?? panic("Expected the new failed attempt");
          expect(run.failedCycles).toBe(ADAPTER_PARK_MIN_CYCLES + 1);
          expect(adapterParkOf(run.park, now.getTime())).toBeNull();
        }
        // db-await-in-loop: inspect the persisted checkpoint after each attempt
        expect((await sourceState(sourceId)).cursor).toBe(cursor);
      }
      expect(
        (await runSourceCycle(sourceId, { caseLawCorpus: postgresOnly }))
          .haltReason,
      ).toBeNull();
      expect((await sourceState(sourceId)).cursor).toBe("2025-06-12:0");
      const held = await decisionRow(sourceId, documentId);
      if (identified) {
        expect(await day()).toBeUndefined();
        expect(held?.metadata?.[READ_OUTCOME_METADATA_KEY]).toMatchObject({
          type: "unavailable",
          scope: "document",
          cause: { kind: "status", status: 503 },
          consecutiveCycles: UNAVAILABLE_CYCLES_BEFORE_MARKING,
        });
        expect(partialObservationFromMetadata(held?.metadata).detail).toBe(
          OBSERVATION_DETAIL.LISTING_ONLY,
        );
      } else {
        expect(held).toBeUndefined();
        expect(await day()).toMatchObject({
          walkError: SLICE_LISTING_UNFINISHED,
          checkedAt: SLICE_NEVER_READ_AT,
        });
      }

      const retry = async () =>
        (
          await db
            .select()
            .from(caseLawReconciliationItems)
            .where(eq(caseLawReconciliationItems.sourceId, sourceId))
        ).at(0);
      // The publisher's fixture covers this day and the following empty day.
      const reconcile = async (at: Date) => {
        setSystemTime(at);
        return await runReconciliationWorkUnit({
          publisherGate: getPublisherRequestGate(),
          adapterKey: ADAPTER_KEYS.CZ_REGIONAL,
          sourceId,
          reconciliation: {
            ...czRegionalAdapter.reconciliation,
            firstSlice: slice,
            tipWindowDays: identified ? 3 : 1,
          },
          reparseStoredRaw: czRegionalAdapter.reparseStoredRaw,
          scopedDb,
          now: () => at,
          fetchDelayMs: 0,
          sleep: async () => {},
          sliceRetries: new Map(),
        });
      };
      const retryDocument = async (at: Date) => {
        const before = reads;
        // A due retry shares the schedule with up to three listing days.
        for (let turn = 0; turn < 4; turn += 1) {
          // db-await-in-loop: advance one scheduled unit at a time
          const work = await reconcile(at);
          if (
            !identified &&
            at === now &&
            work.type === "worked" &&
            work.summary.slice === slice
          ) {
            expect(work.summary.reason).toBe(SLICE_WALK_REASON.RETRY);
          }
          if (reads > before) {
            break;
          }
        }
        expect(reads).toBeGreaterThan(before);
      };
      await retryDocument(now);
      const parked =
        (await retry()) ?? panic("Expected a scheduled document retry");
      expect(parked).toMatchObject({
        identityKey: `document:${documentId}`,
        status: RECONCILIATION_ITEM_STATUS.PARKED,
        lastError: "detail-unavailable",
      });
      const due = parked.nextAttemptAt ?? panic("Expected a retry deadline");
      await retryDocument(due);
      const again =
        (await retry()) ?? panic("Expected the retry to remain due");
      expect(again.firstSeenAt).toEqual(parked.firstSeenAt);
      expect(again.lastError).toBe(parked.lastError);
      expect(again.attempts).toBeGreaterThan(parked.attempts);
      available = true;
      await retryDocument(
        again.nextAttemptAt ?? panic("Expected the next retry"),
      );
      if (ministry) {
        expect(await decisionRow(sourceId, documentId)).toBeUndefined();
        expect(await retry()).toMatchObject({
          identityKey: `document:${documentId}`,
          status: RECONCILIATION_ITEM_STATUS.TERMINAL,
          lastError: "non_court_listing:court_code_none",
        });
        expect((await sourceState(sourceId)).cursor).toBe("2025-06-12:0");
        return;
      }
      const repaired =
        (await decisionRow(sourceId, documentId)) ??
        panic("Missing repaired document");
      if (identified) {
        expect(held?.id).toBe(repaired.id);
      }
      expect(partialObservationFromMetadata(repaired.metadata).detail).toBe(
        OBSERVATION_DETAIL.COMPLETE,
      );
      expect(repaired.fulltext).toBeTruthy();
      expect(repaired.metadata?.[READ_OUTCOME_METADATA_KEY]).toBeUndefined();
      expect(await retry()).toBeUndefined();
      // The retry resolves the item. The next complete day walk counts it.
      const nextWalk = new Date(
        now.getTime() + RECONCILIATION_SLICE_STALE_MS + 1,
      );
      for (let turn = 0; turn < 4; turn += 1) {
        // db-await-in-loop: advance one scheduled listing at a time
        const work = await reconcile(nextWalk);
        if (work.type === "worked" && work.summary.slice === slice) {
          break;
        }
      }
      expect(await day()).toMatchObject({
        walkError: null,
        reported: 1,
        collected: 1,
      });
      expect((await sourceState(sourceId)).cursor).toBe("2025-06-12:0");
    }),
  );
});

describe("an unread item no row names", () => {
  const coverage = async (sourceId: SafeId<"caseLawSource">) =>
    await db
      .select({
        slice: caseLawCoverageSlices.slice,
        walkError: caseLawCoverageSlices.walkError,
        checkedAt: caseLawCoverageSlices.checkedAt,
      })
      .from(caseLawCoverageSlices)
      .where(eq(caseLawCoverageSlices.sourceId, sourceId))
      .orderBy(caseLawCoverageSlices.slice);

  test("marks the slices that list it owed as its page passes it, and not before", async () => {
    const sourceId = await crawlSource();
    const page = {
      decisions: [fullDecision("ok-1")],
      itemBuildFailures: [
        {
          kind: ITEM_BUILD_FAILURE_KIND.READ_FAILED,
          reference: null,
          httpStatus: 503,
          rewalk: { fromSlice: "2024-01-09", toSlice: "2024-01-10" },
        },
      ],
    };

    for (let n = 1; n < UNAVAILABLE_CYCLES_BEFORE_MARKING; n += 1) {
      // db-await-in-loop: one held cycle after another
      expect((await cycle(sourceId, page)).haltReason).toContain(
        "cursor held for retry",
      );
      // db-await-in-loop: what each held cycle left in the ledger
      expect(await coverage(sourceId)).toEqual([]);
    }

    expect((await cycle(sourceId, page)).haltReason).toBeNull();
    expect((await sourceState(sourceId)).cursor).toBe("page-2");
    // Persisted, so a restart finds it; only a whole walk of each slice
    // clears it, see the reconciliation engine's tests.
    expect(await coverage(sourceId)).toEqual(
      ["2024-01-09", "2024-01-10"].map((slice) => ({
        slice,
        walkError: SLICE_LISTING_UNFINISHED,
        checkedAt: SLICE_NEVER_READ_AT,
      })),
    );
  });

  test("a slice a walk already finished is owed again", async () => {
    const sourceId = await crawlSource();
    const walkedAt = new Date("2024-02-01T00:00:00.000Z");
    await db.insert(caseLawCoverageSlices).values({
      id: createSafeId<"caseLawCoverageSlice">(),
      sourceId,
      slice: "2024-01-09",
      reported: 4,
      collected: 4,
      checkedAt: walkedAt,
    });
    const page = {
      decisions: [],
      itemBuildFailures: [
        {
          kind: ITEM_BUILD_FAILURE_KIND.READ_FAILED,
          reference: null,
          httpStatus: null,
          rewalk: { fromSlice: "2024-01-09", toSlice: "2024-01-09" },
        },
      ],
    };
    for (let n = 1; n <= UNAVAILABLE_CYCLES_BEFORE_MARKING; n += 1) {
      // db-await-in-loop: the held cycles, then the one that advances
      await cycle(sourceId, page);
    }

    expect(await coverage(sourceId)).toEqual([
      {
        slice: "2024-01-09",
        walkError: SLICE_LISTING_UNFINISHED,
        checkedAt: SLICE_NEVER_READ_AT,
      },
    ]);
  });
});

describe("a listed item whose read stays unavailable", () => {
  test("holds its page for the bound, then the page advances with the item kept listing-only", async () => {
    const sourceId = await crawlSource();
    const page = {
      decisions: [fullDecision("ok-1")],
      unreadItems: [noContent("gone-quiet")],
    };

    for (let n = 1; n < UNAVAILABLE_CYCLES_BEFORE_MARKING; n += 1) {
      const held = await cycle(sourceId, page);
      expect(held.haltReason).toContain("unavailable");
      const state = await sourceState(sourceId);
      expect(state.cursor).toBe("page-1");
      expect(state.config?.[UNAVAILABLE_ITEMS_CONFIG_KEY]).toEqual({
        "gone-quiet": n,
      });
      expect(await decisionRow(sourceId, "gone-quiet")).toBeUndefined();
    }

    const advanced = await cycle(sourceId, page);

    expect(advanced.haltReason).toBeNull();
    const state = await sourceState(sourceId);
    expect(state.cursor).toBe("page-2");
    expect(state.config?.[UNAVAILABLE_ITEMS_CONFIG_KEY]).toBeUndefined();
    const stored = await decisionRow(sourceId, "gone-quiet");
    expect(stored?.metadata?.[READ_OUTCOME_METADATA_KEY]).toEqual({
      type: "unavailable",
      scope: "document",
      cause: { kind: "no-content", status: 204 },
      consecutiveCycles: UNAVAILABLE_CYCLES_BEFORE_MARKING,
    });
    expect(partialObservationFromMetadata(stored?.metadata).detail).toBe(
      OBSERVATION_DETAIL.LISTING_ONLY,
    );
    expect(stored?.contentHash ?? null).toBeNull();
    expect(await decisionRow(sourceId, "ok-1")).toBeDefined();
  });

  test("persists the settled prefix while an unread row keeps its own cursor", async () => {
    const sourceId = await crawlSource();
    const unavailable = [noContent("unread")];
    const held = await cycle(sourceId, {
      decisions: [fullDecision("prefix")],
      unreadItems: unavailable,
      unreadItemsHoldCursor: "before-unread",
    });

    expect(held.haltReason).toContain("unavailable");
    expect((await sourceState(sourceId)).cursor).toBe("before-unread");
    expect(await decisionRow(sourceId, "prefix")).toBeDefined();
    expect(await decisionRow(sourceId, "unread")).toBeUndefined();

    for (let count = 1; count < UNAVAILABLE_CYCLES_BEFORE_MARKING; count += 1) {
      await cycle(sourceId, {
        decisions: [],
        unreadItems: unavailable,
        unreadItemsHoldCursor: "before-unread",
      });
    }
    expect((await sourceState(sourceId)).cursor).toBe("page-2");
    expect(
      (await decisionRow(sourceId, "unread"))?.metadata?.[
        READ_OUTCOME_METADATA_KEY
      ],
    ).toMatchObject({ consecutiveCycles: UNAVAILABLE_CYCLES_BEFORE_MARKING });
  });

  const findokArchiveFaults = [
    {
      name: "HTML replacing the archive",
      type: "archive",
      body: "<html><script></script></html>",
    },
    { name: "empty JSON replacing the archive", type: "archive", body: "{}" },
    {
      name: "wrong JSON replacing the archive",
      type: "archive",
      body: '{"data":[]}',
    },
    {
      name: "truncated ZIP",
      type: "archive",
      body: new Uint8Array([0x50, 0x4b, 3, 4]),
    },
    {
      name: "HTML replacing the decision XML",
      type: "partial",
      body: "<html><form></form></html>",
      decision: { type: "present" },
    },
    {
      name: "malformed decision XML with the expected root",
      type: "partial",
      body: "<Segmente><Segment></Segmente>",
      decision: { type: "invalid", reason: "invalid-syntax" },
    },
    {
      name: "complete ZIP missing decision XML",
      type: "missing",
      body: "<Segmente/>",
    },
  ] as const;
  test.each(
    findokArchiveFaults.flatMap(
      (fault) =>
        [
          { ...fault, canary: "healthy" },
          { ...fault, canary: "unhealthy" },
        ] as const,
    ),
  )(
    "Findok $name preserves ordered progress with a $canary canary",
    async (fault) => {
      const { canary } = fault;
      const base = parseFindokManifest("bfg", AT_FINDOK_MANIFEST).items.at(0);
      if (base?.type !== "document") {
        panic("Expected the fixture manifest document");
      }
      const rows = [0, 1, 2].map((index) => {
        const stammNr = base.stammNr + index;
        return {
          ...base.raw,
          stammNr,
          pathZip: `152/${stammNr}/${stammNr}.zip`,
          pathPdf: `152/${stammNr}/${stammNr}.1.pdf`,
          dokumentId: `ffa6f670-dc36-42cc-ae37-52683327a04${index}`,
        };
      });
      const [prefix, blocked, suffix] = rows;
      if (
        prefix === undefined ||
        blocked === undefined ||
        suffix === undefined
      ) {
        panic("Expected a prefix, a blocked row and a suffix");
      }
      const archive = await Bun.file(
        new URL("parsers/__fixtures__/at-findok-152649.zip", import.meta.url),
      ).bytes();
      const recorded = await loadDocxArchive(archive);
      const document = await recorded.readEntryString(
        `Gesamt/${prefix.stammNr}.Entscheidungstext.xml`,
      );
      if (document === null) {
        panic("Expected the recorded original Findok document");
      }
      const zipBody = async (id: number, entry: string) => {
        const zip = new ZipArchive();
        zip.set(`Gesamt/${id}.Entscheidungstext.xml`, entry);
        return await zip.generate({ compression: "store" });
      };
      const blockedBody =
        fault.type === "archive"
          ? fault.body
          : await zipBody(
              fault.type === "missing" ? suffix.stammNr : blocked.stammNr,
              fault.body,
            );
      const recoveredBody = await zipBody(blocked.stammNr, document);
      const suffixBody = await zipBody(suffix.stammNr, document);
      const manifest = Bun.gzipSync(
        JSON.stringify({ generierungsdatum: "18.09.2026 06:17", data: rows }),
      );
      const requested: string[] = [];
      let prefixReads = 0;
      let recoverBlocked = false;
      const adapter = createAtFindokAdapter({
        now: () => new Date("2026-09-18T08:00:00Z"),
        request: async (target) => {
          const url = new URL(target);
          requested.push(url.pathname);
          if (url.pathname.endsWith(`/${prefix.pathZip}`)) {
            prefixReads += 1;
            return readOfResponse(
              new Response(
                prefixReads === 1 || canary === "healthy"
                  ? archive
                  : "Unavailable",
              ),
            );
          }
          if (url.pathname.endsWith(`/${blocked.pathZip}`)) {
            return readOfResponse(
              new Response(recoverBlocked ? recoveredBody : blockedBody),
            );
          }
          if (url.pathname.endsWith(`/${suffix.pathZip}`)) {
            return readOfResponse(new Response(suffixBody));
          }
          if (url.pathname.endsWith("/bestandsliste-bfg.gz")) {
            return readOfResponse(new Response(manifest));
          }
          return panic(`Unexpected Findok fixture request ${url.pathname}`);
        },
        sleep: async () => {},
      });
      const pageSpy = spyOn(atFindokAdapter, "fetchPage").mockImplementation(
        adapter.fetchPage,
      );
      const buildSpy = spyOn(
        atFindokAdapter.reconciliation,
        "buildDecision",
      ).mockImplementation(adapter.reconciliation.buildDecision);
      try {
        const sourceId = await crawlSource(ADAPTER_KEYS.AT_FINDOK, null);
        // The shared canary selects stored rows with inline decision text.
        const run = async () =>
          await runSourceCycle(sourceId, {
            caseLawCorpus: {
              ...corpus,
              mode: "off",
            },
          });
        const first = await run();
        if (fault.type === "partial") {
          expect(first.outcome).toBe("completed");
          expect(JSON.parse(first.nextCursor ?? "null")).toMatchObject({
            phase: "verify",
            collected: 3,
          });
          expect((await sourceState(sourceId)).cursor).toBe(first.nextCursor);
          expect(await decisionRow(sourceId, blocked.dokumentId)).toMatchObject(
            {
              fulltext: null,
              metadata: {
                detailStatus: "detail-partial",
                fiscalFields: {
                  decision: fault.decision,
                  headnote: { type: "missing" },
                  textFailure: "parse_failed",
                },
              },
            },
          );
          expect(
            (await decisionRow(sourceId, prefix.dokumentId))?.fulltext,
          ).toBeTruthy();
          expect(
            (await decisionRow(sourceId, suffix.dokumentId))?.fulltext,
          ).toBeTruthy();
          expect(prefixReads).toBe(1);
          expect(buildSpy).not.toHaveBeenCalled();
          return;
        }
        const stopKind =
          fault.type === "missing" ? "adapter_error" : "source_unreachable";
        expect(first).toMatchObject({
          outcome: "failed",
          stopKind,
        });
        const holdCursor =
          first.nextCursor ?? panic("Expected an ordered Findok cursor");
        expect(JSON.parse(holdCursor)).toMatchObject({
          phase: "collect",
          offset: 1,
          collected: 1,
        });
        expect((await sourceState(sourceId)).cursor).toBe(holdCursor);
        expect(
          (await decisionRow(sourceId, prefix.dokumentId))?.fulltext,
        ).toBeTruthy();
        expect(await decisionRow(sourceId, blocked.dokumentId)).toBeUndefined();
        expect(await decisionRow(sourceId, suffix.dokumentId)).toBeUndefined();
        for (
          let attempt = 1;
          attempt < UNAVAILABLE_CYCLES_BEFORE_MARKING - 1;
          attempt++
        ) {
          expect(await run()).toMatchObject({
            outcome: "failed",
            nextCursor: holdCursor,
          });
        }
        expect(prefixReads).toBe(1);
        expect(buildSpy).not.toHaveBeenCalled();
        const threshold = await run();
        expect(buildSpy).toHaveBeenCalledTimes(1);
        expect(prefixReads).toBe(2);
        expect(
          requested.filter((path) => path.endsWith(`/${blocked.pathZip}`)),
        ).toHaveLength(UNAVAILABLE_CYCLES_BEFORE_MARKING);
        expect(
          requested.some((path) => path.endsWith(`/${suffix.pathZip}`)),
        ).toBe(false);
        expect(await decisionRow(sourceId, suffix.dokumentId)).toBeUndefined();
        if (canary === "healthy") {
          expect(threshold).toMatchObject({
            outcome: "completed",
            escalatedListingStopKind: stopKind,
          });
          const resume =
            threshold.nextCursor ?? panic("Expected a Findok resume cursor");
          expect(JSON.parse(resume)).toMatchObject({
            phase: "collect",
            offset: 2,
            collected: 2,
          });
          expect((await sourceState(sourceId)).cursor).toBe(resume);
          expect(await decisionRow(sourceId, blocked.dokumentId)).toMatchObject(
            {
              fulltext: null,
              metadata: {
                [READ_OUTCOME_METADATA_KEY]: {
                  type: "document-held",
                  stopKind,
                },
              },
            },
          );
        } else {
          expect(threshold).toMatchObject({
            outcome: "failed",
            stopKind: "source_unreachable",
            nextCursor: holdCursor,
          });
          expect((await sourceState(sourceId)).cursor).toBe(holdCursor);
          expect(
            await decisionRow(sourceId, blocked.dokumentId),
          ).toBeUndefined();
          expect(
            orderedDocumentHoldState((await sourceState(sourceId)).config),
          ).toMatchObject({
            documentId: blocked.dokumentId,
            canaryAttempted: true,
          });
          recoverBlocked = true;
        }
        const continued = await run();
        expect(continued.outcome).toBe("completed");
        expect(JSON.parse(continued.nextCursor ?? "null")).toMatchObject({
          phase: "verify",
          collected: 3,
        });
        expect(
          (await decisionRow(sourceId, suffix.dokumentId))?.fulltext,
        ).toBeTruthy();
        expect(prefixReads).toBe(2);
        expect(
          orderedDocumentHoldState((await sourceState(sourceId)).config),
        ).toBeUndefined();
        if (recoverBlocked) {
          expect(
            (await decisionRow(sourceId, blocked.dokumentId))?.fulltext,
          ).toBeTruthy();
        }
        const verified = await run();
        expect(verified.outcome).toBe("completed");
        expect(JSON.parse(verified.nextCursor ?? "null")).toMatchObject({
          phase: "collect",
          collected: 0,
        });
      } finally {
        pageSpy.mockRestore();
        buildSpy.mockRestore();
      }
    },
  );

  test.each([
    "refusal",
    "standard stand-in",
    "reconciliation discovery",
    "changed ordinary revision",
    "formex stand-in",
    "multi-variant outage",
    "historical stand-in",
    "healthy canary",
    "pending canary",
    "owned canary",
    "notice no-content",
    "formex no-content",
    "notice-only Formex canary",
    "stored notice-only canary",
    "refused Formex canary",
    "gone Formex canary",
    "served Formex canary",
  ] as const)(
    "an EU notice %s defers the listed variant under a bounded revision retry",
    withLogicalPublisherWaits(async (noticeFault) => {
      resetPublisherGateFixtures();
      const observedAt = new Date("2023-12-07T12:00:00Z");
      setSystemTime(observedAt);
      let binding: EcjSparqlBinding = EU_ECJ_BINDING;
      const nextDay = "2023-12-06";
      const sourceId = await crawlSource(
        ADAPTER_KEYS.EU_ECJ,
        binding.date.value,
      );
      const documentId = `${binding.celex.value}:en`;
      const fullDocument = await fixtureText(
        `eu-ecj/${binding.celex.value}.en.html.gz`,
        "parsers",
      );
      const historicalStandIn = noticeFault === "historical stand-in";
      const reconciliationOutage =
        noticeFault === "multi-variant outage" || historicalStandIn;
      let phase: "initial" | "next-date" | "reconciliation" =
        noticeFault === "reconciliation discovery" || reconciliationOutage
          ? "reconciliation"
          : "initial";
      let missingBinding = false;
      let fullyAnswered = false;
      let listingHasSecondManifestation = false;
      let recordingReconciliationCanary = false;
      let reconciliationRecovered = false;
      let publishDuringHold = false;
      const seedKnownCanary =
        noticeFault === "healthy canary" ||
        noticeFault === "pending canary" ||
        noticeFault === "owned canary" ||
        noticeFault === "notice-only Formex canary" ||
        noticeFault === "stored notice-only canary" ||
        noticeFault === "refused Formex canary" ||
        noticeFault === "gone Formex canary" ||
        noticeFault === "served Formex canary";
      const holdsFormex =
        noticeFault === "notice-only Formex canary" ||
        noticeFault === "stored notice-only canary" ||
        noticeFault === "refused Formex canary" ||
        noticeFault === "gone Formex canary" ||
        noticeFault === "served Formex canary";
      let seedingCanary = seedKnownCanary;
      let readingCanary = false;
      const secondBinding = {
        ...binding,
        celex: { ...binding.celex, value: "62022CJ0129" },
        ecli: { ...binding.ecli, value: "ECLI:EU:C:2023:952" },
      };
      const laterBinding = {
        ...binding,
        celex: { ...binding.celex, value: "62022CJ0130" },
        ecli: { ...binding.ecli, value: "ECLI:EU:C:2023:953" },
      };
      const freshBinding = {
        ...binding,
        celex: { ...binding.celex, value: "62022CJ0131" },
        ecli: { ...binding.ecli, value: "ECLI:EU:C:2023:954" },
        date: { ...binding.date, value: "2023-12-06" },
      };
      const notice = await fixtureText("eu-ecj-notice-en.xml.gz");
      const formex = await fixtureText(
        `eu-ecj/${binding.celex.value}.en.fmx.xml.gz`,
        "parsers",
      );
      const maintenance = () =>
        new Response("<html><body><h1>Przerwa techniczna</h1></body></html>", {
          headers: { "Content-Type": "text/html" },
        });
      if (noticeFault === "changed ordinary revision") {
        const payload = {
          celex: binding.celex.value,
          language: "EN",
          ecli: binding.ecli.value,
          date: binding.date.value,
          manifestations: [binding.manifestation.value],
        };
        await db.insert(caseLawReconciliationItems).values({
          id: createSafeId<"caseLawReconciliationItem">(),
          sourceId,
          identityKey: `document:${documentId}`,
          slice: "2023",
          payload,
          payloadHash: fingerprintReconciliationPayload(
            euEcjAdapter.reconciliation.revisionOf(payload),
          ),
          attempts: 2,
          nextAttemptAt: observedAt,
          lastError: "detail-unavailable",
          listingObservedAt: new Date("2023-12-06T12:00:00Z"),
        });
        listingHasSecondManifestation = true;
      }
      const requests: string[] = [];
      let noticeRequests = 0;
      const answerListing = (query: string) => {
        const targeted = query.includes("VALUES ?celex");
        if (
          reconciliationOutage &&
          (recordingReconciliationCanary || phase === "next-date")
        ) {
          requests.push(targeted ? "canary listing" : "listing");
          readingCanary = targeted || recordingReconciliationCanary;
          const bindings = [];
          if (readingCanary) {
            bindings.push(secondBinding);
          } else if (publishDuringHold && query.includes('"2023-12-06"')) {
            bindings.push(freshBinding);
          }
          return Response.json({ results: { bindings } });
        }
        if (seedKnownCanary) {
          readingCanary =
            seedingCanary || query.includes(secondBinding.celex.value);
          const targetedRead = readingCanary
            ? "canary listing"
            : "identity retry";
          requests.push(targeted ? targetedRead : "listing");
          return Response.json({
            results: {
              bindings: [readingCanary ? secondBinding : binding],
            },
          });
        }
        const reconciliationSurface = targeted
          ? "identity retry"
          : "month listing";
        requests.push(
          phase === "reconciliation" ? reconciliationSurface : "listing",
        );
        const emptyPage =
          (targeted && missingBinding) ||
          phase === "next-date" ||
          (phase === "reconciliation" &&
            !targeted &&
            !query.includes('"2023-12-01"'));
        if (reconciliationOutage && !emptyPage) {
          readingCanary = false;
          const selected = [laterBinding, freshBinding].find(({ celex }) =>
            query.includes(celex.value),
          );
          const listedPage = historicalStandIn
            ? [binding]
            : [binding, laterBinding];
          const bindings = targeted ? [selected ?? binding] : listedPage;
          return Response.json({ results: { bindings } });
        }
        return Response.json({
          results: {
            bindings: emptyPage
              ? []
              : [
                  binding,
                  ...(listingHasSecondManifestation
                    ? [
                        {
                          ...binding,
                          manifestation: {
                            ...binding.manifestation,
                            value: `${binding.manifestation.value}.1`,
                          },
                        },
                      ]
                    : []),
                ],
          },
        });
      };
      testFetchState.set(
        asFetchMock(
          async (input: string | URL | Request, init?: RequestInit) => {
            const { pathname } = new URL(
              input instanceof Request ? input.url : input,
            );
            if (pathname.endsWith("/sparql")) {
              const query =
                new URLSearchParams(
                  typeof init?.body === "string" ? init.body : "",
                ).get("query") ?? "";
              return answerListing(query);
            }
            if (pathname.includes("/resource/celex/")) {
              requests.push("notice");
              if (reconciliationOutage) {
                if (
                  !recordingReconciliationCanary &&
                  (!reconciliationRecovered ||
                    (historicalStandIn && !readingCanary))
                ) {
                  return maintenance();
                }
                const selected = [secondBinding, freshBinding].find(
                  ({ celex }) => pathname.endsWith(celex.value),
                );
                const listed = selected ?? binding;
                const xml = notice
                  .replaceAll(binding.celex.value, () => listed.celex.value)
                  .replaceAll(binding.ecli.value, () => listed.ecli.value);
                return new Response(xml, {
                  headers: { "Content-Type": "application/xml" },
                });
              }
              if (noticeFault === "notice no-content") {
                return new Response(null, { status: 204 });
              }
              if (holdsFormex) {
                let xml = readingCanary
                  ? notice
                      .replaceAll(
                        binding.celex.value,
                        () => secondBinding.celex.value,
                      )
                      .replaceAll(
                        binding.ecli.value,
                        () => secondBinding.ecli.value,
                      )
                  : notice;
                if (
                  readingCanary &&
                  (noticeFault === "stored notice-only canary" ||
                    (noticeFault === "notice-only Formex canary" &&
                      !seedingCanary))
                ) {
                  xml = xml.replaceAll("fmx4", "fixture-other-format");
                }
                return new Response(xml, {
                  headers: { "Content-Type": "application/xml" },
                });
              }
              if (seedKnownCanary) {
                const complete =
                  readingCanary &&
                  (seedingCanary || noticeFault === "healthy canary");
                return complete
                  ? new Response(
                      notice
                        .replaceAll(
                          binding.celex.value,
                          () => secondBinding.celex.value,
                        )
                        .replaceAll(
                          binding.ecli.value,
                          () => secondBinding.ecli.value,
                        ),
                      { headers: { "Content-Type": "application/xml" } },
                    )
                  : maintenance();
              }
              noticeRequests += 1;
              if (noticeFault === "standard stand-in") {
                return maintenance();
              }
              if (
                fullyAnswered ||
                noticeFault === "formex stand-in" ||
                noticeFault === "formex no-content"
              ) {
                return new Response(notice, {
                  headers: { "Content-Type": "application/xml" },
                });
              }
              return new Response(null, {
                status: 403,
                headers: { "Retry-After": "60" },
              });
            }
            if (pathname.endsWith("/DOC_1")) {
              requests.push("formex");
              if (readingCanary && !seedingCanary) {
                if (noticeFault === "refused Formex canary") {
                  return new Response(null, { status: 400 });
                }
                if (noticeFault === "gone Formex canary") {
                  return new Response(null, { status: 404 });
                }
              }
              if (noticeFault === "formex no-content") {
                return new Response(null, { status: 204 });
              }
              if (
                noticeFault === "formex stand-in" ||
                (holdsFormex && !readingCanary)
              ) {
                return maintenance();
              }
              return new Response(formex, {
                headers: { "Content-Type": "application/xml" },
              });
            }
            if (pathname.includes("/resource/cellar/")) {
              requests.push("manifestation");
              return new Response(
                noticeFault !== "reconciliation discovery" &&
                  noticeFault !== "formex stand-in" &&
                  noticeFault !== "formex no-content" &&
                  !holdsFormex &&
                  !(
                    reconciliationOutage &&
                    (reconciliationRecovered || publishDuringHold)
                  ) &&
                  !readingCanary
                  ? `<html><body><!--${" ".repeat(150)}--></body></html>`
                  : fullDocument,
                { headers: { "Content-Type": "application/xhtml+xml" } },
              );
            }
            return panic(`Unexpected EU fixture request ${pathname}`);
          },
        ),
      );
      const run = async () =>
        runSourceCycle(sourceId, {
          caseLawCorpus: {
            ...corpus,
            mode: "off",
          },
        });
      const queued = async () =>
        (
          await db
            .select()
            .from(caseLawReconciliationItems)
            .where(
              and(
                eq(caseLawReconciliationItems.sourceId, sourceId),
                eq(
                  caseLawReconciliationItems.identityKey,
                  `document:${documentId}`,
                ),
              ),
            )
        ).at(0) ?? panic("Expected the retained part retry");
      const reconcile = async (now: Date) =>
        await runReconciliationWorkUnit({
          publisherGate: getPublisherRequestGate(),
          adapterKey: ADAPTER_KEYS.EU_ECJ,
          sourceId,
          reconciliation: euEcjAdapter.reconciliation,
          reparseStoredRaw: euEcjAdapter.reparseStoredRaw,
          scopedDb,
          now: () => now,
          fetchDelayMs: 0,
          sleep: async () => {},
          sliceRetries: new Map(),
        });
      // Candidates take turns oldest attempt first, so a tip no turn has read
      // yet, or the history sweep, may walk before the due retries. A walk
      // reads listings only and writes or parks nothing; the due-retry turn
      // that follows is returned, its reads left for the caller to check.
      const reconcileDue = async (now: Date) => {
        for (let walks = 0; walks < 4; walks += 1) {
          // db-await-in-loop: one engine turn at a time, as the runner takes them
          const outcome = await reconcile(now);
          if (
            outcome.type !== "worked" ||
            outcome.summary.unit === "parked-retries"
          ) {
            return outcome;
          }
          expect(outcome.summary).toMatchObject({ written: 0, parked: 0 });
          expect(
            requests
              .splice(0)
              .filter((surface) => !surface.endsWith("listing")),
          ).toEqual([]);
        }
        return await reconcile(now);
      };
      const dueRetry = { type: "worked", summary: { unit: "parked-retries" } };
      if (
        noticeFault === "notice no-content" ||
        noticeFault === "formex no-content"
      ) {
        expect(await run()).toMatchObject({
          outcome: "completed",
          nextCursor: nextDay,
        });
        const reads = ["listing", "manifestation", "notice"];
        expect(requests.splice(0)).toEqual(
          noticeFault === "formex no-content" ? [...reads, "formex"] : reads,
        );
        expect(await queued()).toMatchObject({
          status: "parked",
          attempts: 1,
          lastError: RECONCILIATION_PART_RETRY.PENDING,
        });
        expect(await readPublisherCooldown("cellar-eu")).toBeNull();
        return;
      }
      const verifyCanary = async () => {
        expect(await run()).toMatchObject({
          outcome: "completed",
          nextCursor: nextDay,
        });
        expect(requests.splice(0)).toEqual([
          "listing",
          "manifestation",
          "notice",
          ...(noticeFault === "stored notice-only canary" ? [] : ["formex"]),
        ]);
        seedingCanary = false;
        const canaryDocumentId = `${secondBinding.celex.value}:en`;
        const storedCanary = await decisionRow(sourceId, canaryDocumentId);
        expect(storedCanary?.fulltext).toBeTruthy();
        const [rawArtifact] = await db
          .select({
            key: caseLawDecisions.sourceRawS3Key,
            presence: caseLawDecisions.sourceRawPartPresence,
          })
          .from(caseLawDecisions)
          .where(
            and(
              eq(caseLawDecisions.sourceId, sourceId),
              eq(caseLawDecisions.sourceDocumentId, canaryDocumentId),
            ),
          );
        expect(rawArtifact).toEqual({
          key: storedCanary?.sourceRawS3Key ?? null,
          presence: {
            notice: "present",
            formex:
              noticeFault === "stored notice-only canary"
                ? "absent"
                : "present",
          },
        });
        if (noticeFault === "owned canary") {
          await db.insert(caseLawReconciliationItems).values({
            id: createSafeId<"caseLawReconciliationItem">(),
            identityKey: `document:${canaryDocumentId}`,
            sourceId,
            slice: "2023",
            payload: { celex: secondBinding.celex.value, language: "EN" },
            status: "terminal",
            lastError: RECONCILIATION_PART_RETRY.EXHAUSTED,
            attempts: 3,
          });
        }

        await db
          .update(caseLawSources)
          .set({ syncCursor: binding.date.value })
          .where(eq(caseLawSources.id, sourceId));
        const heldReads = [
          "listing",
          "manifestation",
          "notice",
          ...(holdsFormex ? ["formex"] : []),
        ];
        for (const hours of [1, 2]) {
          setSystemTime(observedAt.getTime() + hours * 3_600_000);
          expect(await run()).toMatchObject({
            outcome: "failed",
            nextCursor: binding.date.value,
          });
          expect(requests.splice(0)).toEqual(heldReads);
        }
        const heldPrimary = await decisionRow(sourceId, documentId);
        setSystemTime(observedAt.getTime() + 3 * 3_600_000);
        if (
          noticeFault === "healthy canary" ||
          noticeFault === "served Formex canary"
        ) {
          expect(await run()).toMatchObject({
            outcome: "completed",
            nextCursor: nextDay,
          });
          expect(requests.splice(0)).toEqual([
            ...heldReads,
            "canary listing",
            "manifestation",
            "notice",
            "formex",
          ]);
          const settled = await decisionRow(sourceId, documentId);
          if (holdsFormex) {
            expect(heldPrimary?.fulltext).toBeTruthy();
            expect({
              fulltext: settled?.fulltext,
              documentAst: settled?.documentAst,
              sourceHash: settled?.sourceHash,
              sourceRawS3Key: settled?.sourceRawS3Key,
            }).toEqual({
              fulltext: heldPrimary?.fulltext,
              documentAst: heldPrimary?.documentAst,
              sourceHash: heldPrimary?.sourceHash,
              sourceRawS3Key: heldPrimary?.sourceRawS3Key,
            });
            expect(settled?.metadata).toMatchObject({
              _stellaPartialObservation: { detail: "secondary-pending" },
            });
          } else {
            expect(settled?.fulltext).toBeNull();
          }
          expect(await queued()).toMatchObject({
            status: "parked",
            attempts: 1,
            lastError: holdsFormex
              ? RECONCILIATION_PART_RETRY.FORMEX_ISOLATED
              : RECONCILIATION_PART_RETRY.NOTICE_ISOLATED,
          });
          if (!holdsFormex) {
            for (const attempt of [2, 3]) {
              const due =
                (await queued()).nextAttemptAt ??
                panic("Expected an isolated part retry");
              setSystemTime(due);
              expect(await reconcileDue(due)).toMatchObject(dueRetry);
              expect(requests.splice(0)).toEqual([
                "identity retry",
                "manifestation",
                "notice",
              ]);
              expect((await queued()).attempts).toBe(attempt);
            }
            expect(await queued()).toMatchObject({
              status: "terminal",
              attempts: 3,
              lastError: RECONCILIATION_PART_RETRY.EXHAUSTED,
            });
          }
        } else {
          expect(await run()).toMatchObject({
            outcome: "failed",
            nextCursor: binding.date.value,
          });
          expect(requests.splice(0)).toEqual(
            noticeFault === "owned canary" ||
              noticeFault === "stored notice-only canary"
              ? heldReads
              : [
                  ...heldReads,
                  "canary listing",
                  "manifestation",
                  "notice",
                  ...(["refused Formex canary", "gone Formex canary"].includes(
                    noticeFault,
                  )
                    ? ["formex"]
                    : []),
                ],
          );
          if (holdsFormex) {
            expect(
              (await decisionRow(sourceId, documentId))?.metadata,
            ).toMatchObject({
              _stellaPartialObservation: { detail: "secondary-pending" },
            });
          } else {
            expect(await decisionRow(sourceId, documentId)).toBeUndefined();
          }
        }
        expect(await decisionRow(sourceId, canaryDocumentId)).toStrictEqual(
          storedCanary,
        );
        if (
          noticeFault !== "healthy canary" &&
          noticeFault !== "served Formex canary"
        ) {
          expect(await queued()).toMatchObject({
            status: "parked",
            attempts: 0,
          });
          const saved = orderedDocumentHoldState(
            (await sourceState(sourceId)).config,
          );
          if (
            noticeFault === "notice-only Formex canary" ||
            noticeFault === "gone Formex canary"
          ) {
            expect(saved?.skippedCanaries).toMatchObject([
              {
                id: storedCanary?.id ?? panic("Expected recorded canary id"),
                reason: "removed",
              },
            ]);
          }
          if (noticeFault === "stored notice-only canary") {
            expect(saved?.skippedCanaries).toBeUndefined();
          }
          if (noticeFault === "refused Formex canary") {
            expect(saved?.skippedCanaries).toBeUndefined();
            expect(saved?.canaryAttempted).toBe(true);
          }
          setSystemTime(observedAt.getTime() + 4 * 3_600_000);
          expect(await run()).toMatchObject({
            outcome: "failed",
            nextCursor: binding.date.value,
          });
          expect(requests.splice(0)).toEqual(heldReads);
        }
      };
      const verifyReconciliationOutage = async () => {
        recordingReconciliationCanary = true;
        expect(await run()).toMatchObject({
          outcome: "completed",
          nextCursor: nextDay,
        });
        expect(requests.splice(0)).toEqual([
          "listing",
          "manifestation",
          "notice",
          "formex",
        ]);
        recordingReconciliationCanary = false;
        const publicationDate = "2023-12-07";
        await db
          .update(caseLawSources)
          .set({ syncCursor: publicationDate })
          .where(eq(caseLawSources.id, sourceId));
        // The tip walk lists its months and owes the listed variants without
        // reading them.
        expect(await reconcile(observedAt)).toMatchObject({
          type: "worked",
          summary: {
            unit: "slice",
            scheduled: historicalStandIn ? 1 : 2,
            written: 0,
            parked: 0,
            deferred: 0,
          },
        });
        expect(requests.splice(0)).toEqual(
          Array.from({ length: 24 }, () => "month listing"),
        );
        // The due-retry turn, never taken before, goes next.
        const first = await reconcile(observedAt);
        expect(first).toMatchObject({
          type: "worked",
          summary: {
            unit: "parked-retries",
            parked: historicalStandIn ? 1 : 2,
            deferred: 0,
          },
        });
        expect(requests.splice(0)).toEqual([
          "identity retry",
          "manifestation",
          "notice",
          ...(historicalStandIn ? [] : ["identity retry", "manifestation"]),
        ]);
        expect(
          orderedDocumentHoldState((await sourceState(sourceId)).config),
        ).toMatchObject({
          origin: "reconciliation",
          documentId,
          canaryPart: "notice",
        });
        expect((await sourceState(sourceId)).cursor).toBe(publicationDate);
        if (historicalStandIn) {
          reconciliationRecovered = true;
          for (
            let provenCycles = 1;
            provenCycles <= UNAVAILABLE_CYCLES_BEFORE_MARKING;
            provenCycles++
          ) {
            phase = "next-date";
            expect(await run()).toMatchObject({
              outcome: "completed",
              nextCursor: publicationDate,
            });
            expect(requests.splice(0)).toEqual([
              "canary listing",
              "manifestation",
              "notice",
              "formex",
              "listing",
            ]);
            expect(
              orderedDocumentHoldState((await sourceState(sourceId)).config),
            ).toBeUndefined();
            const settled = await queued();
            const firstIsolatedAttempt =
              provenCycles === UNAVAILABLE_CYCLES_BEFORE_MARKING;
            expect(settled.attempts).toBe(firstIsolatedAttempt ? 1 : 0);
            phase = "reconciliation";
            const next =
              settled.nextAttemptAt ??
              panic("Expected the historical row to remain due");
            setSystemTime(next);
            if (!firstIsolatedAttempt) {
              expect(await reconcileDue(next)).toMatchObject(dueRetry);
              expect(requests.splice(0)).toEqual([
                "identity retry",
                "manifestation",
                "notice",
              ]);
              expect(
                orderedDocumentHoldState((await sourceState(sourceId)).config),
              ).toMatchObject({
                origin: "reconciliation",
                canaryPart: "notice",
              });
            }
          }
          for (const attempt of [2, 3]) {
            const due =
              (await queued()).nextAttemptAt ??
              panic("Expected an isolated attempt");
            setSystemTime(due);
            expect(await reconcileDue(due)).toMatchObject(dueRetry);
            expect(requests.splice(0)).toEqual([
              "identity retry",
              "manifestation",
              "notice",
            ]);
            expect((await queued()).attempts).toBe(attempt);
          }
          expect(await queued()).toMatchObject({
            status: "terminal",
            lastError: RECONCILIATION_PART_RETRY.EXHAUSTED,
          });
          return;
        }
        phase = "next-date";
        expect(await run()).toMatchObject({
          outcome: "completed",
          nextCursor: publicationDate,
        });
        expect(requests.splice(0)).toEqual([
          "canary listing",
          "manifestation",
          "notice",
          "listing",
        ]);
        const canaryDue = observedAt.getTime() + 6 * 3_600_000;
        expect(
          orderedDocumentHoldState((await sourceState(sourceId)).config),
        ).toMatchObject({
          canaryAttempted: true,
          nextCanaryAt: new Date(canaryDue).toISOString(),
        });
        const monthListings = (count: number) =>
          Array.from({ length: count }, () => "month listing");
        phase = "reconciliation";
        for (const hours of [1, 4]) {
          const later = new Date(observedAt.getTime() + hours * 3_600_000);
          setSystemTime(later);
          expect((await reconcile(later)).type).toBe("worked");
          expect(requests.splice(0)).toEqual(monthListings(24));
          expect(await queued()).toMatchObject({
            status: "parked",
            attempts: 0,
            waitingOnPartHold: expect.any(String),
          });
        }
        phase = "next-date";
        publishDuringHold = true;
        await db
          .update(caseLawSources)
          .set({ syncCursor: freshBinding.date.value })
          .where(eq(caseLawSources.id, sourceId));
        setSystemTime(canaryDue - 1);
        expect(await run()).toMatchObject({
          outcome: "completed",
          nextCursor: publicationDate,
        });
        expect(requests.splice(0)).toEqual(["listing", "manifestation"]);
        const freshId = `${freshBinding.celex.value}:en`;
        const fresh = await decisionRow(sourceId, freshId);
        expect(fresh?.fulltext).toBeTruthy();
        expect(fresh?.metadata).toMatchObject({
          _stellaPartialObservation: { detail: "secondary-pending" },
        });
        expect(await countReconciliationItems(scopedDb, sourceId)).toEqual({
          parked: 3,
          owed: 0,
          terminal: 0,
        });
        phase = "reconciliation";
        expect((await reconcile(new Date(canaryDue - 1))).type).toBe("worked");
        expect(requests.splice(0)).toEqual(monthListings(24));
        phase = "next-date";
        publishDuringHold = false;
        reconciliationRecovered = true;
        setSystemTime(canaryDue);
        expect(await run()).toMatchObject({
          outcome: "completed",
          nextCursor: publicationDate,
        });
        expect(requests.splice(0)).toEqual([
          "canary listing",
          "manifestation",
          "notice",
          "formex",
          "listing",
        ]);
        expect(
          orderedDocumentHoldState((await sourceState(sourceId)).config),
        ).toBeUndefined();
        expect((await sourceState(sourceId)).cursor).toBe(publicationDate);
        phase = "reconciliation";
        expect(await reconcileDue(new Date(canaryDue))).toMatchObject(dueRetry);
        expect(requests.splice(0)).toEqual([
          "identity retry",
          "manifestation",
          "notice",
          "formex",
          "identity retry",
          "manifestation",
          "notice",
          "formex",
          "identity retry",
          "manifestation",
          "notice",
          "formex",
        ]);
        expect(await decisionRow(sourceId, documentId)).toMatchObject({
          sourceDocumentId: documentId,
        });
        const completedFresh = await decisionRow(sourceId, freshId);
        expect(completedFresh?.fulltext).toBe(fresh?.fulltext);
        expect(
          completedFresh?.metadata?.["_stellaPartialObservation"],
        ).toBeUndefined();
        expect(await countReconciliationItems(scopedDb, sourceId)).toEqual({
          parked: 0,
          owed: 0,
          terminal: 0,
        });
      };
      if (seedKnownCanary) {
        await verifyCanary();
        return;
      }
      if (reconciliationOutage) {
        await verifyReconciliationOutage();
        return;
      }
      if (noticeFault === "reconciliation discovery") {
        expect(await decisionRow(sourceId, documentId)).toBeUndefined();
        // The tip walk lists its months (the initial tip scans two annual
        // slices of twelve months each) and owes the listed variant without
        // reading it.
        expect(await reconcile(observedAt)).toMatchObject({
          type: "worked",
          summary: { unit: "slice", scheduled: 1, written: 0, parked: 0 },
        });
        expect(requests.splice(0)).toEqual(
          Array.from({ length: 24 }, () => "month listing"),
        );
        expect(await decisionRow(sourceId, documentId)).toBeUndefined();
        // The due-retry turn, never taken before, goes next.
        expect(await reconcile(observedAt)).toMatchObject(dueRetry);
        expect(requests.splice(0)).toEqual([
          "identity retry",
          "manifestation",
          "notice",
        ]);
        const primary =
          (await decisionRow(sourceId, documentId)) ??
          panic("Expected reconciliation to retain the usable primary");
        expect(primary.fulltext).toBeString();
        expect(primary.fulltext?.length).toBeGreaterThan(0);
        expect(primary.metadata).toMatchObject({
          _stellaPartialObservation: { detail: "secondary-pending" },
        });
        expect(await queued()).toMatchObject({
          status: "parked",
          attempts: 1,
          lastError: RECONCILIATION_PART_RETRY.PENDING,
        });
        const due =
          (await queued()).nextAttemptAt ??
          panic("Expected the next part retry");
        setSystemTime(due);
        missingBinding = true;
        expect(await reconcileDue(due)).toMatchObject(dueRetry);
        expect(requests.splice(0)).toEqual(["identity retry"]);
        expect(await readPublisherCooldown("cellar-eu")).toBeNull();
        expect(await queued()).toMatchObject({
          status: "parked",
          attempts: 1,
          lastError: RECONCILIATION_PART_RETRY.PENDING,
        });
        const secondDue =
          (await queued()).nextAttemptAt ??
          panic("Expected the second part attempt");
        setSystemTime(secondDue);
        missingBinding = false;
        expect(await reconcileDue(secondDue)).toMatchObject(dueRetry);
        expect(requests.splice(0)).toEqual([
          "identity retry",
          "manifestation",
          "notice",
        ]);
        expect(await queued()).toMatchObject({
          status: "parked",
          attempts: 2,
          lastError: RECONCILIATION_PART_RETRY.PENDING,
        });
        const thirdDue =
          (await queued()).nextAttemptAt ??
          panic("Expected the third part attempt");
        setSystemTime(thirdDue);
        fullyAnswered = true;
        // A newer writer owns the primary, but its mirror is still pending.
        // The real writer returns RETRYABLE when this full read loses that fence.
        await db
          .update(caseLawDecisions)
          .set({
            sourceObservationOrder: 100n,
            corpusMirrorStatus: CASE_LAW_CORPUS_MIRROR_STATUS.PENDING,
          })
          .where(eq(caseLawDecisions.id, primary.id));
        expect(await reconcileDue(thirdDue)).toMatchObject(dueRetry);
        expect(requests.splice(0)).toEqual([
          "identity retry",
          "manifestation",
          "notice",
          "formex",
        ]);
        expect(await queued()).toMatchObject({
          status: "parked",
          attempts: 2,
          lastError: RECONCILIATION_PART_RETRY.PENDING,
        });
        expect((await decisionRow(sourceId, documentId))?.fulltext).toBe(
          primary.fulltext,
        );
        return;
      }
      if (
        noticeFault === "standard stand-in" ||
        noticeFault === "formex stand-in"
      ) {
        expect(await run()).toMatchObject({
          outcome: "failed",
          nextCursor: binding.date.value,
          stopKind: "source_unreachable",
        });
        expect(requests.splice(0)).toEqual(
          noticeFault === "standard stand-in"
            ? ["listing", "manifestation", "notice"]
            : ["listing", "manifestation", "notice", "formex"],
        );
        expect(await readPublisherCooldown("cellar-eu")).toBeNull();
        expect(await queued()).toMatchObject({
          status: "parked",
          attempts: 0,
          lastError: RECONCILIATION_PART_RETRY.HELD,
        });
        if (noticeFault === "formex stand-in") {
          const primary = await decisionRow(sourceId, documentId);
          expect(primary?.fulltext).toBeTruthy();
          expect(primary?.metadata).toMatchObject({
            _stellaPartialObservation: { detail: "secondary-pending" },
          });
          return;
        }
        // The same outage lasts beyond both part-backoff rungs.
        for (const hours of [1, 4, 8]) {
          setSystemTime(observedAt.getTime() + hours * 3_600_000);
          expect(await run()).toMatchObject({
            outcome: "failed",
            nextCursor: binding.date.value,
          });
          expect(requests.splice(0)).toEqual([
            "listing",
            "manifestation",
            "notice",
          ]);
          expect(await queued()).toMatchObject({
            status: "parked",
            attempts: 0,
          });
        }
        expect(await countReconciliationItems(scopedDb, sourceId)).toEqual({
          parked: 1,
          owed: 0,
          terminal: 0,
        });
        expect(await decisionRow(sourceId, documentId)).toBeUndefined();
        return;
      }
      expect(await run()).toMatchObject({
        outcome: "completed",
        nextCursor: nextDay,
      });
      expect(requests.splice(0)).toEqual([
        "listing",
        "manifestation",
        "notice",
      ]);
      const initial =
        (await decisionRow(sourceId, documentId)) ??
        panic("Expected the deferred EU listing");
      expect(initial.fulltext).toBeNull();
      expect(initial.metadata?.[READ_OUTCOME_METADATA_KEY]).toMatchObject({
        scope: "part",
        type: "unavailable",
        consecutiveCycles: 1,
      });
      expect(await queued()).toMatchObject({
        status: "parked",
        attempts: 1,
        lastError: RECONCILIATION_PART_RETRY.PENDING,
      });
      const cooldown = await readPublisherCooldown("cellar-eu");
      if (noticeFault === "changed ordinary revision") {
        expect(await queued()).toMatchObject({
          status: "parked",
          attempts: 1,
          payload: {
            manifestations: [
              binding.manifestation.value,
              `${binding.manifestation.value}.1`,
            ],
          },
        });
        expect(noticeRequests).toBe(1);
        return;
      }
      if (cooldown === null) {
        panic("Expected the refused notice to park the gate");
      }
      phase = "next-date";
      setSystemTime(cooldown - 1);
      expect(await run()).toMatchObject({
        outcome: "failed",
        stopKind: "publisher_refusal",
        nextCursor: nextDay,
      });
      expect(requests).toEqual([]);
      setSystemTime(cooldown);
      expect(await run()).toMatchObject({
        outcome: "completed",
        nextCursor: "2023-12-07",
      });
      expect(requests.splice(0)).toEqual(["listing"]);

      phase = "reconciliation";
      for (
        let attempt = 2;
        attempt <= UNAVAILABLE_CYCLES_BEFORE_MARKING;
        attempt += 1
      ) {
        const due =
          (await queued()).nextAttemptAt ??
          panic("Expected a retry deadline before exhaustion");
        setSystemTime(due);
        const retry = await reconcileDue(due);
        expect(retry).toMatchObject(dueRetry);
        const sent = requests.splice(0);
        expect(sent).toEqual(["identity retry", "manifestation", "notice"]);
        expect(sent.filter((surface) => surface === "notice")).toHaveLength(1);
        expect((await queued()).attempts).toBe(attempt);
        expect(await readPublisherCooldown("cellar-eu")).toBe(
          due.getTime() + 60_000,
        );
      }
      expect(await queued()).toMatchObject({
        status: "terminal",
        attempts: 3,
        nextAttemptAt: null,
        lastError: RECONCILIATION_PART_RETRY.EXHAUSTED,
      });
      expect(await countReconciliationItems(scopedDb, sourceId)).toEqual({
        parked: 0,
        owed: 0,
        terminal: 1,
      });
      expect(await decisionRow(sourceId, documentId)).toStrictEqual(initial);
      expect(noticeRequests).toBe(3);

      const retryDeadline =
        (await readPublisherCooldown("cellar-eu")) ??
        panic("Expected the last actual refusal cooldown");
      setSystemTime(retryDeadline);
      phase = "initial";
      const relist = async () => {
        await db
          .update(caseLawSources)
          .set({ syncCursor: binding.date.value })
          .where(eq(caseLawSources.id, sourceId));
        expect(await run()).toMatchObject({
          outcome: "completed",
          nextCursor: nextDay,
        });
        expect(requests.splice(0)).toEqual(["listing"]);
        expect(await readPublisherCooldown("cellar-eu")).toBeNull();
      };
      await relist();
      expect(await queued()).toMatchObject({
        status: "terminal",
        attempts: 3,
        nextAttemptAt: null,
      });
      binding = {
        ...binding,
        manifestation: {
          ...binding.manifestation,
          value: `${binding.manifestation.value}.1`,
        },
      };
      await relist();
      expect(await queued()).toMatchObject({
        status: "parked",
        attempts: 0,
        nextAttemptAt: new Date(retryDeadline),
        lastError: RECONCILIATION_PART_RETRY.PENDING,
      });
      expect(noticeRequests).toBe(3);
    }),
  );

  test.each(["reconciliation", "unchanged decision"] as const)(
    "a refused EU notice parks an identity with an unstated court until recovery by %s",
    async (recovery) => {
      resetPublisherGateFixtures();
      setSystemTime(new Date("2023-12-07T12:00:00Z"));
      // Synthetic identity on the recorded listing, XHTML and notice shapes.
      // Only the notice names a court the adapter can map.
      const recorded = EU_ECJ_BINDING;
      const binding = {
        ...recorded,
        celex: { ...recorded.celex, value: "62022XX0128" },
        ecli: { ...recorded.ecli, value: "ECLI:EU:X:2023:901" },
      };
      const sourceId = await crawlSource(
        ADAPTER_KEYS.EU_ECJ,
        binding.date.value,
      );
      const documentId = `${binding.celex.value}:en`;
      const document = await fixtureText(
        `eu-ecj/${recorded.celex.value}.en.html.gz`,
        "parsers",
      );
      const notice = (await fixtureText("eu-ecj-notice-en.xml.gz"))
        .replaceAll(recorded.celex.value, () => binding.celex.value)
        .replaceAll(recorded.ecli.value, () => binding.ecli.value);
      let noticeAvailable = recovery === "unchanged decision";
      let reconciling = false;
      const requests: string[] = [];
      testFetchState.set(
        asFetchMock(async (input, init) => {
          const { pathname } = new URL(
            input instanceof Request ? input.url : input,
          );
          if (pathname.endsWith("/sparql")) {
            const query =
              new URLSearchParams(
                typeof init?.body === "string" ? init.body : "",
              ).get("query") ?? "";
            requests.push(
              query.includes("VALUES ?celex") ? "identity retry" : "listing",
            );
            const include =
              !reconciling ||
              query.includes("VALUES ?celex") ||
              query.includes('"2023-12-01"');
            return Response.json({
              results: { bindings: include ? [binding] : [] },
            });
          }
          if (pathname.includes("/resource/celex/")) {
            requests.push("notice");
            return noticeAvailable
              ? new Response(notice, {
                  headers: { "Content-Type": "application/xml" },
                })
              : new Response(null, {
                  status: 403,
                  headers: { "Retry-After": "60" },
                });
          }
          if (pathname.endsWith("/DOC_1")) {
            requests.push("formex");
            return new Response(null, { status: 404 });
          }
          if (pathname.includes("/resource/cellar/")) {
            requests.push("manifestation");
            return new Response(document, {
              headers: { "Content-Type": "application/xhtml+xml" },
            });
          }
          return panic(`Unexpected EU fixture request ${pathname}`);
        }),
      );
      const evidence = async () =>
        await db
          .select()
          .from(caseLawIngestionFailureEvidence)
          .where(
            and(
              eq(caseLawIngestionFailureEvidence.sourceId, sourceId),
              eq(caseLawIngestionFailureEvidence.sourceDocumentId, documentId),
            ),
          );
      const run = async () =>
        await runSourceCycle(sourceId, {
          caseLawCorpus: {
            ...corpus,
            mode: "off",
          },
        });
      const revisitDate = async () =>
        await db
          .update(caseLawSources)
          .set({ syncCursor: binding.date.value })
          .where(eq(caseLawSources.id, sourceId));
      const cleanRequests = ["listing", "manifestation", "notice", "formex"];
      if (recovery === "unchanged decision") {
        expect((await run()).outcome).toBe("completed");
        expect(requests.splice(0)).toEqual(cleanRequests);
        await revisitDate();
        noticeAvailable = false;
      }
      const before = await decisionRow(sourceId, documentId);
      expect(await run()).toMatchObject({
        outcome: "completed",
        nextCursor: "2023-12-06",
      });
      expect(requests.splice(0)).toEqual([
        "listing",
        "manifestation",
        "notice",
      ]);
      expect(await decisionRow(sourceId, documentId)).toEqual(before);
      const parked = await evidence();
      expect(parked.map(({ errorType }) => errorType)).toEqual([
        INGESTION_PARK_KIND.UNREAD_DETAIL,
      ]);
      expect(parked[0]?.payload).toContain(binding.celex.value);
      expect(parked[0]?.payload).toContain(binding.manifestation.value);
      const due =
        (
          await db
            .select({ next: caseLawReconciliationItems.nextAttemptAt })
            .from(caseLawReconciliationItems)
            .where(eq(caseLawReconciliationItems.sourceId, sourceId))
        ).at(0)?.next ?? panic("Expected the retained notice retry");
      setSystemTime(due);
      noticeAvailable = true;
      const unread = parked.at(0) ?? panic("Expected the retained listing");
      const unrelated = {
        ...unread,
        errorType: INGESTION_PARK_KIND.FOREIGN_OWNER,
      };
      if (recovery === "unchanged decision") {
        await db.insert(caseLawIngestionFailureEvidence).values(unrelated);
      }
      reconciling = true;
      const retry = await runReconciliationWorkUnit({
        publisherGate: getPublisherRequestGate(),
        adapterKey: ADAPTER_KEYS.EU_ECJ,
        sourceId,
        reconciliation: euEcjAdapter.reconciliation,
        reparseStoredRaw: euEcjAdapter.reparseStoredRaw,
        scopedDb,
        now: () => due,
        fetchDelayMs: 0,
        sleep: async () => {},
        sliceRetries: new Map(),
      });
      expect(retry.type).toBe("worked");
      expect(requests).toEqual([
        "identity retry",
        "manifestation",
        "notice",
        "formex",
      ]);
      if (recovery === "unchanged decision") {
        const existing =
          before ?? panic("Expected the previously written decision");
        expect(await decisionRow(sourceId, documentId)).toStrictEqual({
          ...existing,
          sourceObservationOrder: 3n,
          sourceObservedAt: due,
        });
        expect(await evidence()).toEqual([unrelated]);
        return;
      }
      expect(before).toBeUndefined();
      const completed = await decisionRow(sourceId, documentId);
      expect(completed?.court).toBe("Court of Justice");
      expect(completed?.fulltext).toBeTruthy();
      expect(await evidence()).toEqual([]);
    },
  );

  test("an own collection row takes its alias and its publisher identity in one lock statement", async () => {
    const sourceId = await crawlSource(ADAPTER_KEYS.CZ_NS_SBIRKA);
    const postId = "19679";
    const alias = "10001";
    const decision = buildCzNsSbirkaDecision({
      postId,
      detailHtml: czNsSbirkaRecordedPage(postId),
    });
    if (decision === null) {
      panic("The recorded collection entry must build a decision");
    }
    const locks: unknown[][] = [];
    const loggedDb = drizzle({
      client,
      relations: { ...relations, ...authRelationsPart },
      logger: {
        logQuery(query, params) {
          if (
            query.includes("pg_advisory_xact_lock") &&
            params[0] === CASE_LAW_LOCK_NAMESPACE.sourceIdentity
          ) {
            locks.push(
              params.filter(
                (param) =>
                  typeof param === "string" && param.startsWith(`${sourceId}:`),
              ),
            );
          }
        },
      },
    });
    const loggedScopedDb: ScopedDb = async (callback) =>
      await loggedDb.transaction(async (tx) => {
        await tx.execute(sql`SET LOCAL ROLE stella_ingestion`);
        return await callback(testTransaction(tx));
      });
    const written = await processDecision({
      sourceId,
      scopedDb: loggedScopedDb,
      input: { ...decision, sourceDocumentIdAliases: [alias] },
      observationOrder: 1n,
      observedAt: new Date(createTestClock().now()),
      corpus: { ...corpus, mode: "off" },
    });
    expect(written.unwrap().inserted).toBe(true);
    const identities = [`${sourceId}:${alias}`, `${sourceId}:${postId}`];
    expect(locks).toEqual([identities, identities, identities, identities]);
  });

  const paragraph =
    "Nejvyšší soud rozhodl o podaném dovolání. Soud prvního stupně rozsudkem zamítl žalobu a odvolací soud jeho rozsudek potvrdil.";
  const webDocument = `<html><body><font face="Times New Roman">${paragraph}</font></body></html>`;
  const printDocument = `<html><body><table id="box-table-a"><tr><td>Soud:</td><td>Nejvyšší soud</td></tr></table><p align="center">USNESENÍ</p><p>${paragraph}</p></body></html>`;
  // Exhaust the six orders of built, unread and refused, plus the minimal
  // unread/refused pair. Each turn reacquires the source from its checkpoint.
  test.each(["UR", "BUR", "BRU", "UBR", "URB", "RBU", "RUB"])(
    "CZ NS settles every prefix before advancing across %s",
    withLogicalPublisherWaits(async (order: string) => {
      resetPublisherGateFixtures();
      const rows = Array.from(order, (kind, index) => ({
        kind,
        unid: `0123456789ABCDEF0123456789ABCDE${index}`,
        docket: `22 Cdo ${1001 + index}/2026`,
      }));
      let served = false;
      testFetchState.set(
        asFetchMock(async (input: string | URL | Request) => {
          const url = new URL(input instanceof Request ? input.url : input);
          if (url.searchParams.has("ReadViewEntries")) {
            const start = Number(url.searchParams.get("Start"));
            return Response.json({
              "@toplevelentries": String(rows.length),
              viewentry: rows.slice(start - 1).map((row) => ({
                "@unid": row.unid,
                entrydata: [{ "@name": "znacka", text: { "0": row.docket } }],
              })),
            });
          }
          const row =
            rows.find((entry) => url.pathname.endsWith(entry.unid)) ??
            panic("Unknown CZ NS document");
          const print = url.pathname.includes("/WebPrint/");
          if (row.kind === "U" && print) {
            return new Response("", { status: 503 });
          }
          if (row.kind === "R" && !served) {
            return new Response("<html><body>Dočasná odstávka</body></html>");
          }
          return new Response(print ? printDocument : webDocument);
        }),
      );
      const sourceId = await crawlSource(ADAPTER_KEYS.CZ_NS, "1");
      const refusal = order.indexOf("R");
      const unread = order.indexOf("U");
      for (let turn = 0; turn < UNAVAILABLE_CYCLES_BEFORE_MARKING + 2; turn++) {
        // db-await-in-loop: one independently leased attempt
        await runSourceCycle(sourceId, { caseLawCorpus: postgresOnly });
        // db-await-in-loop: read the committed cursor and hold
        const state = await sourceState(sourceId);
        const passed = Number(state.cursor) - 1;
        const hold = orderedDocumentHoldState(state.config);
        // db-await-in-loop: every crossed position needs its own durable row
        const stored = await db
          .select()
          .from(caseLawDecisions)
          .where(eq(caseLawDecisions.sourceId, sourceId));
        for (const [index, row] of rows.entries()) {
          const decision = stored.find(
            (record) => record.sourceDocumentId === row.unid,
          );
          if (index < passed || (row.kind === "B" && index < refusal)) {
            expect(decision).toBeDefined();
            if (row.kind === "U") {
              expect(
                decision?.metadata?.[READ_OUTCOME_METADATA_KEY],
              ).toMatchObject({ type: "unavailable" });
            } else {
              expect(decision?.fulltext).toBeTruthy();
            }
          }
        }
        if (
          !served &&
          unread < refusal &&
          turn < UNAVAILABLE_CYCLES_BEFORE_MARKING
        ) {
          expect(hold).toBeUndefined();
          expect(passed).toBe(
            turn + 1 < UNAVAILABLE_CYCLES_BEFORE_MARKING ? 0 : refusal,
          );
        } else if (!served) {
          expect(passed).toBe(refusal);
          expect(hold?.documentId).toBe(rows[refusal]?.unid);
          served = true;
        }
        if (passed === rows.length) {
          break;
        }
      }
      expect(served).toBe(true);
      expect((await sourceState(sourceId)).cursor).toBe(
        String(rows.length + 1),
      );
    }),
  );

  test.each(["served", "refused"] as const)(
    "CZ NS holds the document cursor when the stored canary is %s",
    async (canary) => {
      resetPublisherGateFixtures();
      const prefix = {
        unid: "0123456789ABCDEF0123456789ABCDE1",
        caseNumber: "22 Cdo 1001/2026",
      };
      const blocked = {
        unid: "D4CD5035BC65D179C1257A4E0066A9A2",
        caseNumber: "29 Odo 231/2002",
      };
      const suffix = {
        unid: "0123456789ABCDEF0123456789ABCDE3",
        caseNumber: "22 Cdo 1003/2026",
      };
      const rows = [prefix, blocked, suffix];
      const dayListing = await fixtureText(
        "cz-ns-docket-29-odo-231-2002.html.gz",
      );
      const detail = await fixtureText("cz-ns-29-odo-231-2002.web.html.gz");
      const print = await fixtureText(
        "cz-ns-29-odo-231-2002.print.html.gz",
        "parsers",
      );
      const requests: string[] = [];
      let prefixDetails = 0;
      let recovered = false;
      testFetchState.set(
        asFetchMock(async (input: string | URL | Request) => {
          const url = new URL(input instanceof Request ? input.url : input);
          if (url.searchParams.has("ReadViewEntries")) {
            const start = Number(url.searchParams.get("Start"));
            expect(start).toBeGreaterThanOrEqual(1);
            requests.push(`start:${start}`);
            return Response.json({
              "@toplevelentries": "3",
              viewentry: rows.slice(start - 1).map(({ unid, caseNumber }) => ({
                "@unid": unid,
                entrydata: [{ "@name": "znacka", text: { "0": caseNumber } }],
              })),
            });
          }
          if (url.searchParams.has("SearchView")) {
            expect(url.searchParams.get("Query")).toContain(
              "datum_predani_na_web",
            );
            requests.push("day");
            return new Response(dayListing);
          }
          const [, part, unid] =
            /\/(WebSearch|WebPrint)\/([A-Fa-f0-9]+)$/u.exec(url.pathname) ?? [];
          if (part === undefined || unid === undefined) {
            panic(`Unexpected CZ NS fixture request ${url.pathname}`);
          }
          requests.push(`${part}:${unid}`);
          if (
            part === "WebSearch" &&
            unid === prefix.unid &&
            ++prefixDetails > 1 &&
            canary === "refused"
          ) {
            return new Response(null, {
              headers: { "cf-mitigated": "challenge" },
            });
          }
          if (unid === blocked.unid) {
            if (!recovered) {
              expect(part).toBe("WebSearch");
              return new Response("<html><body>Dočasná odstávka</body></html>");
            }
            return new Response(part === "WebSearch" ? detail : print);
          }
          expect([prefix.unid, suffix.unid]).toContain(unid);
          return new Response(
            part === "WebSearch" ? webDocument : printDocument,
          );
        }),
      );
      const sourceId = await crawlSource(ADAPTER_KEYS.CZ_NS, "1");
      const run = async () =>
        await runSourceCycle(sourceId, {
          caseLawCorpus: {
            ...corpus,
            mode: "off",
          },
        });
      const detailOf = ({ unid }: { unid: string }) => `WebSearch:${unid}`;
      const printOf = ({ unid }: { unid: string }) => `WebPrint:${unid}`;
      const trace = () => requests.splice(0);
      try {
        expect(await run()).toMatchObject({
          outcome: "failed",
          stopKind: "source_unreachable",
          nextCursor: "2",
        });
        expect(trace()).toEqual([
          "start:1",
          detailOf(prefix),
          printOf(prefix),
          detailOf(blocked),
        ]);
        const storedPrefix = await decisionRow(sourceId, prefix.unid);
        expect(storedPrefix?.fulltext).toBeTruthy();
        expect(await decisionRow(sourceId, blocked.unid)).toBeUndefined();
        expect(await decisionRow(sourceId, suffix.unid)).toBeUndefined();
        for (
          let attempt = 1;
          attempt < UNAVAILABLE_CYCLES_BEFORE_MARKING - 1;
          attempt++
        ) {
          expect(await run()).toMatchObject({
            outcome: "failed",
            stopKind: "source_unreachable",
            nextCursor: "2",
          });
          expect(trace()).toEqual(["start:2", detailOf(blocked)]);
        }
        const threshold = await run();
        expect(trace()).toEqual([
          "start:2",
          detailOf(blocked),
          detailOf(prefix),
          ...(canary === "served" ? [printOf(prefix)] : []),
        ]);
        expect(await decisionRow(sourceId, prefix.unid)).toEqual(storedPrefix);
        expect(await decisionRow(sourceId, suffix.unid)).toBeUndefined();
        recovered = true;
        if (canary === "refused") {
          expect(threshold).toMatchObject({
            outcome: "failed",
            stopKind: "publisher_refusal",
            nextCursor: "2",
          });
          expect((await sourceState(sourceId)).cursor).toBe("2");
          expect(await decisionRow(sourceId, blocked.unid)).toBeUndefined();
          expect(
            orderedDocumentHoldState((await sourceState(sourceId)).config),
          ).toMatchObject({ documentId: blocked.unid, canaryAttempted: true });
          resetPublisherGateFixtures();
          expect(await run()).toMatchObject({
            outcome: "completed",
            nextCursor: "4",
          });
          expect(trace()).toEqual([
            "start:2",
            detailOf(blocked),
            printOf(blocked),
            detailOf(suffix),
            printOf(suffix),
          ]);
          expect(
            (await decisionRow(sourceId, blocked.unid))?.fulltext,
          ).toBeTruthy();
          return;
        }
        expect(threshold).toMatchObject({
          outcome: "completed",
          nextCursor: "3",
          escalatedListingStopKind: "source_unreachable",
        });
        const held = await decisionRow(sourceId, blocked.unid);
        expect(held).toMatchObject({
          fulltext: null,
          metadata: {
            [READ_OUTCOME_METADATA_KEY]: {
              type: "document-held",
              stopKind: "source_unreachable",
            },
          },
        });
        expect(partialObservationFromMetadata(held?.metadata).detail).toBe(
          OBSERVATION_DETAIL.LISTING_ONLY,
        );
        expect(await run()).toMatchObject({
          outcome: "completed",
          nextCursor: "4",
        });
        expect(trace()).toEqual(["start:3", detailOf(suffix), printOf(suffix)]);

        const reconciliationClock = createTestClock();
        const reconcile = async () =>
          await runReconciliationWorkUnit({
            publisherGate: getPublisherRequestGate(),
            adapterKey: ADAPTER_KEYS.CZ_NS,
            sourceId,
            reconciliation: czNsAdapter.reconciliation,
            reparseStoredRaw: czNsAdapter.reparseStoredRaw,
            scopedDb,
            now: () => new Date(reconciliationClock.now()),
            fetchDelayMs: 0,
            sleep: async () => {},
            sliceRetries: new Map(),
          });
        // The walk lists the day in both passes and owes the held row.
        const reconciled = await reconcile();
        expect(reconciled).toMatchObject({
          type: "worked",
          summary: {
            unit: "slice",
            keyable: 1,
            heldBefore: 0,
            scheduled: 1,
            written: 0,
          },
        });
        expect(trace()).toEqual(["day", "day"]);
        // The due-retry turn reads the held document and repairs its row.
        expect(await reconcile()).toMatchObject({
          type: "worked",
          summary: { unit: "parked-retries" },
        });
        expect(trace()).toEqual([detailOf(blocked), printOf(blocked)]);
        const repaired = await decisionRow(sourceId, blocked.unid);
        expect(repaired?.id).toBe(held?.id);
        expect(partialObservationFromMetadata(repaired?.metadata).detail).toBe(
          OBSERVATION_DETAIL.COMPLETE,
        );
      } finally {
        resetPublisherGateFixtures();
      }
    },
  );

  const unreadDetailFixtures = [
    { key: ADAPTER_KEYS.AT_COURTS, recovery: "existing row" },
    { key: ADAPTER_KEYS.CZ_ISIR, recovery: "own row" },
    { key: ADAPTER_KEYS.CZ_ISIR, recovery: "host attachment" },
    { key: ADAPTER_KEYS.CZ_NS_SBIRKA, recovery: "own row" },
    { key: ADAPTER_KEYS.CZ_NS_SBIRKA, recovery: "heading-only own row" },
    { key: ADAPTER_KEYS.CZ_ISIR, recovery: "identical reread" },
    { key: ADAPTER_KEYS.CZ_NS_SBIRKA, recovery: "identical reread" },
  ] as const;
  const unreadDetailTestName =
    "$key reconciles a repeated unread detail as $recovery";
  const verifyRepeatedUnreadDetail = async ({
    key,
    recovery,
  }: (typeof unreadDetailFixtures)[number]) => {
    resetPublisherGateFixtures();
    const writesOwnRow =
      recovery === "own row" ||
      recovery === "heading-only own row" ||
      recovery === "identical reread";
    const isIsir = key === ADAPTER_KEYS.CZ_ISIR;
    const isCollection = key === ADAPTER_KEYS.CZ_NS_SBIRKA;
    const adapter = {
      [ADAPTER_KEYS.CZ_ISIR]: czIsirAdapter,
      [ADAPTER_KEYS.CZ_NS_SBIRKA]: czNsSbirkaAdapter,
      [ADAPTER_KEYS.AT_COURTS]: atCourtsAdapter,
    }[key];
    const clock = createTestClock();
    const sourceId = await crawlSource(
      key,
      isIsir ? CZ_ISIR_FIXTURE_CURSOR : null,
    );
    const feed = await fixtureText("cz-isir-feed-page.xml");
    const pdfs = isIsir ? await czIsirFixtureDocuments() : undefined;
    const xml = await fixtureText("at-ris-jjt-1925.xml", "parsers");
    const item = atRisListingItem(ADAPTER_KEYS.AT_COURTS);
    let recovered = false;
    const details: string[] = [];
    testFetchState.set(
      asFetchMock(async (input: string | URL | Request) => {
        const url = new URL(input instanceof Request ? input.url : input);
        if (url.href === CZ_ISIR_FEED_URL) {
          return new Response(feed, {
            headers: { "content-type": "text/xml" },
          });
        }
        if (url.pathname === "/sitemap_index.xml") {
          return new Response(
            `<sitemapindex><sitemap><loc>${url.origin}/collection-sitemap.xml</loc></sitemap></sitemapindex>`,
          );
        }
        if (url.pathname === "/collection-sitemap.xml") {
          return new Response(
            `<urlset><url><loc>${url.origin}/sbirka/18598/</loc><lastmod>2026-11-05T07:00:00+00:00</lastmod></url></urlset>`,
          );
        }
        if (url.pathname === "/ris/api/v2.6/Judikatur") {
          const headnotes =
            url.searchParams.get("Dokumenttyp.SucheInRechtssaetzen") === "true";
          return Response.json({
            OgdSearchResult: {
              OgdDocumentResults: {
                Hits: {
                  "@pageNumber": "1",
                  "@pageSize": "100",
                  "#text": headnotes ? "0" : "1",
                },
                ...(headnotes ? {} : { OgdDocumentReference: [item] }),
              },
            },
          });
        }
        const id =
          url.searchParams.get("idDokument") ?? url.pathname.split("/").at(-2);
        if (id === undefined) {
          return panic("Expected publisher detail id");
        }
        details.push(id);
        if (!recovered) {
          return recovery === "host attachment" && id === "81161847"
            ? new Response(null, { status: 403 })
            : new Response("<html><body>Maintenance</body></html>");
        }
        if (isIsir) {
          return new Response(
            id === "65350048" ? pdfs?.["65350048"] : pdfs?.["81161847"],
            { headers: { "content-type": "application/pdf" } },
          );
        }
        if (isCollection) {
          return new Response(
            recovery === "heading-only own row"
              ? CZ_NS_SBIRKA_HEADING_ONLY_FIXTURE
              : czNsSbirkaRecordedPage("18598"),
          );
        }
        return new Response(xml, {
          headers: { "content-type": "application/xml" },
        });
      }),
    );
    const run = async () => {
      // Fixture responses complete immediately, including the wait after the last page.
      const pacing = spyOn(Bun, "sleep").mockImplementation(async () => {});
      try {
        return await runSourceCycle(sourceId, {
          caseLawCorpus: {
            ...corpus,
            mode: "off",
          },
        });
      } finally {
        pacing.mockRestore();
      }
    };
    const initialCursor = isIsir ? CZ_ISIR_FIXTURE_CURSOR : null;
    const rewind = async () =>
      await db
        .update(caseLawSources)
        .set({ syncCursor: initialCursor })
        .where(eq(caseLawSources.id, sourceId));
    if (recovery === "identical reread") {
      recovered = true;
      expect((await run()).outcome).toBe("completed");
      details.length = 0;
      await rewind();
      recovered = false;
    }
    const first = await run();
    const target =
      details[recovery === "host attachment" ? 1 : 0] ??
      panic("Expected a detail request");
    expect(first.outcome).toBe("failed");
    const existing = await decisionRow(sourceId, target);
    if (recovery === "identical reread") {
      expect(existing?.fulltext).toBeTruthy();
    } else {
      expect(existing).toBeUndefined();
    }
    for (
      let attempt = 1;
      attempt < UNAVAILABLE_CYCLES_BEFORE_MARKING;
      attempt++
    ) {
      const page = await run();
      expect(page.outcome).toBe(
        attempt < UNAVAILABLE_CYCLES_BEFORE_MARKING - 1
          ? "failed"
          : "completed",
      );
    }
    const stored = await decisionRow(sourceId, target);
    expect(details.filter((id) => id === target)).toHaveLength(
      UNAVAILABLE_CYCLES_BEFORE_MARKING,
    );
    const declaration = heldDecisionAttachmentForAdapter(key);
    const census = async () => {
      if (declaration === null) {
        return panic("Expected the attaching source declaration");
      }
      const rows = await scopedDb(
        async (tx) =>
          await readHeldDecisionAttachmentCensus(tx, [[key, declaration]]),
      );
      return rows.at(0) ?? panic("Expected the attaching source census");
    };
    const evidence = async (id: string) =>
      await scopedDb(
        async (tx) =>
          await tx
            .select({ kind: caseLawIngestionFailureEvidence.errorType })
            .from(caseLawIngestionFailureEvidence)
            .where(
              and(
                eq(caseLawIngestionFailureEvidence.sourceId, sourceId),
                eq(caseLawIngestionFailureEvidence.sourceDocumentId, id),
              ),
            ),
      );
    const unreadBefore = isIsir ? 2 : 1;
    if (recovery === "existing row") {
      expect(stored?.fulltext).toBeNull();
      expect(partialObservationFromMetadata(stored?.metadata).detail).toBe(
        OBSERVATION_DETAIL.LISTING_ONLY,
      );
    } else {
      expect(stored).toEqual(existing);
      expect(await evidence(target)).toEqual([
        { kind: INGESTION_PARK_KIND.UNREAD_DETAIL },
      ]);
      expect(await census()).toMatchObject({
        unreadDetail: {
          count: recovery === "identical reread" ? 0 : unreadBefore,
        },
      });
    }
    expect(adapter.reconciliation.heldRequiresDetail).toBe(true);
    recovered = true;
    let payload: unknown = item;
    if (isIsir) {
      payload = readCzIsirActionPage(feed)
        .unwrap()
        .actions.find((action) => action.documentId === target);
    } else if (isCollection) {
      payload = { postId: target };
    }
    if (payload === undefined) {
      panic("Expected the publisher listing for the held row");
    }
    let hostId: SafeId<"caseLawDecision"> | undefined;
    if (recovery === "host attachment") {
      const fixture = await adapter.reconciliation.buildDecision(payload);
      if (fixture.type !== "built") {
        panic("Expected the recorded ISIR decision for the existing host");
      }
      const hostSourceId = await crawlSource(ADAPTER_KEYS.CZ_NS);
      const host = await processDecision({
        sourceId: hostSourceId,
        scopedDb,
        input: { ...fixture.decision, sourceDocumentId: "attachment-host" },
        observationOrder: 1n,
        observedAt: new Date(clock.now()),
        corpus: { ...corpus, mode: "off" },
      });
      expect(host.unwrap().inserted).toBe(true);
      hostId =
        (await decisionRow(hostSourceId, "attachment-host"))?.id ??
        panic("Expected the recorded decision to be stored by its host");
    }
    if (writesOwnRow) {
      const prior = await scopedDb(
        async (tx) =>
          await parkIngestionFailureTx(tx, {
            sourceId,
            input: listingOf(target),
            observation: { order: 1n, observedAt: new Date(clock.now()) },
            errorType: INGESTION_PARK_KIND.HELD_IDENTITY_CONFLICT,
            errorMessage: "Another review of this identity",
          }),
      );
      expect(prior.isOk()).toBe(true);
    }
    details.length = 0;
    if (recovery === "identical reread") {
      const before =
        stored ?? panic("Expected the own decision before the reread");
      await rewind();
      expect((await run()).outcome).toBe("completed");
      expect(details).toContain(target);
      const after =
        (await decisionRow(sourceId, target)) ??
        panic("Expected the reread decision");
      expect(after).toStrictEqual({
        ...before,
        sourceObservationOrder: BigInt(UNAVAILABLE_CYCLES_BEFORE_MARKING) + 2n,
        sourceObservedAt: after.sourceObservedAt,
      });
      expect(await evidence(target)).toEqual([
        { kind: INGESTION_PARK_KIND.HELD_IDENTITY_CONFLICT },
      ]);
      return;
    }
    const reconcile = async () =>
      await runReconciliationWorkUnit({
        publisherGate: getPublisherRequestGate(),
        adapterKey: key,
        sourceId,
        reconciliation: {
          ...adapter.reconciliation,
          // A one-row re-listing of the same captured revision, through the
          // real reconciliation engine and the registered document reader.
          listSlicePage: async () => ({
            items: [
              {
                identity: { type: "document", sourceDocumentId: target },
                payload,
              },
            ],
            totalPages: 1,
          }),
        },
        reparseStoredRaw: adapter.reparseStoredRaw,
        scopedDb,
        now: () => new Date(clock.now()),
        fetchDelayMs: 0,
        sleep: async () => {},
        sliceRetries: new Map(),
      });
    // The walk owes the unread item and reads no detail.
    expect(await reconcile()).toMatchObject({
      type: "worked",
      summary: { unit: "slice", scheduled: 1, written: 0 },
    });
    expect(details).toEqual([]);
    // The due-retry turn, never taken before, goes next and reads it.
    const result = await reconcile();
    expect(result).toMatchObject({
      type: "worked",
      summary: { unit: "parked-retries" },
    });
    expect(details).toContain(target);
    const filled = await decisionRow(sourceId, target);
    if (recovery === "existing row") {
      expect(filled?.id).toBe(stored?.id);
      expect(filled?.fulltext).toBeTruthy();
      return;
    }
    if (recovery === "host attachment") {
      expect(filled).toBeUndefined();
      const attached = await db
        .select({
          hostDecisionId: caseLawHeldDecisionAttachments.hostDecisionId,
        })
        .from(caseLawHeldDecisionAttachments)
        .where(
          and(
            eq(caseLawHeldDecisionAttachments.sourceId, sourceId),
            eq(caseLawHeldDecisionAttachments.sourceDocumentId, target),
          ),
        );
      if (hostId === undefined) {
        panic("Host-attachment fixture did not create its host row");
      }
      expect(attached).toEqual([{ hostDecisionId: hostId }]);
      expect(await evidence(target)).toEqual([]);
    } else {
      if (recovery === "heading-only own row") {
        expect(filled?.fulltext).toBeNull();
      } else {
        expect(filled?.fulltext).toBeTruthy();
      }
      expect(filled?.court).toBe(
        isIsir ? "Vrchní soud v Praze" : "Nejvyšší soud",
      );
      expect(await evidence(target)).toEqual([
        { kind: INGESTION_PARK_KIND.HELD_IDENTITY_CONFLICT },
      ]);
    }
    const delayed = await scopedDb(
      async (tx) =>
        await parkIngestionFailureTx(tx, {
          sourceId,
          input: listingOf(target),
          observation: { order: 1n, observedAt: new Date(clock.now()) },
          errorType: INGESTION_PARK_KIND.UNREAD_DETAIL,
          errorMessage: "Listed decision detail is unread",
        }),
    );
    expect(delayed.isOk()).toBe(true);
    expect(await evidence(target)).toEqual(
      writesOwnRow
        ? [{ kind: INGESTION_PARK_KIND.HELD_IDENTITY_CONFLICT }]
        : [],
    );
    expect(await census()).toMatchObject({
      unreadDetail: { count: unreadBefore - 1 },
    });
  };

  test.each(
    unreadDetailFixtures.filter(
      ({ recovery }) => recovery !== "identical reread",
    ),
  )(unreadDetailTestName, verifyRepeatedUnreadDetail);

  describe("identical rereads in an isolated corpus", () => {
    beforeAll(async () => {
      // The attachment cases installed hosts for these captures. Both
      // rereads need a clean corpus and use distinct decision identities.
      await client.exec("TRUNCATE case_law_sources CASCADE");
    });
    test.each(
      unreadDetailFixtures.filter(
        ({ recovery }) => recovery === "identical reread",
      ),
    )(unreadDetailTestName, verifyRepeatedUnreadDetail);
  });

  test.each(["served", "refused"] as const)(
    "NSS keeps the held identity after a preceding row disappears and the pipeline canary is %s",
    async (canary) => {
      resetPublisherGateFixtures();
      resetCzNssSessionForTests();
      setSystemTime(new Date("2026-06-11T09:00:00Z"));
      const day = "2026-06-10";
      const [prefix, held, suffix] = ["784237", "783863", "700001"] as const;
      const sourceId = await crawlSource(ADAPTER_KEYS.CZ_NSS, `${day}:0`);
      const html = await fixtureText("cz-nss-22-as-35-2026.html.gz", "parsers");
      const detail = await fixtureText("cz-nss-publisher-field-excerpt.html");
      let shortened = false;
      let recovered = false;
      const originals: string[] = [];
      const listing = () => {
        const ids = shortened ? [held, suffix] : [prefix, held, suffix];
        // Minimal search protocol fixture. The document served below is recorded.
        const rows = ids
          .map(
            (id, index) => `<tbody><tr>
          <td>${index + 1}</td><td><input name="ZobrazeneVysledky[${index}].ID" value="${id}" type="hidden"></td>
          <td>10.06.2026</td><td>22 As ${index + 1}/2026-10</td>
          <td>Nejvyšší správní soud</td><td>Rozsudek</td>
          <td></td><td></td><td></td><td></td>
          <td><a href="/DokumentOriginal/Html/${id}">HTML</a><a href="/DokumentDetail/Index/${id}">Detail</a></td>
          </tr></tbody>`,
          )
          .join("");
        return `<h6>Počet nalezených záznamů: ${ids.length}</h6>
          <table class="infinite-scroll">${rows}</table><script>
          var currParams = '[{"Id":19}]'; var currViewId = '1';
          var currSort = ' order by zvhdt1.Hodnota DESC ';
          </script>`;
      };
      testFetchState.set(
        asFetchMock(async (input: string | URL | Request) => {
          const { pathname } = new URL(
            input instanceof Request ? input.url : input,
          );
          if (pathname === "/") {
            return new Response(
              '<form><input type="hidden" name="__RequestVerificationToken" value="token-for-tests"></form>',
            );
          }
          if (pathname === "/Home/Index") {
            return new Response(listing());
          }
          if (pathname.startsWith("/DokumentDetail/Index/")) {
            return new Response(detail);
          }
          if (pathname.startsWith("/DokumentOriginal/Html/")) {
            const id = pathname.split("/").at(-1) ?? "";
            originals.push(id);
            if (shortened && id === prefix && canary === "refused") {
              return new Response(null, {
                headers: { "cf-mitigated": "challenge" },
              });
            }
            return new Response(
              id === held && !recovered
                ? "<html><body>Maintenance</body></html>"
                : html,
            );
          }
          return panic(`Unexpected NSS fixture path ${pathname}`);
        }),
      );
      const run = async () =>
        await runSourceCycle(sourceId, {
          caseLawCorpus: {
            ...corpus,
            mode: "off",
          },
        });
      const first = await run();
      const checkpoint = first.nextCursor ?? panic("Expected NSS hold cursor");
      expect(first).toMatchObject({
        outcome: "failed",
        stopKind: "source_unreachable",
      });
      expect(JSON.parse(checkpoint)).toEqual({
        date: day,
        page: 0,
        heldDocumentId: held,
      });
      expect(originals.splice(0)).toEqual([prefix, held]);
      const storedPrefix = await decisionRow(sourceId, prefix);
      expect(storedPrefix?.fulltext).toBeTruthy();
      shortened = true;
      for (
        let attempt = 1;
        attempt < UNAVAILABLE_CYCLES_BEFORE_MARKING - 1;
        attempt++
      ) {
        expect(await run()).toMatchObject({
          outcome: "failed",
          nextCursor: checkpoint,
        });
        expect(originals.splice(0)).toEqual([held]);
      }
      const threshold = await run();
      expect(originals.splice(0)).toEqual([held, prefix]);
      expect(await decisionRow(sourceId, prefix)).toEqual(storedPrefix);
      expect(await decisionRow(sourceId, suffix)).toBeUndefined();
      if (canary === "refused") {
        expect(threshold).toMatchObject({
          outcome: "failed",
          stopKind: "publisher_refusal",
          nextCursor: checkpoint,
        });
        expect(await decisionRow(sourceId, held)).toBeUndefined();
        resetPublisherGateFixtures();
        recovered = true;
        await run();
        expect(originals.splice(0)).toEqual([held, suffix]);
        expect((await decisionRow(sourceId, held))?.fulltext).toBeTruthy();
        return;
      }
      expect(threshold).toMatchObject({
        outcome: "completed",
        escalatedListingStopKind: "source_unreachable",
      });
      expect(JSON.parse(threshold.nextCursor ?? "")).toMatchObject({
        heldDocumentId: held,
        resumeAfterHeld: true,
      });
      expect(
        partialObservationFromMetadata(
          (await decisionRow(sourceId, held))?.metadata,
        ).detail,
      ).toBe(OBSERVATION_DETAIL.LISTING_ONLY);
      await run();
      expect(originals).toEqual([suffix]);
      expect((await decisionRow(sourceId, suffix))?.fulltext).toBeTruthy();
    },
  );

  test("a failed Findok headnote read publishes the first decision and preserves recovered XML until replacement", async () => {
    const sourceId = await crawlSource(ADAPTER_KEYS.AT_FINDOK, null);
    const item = parseFindokManifest("bfg", AT_FINDOK_MANIFEST).items.at(0);
    if (item?.type !== "document") {
      panic("Expected a Findok document");
    }
    const write = async (
      headnoteXml: AtFindokDecisionPayloads["headnoteXml"],
    ) =>
      await storeDecision(
        sourceId,
        assembleAtFindokDecision(
          { collection: "bfg", item },
          { documentXml: AT_FINDOK_DECISION_XML, headnoteXml },
        ),
        postgresOnly,
      );
    const first = await write("<Segmente>");
    expect(first.fulltext).toBeTruthy();
    expect(partialObservationFromMetadata(first.metadata).detail).toBe(
      OBSERVATION_DETAIL.SECONDARY_PENDING,
    );
    const recovered = await write(AT_FINDOK_HEADNOTE_XML);
    expect(recovered.metadata).toMatchObject({
      headnoteReferences: ["RV/1000002/2025"],
      fiscalFields: { headnote: { type: "present" } },
    });
    for (const failure of [
      {
        type: "invalid",
        reason: "archive-read-failed",
        archiveHash: "a".repeat(64),
      },
      { type: "invalid", reason: "invalid-utf8", bytes: new Uint8Array([255]) },
      "<Segmente>",
      `<Segmente>${"<Segk/>".repeat(100)}</Segmente>`,
    ] as const) {
      const retained = await write(failure);
      expect(retained.metadata).toEqual(recovered.metadata);
      expect(retained.sourceRawS3Key).toBe(recovered.sourceRawS3Key);
      expect(retained.contentHash).toBe(recovered.contentHash);
    }
    const key =
      recovered.sourceRawS3Key ?? panic("Expected retained Findok source");
    const bytes =
      (await readStoredRawFromS3(key)).unwrap(
        "Fixture source object must be readable",
      ) ?? panic("Expected Findok bytes");
    expect(
      decodeSourceRawEnvelope(new TextDecoder().decode(bytes))?.[
        "headnote-xml"
      ],
    ).toBe(AT_FINDOK_HEADNOTE_XML);
    const updated = await write(
      AT_FINDOK_HEADNOTE_XML.replace("RV/1000002/2025", "RV/1000003/2025"),
    );
    expect(updated.metadata).toMatchObject({
      headnoteReferences: ["RV/1000003/2025"],
    });
    expect(updated.sourceRawS3Key).not.toBe(recovered.sourceRawS3Key);
  });

  test("a pending secondary part can create a decision and cannot replace a stored one", async () => {
    const sourceId = await crawlSource();
    await cycle(sourceId, { decisions: [fullDecision("complete")] });
    const before = await decisionRow(sourceId, "complete");
    const pending = (id: string): IngestionResult => ({
      ...fullDecision(id),
      observationDetail: OBSERVATION_DETAIL.SECONDARY_PENDING,
      fulltext: fullDecision("incomplete").fulltext,
      rawHash: `pending-${id}`,
    });
    const result = await cycle(sourceId, {
      decisions: [pending("complete"), pending("new")],
    });
    expect(result.outcome).toBe("completed");
    const after = await decisionRow(sourceId, "complete");
    expect(after?.contentHash).toBe(before?.contentHash);
    expect(after?.sourceRawS3Key).toBe(before?.sourceRawS3Key);
    expect(after?.metadata).toEqual(before?.metadata);
    const created = await decisionRow(sourceId, "new");
    expect(created?.contentHash).not.toBeNull();
    expect(partialObservationFromMetadata(created?.metadata).detail).toBe(
      OBSERVATION_DETAIL.SECONDARY_PENDING,
    );
  });

  test("a stored row keeps its detail byte for byte and records the outcome", async () => {
    const sourceId = await crawlSource();
    await cycle(sourceId, { decisions: [fullDecision("held-1")] });
    const before = (await decisionRow(sourceId, "held-1")) ?? panic("stored");
    expect(before.contentHash).not.toBeNull();
    await db
      .update(caseLawSources)
      .set({ syncCursor: "page-1" })
      .where(eq(caseLawSources.id, sourceId));

    for (let n = 0; n < UNAVAILABLE_CYCLES_BEFORE_MARKING; n += 1) {
      await cycle(sourceId, {
        decisions: [],
        unreadItems: [emptyServerError("held-1")],
      });
    }

    expect((await sourceState(sourceId)).cursor).toBe("page-2");
    const after = (await decisionRow(sourceId, "held-1")) ?? panic("stored");
    // Recording the outcome writes metadata, so the content stamp moves.
    expect(after.contentChangedAt).not.toEqual(before.contentChangedAt);
    const {
      metadata: metadataAfter,
      sourceObservedAt: _observedAfter,
      sourceObservationOrder: _orderAfter,
      sourceObservationHash: _hashAfter,
      contentChangedAt: _stampAfter,
      ...detailAfter
    } = after;
    const {
      metadata: metadataBefore,
      sourceObservedAt: _observedBefore,
      sourceObservationOrder: _orderBefore,
      sourceObservationHash: _hashBefore,
      contentChangedAt: _stampBefore,
      ...detailBefore
    } = before;
    expect(detailAfter).toEqual(detailBefore);
    const { [READ_OUTCOME_METADATA_KEY]: recorded, ...restAfter } =
      metadataAfter ?? {};
    expect(restAfter).toEqual(metadataBefore ?? {});
    expect(recorded).toEqual({
      type: "unavailable",
      scope: "document",
      cause: { kind: "status", status: 500 },
      consecutiveCycles: UNAVAILABLE_CYCLES_BEFORE_MARKING,
    });
  });

  test("a later read of unchanged content removes the recorded outcome", async () => {
    const sourceId = await crawlSource();
    await cycle(sourceId, { decisions: [fullDecision("back-1")] });
    for (let n = 0; n < UNAVAILABLE_CYCLES_BEFORE_MARKING; n += 1) {
      await db
        .update(caseLawSources)
        .set({ syncCursor: "page-1" })
        .where(eq(caseLawSources.id, sourceId));
      await cycle(sourceId, {
        decisions: [],
        unreadItems: [emptyServerError("back-1")],
      });
    }
    const marked = (await decisionRow(sourceId, "back-1")) ?? panic("stored");
    expect(marked.metadata?.[READ_OUTCOME_METADATA_KEY]).toBeDefined();
    await db
      .update(caseLawSources)
      .set({ syncCursor: "page-1" })
      .where(eq(caseLawSources.id, sourceId));

    await cycle(sourceId, { decisions: [fullDecision("back-1")] });

    const after = (await decisionRow(sourceId, "back-1")) ?? panic("stored");
    expect(after.sourceHash).toBe(marked.sourceHash);
    // Removing the outcome writes metadata, so the content stamp moves.
    expect(after.contentChangedAt).not.toEqual(marked.contentChangedAt);
    const {
      metadata: metadataAfter,
      sourceObservedAt: _observedAfter,
      sourceObservationOrder: _orderAfter,
      sourceObservationHash: _hashAfter,
      contentChangedAt: _stampAfter,
      ...restAfter
    } = after;
    const {
      metadata: metadataMarked,
      sourceObservedAt: _observedMarked,
      sourceObservationOrder: _orderMarked,
      sourceObservationHash: _hashMarked,
      contentChangedAt: _stampMarked,
      ...restMarked
    } = marked;
    expect(restAfter).toEqual(restMarked);
    const { [READ_OUTCOME_METADATA_KEY]: _outcome, ...metadataWithout } =
      metadataMarked ?? {};
    expect(metadataAfter ?? {}).toEqual(metadataWithout);
  });

  test("a successful read in between starts the count again", async () => {
    const sourceId = await crawlSource();
    const unread = { decisions: [], unreadItems: [noContent("flaky")] };

    await cycle(sourceId, unread);
    await cycle(sourceId, unread);
    await cycle(sourceId, { decisions: [fullDecision("flaky")] });
    expect((await sourceState(sourceId)).cursor).toBe("page-2");
    await db
      .update(caseLawSources)
      .set({ syncCursor: "page-1" })
      .where(eq(caseLawSources.id, sourceId));
    expect(
      (await sourceState(sourceId)).config?.[UNAVAILABLE_ITEMS_CONFIG_KEY],
    ).toBeUndefined();

    for (let n = 1; n < UNAVAILABLE_CYCLES_BEFORE_MARKING; n += 1) {
      await cycle(sourceId, unread);
      const state = await sourceState(sourceId);
      expect(state.cursor).toBe("page-1");
      expect(state.config?.[UNAVAILABLE_ITEMS_CONFIG_KEY]).toEqual({
        flaky: n,
      });
    }
  });

  test.each(["unread", "unbuilt"] as const)(
    "a page of only %s items writes under the database slot",
    async (kind) => {
      const sourceId = await crawlSource();
      const sourceLease =
        (await acquireCaseLawSourceIngestionLease({ scopedDb, sourceId })) ??
        panic("expected the source lease to be free");
      czNsAdapter.fetchPage = async () =>
        await Promise.resolve(
          Result.ok({
            decisions: [],
            ...(kind === "unread"
              ? { unreadItems: [forbidden("slotted")] }
              : {
                  itemBuildFailures: [
                    {
                      kind: ITEM_BUILD_FAILURE_KIND.UNKEYABLE,
                      reference: "slotted",
                    },
                  ],
                }),
            publisherRequest: PUBLISHER_REQUEST.ANSWERED,
            nextCursor: "page-2",
          }),
        );
      const slot = { acquired: 0, released: 0 };

      await runIngestionPipeline({
        publisherGate: getPublisherRequestGate(),
        checkPublisherProceedings: undefined,
        source: sourceLease.source,
        sourceLease,
        scopedDb,
        maxPages: 1,
        corpus,
        dbSlot: {
          acquire: async () => {
            slot.acquired += 1;
            await Promise.resolve();
          },
          release: () => {
            slot.released += 1;
          },
        },
      });
      await sourceLease.release();

      expect(slot).toEqual({ acquired: 1, released: 1 });
      if (kind === "unread") {
        expect(await decisionRow(sourceId, "slotted")).toBeDefined();
      } else {
        expect((await sourceState(sourceId)).cursor).toBe("page-1");
      }
    },
  );

  test("a refusal is stored typed at once and holds nothing", async () => {
    const sourceId = await crawlSource();

    const run = await cycle(sourceId, {
      decisions: [],
      unreadItems: [forbidden("withheld")],
    });

    expect(run.haltReason).toBeNull();
    const state = await sourceState(sourceId);
    expect(state.cursor).toBe("page-2");
    expect(state.config?.[UNAVAILABLE_ITEMS_CONFIG_KEY]).toBeUndefined();
    const stored = await decisionRow(sourceId, "withheld");
    expect(isReadRefusal(stored?.metadata?.[READ_OUTCOME_METADATA_KEY])).toBe(
      true,
    );
    expect(stored?.metadata?.[READ_OUTCOME_METADATA_KEY]).toMatchObject({
      status: 403,
      scope: "document",
    });
  });
});
