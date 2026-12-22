import { panic, Result } from "better-result";
import { beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import { eq, sql } from "drizzle-orm";

import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/case-law-consts";
import {
  encodeSourceRawEnvelope,
  SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
  StoredRawReadError,
} from "@stll/case-law-ingestion-core/ingestion-types";
import type { IngestionResult } from "@stll/case-law-ingestion-core/ingestion-types";
import {
  MAX_DOCUMENT_CANARY_SKIPS,
  ORDERED_DOCUMENT_HOLD_KEY,
  orderedDocumentFailure,
  type OrderedDocumentHold,
  orderedDocumentHoldState,
} from "@stll/case-law-ingestion-core/ordered-document-hold";
import { plainTextIngestionResult } from "@stll/case-law-ingestion-core/plain-text-assembly";
import {
  NO_FAILURE_RUN,
  stepFailureRun,
} from "@stll/legal-atlas/failure-backoff";
import {
  CYCLE_HALT_REASON,
  INGESTION_STOP_KIND,
} from "@stll/legal-atlas/ingestion-cycle";
import { isUnusableAnswer } from "@stll/legal-atlas/unusable-answer";
import { rejectionOf } from "@stll/property-testing/rejection";
import { Temporal } from "@stll/time";

import type { ScopedDb } from "@/api/db/safe-db";
import { caseLawDecisions, caseLawSources } from "@/api/db/schema";
import { redactCaseLawDecision } from "@/api/handlers/case-law/erasure";
import { readPlKioListing } from "@/api/handlers/case-law/ingestion/adapters/pl-kio";
import {
  registerSharedPublisherGate,
  resetPublisherGateFixtures,
} from "@/api/handlers/case-law/ingestion/adapters/publisher-request-gate";
import {
  readDocumentCanary,
  selectDocumentCanary,
} from "@/api/handlers/case-law/ingestion/pipeline/document-canary";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  absentDecisionTextFields,
  TEXT_ABSENCE_REASON,
} from "@/api/lib/case-law/decision-text";
import { READ_OUTCOME_METADATA_KEY } from "@/api/lib/errors/read-outcome";
import {
  AdapterFetchError,
  ConcurrentModificationError,
} from "@/api/lib/errors/tagged-errors";
import { acquireCaseLawSourceIngestionLease } from "@/api/lib/legal-search/case-law-source-ingestion-lease";
import {
  formatCorpusLocation,
  parseCorpusLocation,
} from "@/api/lib/legal-search/corpus-location";
import { partialObservationFromMetadata } from "@/api/lib/legal-search/ingestion-normalization";
import { OBSERVATION_DETAIL } from "@/api/lib/legal-search/partial-observation-sql";
import { readStoredRawFromS3 } from "@/api/lib/legal-search/stored-raw";
import { isRecord } from "@/api/lib/type-guards";
import {
  disableSortedPlansOtherThanIndexes,
  expectSourceLedCanaryPlan,
} from "@/api/tests/helpers/document-canary-plan";
import {
  fixtureText,
  fullDecision,
  listingOf,
  postgresOnly,
  registerIngestionCycleFixture,
  storedCanonically,
  textPackOf,
  watchStoredCopyFailures,
  withBlankText,
} from "@/api/tests/helpers/ingestion-cycle-fixture";
import { asFetchMock } from "@/api/tests/helpers/test-tool-set";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import { createIngestionRoleScopedDb } from "@/api/tests/pglite-test-db";

registerSharedPublisherGate();

// A document its publisher does not serve holds the pages after it. A canary,
// a decision stored earlier and read again, tells an unserved document from
// an unserved publisher.
const cycles = registerIngestionCycleFixture();
const {
  testFetchState,
  transferred,
  unreadablePacks,
  lostPacks,
  alteredPacks,
  storeDecision,
  storedReads,
  crawlSource,
  cycle,
  runSourceCycle,
  insertCanary,
  redactAsBeforeTheCheck,
  sourceState,
  decisionRow,
  unsettledUpload,
} = cycles;

type IngestionCycleDatabase = ReturnType<typeof cycles.database>;
let db: IngestionCycleDatabase["db"];
let scopedDb: ScopedDb;

beforeAll(() => {
  ({ db } = cycles.database());
  scopedDb = createIngestionRoleScopedDb(db);
});

test("a canary withdrawn after its selection is neither read nor asked of its publisher", async () => {
  const sourceId = await crawlSource(ADAPTER_KEYS.EU_ECJ);
  const known = "62022CJ0128:en";
  await insertCanary({
    sourceId,
    documentId: known,
    payload: { id: known },
    createdAt: new Date("2023-12-01"),
    parts: { formex: "<JUDGMENT/>" },
    partPresence: { formex: "present", notice: "absent" },
  });
  const knownId =
    (await decisionRow(sourceId, known))?.id ?? panic("Missing known row");
  const held =
    orderedDocumentFailure({
      prior: undefined,
      listing: listingOf("62022CJ0131:en"),
      error: new AdapterFetchError({
        adapterKey: ADAPTER_KEYS.EU_ECJ,
        cursor: null,
        httpStatus: 503,
        message: "Formex unavailable",
      }),
      canaryPart: "formex",
    }) ?? panic("Expected the marked hold");
  const sourceLease =
    (await acquireCaseLawSourceIngestionLease({ scopedDb, sourceId })) ??
    panic("Expected the source lease");
  // The withdrawal's mark lands right after the candidates were selected.
  let marked = false;
  const markingDb: typeof scopedDb = async (callback) => {
    const result = await scopedDb(callback);
    const selection =
      Array.isArray(result) &&
      result.some((row) => isRecord(row) && "eligible" in row);
    if (selection && !marked) {
      marked = true;
      await db
        .update(caseLawDecisions)
        .set({ textWithdrawnAt: new Date("2024-01-01T00:00:00Z") })
        .where(eq(caseLawDecisions.id, knownId));
    }
    return result;
  };
  const asks: unknown[] = [];
  try {
    const outcome = await readDocumentCanary({
      adapterKey: ADAPTER_KEYS.EU_ECJ,
      scopedDb: markingDb,
      sourceId,
      leaseToken: sourceLease.leaseToken,
      corpus: postgresOnly,
      readStoredRaw: readStoredRawFromS3,
      cycleSignal: undefined,
      state: { ...held.state, origin: "reconciliation", skippedCanaries: [] },
      requiredPart: "formex",
      identityOfStoredListing: (payload) =>
        typeof payload["id"] === "string" ? payload["id"] : undefined,
      buildDecision: async (payload) => {
        asks.push(payload);
        return { type: "detail-unavailable" };
      },
      signal: new AbortController().signal,
      withRemoteEffect: sourceLease.beforeRemoteEffect,
    });
    expect(marked).toBe(true);
    expect(asks).toEqual([]);
    expect(outcome.skipped).toEqual([]);
  } finally {
    await sourceLease.release();
  }
});

test("canary selection prefers proved presence and stamps historical absence once", async () => {
  const sourceId = await crawlSource(ADAPTER_KEYS.EU_ECJ);
  const known = "62022CJ0128:en";
  const historical = "62022CJ0129:en";
  const absent = "62022CJ0130:en";
  await insertCanary({
    sourceId,
    documentId: known,
    payload: { id: known },
    createdAt: new Date("2023-12-01"),
    parts: { formex: "<JUDGMENT/>" },
    partPresence: { formex: "present", notice: "absent" },
  });
  await insertCanary({
    sourceId,
    documentId: historical,
    payload: { id: historical },
    createdAt: new Date("2023-12-02"),
  });
  await insertCanary({
    sourceId,
    documentId: absent,
    payload: { id: absent },
    createdAt: new Date("2023-12-03"),
    partPresence: { formex: "absent", notice: "absent" },
  });
  const held =
    orderedDocumentFailure({
      prior: undefined,
      listing: listingOf("62022CJ0131:en"),
      error: new AdapterFetchError({
        adapterKey: ADAPTER_KEYS.EU_ECJ,
        cursor: null,
        httpStatus: 503,
        message: "Formex unavailable",
      }),
      canaryPart: "formex",
    }) ?? panic("Expected the marked hold");
  const sourceLease =
    (await acquireCaseLawSourceIngestionLease({ scopedDb, sourceId })) ??
    panic("Expected the source lease");
  const asks: unknown[] = [];
  try {
    const probe = async (
      skippedIds: string[],
      origin: NonNullable<typeof held.state.origin> = "reconciliation",
    ) =>
      await readDocumentCanary({
        adapterKey: ADAPTER_KEYS.EU_ECJ,
        scopedDb,
        sourceId,
        leaseToken: sourceLease.leaseToken,
        corpus: postgresOnly,
        readStoredRaw: readStoredRawFromS3,
        cycleSignal: undefined,
        state: {
          ...held.state,
          origin,
          skippedCanaries: skippedIds.map((id) => ({ id, reason: "removed" })),
        },
        requiredPart: "formex",
        identityOfStoredListing: (payload) =>
          typeof payload["id"] === "string" ? payload["id"] : undefined,
        buildDecision: async (payload) => {
          asks.push(payload);
          return { type: "detail-unavailable" };
        },
        signal: new AbortController().signal,
        withRemoteEffect: sourceLease.beforeRemoteEffect,
      });
    expect(await probe([])).toMatchObject({
      type: "unavailable",
      skipped: [],
      historicalPartAbsences: [],
    });
    expect(asks).toEqual([{ id: known }]);
    const knownId =
      (await decisionRow(sourceId, known))?.id ?? panic("Missing known row");
    const historicalId =
      (await decisionRow(sourceId, historical))?.id ??
      panic("Missing historical row");
    expect(await probe([knownId])).toMatchObject({
      type: "skip-limit",
      skipped: [{ id: historicalId, reason: "removed" }],
      historicalPartAbsences: [historicalId],
    });
    const [stamped] = await db
      .select({ presence: caseLawDecisions.sourceRawPartPresence })
      .from(caseLawDecisions)
      .where(eq(caseLawDecisions.id, historicalId));
    expect(stamped?.presence).toEqual({ formex: "absent", notice: "absent" });
    // The follow-up scan does not rely on the prior cycle remembering the skipped identity.
    expect(await probe([knownId])).toMatchObject({
      type: "none",
      skipped: [],
      historicalPartAbsences: [],
    });
    const legacy = "62022CJ0132:en";
    await insertCanary({
      sourceId,
      documentId: legacy,
      payload: { id: legacy },
      createdAt: new Date("2023-12-04"),
    });
    const legacyId =
      (await decisionRow(sourceId, legacy))?.id ?? panic("Expected legacy raw");
    await db
      .update(caseLawDecisions)
      .set({ sourceRaw: "<html><body>The historical ruling.</body></html>" })
      .where(eq(caseLawDecisions.id, legacyId));
    expect(await probe([knownId])).toMatchObject({
      type: "skip-limit",
      skipped: [{ id: legacyId, reason: "removed" }],
      historicalPartAbsences: [],
      historicalNonEnvelopes: [legacyId],
    });
    expect(
      (await decisionRow(sourceId, legacy))?.sourceRawPartPresence,
    ).toEqual({
      formex: "not-applicable",
      notice: "not-applicable",
    });
    expect(await probe([knownId])).toMatchObject({
      type: "none",
      skipped: [],
      historicalPartAbsences: [],
    });
    const skipReasons = ["ineligible", "object-missing", "no-raw"] as const;
    for (const reason of skipReasons) {
      const documentId = `historical-${reason}`;
      await insertCanary({
        sourceId,
        documentId,
        payload: { id: documentId },
        createdAt: new Date("2023-12-05"),
        ...(reason === "ineligible" ? { fulltext: "  " } : {}),
      });
      const id =
        (await decisionRow(sourceId, documentId))?.id ??
        panic("Expected the historical candidate");
      if (reason !== "ineligible") {
        await db
          .update(caseLawDecisions)
          .set({
            sourceRaw: null,
            sourceRawS3Key:
              reason === "object-missing" ? `missing/${id}` : null,
          })
          .where(eq(caseLawDecisions.id, id));
      }
      expect(await probe([knownId])).toMatchObject({
        type: "skip-limit",
        skipped: [{ id, reason: "removed" }],
        historicalPartAbsences: [],
      });
      expect(
        (await decisionRow(sourceId, documentId))?.sourceRawPartPresence,
      ).toEqual({
        notice: "not-applicable",
        formex: "not-applicable",
        historicalSkip: reason,
      });
    }
    expect(await probe([knownId])).toMatchObject({
      type: "none",
      skipped: [],
      historicalPartAbsences: [],
    });
    const ineligibleDocument = "62022CJ0133:en";
    const ineligible = await insertCanary({
      sourceId,
      documentId: ineligibleDocument,
      payload: { id: ineligibleDocument },
      createdAt: new Date("2023-12-06"),
      fulltext: "  ",
    });
    const absentDocument = "62022CJ0134:en";
    const absentPart = await insertCanary({
      sourceId,
      documentId: absentDocument,
      payload: { id: absentDocument },
      createdAt: new Date("2023-12-07"),
    });
    expect(await probe([knownId], "crawl")).toMatchObject({
      type: "none",
      skipped: [
        { id: absentPart, reason: "removed" },
        { id: ineligible, reason: "removed" },
      ],
      historicalPartAbsences: [absentPart],
    });
    expect(
      (await decisionRow(sourceId, absentDocument))?.sourceRawPartPresence,
    ).toEqual({ notice: "absent", formex: "absent" });
    expect(
      (await decisionRow(sourceId, ineligibleDocument))?.sourceRawPartPresence,
    ).toEqual({
      notice: "not-applicable",
      formex: "not-applicable",
      historicalSkip: "ineligible",
    });
    expect(asks).toEqual([{ id: known }]);
  } finally {
    await sourceLease.release();
  }
});

describe("the stored canary of a held document", () => {
  test("a held first document stays before the same cursor without a stored canary", async () => {
    const sourceId = await crawlSource();
    const held: OrderedDocumentHold = {
      listing: listingOf("first"),
      resumeCursor: "page-2",
      state: {
        documentId: "first",
        marker: {
          type: "document-held",
          scope: "document",
          stopKind: "source_unreachable",
          consecutiveCycles: 3,
          reason: "Publisher page rejected: unexpected-format",
        },
      },
    };
    const page = await cycle(sourceId, {
      decisions: [],
      unreadItemsHoldCursor: "page-1",
      orderedDocumentHold: held,
    });
    expect(page).toMatchObject({
      nextCursor: "page-1",
      outcome: "failed",
      stopKind: "source_unreachable",
      pagesProcessed: 0,
    });
    expect(page.haltReason).toContain("Listed document first held");
    expect(await decisionRow(sourceId, "first")).toBeUndefined();
    expect(
      (await sourceState(sourceId)).config?.[ORDERED_DOCUMENT_HOLD_KEY],
    ).toMatchObject({ ...held.state, canaryAttempted: true });
  });

  test("a hold at the canary cap reports that no canary is servable", async () => {
    const sourceId = await crawlSource();
    const skippedCanaries = Array.from(
      { length: MAX_DOCUMENT_CANARY_SKIPS },
      () => ({
        id: createSafeId<"caseLawDecision">(),
        reason: "removed" as const,
      }),
    );
    const page = await cycle(sourceId, {
      decisions: [],
      unreadItemsHoldCursor: "page-1",
      orderedDocumentHold: {
        listing: listingOf("first"),
        resumeCursor: "page-2",
        state: {
          documentId: "first",
          skippedCanaries,
          marker: {
            type: "document-held",
            scope: "document",
            stopKind: "source_unreachable",
            consecutiveCycles: 3,
            reason: "Document request unavailable",
          },
        },
      },
    });
    expect(page).toMatchObject({ nextCursor: "page-1", outcome: "failed" });
    expect(page.haltReason).toContain("no servable canary");
    expect(await decisionRow(sourceId, "first")).toBeUndefined();
  });

  test("real KIO cycles skip removed and mismatched candidates before reading a newly stored canary", async () => {
    resetPublisherGateFixtures();
    const cursor = "2025-09:0+0";
    const sourceId = await crawlSource(ADAPTER_KEYS.PL_KIO, cursor);
    const listing = await fixtureText("pl-kio-listing-2025-09-01-p1.html");
    const detail = await fixtureText("pl-kio-detail-30308.html");
    const document = await fixtureText("pl-kio-content-30308.html.gz");
    const rows = readPlKioListing(listing)?.rows;
    if (rows === undefined) {
      panic("Expected the recorded listing");
    }
    await insertCanary({
      sourceId,
      documentId: "30316",
      payload: rows[8],
      createdAt: new Date("2025-09-02"),
    });
    await insertCanary({
      sourceId,
      documentId: "30315",
      payload: rows[0],
      createdAt: new Date("2025-09-04"),
    });
    await insertCanary({
      sourceId,
      documentId: "30314",
      payload: rows[6],
      createdAt: new Date("2025-09-01"),
    });
    await insertCanary({
      sourceId,
      documentId: "30313",
      payload: rows[5],
      createdAt: new Date("2025-09-05"),
      fulltext: " \t\n\u00a0",
    });
    const mismatched = await decisionRow(sourceId, "30315");
    const oldestRemoved = await decisionRow(sourceId, "30314");
    const otherSource = await crawlSource(ADAPTER_KEYS.PL_UOKIK);
    await insertCanary({
      sourceId: otherSource,
      documentId: "30317",
      payload: rows[9],
      createdAt: new Date("2025-09-06"),
    });
    const removed = await decisionRow(sourceId, "30316");
    const seen: string[] = [];
    testFetchState.set(
      asFetchMock(async (input: string | URL | Request) => {
        const url = new URL(input instanceof Request ? input.url : input);
        if (url.pathname === "/Home/GetResults") {
          return new Response(listing);
        }
        if (url.pathname.startsWith("/Home/Details/")) {
          return new Response(detail);
        }
        if (url.pathname.startsWith("/Home/ContentHtml/")) {
          seen.push(url.pathname);
          if (
            url.pathname.endsWith("/30316") ||
            url.pathname.endsWith("/30314")
          ) {
            return new Response(null, { status: 404 });
          }
          return new Response(
            url.pathname.endsWith("/30317")
              ? document
              : "<h1>Przerwa techniczna</h1>",
          );
        }
        return new Response(null, { status: 404 });
      }),
    );
    for (let attempt = 0; attempt < 3; attempt++) {
      expect(await runSourceCycle(sourceId)).toMatchObject({
        nextCursor: cursor,
        outcome: "failed",
      });
    }
    expect(seen).toEqual([
      "/Home/ContentHtml/30306",
      "/Home/ContentHtml/30306",
      "/Home/ContentHtml/30306",
      "/Home/ContentHtml/30316",
      "/Home/ContentHtml/30314",
    ]);
    expect(
      (await sourceState(sourceId)).config?.[ORDERED_DOCUMENT_HOLD_KEY],
    ).toMatchObject({
      skippedCanaries: [mismatched, removed, oldestRemoved].map((row) => ({
        id: row?.id,
        reason: "removed",
      })),
    });
    const storedSource = await sourceState(sourceId);
    const hold =
      orderedDocumentHoldState(storedSource.config) ??
      panic("Expected the durable canary position");
    for (const state of [
      hold,
      { documentId: hold.documentId, marker: hold.marker },
    ]) {
      const plan = await scopedDb(async (tx) => {
        await disableSortedPlansOtherThanIndexes(tx);
        return await tx.execute(
          sql`EXPLAIN (COSTS OFF) ${selectDocumentCanary(tx, { sourceId, state })}`,
        );
      });
      expectSourceLedCanaryPlan(plan);
    }
    seen.length = 0;
    const exhausted = await runSourceCycle(sourceId);
    expect(exhausted).toMatchObject({ nextCursor: cursor, outcome: "failed" });
    expect(exhausted.haltReason).toContain("no servable canary");
    expect(seen).toEqual(["/Home/ContentHtml/30306"]);
    await insertCanary({
      sourceId,
      documentId: "30317",
      payload: rows[9],
      createdAt: new Date("2025-09-03"),
    });
    const before = await decisionRow(sourceId, "30317");
    seen.length = 0;
    expect(await runSourceCycle(sourceId)).toMatchObject({
      nextCursor: "2025-09:1+0",
      outcome: "completed",
      escalatedListingStopKind: "source_unreachable",
    });
    expect(seen).toEqual([
      "/Home/ContentHtml/30306",
      "/Home/ContentHtml/30317",
    ]);
    expect(await decisionRow(sourceId, "30317")).toEqual(before);
    expect(
      (await decisionRow(sourceId, "30306"))?.metadata?.[
        READ_OUTCOME_METADATA_KEY
      ],
    ).toMatchObject({ consecutiveCycles: 3 });
  });

  test("the canary is chosen among decisions read in full, wherever their text is stored", async () => {
    const heldState = (documentId: string) => ({
      documentId,
      marker: {
        type: "document-held" as const,
        scope: "document" as const,
        stopKind: "source_unreachable" as const,
        consecutiveCycles: 3,
        reason: "Document request unavailable",
      },
    });
    const selected = async (
      sourceId: SafeId<"caseLawSource">,
      documentId: string,
    ) =>
      (
        await scopedDb(
          async (tx) =>
            await selectDocumentCanary(tx, {
              sourceId,
              state: heldState(documentId),
            }),
        )
      ).map(({ documentId: id, inlineText }) => ({ id, inlineText }));
    const blankText = (id: string): IngestionResult => ({
      ...withBlankText(fullDecision(id), " \t\n\u00a0 "),
      rawHash: `blank-${id}`,
    });

    const canonicalSource = await crawlSource();
    const full = await storeDecision(
      canonicalSource,
      fullDecision("canonical-full"),
    );
    const blank = await storeDecision(
      canonicalSource,
      blankText("canonical-blank"),
    );
    await storeDecision(canonicalSource, listingOf("canonical-listing"));
    const redacted = await storeDecision(
      canonicalSource,
      fullDecision("canonical-redacted"),
    );
    await storeDecision(canonicalSource, fullDecision("held"));
    const pending = await storeDecision(
      canonicalSource,
      fullDecision("canonical-pending"),
      unsettledUpload,
    );
    expect(
      Result.isOk(
        await redactCaseLawDecision({
          reason: "takedown",
          decisionId: redacted.id,
          scopedDb: async (callback) =>
            await db.transaction(
              async (tx) => await callback(testTransaction(tx)),
            ),
        }),
      ),
    ).toBe(true);
    // The writer kept both documents only in the corpus, the blank one
    // included: the row cannot tell its text from the full one's.
    expect([full, blank].map(storedCanonically)).toEqual([true, true]);
    expect(pending.corpusMirrorStatus).toBe("pending");
    // A pending corpus copy does not matter while the row holds the text.
    expect(pending.fulltext?.trim()).toBeTruthy();
    expect(await selected(canonicalSource, "held")).toEqual([
      { id: "canonical-pending", inlineText: true },
      { id: "canonical-blank", inlineText: false },
      { id: "canonical-full", inlineText: false },
    ]);

    const inlineSource = await crawlSource();
    await storeDecision(
      inlineSource,
      fullDecision("inline-full"),
      postgresOnly,
    );
    const listedWithText = await storeDecision(
      inlineSource,
      { ...fullDecision("inline-listing"), isListingOnly: true },
      postgresOnly,
    );
    const inlineBlank = await storeDecision(
      inlineSource,
      blankText("inline-blank"),
      postgresOnly,
    );
    // The writer stores no blank text, but rows written before it stopped do.
    await db
      .update(caseLawDecisions)
      .set({ fulltext: " \t\n\u00a0 " })
      .where(eq(caseLawDecisions.id, inlineBlank.id));
    const redactedEarlier = await storeDecision(
      inlineSource,
      fullDecision("inline-redacted-earlier"),
      postgresOnly,
    );
    await redactAsBeforeTheCheck(redactedEarlier.id);
    const keptText = await decisionRow(inlineSource, "inline-redacted-earlier");
    expect(keptText?.redactedAt).not.toBeNull();
    expect(keptText?.fulltext?.trim()).toBeTruthy();
    // A listing-only observation is not a full read, even with text stored.
    expect(listedWithText.fulltext?.trim()).toBeTruthy();
    expect(partialObservationFromMetadata(listedWithText.metadata).detail).toBe(
      OBSERVATION_DETAIL.LISTING_ONLY,
    );
    expect(await selected(inlineSource, "inline-other")).toEqual([
      { id: "inline-full", inlineText: true },
    ]);
  });

  /** A KIO decision as the writer stores it, from one recorded listing row. */
  const storedKio = (documentId: string, payload: unknown, fulltext: string) =>
    plainTextIngestionResult({
      country: "POL",
      language: "pl",
      court: "Fixture court",
      caseNumber: `Decision ${documentId}`,
      sourceDocumentId: documentId,
      fulltext,
      sourceRaw: encodeSourceRawEnvelope({
        listing: JSON.stringify(payload),
      }),
      sourceRawContentType: SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
      textFields: absentDecisionTextFields(TEXT_ABSENCE_REASON.NOT_PUBLISHED),
      metadata: {},
      rawHash: `kio-${documentId}`,
      documentAst: {},
    });

  test("real KIO cycles serve a canonically stored canary after stepping over a blank stored text", async () => {
    resetPublisherGateFixtures();
    const cursor = "2025-09:0+0";
    const sourceId = await crawlSource(ADAPTER_KEYS.PL_KIO, cursor);
    const listing = await fixtureText("pl-kio-listing-2025-09-01-p1.html");
    const detail = await fixtureText("pl-kio-detail-30308.html");
    const document = await fixtureText("pl-kio-content-30308.html.gz");
    const rows = readPlKioListing(listing)?.rows;
    if (rows === undefined) {
      panic("Expected the recorded listing");
    }
    const full = await storeDecision(
      sourceId,
      storedKio("30317", rows[9], "Izba uwzględnia odwołanie w całości."),
    );
    const blank = await storeDecision(
      sourceId,
      withBlankText(storedKio("30313", rows[5], FULL_TEXT), " \n\u00a0 "),
    );
    expect([full, blank].map(storedCanonically)).toEqual([true, true]);
    expect(textPackOf(full)).not.toBe(textPackOf(blank));
    const seen: string[] = [];
    testFetchState.set(
      asFetchMock(async (input: string | URL | Request) => {
        const url = new URL(input instanceof Request ? input.url : input);
        if (url.pathname === "/Home/GetResults") {
          return new Response(listing);
        }
        if (url.pathname.startsWith("/Home/Details/")) {
          return new Response(detail);
        }
        if (url.pathname.startsWith("/Home/ContentHtml/")) {
          seen.push(url.pathname);
          return new Response(
            url.pathname.endsWith("/30317")
              ? document
              : "<h1>Przerwa techniczna</h1>",
          );
        }
        return new Response(null, { status: 404 });
      }),
    );
    // The full text cannot be read back this cycle: the canary is
    // unavailable, and the full row stays out of the skip set.
    unreadablePacks.add(textPackOf(full));
    const failures = watchStoredCopyFailures();
    try {
      for (let attempt = 0; attempt < 3; attempt++) {
        const held = await runSourceCycle(sourceId);
        expect(held).toMatchObject({ nextCursor: cursor, outcome: "failed" });
        if (attempt === 2) {
          // The corpus copy failed, not the publisher, and the cycle says so.
          // It names neither the held answer's kind nor a publisher cooldown.
          expect(held).toMatchObject({
            stopKind: INGESTION_STOP_KIND.INTERNAL_ERROR,
            haltReason:
              "Listed document 30306 held: stored canary text unreadable",
          });
        }
      }
      const records = failures.records();
      expect(records).toEqual([
        expect.objectContaining({ decisionId: full.id, phase: "text" }),
      ]);
      // The record names the store's error class, not only the read's.
      expect(JSON.stringify(records)).toContain(
        "CorpusPayloadUnavailableError",
      );
    } finally {
      failures.restore();
      unreadablePacks.clear();
    }
    expect(seen).toEqual([
      "/Home/ContentHtml/30306",
      "/Home/ContentHtml/30306",
      "/Home/ContentHtml/30306",
    ]);
    expect(
      orderedDocumentHoldState((await sourceState(sourceId)).config)
        ?.skippedCanaries,
    ).toEqual([
      {
        id: blank.id,
        reason: "stored-text-empty",
        contentHash: blank.contentHash,
        sourceHash: blank.sourceHash,
      },
    ]);

    seen.length = 0;
    expect(await runSourceCycle(sourceId)).toMatchObject({
      nextCursor: "2025-09:1+0",
      outcome: "completed",
    });
    expect(seen).toEqual([
      "/Home/ContentHtml/30306",
      "/Home/ContentHtml/30317",
    ]);
  });

  test("real KIO cycles step over at most three blank stored texts a cycle, within the total skip cap", async () => {
    resetPublisherGateFixtures();
    const cursor = "2025-09:0+0";
    const sourceId = await crawlSource(ADAPTER_KEYS.PL_KIO, cursor);
    const listing = await fixtureText("pl-kio-listing-2025-09-01-p1.html");
    const detail = await fixtureText("pl-kio-detail-30308.html");
    const rows =
      readPlKioListing(listing)?.rows ?? panic("Expected the recorded listing");
    const blanks = [];
    for (const row of rows.slice(5, 9)) {
      blanks.push(
        await storeDecision(
          sourceId,
          withBlankText(
            storedKio(row.id ?? panic("Expected a listed id"), row, FULL_TEXT),
            " \t\n ",
          ),
        ),
      );
    }
    expect(blanks.map(storedCanonically)).toEqual([true, true, true, true]);
    const seen = new Set<string>();
    testFetchState.set(
      asFetchMock(async (input: string | URL | Request) => {
        const url = new URL(input instanceof Request ? input.url : input);
        if (url.pathname === "/Home/GetResults") {
          return new Response(listing);
        }
        if (url.pathname.startsWith("/Home/Details/")) {
          return new Response(detail);
        }
        if (url.pathname.startsWith("/Home/ContentHtml/")) {
          seen.add(url.pathname);
          return new Response("<h1>Przerwa techniczna</h1>");
        }
        return new Response(null, { status: 404 });
      }),
    );
    const skips = async () =>
      orderedDocumentHoldState((await sourceState(sourceId)).config)
        ?.skippedCanaries ?? [];

    // The third cycle reads its canary: three blank texts, then it stops for
    // this cycle without calling the source unservable.
    for (let attempt = 1; attempt <= 3; attempt++) {
      const held = await runSourceCycle(sourceId);
      expect(held).toMatchObject({ nextCursor: cursor, outcome: "failed" });
      expect(held.haltReason).not.toContain("no servable canary");
    }
    expect(await skips()).toEqual(
      blanks.slice(1).map(() => ({
        id: expect.any(String),
        reason: "stored-text-empty",
        contentHash: expect.any(String),
        sourceHash: expect.any(String),
      })),
    );
    const last = await runSourceCycle(sourceId);
    expect(last.haltReason).toContain("no servable canary");
    expect((await skips()).map(({ id }) => id).toSorted()).toEqual(
      blanks.map(({ id }) => id).toSorted(),
    );

    // Two places left under the total cap: only two blank texts are read.
    // The earlier skips name stored rows, unchanged, so none of them lapses.
    const earlier = [];
    for (let n = 0; n < MAX_DOCUMENT_CANARY_SKIPS - 2; n++) {
      earlier.push(
        await insertCanary({
          sourceId,
          documentId: `earlier-${String(n)}`,
          payload: { id: `earlier-${String(n)}` },
          createdAt: new Date("2025-01-01"),
        }),
      );
    }
    const { config } = await sourceState(sourceId);
    const hold = orderedDocumentHoldState(config) ?? panic("Expected the hold");
    await db
      .update(caseLawSources)
      .set({
        config: {
          ...config,
          [ORDERED_DOCUMENT_HOLD_KEY]: {
            ...hold,
            canaryAttempted: false,
            skippedCanaries: earlier.map((id) => ({
              id,
              reason: "removed" as const,
              contentHash: null,
            })),
          },
        },
      })
      .where(eq(caseLawSources.id, sourceId));
    const capped = await runSourceCycle(sourceId);
    expect(capped.haltReason).toContain("no servable canary");
    const atCap = await skips();
    expect(atCap).toHaveLength(MAX_DOCUMENT_CANARY_SKIPS);
    expect(
      atCap.filter(({ reason }) => reason === "stored-text-empty"),
    ).toHaveLength(2);
    // A blank text is never asked of the publisher; only the held document is.
    expect([...seen]).toEqual(["/Home/ContentHtml/30306"]);
  });

  /**
   * The recorded KIO publisher: the document of every id in `serves` reads
   * fully, any other document is unavailable. `seen` lists the documents asked.
   */
  const kioPublisherServing = async (serves: readonly string[]) => {
    const listing = await fixtureText("pl-kio-listing-2025-09-01-p1.html");
    const detail = await fixtureText("pl-kio-detail-30308.html");
    const document = await fixtureText("pl-kio-content-30308.html.gz");
    const seen: string[] = [];
    testFetchState.set(
      asFetchMock(async (input: string | URL | Request) => {
        const url = new URL(input instanceof Request ? input.url : input);
        if (url.pathname === "/Home/GetResults") {
          return new Response(listing);
        }
        if (url.pathname.startsWith("/Home/Details/")) {
          return new Response(detail);
        }
        if (url.pathname.startsWith("/Home/ContentHtml/")) {
          seen.push(url.pathname);
          return new Response(
            serves.some((id) => url.pathname.endsWith(`/${id}`))
              ? document
              : "<h1>Przerwa techniczna</h1>",
          );
        }
        return new Response(null, { status: 404 });
      }),
    );
    const rows =
      readPlKioListing(listing)?.rows ?? panic("Expected the recorded listing");
    return { rows, seen };
  };
  const FULL_TEXT = "Izba uwzględnia odwołanie w całości.";
  const holdOf = async (sourceId: SafeId<"caseLawSource">) =>
    orderedDocumentHoldState((await sourceState(sourceId)).config);

  test("real KIO cycles step over a canary whose stored text object is gone, with its own reason", async () => {
    resetPublisherGateFixtures();
    const cursor = "2025-09:0+0";
    const sourceId = await crawlSource(ADAPTER_KEYS.PL_KIO, cursor);
    const { rows } = await kioPublisherServing([]);
    const lost = await storeDecision(
      sourceId,
      storedKio("30317", rows[9], FULL_TEXT),
    );
    // The corpus object store no longer holds the canary's text: reading it
    // again gives the same answer until the row is stored again.
    lostPacks.add(textPackOf(lost));
    const failures = watchStoredCopyFailures();
    try {
      for (let attempt = 1; attempt <= 3; attempt++) {
        expect(await runSourceCycle(sourceId)).toMatchObject({
          nextCursor: cursor,
          outcome: "failed",
        });
      }
      expect(failures.records()).toEqual([
        expect.objectContaining({ decisionId: lost.id, phase: "text" }),
      ]);
      // Stepped over under the skip limits, the canary holds nothing next
      // cycle: the cycle is judged as any cycle without a servable canary.
      const fourth = await runSourceCycle(sourceId);
      expect(fourth.stopKind).not.toBe(INGESTION_STOP_KIND.INTERNAL_ERROR);
      expect(fourth.haltReason).toContain("no servable canary");
      expect(failures.records()).toHaveLength(1);
    } finally {
      failures.restore();
      lostPacks.clear();
    }
    expect((await holdOf(sourceId))?.skippedCanaries).toEqual([
      {
        id: lost.id,
        reason: "stored-copy-unreadable",
        contentHash: lost.contentHash,
        sourceHash: lost.sourceHash,
      },
    ]);
  });

  test("real KIO cycles step over a canary whose stored text does not match its recorded digest", async () => {
    resetPublisherGateFixtures();
    const cursor = "2025-09:0+0";
    const sourceId = await crawlSource(ADAPTER_KEYS.PL_KIO, cursor);
    const { rows } = await kioPublisherServing([]);
    const altered = await storeDecision(
      sourceId,
      storedKio("30317", rows[9], FULL_TEXT),
    );
    // The bytes come back other than the address recorded: every read of
    // this stored copy gives the same answer.
    alteredPacks.add(textPackOf(altered));
    const failures = watchStoredCopyFailures();
    try {
      for (let attempt = 1; attempt <= 3; attempt++) {
        const held = await runSourceCycle(sourceId);
        expect(held).toMatchObject({ nextCursor: cursor, outcome: "failed" });
        if (attempt === 3) {
          expect(held.stopKind).not.toBe(INGESTION_STOP_KIND.INTERNAL_ERROR);
          expect(held.haltReason).toContain("no servable canary");
        }
      }
      expect(failures.records()).toEqual([
        expect.objectContaining({ decisionId: altered.id, phase: "text" }),
      ]);
    } finally {
      failures.restore();
      alteredPacks.clear();
    }
    expect((await holdOf(sourceId))?.skippedCanaries).toEqual([
      expect.objectContaining({
        id: altered.id,
        reason: "stored-copy-unreadable",
      }),
    ]);
  });

  test("a canary stored again elsewhere while its text is read is read at its new place", async () => {
    resetPublisherGateFixtures();
    const cursor = "2025-09:0+0";
    const sourceId = await crawlSource(ADAPTER_KEYS.PL_KIO, cursor);
    const { rows } = await kioPublisherServing(["30317"]);
    const moved = await storeDecision(
      sourceId,
      storedKio("30317", rows[9], FULL_TEXT),
    );
    for (let attempt = 1; attempt <= 2; attempt++) {
      expect(await runSourceCycle(sourceId)).toMatchObject({
        nextCursor: cursor,
        outcome: "failed",
      });
    }

    // After the canary is chosen, the writer moves its text to another pack
    // and the old one is gone: the read follows the row to its new place.
    const location = parseCorpusLocation(
      moved.textS3Key ?? panic("Expected a text object"),
    );
    if (location.type !== "packed") {
      panic("Expected a packed text object");
    }
    const original =
      transferred.find(({ packKey }) => packKey === location.packKey) ??
      panic("Expected the canary's pack");
    const movedKey = `${location.packKey}.moved`;
    storedReads.beforePackRead = async () => {
      storedReads.beforePackRead = undefined;
      transferred.push({ ...original, packKey: movedKey });
      lostPacks.add(location.packKey);
      await db
        .update(caseLawDecisions)
        .set({
          textS3Key: formatCorpusLocation({ ...location, packKey: movedKey }),
        })
        .where(eq(caseLawDecisions.id, moved.id));
    };
    const failures = watchStoredCopyFailures();
    try {
      expect(await runSourceCycle(sourceId)).toMatchObject({
        nextCursor: "2025-09:1+0",
        outcome: "completed",
      });
      expect(failures.records()).toEqual([]);
    } finally {
      failures.restore();
      storedReads.beforePackRead = undefined;
      lostPacks.clear();
    }
  });

  test("a canary without a source hash is a candidate again once its row is written again", async () => {
    resetPublisherGateFixtures();
    const cursor = "2025-09:0+0";
    const sourceId = await crawlSource(ADAPTER_KEYS.PL_KIO, cursor);
    const { rows } = await kioPublisherServing(["30317"]);
    const listing = encodeSourceRawEnvelope({
      listing: JSON.stringify(rows[9]),
    });
    const canaryId = await insertCanary({
      sourceId,
      documentId: "30317",
      payload: rows[9],
      createdAt: new Date("2025-09-03"),
      fulltext: FULL_TEXT,
    });
    // A legacy row: no source hash and no content hash, its listing kept out
    // of the row, and the store no longer holds that listing.
    await db
      .update(caseLawDecisions)
      .set({ sourceRaw: null, sourceRawS3Key: `raw/${canaryId}` })
      .where(eq(caseLawDecisions.id, canaryId));
    storedReads.storedRawReader = async () =>
      await Promise.resolve(Result.ok(null));
    try {
      for (let attempt = 1; attempt <= 3; attempt++) {
        expect(await runSourceCycle(sourceId)).toMatchObject({
          nextCursor: cursor,
          outcome: "failed",
        });
      }
    } finally {
      storedReads.storedRawReader = undefined;
    }
    const before =
      (await decisionRow(sourceId, "30317")) ?? panic("Expected the canary");
    expect(before.sourceHash).toBeNull();
    expect((await holdOf(sourceId))?.skippedCanaries).toEqual([
      {
        id: canaryId,
        reason: "removed",
        contentHash: null,
        sourceHash: null,
        revisedAt: before.updatedAt.toISOString(),
      },
    ]);

    // The row is written again with its listing, still without a source
    // hash: when it was written is what changed.
    await db
      .update(caseLawDecisions)
      .set({ sourceRaw: listing, sourceRawS3Key: null })
      .where(eq(caseLawDecisions.id, canaryId));
    const after =
      (await decisionRow(sourceId, "30317")) ?? panic("Expected the canary");
    expect(after.sourceHash).toBeNull();
    expect(after.updatedAt.getTime()).toBeGreaterThan(
      before.updatedAt.getTime(),
    );
    expect(await runSourceCycle(sourceId)).toMatchObject({
      nextCursor: "2025-09:1+0",
      outcome: "completed",
    });
  });

  test("a canary whose text is only in its row is a candidate again once it is stored again", async () => {
    resetPublisherGateFixtures();
    const cursor = "2025-09:0+0";
    const sourceId = await crawlSource(ADAPTER_KEYS.PL_KIO, cursor);
    const { rows } = await kioPublisherServing(["30317"]);
    const inline = await storeDecision(
      sourceId,
      storedKio("30317", rows[9], FULL_TEXT),
      postgresOnly,
    );
    // Such a row has no content hash: its source hash names what was stored.
    expect(inline.contentHash).toBeNull();
    expect(inline.fulltext).toBe(FULL_TEXT);
    await db
      .update(caseLawSources)
      .set({
        config: {
          [ORDERED_DOCUMENT_HOLD_KEY]: {
            documentId: "30306",
            marker: {
              type: "document-held",
              scope: "document",
              stopKind: "source_unreachable",
              consecutiveCycles: 2,
              reason: "Document request unavailable",
            },
            skippedCanaries: [
              {
                id: inline.id,
                reason: "removed",
                contentHash: null,
                sourceHash: inline.sourceHash,
              },
            ],
          },
        },
      })
      .where(eq(caseLawSources.id, sourceId));
    const held = await runSourceCycle(sourceId);
    expect(held).toMatchObject({ nextCursor: cursor, outcome: "failed" });
    expect(held.haltReason).toContain("no servable canary");

    // The publisher revised the decision and the writer stored it again.
    const restored = await storeDecision(
      sourceId,
      {
        ...storedKio("30317", rows[9], FULL_TEXT),
        rawHash: "kio-30317-revised",
      },
      postgresOnly,
    );
    expect(restored.id).toBe(inline.id);
    expect(restored.contentHash).toBeNull();
    expect(restored.sourceHash).not.toBe(inline.sourceHash);
    expect(await runSourceCycle(sourceId)).toMatchObject({
      nextCursor: "2025-09:1+0",
      outcome: "completed",
    });
  });

  test("a decision withdrawn while its text is still in its row is never a canary and spends no skip", async () => {
    resetPublisherGateFixtures();
    const cursor = "2025-09:0+0";
    const sourceId = await crawlSource(ADAPTER_KEYS.PL_KIO, cursor);
    const { rows } = await kioPublisherServing(["30317"]);
    const inline = await storeDecision(
      sourceId,
      storedKio("30317", rows[9], FULL_TEXT),
      postgresOnly,
    );
    // The mark is written first; the row still holds its text.
    await db
      .update(caseLawDecisions)
      .set({ textWithdrawnAt: new Date("2025-10-01T00:00:00Z") })
      .where(eq(caseLawDecisions.id, inline.id));
    await db
      .update(caseLawSources)
      .set({
        config: {
          [ORDERED_DOCUMENT_HOLD_KEY]: {
            documentId: "30306",
            marker: {
              type: "document-held",
              scope: "document",
              stopKind: "source_unreachable",
              consecutiveCycles: 2,
              reason: "Document request unavailable",
            },
          },
        },
      })
      .where(eq(caseLawSources.id, sourceId));

    const held = await runSourceCycle(sourceId);
    expect(held).toMatchObject({ nextCursor: cursor, outcome: "failed" });
    expect(held.haltReason).toContain("no servable canary");
    const [source] = await db
      .select({ config: caseLawSources.config })
      .from(caseLawSources)
      .where(eq(caseLawSources.id, sourceId));
    expect(JSON.stringify(source?.config ?? null)).not.toContain(inline.id);

    // Once the withdrawal ends, the same row is a canary again.
    await db
      .update(caseLawDecisions)
      .set({ textWithdrawnAt: null })
      .where(eq(caseLawDecisions.id, inline.id));
    expect(await runSourceCycle(sourceId)).toMatchObject({
      nextCursor: "2025-09:1+0",
      outcome: "completed",
    });
  });

  test("real KIO cycles serve a canary whose blank stored text was stored again in full", async () => {
    resetPublisherGateFixtures();
    const cursor = "2025-09:0+0";
    const sourceId = await crawlSource(ADAPTER_KEYS.PL_KIO, cursor);
    const { rows, seen } = await kioPublisherServing(["30313"]);
    const blank = await storeDecision(
      sourceId,
      withBlankText(storedKio("30313", rows[5], FULL_TEXT), " \t\n "),
    );
    for (let attempt = 1; attempt <= 3; attempt++) {
      expect(await runSourceCycle(sourceId)).toMatchObject({
        nextCursor: cursor,
        outcome: "failed",
      });
    }
    expect((await holdOf(sourceId))?.skippedCanaries).toEqual([
      {
        id: blank.id,
        reason: "stored-text-empty",
        contentHash: blank.contentHash,
        sourceHash: blank.sourceHash,
      },
    ]);

    // The publisher revised the decision and the writer stored its text.
    const restored = await storeDecision(sourceId, {
      ...storedKio("30313", rows[5], FULL_TEXT),
      rawHash: "kio-30313-revised",
    });
    expect(restored.id).toBe(blank.id);
    expect(restored.contentHash).not.toBe(blank.contentHash);
    seen.length = 0;
    expect(await runSourceCycle(sourceId)).toMatchObject({
      nextCursor: "2025-09:1+0",
      outcome: "completed",
    });
    expect(seen).toEqual([
      "/Home/ContentHtml/30306",
      "/Home/ContentHtml/30313",
    ]);
  });

  test("a lost lease or an ended cycle during a stored canary read is no verdict on the canary", async () => {
    resetPublisherGateFixtures();
    const cursor = "2025-09:0+0";
    const sourceId = await crawlSource(ADAPTER_KEYS.PL_KIO, cursor);
    const { rows } = await kioPublisherServing(["30317"]);
    await storeDecision(sourceId, storedKio("30317", rows[9], FULL_TEXT));
    for (let attempt = 1; attempt <= 2; attempt++) {
      expect(await runSourceCycle(sourceId)).toMatchObject({
        nextCursor: cursor,
        outcome: "failed",
      });
    }

    // Another runner takes the lease while the canary's text is read: the
    // cycle stops as any cycle does that loses its lease.
    storedReads.beforePackRead = async () => {
      await db
        .update(caseLawSources)
        .set({ ingestionLeaseToken: createSafeId<"caseLawSource">() })
        .where(eq(caseLawSources.id, sourceId));
    };
    const failures = watchStoredCopyFailures();
    try {
      const stopped = await rejectionOf(runSourceCycle(sourceId));
      expect(stopped).toBeInstanceOf(ConcurrentModificationError);
      // Nothing calls the stored text unreadable: it was never judged.
      expect(failures.records()).toEqual([]);
    } finally {
      failures.restore();
      storedReads.beforePackRead = undefined;
      await db
        .update(caseLawSources)
        .set({ ingestionLeaseToken: null, ingestionLeaseExpiresAt: null })
        .where(eq(caseLawSources.id, sourceId));
    }
    expect(await holdOf(sourceId)).toMatchObject({
      marker: { consecutiveCycles: 2 },
    });

    // The cycle's deadline passes during the read: the cycle ends as a
    // timeout, with no verdict on the canary.
    const ending = new AbortController();
    storedReads.beforePackRead = async () => {
      ending.abort();
      throw new Error("The read ended with the cycle");
    };
    try {
      expect(
        await runSourceCycle(sourceId, {
          cycleBudget: {
            budgetMs: 600_000,
            abortEarlyOn: [ending.signal],
          },
        }),
      ).toMatchObject({
        haltReason: CYCLE_HALT_REASON.TIMEOUT,
        stopKind: INGESTION_STOP_KIND.DEADLINE,
      });
    } finally {
      storedReads.beforePackRead = undefined;
    }
    expect(await holdOf(sourceId)).toMatchObject({
      canaryAttempted: true,
      skippedCanaries: [],
    });

    expect(await runSourceCycle(sourceId)).toMatchObject({
      nextCursor: "2025-09:1+0",
      outcome: "completed",
    });
  });

  test("a hold written with the earlier removed-candidate list keeps stepping over them", async () => {
    resetPublisherGateFixtures();
    const cursor = "2025-09:0+0";
    const sourceId = await crawlSource(ADAPTER_KEYS.PL_KIO, cursor);
    const { rows, seen } = await kioPublisherServing(["30317"]);
    const removed = await storeDecision(
      sourceId,
      storedKio("30317", rows[9], FULL_TEXT),
    );
    await db
      .update(caseLawSources)
      .set({
        config: {
          [ORDERED_DOCUMENT_HOLD_KEY]: {
            documentId: "30306",
            marker: {
              type: "document-held",
              scope: "document",
              stopKind: "source_unreachable",
              consecutiveCycles: 2,
              reason: "Document request unavailable",
            },
            removedCanaryIds: [removed.id],
          },
        },
      })
      .where(eq(caseLawSources.id, sourceId));
    expect((await holdOf(sourceId))?.skippedCanaries).toEqual([
      { id: removed.id, reason: "removed" },
    ]);

    const held = await runSourceCycle(sourceId);
    expect(held).toMatchObject({ nextCursor: cursor, outcome: "failed" });
    expect(held.haltReason).toContain("no servable canary");
    expect(seen).toEqual(["/Home/ContentHtml/30306"]);
    const persisted = (await sourceState(sourceId)).config?.[
      ORDERED_DOCUMENT_HOLD_KEY
    ];
    expect(persisted).toMatchObject({
      skippedCanaries: [{ id: removed.id, reason: "removed" }],
    });
    expect(persisted).not.toHaveProperty("removedCanaryIds");
  });
  /** A KIO publisher answering the recorded pages, with a detail page per id. */
  const kioPublisher = async (
    detailOf: (id: string, recorded: string) => string,
    contentOf: (id: string) => string | Response | null,
  ) => {
    const listing = await fixtureText("pl-kio-listing-2025-09-01-p1.html");
    const detail = await fixtureText("pl-kio-detail-30308.html");
    testFetchState.set(
      asFetchMock(async (input: string | URL | Request) => {
        const url = new URL(input instanceof Request ? input.url : input);
        const id = url.pathname.split("/").at(-1) ?? "";
        if (url.pathname === "/Home/GetResults") {
          return new Response(listing);
        }
        if (url.pathname.startsWith("/Home/Details/")) {
          return new Response(detailOf(id, detail));
        }
        if (url.pathname.startsWith("/Home/ContentHtml/")) {
          const content = contentOf(id) ?? new Response(null, { status: 404 });
          return content instanceof Response ? content : new Response(content);
        }
        return new Response(null, { status: 404 });
      }),
    );
    return readPlKioListing(listing)?.rows ?? panic("Expected the listing");
  };
  /** A detail page that links its document but withholds the record's metrics. */
  const unusableDetail = (recorded: string) =>
    recorded.replaceAll("details-metrics", "details-withheld");
  const UNAVAILABLE_DOCUMENT = "<h1>Przerwa techniczna</h1>";
  /** The unusable-answer verdict a failed cycle carries, if any. */
  const verdictOf = (
    cycleResult: Awaited<ReturnType<typeof runSourceCycle>>,
  ) =>
    "unusableAnswer" in cycleResult ? cycleResult.unusableAnswer : undefined;

  test.each([
    { read: "an unusable detail page", unusable: true },
    { read: "an unavailable document", unusable: false },
  ])(
    "a KIO cycle held on $read carries the unusable verdict only for an unusable answer",
    async ({ unusable }) => {
      resetPublisherGateFixtures();
      const cursor = "2025-09:0+0";
      const sourceId = await crawlSource(ADAPTER_KEYS.PL_KIO, cursor);
      await kioPublisher(
        (_id, recorded) => (unusable ? unusableDetail(recorded) : recorded),
        () => UNAVAILABLE_DOCUMENT,
      );
      const held = await runSourceCycle(sourceId);
      expect(held).toMatchObject({ nextCursor: cursor, outcome: "failed" });
      const hold = orderedDocumentHoldState(
        (await sourceState(sourceId)).config,
      );
      expect(hold?.marker).toMatchObject({ consecutiveCycles: 1 });
      expect(hold?.marker.answerClassification).toBe(
        unusable ? "unusable" : undefined,
      );
      expect(isUnusableAnswer(verdictOf(held))).toBe(unusable);
    },
  );

  test.each([
    { read: "an unusable detail page", unusable: true },
    { read: "an unavailable document", unusable: false },
  ])(
    "a KIO canary read answered with $read carries the unusable verdict only for an unusable answer",
    async ({ unusable }) => {
      resetPublisherGateFixtures();
      const cursor = "2025-09:0+0";
      const sourceId = await crawlSource(ADAPTER_KEYS.PL_KIO, cursor);
      const rows = await kioPublisher(
        (id, recorded) =>
          unusable && id === "30317" ? unusableDetail(recorded) : recorded,
        () => UNAVAILABLE_DOCUMENT,
      );
      await insertCanary({
        sourceId,
        documentId: "30317",
        payload: rows[9],
        createdAt: new Date("2025-09-03"),
      });
      for (let attempt = 1; attempt <= 3; attempt++) {
        const held = await runSourceCycle(sourceId);
        expect(held).toMatchObject({ nextCursor: cursor, outcome: "failed" });
        // The held document itself was only unavailable; the canary is read
        // on the third cycle, and only its answer can be unusable.
        expect(isUnusableAnswer(verdictOf(held))).toBe(
          unusable && attempt === 3,
        );
      }
    },
  );

  test.each([
    {
      canary: "is not read in full",
      canaryDocument: () => UNAVAILABLE_DOCUMENT,
      // The canary names no stop of its own, so the held document's
      // unusable answer grades every cycle and its wait climbs past a minute.
      verdicts: [true, true, true, true, true],
      waits: [10_000, 20_000, 40_000, 80_000, 160_000],
    },
    {
      canary: "is refused",
      canaryDocument: () => new Response(null, { status: 403 }),
      // From the first canary read on, the canary's own refusal
      // grades the cycle: a change of class never shortens the wait, and a
      // transient stop stays within a minute.
      verdicts: [true, true, false, false, false],
      waits: [10_000, 20_000, 40_000, 60_000, 60_000],
    },
  ])(
    "real KIO cycles held on an unusable answer whose canary $canary earn that class's wait",
    async ({
      canaryDocument,
      verdicts: expectedVerdicts,
      waits: expectedWaits,
    }) => {
      resetPublisherGateFixtures();
      const cursor = "2025-09:0+0";
      const sourceId = await crawlSource(ADAPTER_KEYS.PL_KIO, cursor);
      // The held document's answer is unusable every time; the canary's detail
      // is usable.
      const rows = await kioPublisher(
        (id, recorded) =>
          id === "30317" ? recorded : unusableDetail(recorded),
        (id) => (id === "30317" ? canaryDocument() : UNAVAILABLE_DOCUMENT),
      );
      await insertCanary({
        sourceId,
        documentId: "30317",
        payload: rows[9],
        createdAt: new Date("2025-09-03"),
      });
      const verdicts: boolean[] = [];
      const waits: number[] = [];
      let run = NO_FAILURE_RUN;
      for (let attempt = 1; attempt <= 5; attempt++) {
        const held = await runSourceCycle(sourceId);
        expect(held).toMatchObject({ nextCursor: cursor, outcome: "failed" });
        verdicts.push(isUnusableAnswer(verdictOf(held)));
        const step = stepFailureRun(run, { unusableAnswer: verdictOf(held) });
        run = step.run;
        waits.push(step.delayMs);
        // The worker waits this long, which outlasts the gate's own cooldown.
        setSystemTime(Temporal.Now.instant().epochMilliseconds + step.delayMs);
      }
      expect(verdicts).toEqual([...expectedVerdicts]);
      expect(waits).toEqual([...expectedWaits]);
    },
  );

  test.each([
    { ending: "the store fails", missing: false, cycleEnds: false },
    {
      ending: "the cycle's deadline passes during a failed read",
      missing: false,
      cycleEnds: true,
    },
    {
      ending: "the cycle's deadline passes during a read that finds it gone",
      missing: true,
      cycleEnds: true,
    },
  ])(
    "a KIO canary stored-listing read where $ending carries no verdict",
    async ({ missing, cycleEnds }) => {
      resetPublisherGateFixtures();
      const cursor = "2025-09:0+0";
      const sourceId = await crawlSource(ADAPTER_KEYS.PL_KIO, cursor);
      // The held document answers unusably on every cycle.
      const rows = await kioPublisher(
        (_id, recorded) => unusableDetail(recorded),
        () => UNAVAILABLE_DOCUMENT,
      );
      const canaryId = await insertCanary({
        sourceId,
        documentId: "30317",
        payload: rows[9],
        createdAt: new Date("2025-09-03"),
      });
      // The canary's listing is kept in the raw store, out of its row.
      await db
        .update(caseLawDecisions)
        .set({ sourceRaw: null, sourceRawS3Key: `raw/${canaryId}` })
        .where(eq(caseLawDecisions.id, canaryId));
      for (let attempt = 1; attempt <= 2; attempt++) {
        expect(
          isUnusableAnswer(verdictOf(await runSourceCycle(sourceId))),
        ).toBe(true);
      }

      const ending = new AbortController();
      storedReads.storedRawReader = async (key) => {
        if (cycleEnds) {
          ending.abort();
        }
        if (missing) {
          return await Promise.resolve(Result.ok(null));
        }
        return await Promise.resolve(
          Result.err(
            new StoredRawReadError({
              message: "Stored payload read failed",
              key,
              cause: new Error("The store did not answer"),
              permanent: false,
            }),
          ),
        );
      };
      const failures = watchStoredCopyFailures();
      try {
        const third = await runSourceCycle(sourceId, {
          cycleBudget: {
            budgetMs: 600_000,
            abortEarlyOn: [ending.signal],
          },
        });
        // No answer was read on this cycle, so no verdict is carried.
        expect(isUnusableAnswer(verdictOf(third))).toBe(false);
        expect(third).toMatchObject(
          cycleEnds
            ? {
                haltReason: CYCLE_HALT_REASON.TIMEOUT,
                stopKind: INGESTION_STOP_KIND.DEADLINE,
              }
            : {
                nextCursor: cursor,
                outcome: "failed",
                stopKind: INGESTION_STOP_KIND.INTERNAL_ERROR,
              },
        );
        if (!cycleEnds) {
          expect(third.haltReason).toContain(
            "stored canary listing unreadable",
          );
        }
        expect(failures.records()).toEqual(
          cycleEnds
            ? []
            : [
                expect.objectContaining({
                  decisionId: canaryId,
                  phase: "listing",
                }),
              ],
        );
      } finally {
        failures.restore();
        storedReads.storedRawReader = undefined;
      }
      expect(await holdOf(sourceId)).toMatchObject({
        // Whether the read failed or the cycle ended around it, the held
        // document is asked again first next cycle.
        canaryAttempted: true,
        // A listing the store no longer holds is a fact about its row, kept
        // even when the cycle ended around the read.
        skippedCanaries: missing ? [{ id: canaryId, reason: "removed" }] : [],
      });
    },
  );

  test.each(["over budget", "invalid UTF-8"])(
    "a KIO canary whose stored listing is %s is stepped over with its own reason",
    async (listingFailure) => {
      resetPublisherGateFixtures();
      const cursor = "2025-09:0+0";
      const sourceId = await crawlSource(ADAPTER_KEYS.PL_KIO, cursor);
      // The held document answers unusably on every cycle.
      const rows = await kioPublisher(
        (_id, recorded) => unusableDetail(recorded),
        () => UNAVAILABLE_DOCUMENT,
      );
      const canaryId = await insertCanary({
        sourceId,
        documentId: "30317",
        payload: rows[9],
        createdAt: new Date("2025-09-03"),
      });
      await db
        .update(caseLawDecisions)
        .set({ sourceRaw: null, sourceRawS3Key: `raw/${canaryId}` })
        .where(eq(caseLawDecisions.id, canaryId));
      for (let attempt = 1; attempt <= 2; attempt++) {
        expect(
          isUnusableAnswer(verdictOf(await runSourceCycle(sourceId))),
        ).toBe(true);
      }

      storedReads.storedRawReader = async (key) =>
        listingFailure === "invalid UTF-8"
          ? Result.ok(Uint8Array.of(0xff))
          : Result.err(
              new StoredRawReadError({
                message: "Stored payload is over its read budget",
                key,
                cause: new Error("Object larger than the read budget"),
                permanent: true,
              }),
            );
      const failures = watchStoredCopyFailures();
      try {
        const third = await runSourceCycle(sourceId);
        // The canary is stepped over, so the cycle is judged on the publisher's
        // answer as any cycle without a servable canary is.
        expect(third).toMatchObject({ nextCursor: cursor, outcome: "failed" });
        expect(third.stopKind).not.toBe(INGESTION_STOP_KIND.INTERNAL_ERROR);
        expect(third.haltReason).toContain("no servable canary");
        expect(isUnusableAnswer(verdictOf(third))).toBe(true);
        expect(failures.records()).toEqual([
          expect.objectContaining({ decisionId: canaryId, phase: "listing" }),
        ]);
      } finally {
        failures.restore();
        storedReads.storedRawReader = undefined;
      }
      expect((await holdOf(sourceId))?.skippedCanaries).toEqual([
        expect.objectContaining({
          id: canaryId,
          reason: "stored-copy-unreadable",
        }),
      ]);
    },
  );

  test.each([
    { type: "read-timed-out", cycleEnds: false },
    { type: "cycle-ended", cycleEnds: true },
  ])(
    "a canary read ends as $type without asking the publisher",
    async ({ type, cycleEnds }) => {
      const sourceId = await crawlSource(ADAPTER_KEYS.PL_KIO);
      const id = "30317";
      await insertCanary({
        sourceId,
        documentId: "30316",
        payload: { id: "30316" },
        createdAt: new Date("2025-09-02"),
      });
      const canaryId = await insertCanary({
        sourceId,
        documentId: id,
        payload: { id },
        createdAt: new Date("2025-09-03"),
      });
      await db
        .update(caseLawDecisions)
        .set({ sourceRaw: null, sourceRawS3Key: `raw/${canaryId}` })
        .where(eq(caseLawDecisions.id, canaryId));

      const deadline = new AbortController();
      const timeout = new AbortController();
      let remoteEffects = 0;
      let publisherReads = 0;
      const outcome = await readDocumentCanary({
        sourceId,
        scopedDb,
        corpus: postgresOnly,
        state: {
          documentId: "30306",
          marker: {
            type: "document-held",
            scope: "document",
            stopKind: "source_unreachable",
            consecutiveCycles: 3,
            reason: "Document request unavailable",
          },
        },
        signal: AbortSignal.any([deadline.signal, timeout.signal]),
        cycleSignal: deadline.signal,
        withRemoteEffect: async (effect) => {
          remoteEffects += 1;
          if (remoteEffects === 2) {
            timeout.abort(
              new DOMException("Canary read timed out", "TimeoutError"),
            );
          }
          return await effect();
        },
        readStoredRaw: async () => {
          if (cycleEnds) {
            deadline.abort();
            return await Promise.resolve(Result.ok(null));
          }
          return await Promise.resolve(
            Result.ok(
              new TextEncoder().encode(
                encodeSourceRawEnvelope({ listing: JSON.stringify({ id }) }),
              ),
            ),
          );
        },
        identityOfStoredListing: (listing) =>
          typeof listing["id"] === "string" ? listing["id"] : undefined,
        buildDecision: async () => {
          publisherReads += 1;
          return { type: "unkeyable" };
        },
      });
      expect(outcome).toMatchObject({
        type,
        retained: [],
        skipped: cycleEnds ? [{ id: canaryId, reason: "removed" }] : [],
      });
      expect(remoteEffects).toBe(cycleEnds ? 1 : 2);
      expect(publisherReads).toBe(0);
    },
  );

  test.each(["canary read", "prefix admission"])(
    "a deadline during %s records the canary attempt while the prefix remains unapplied",
    async (interruptedAt) => {
      resetPublisherGateFixtures();
      const cursor = "2025-09:0+0";
      const sourceId = await crawlSource(ADAPTER_KEYS.PL_KIO, cursor);
      const { rows, seen } = await kioPublisherServing([
        "30306",
        "30308",
        "30317",
      ]);
      await storeDecision(sourceId, storedKio("30317", rows[9], FULL_TEXT));
      await db
        .update(caseLawSources)
        .set({
          config: {
            [ORDERED_DOCUMENT_HOLD_KEY]: {
              documentId: "30308",
              marker: {
                type: "document-held",
                scope: "document",
                stopKind: INGESTION_STOP_KIND.PUBLISHER_REFUSAL,
                consecutiveCycles: 3,
                reason: "Document request refused",
              },
            },
          },
        })
        .where(eq(caseLawSources.id, sourceId));

      // A refusal due for a canary is not asked again: the canary is read
      // instead, and the deadline passes during that read.
      const ending = new AbortController();
      const canaryAnswered = interruptedAt === "prefix admission";
      if (!canaryAnswered) {
        storedReads.beforePackRead = async () => {
          ending.abort();
          throw new Error("The read ended with the cycle");
        };
      }
      try {
        expect(
          await runSourceCycle(sourceId, {
            dbSlot: {
              acquire: async (signal) => {
                await Promise.resolve();
                signal?.throwIfAborted();
                if (canaryAnswered) {
                  ending.abort();
                }
              },
              release: () => undefined,
            },
            cycleBudget: { budgetMs: 600_000, abortEarlyOn: [ending.signal] },
          }),
        ).toMatchObject({
          nextCursor: cursor,
          inserted: 0,
          haltReason: CYCLE_HALT_REASON.TIMEOUT,
          stopKind: INGESTION_STOP_KIND.DEADLINE,
        });
      } finally {
        storedReads.beforePackRead = undefined;
      }
      expect(seen).toEqual([
        "/Home/ContentHtml/30306",
        ...(canaryAnswered ? ["/Home/ContentHtml/30317"] : []),
      ]);
      expect(await decisionRow(sourceId, "30306")).toBeUndefined();
      expect(await holdOf(sourceId)).toMatchObject({
        documentId: "30308",
        canaryAttempted: true,
      });

      // The next cycle asks the refused document before any canary, so a
      // canary read that never fits in a cycle cannot keep it unasked.
      seen.length = 0;
      expect(await runSourceCycle(sourceId)).toMatchObject({
        nextCursor: "2025-09:2+0",
        inserted: 2,
      });
      expect(seen).toEqual([
        "/Home/ContentHtml/30306",
        "/Home/ContentHtml/30308",
        "/Home/ContentHtml/30309",
      ]);
    },
  );

  test("real TK cycles keep an unusable case and escalate only after a stored ruling reads fully", async () => {
    resetPublisherGateFixtures();
    const cursor = "merits:0,0,0";
    const sourceId = await crawlSource(ADAPTER_KEYS.PL_TK, cursor);
    await insertCanary({
      sourceId,
      documentId: "25564",
      payload: {
        stage: "merits",
        caseId: "29150",
        documentId: "25564",
        caseNumber: "K 2/26",
        decisionForm: "Wyrok",
        decisionDate: "2026-06-25",
      },
      createdAt: new Date("2026-06-26"),
    });
    const before = await decisionRow(sourceId, "25564");
    const good = await fixtureText("pl-tk-case-k-2-26.html.gz", "parsers");
    const row = `<tr data-ri="0"><td><div id="wyszukiwanie:dataTable:0:dokument_:dokument"><a href="/ipo/Sprawa?cid=1&amp;dokument=25565&amp;sprawa=25565"><span class="sygnatura">Ts 3/26</span></a><br />Postanowienie o odmowie z dnia 26 czerwca 2026 r.<br /></div></td></tr>`;
    const listing = `<html><body><span>Strona wyników: 1 z 1</span><table><tbody id="wyszukiwanie:dataTable_data">${row}</tbody></table></body></html>`;
    const seen: string[] = [];
    testFetchState.set(
      asFetchMock(async (input, init) => {
        const url = new URL(input instanceof Request ? input.url : input);
        switch (url.pathname) {
          case "/ipo/":
            return new Response("<html></html>", {
              headers: { "Set-Cookie": "JSESSIONID=fixture; Path=/ipo" },
            });
          case "/ipo/Szukaj": {
            const headers = new Headers();
            for (const field of new Headers(init?.headers)
              .get("Cookie")
              ?.split(";") ?? []) {
              const value = field.trim();
              if (/^(Okres|RodzajRozstrzygniecia)=/u.test(value)) {
                headers.append("Set-Cookie", value);
              }
            }
            return new Response("<html></html>", { headers });
          }
          case "/ipo/SzukajDrukuj":
            return new Response(listing);
          case "/ipo/Sprawa": {
            const documentId = url.searchParams.get("dokument") ?? "";
            seen.push(documentId);
            return new Response(
              documentId === "25564" ? good : "<h1>Przerwa techniczna</h1>",
            );
          }
          default:
            return new Response(null, { status: 404 });
        }
      }),
    );
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(await runSourceCycle(sourceId)).toMatchObject({
        nextCursor: cursor,
        outcome: "failed",
      });
    }
    expect(await runSourceCycle(sourceId)).toMatchObject({
      nextCursor: "merits:1,0,0",
      outcome: "completed",
      escalatedListingStopKind: "source_unreachable",
    });
    expect(seen).toEqual(["25565", "25565", "25565", "25564"]);
    expect(await decisionRow(sourceId, "25564")).toEqual(before);
    expect(
      (await decisionRow(sourceId, "25565"))?.metadata?.[
        READ_OUTCOME_METADATA_KEY
      ],
    ).toMatchObject({ consecutiveCycles: 3 });
  });
});
