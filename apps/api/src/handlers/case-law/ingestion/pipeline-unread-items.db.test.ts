import { panic, Result } from "better-result";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  spyOn,
  test,
} from "bun:test";
import { and, eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/case-law-consts";
import type { AdapterKey } from "@stll/case-law-ingestion-core/ingestion-constants";
import {
  encodeSourceRawEnvelope,
  PUBLISHER_REQUEST,
  SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
  StoredRawReadError,
} from "@stll/case-law-ingestion-core/ingestion-types";
import type {
  IngestionResult,
  SyncPage,
  UnreadListedItem,
} from "@stll/case-law-ingestion-core/ingestion-types";
import {
  MAX_DOCUMENT_CANARY_SKIPS,
  ORDERED_DOCUMENT_HOLD_KEY,
  type OrderedDocumentHold,
  orderedDocumentHoldState,
} from "@stll/case-law-ingestion-core/ordered-document-hold";
import { plainTextIngestionResult } from "@stll/case-law-ingestion-core/plain-text-assembly";
import {
  CYCLE_HALT_REASON,
  INGESTION_STOP_KIND,
} from "@stll/legal-atlas/ingestion-cycle";
import { isUnusableAnswer } from "@stll/legal-atlas/unusable-answer";

import { authRelationsPart } from "@/api/db/auth-schema";
import type { ScopedDb } from "@/api/db/safe-db";
import { caseLawDecisions, caseLawSources, relations } from "@/api/db/schema";
import { redactCaseLawDecision } from "@/api/handlers/case-law/erasure";
import { czNsAdapter } from "@/api/handlers/case-law/ingestion/adapters/cz-ns";
import { readPlKioListing } from "@/api/handlers/case-law/ingestion/adapters/pl-kio";
import { resetPublisherGateFixtures } from "@/api/handlers/case-law/ingestion/adapters/publisher-request-gate";
import { runIngestionPipeline } from "@/api/handlers/case-law/ingestion/pipeline";
import { processDecision } from "@/api/handlers/case-law/ingestion/pipeline/decision";
import type { CaseLawCorpusDependencies } from "@/api/handlers/case-law/ingestion/pipeline/dependencies";
import {
  readDocumentCanary,
  selectDocumentCanary,
} from "@/api/handlers/case-law/ingestion/pipeline/document-canary";
import { DECISION_REFRESH } from "@/api/handlers/case-law/ingestion/pipeline/types";
import { UNAVAILABLE_ITEMS_CONFIG_KEY } from "@/api/handlers/case-law/ingestion/pipeline/unread-items";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  absentDecisionTextFields,
  TEXT_ABSENCE_REASON,
} from "@/api/lib/case-law/decision-text";
import {
  isReadRefusal,
  READ_OUTCOME_METADATA_KEY,
  UNAVAILABLE_CYCLES_BEFORE_MARKING,
} from "@/api/lib/errors/read-outcome";
import { ConcurrentModificationError } from "@/api/lib/errors/tagged-errors";
import { acquireCaseLawSourceIngestionLease } from "@/api/lib/legal-search/case-law-source-ingestion-lease";
import {
  formatCorpusLocation,
  parseCorpusLocation,
} from "@/api/lib/legal-search/corpus-location";
import {
  CorpusPackError,
  type EncodedPack,
} from "@/api/lib/legal-search/corpus-pack";
import type { StartCycleDeadlineOptions } from "@/api/lib/legal-search/cycle-deadline";
import { partialObservationFromMetadata } from "@/api/lib/legal-search/ingestion-normalization";
import { OBSERVATION_DETAIL } from "@/api/lib/legal-search/partial-observation-sql";
import { logger } from "@/api/lib/observability/logger";
import { MissingCorpusObjectError } from "@/api/lib/s3";
import { type FakeS3, startFakeS3 } from "@/api/tests/helpers/fake-s3";
import { createTestFetch } from "@/api/tests/helpers/test-fetch";
import { asFetchMock, asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { createTestPglite } from "@/api/tests/pglite-test-db";

// A listed item whose read stays unavailable holds its page for a bounded
// number of consecutive cycles, then the page advances: a stored row keeps
// its detail and gains the typed outcome, a never-stored item is kept as a
// listing-only row with it. A refusal is stored typed at once.

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof drizzle>;
let scopedDb: ScopedDb;
let fakeS3: FakeS3;

beforeAll(async () => {
  client = await createTestPglite();
  db = drizzle({ client, relations: { ...relations, ...authRelationsPart } });
  // The pipeline runs as the deployment's ingestion role, so a write to a
  // column that role holds no grant for fails here as it does in a deployment.
  scopedDb = async (callback) =>
    await db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL ROLE stella_ingestion`);
      return await callback(asTestRaw(tx));
    });
  fakeS3 = startFakeS3();
}, 120_000);

afterAll(async () => {
  fakeS3.stop();
  await client.close();
});

const originalFetchPage = czNsAdapter.fetchPage;
const testFetchState = createTestFetch();

afterEach(() => {
  czNsAdapter.fetchPage = originalFetchPage;
  testFetchState.restore();
});

/** Every pack the canonical writes of this file handed to the transfer. */
const transferred: EncodedPack[] = [];
/** Packs whose reads fail, as an unreachable corpus object store does. */
const unreadablePacks = new Set<string>();
/** Packs the corpus object store no longer holds. */
const lostPacks = new Set<string>();
/** Packs whose bytes come back other than they were stored. */
const alteredPacks = new Set<string>();
/** Runs before each corpus read, where a lost lease or an ending cycle lands. */
let beforePackRead: (() => Promise<void>) | undefined;
/** Reads stored raw payloads kept out of their rows, where a test sets one. */
let storedRawReader:
  Parameters<typeof runIngestionPipeline>[0]["readStoredRaw"] | undefined;

/**
 * Collects the stored-copy failure records at either severity, since the
 * failure owner, not the call site, decides which one a failure gets.
 */
const watchStoredCopyFailures = () => {
  const warn = spyOn(logger, "warn");
  const error = spyOn(logger, "error");
  return {
    records: () =>
      [...warn.mock.calls, ...error.mock.calls]
        .filter(
          ([event]) =>
            event === "case_law.ingestion.canary_stored_copy_unreadable",
        )
        .map(([, attributes]) => attributes),
    restore: () => {
      warn.mockRestore();
      error.mockRestore();
    },
  };
};

const corpus: CaseLawCorpusDependencies = {
  mode: "canonical",
  transfer: {
    layout: "packs",
    putPacks: async ({ packs }) => {
      transferred.push(...packs);
      return await Promise.resolve(Result.ok(undefined));
    },
  },
  readBytes: {
    readRange: async ({ key, offset, length }) => {
      await beforePackRead?.();
      if (lostPacks.has(key)) {
        throw new MissingCorpusObjectError({
          message: `Pack not stored: ${key}`,
          key,
        });
      }
      const pack = transferred.find(({ packKey }) => packKey === key);
      if (pack === undefined || unreadablePacks.has(key)) {
        throw new Error(`Pack not readable: ${key}`);
      }
      const bytes = pack.bytes.slice(offset, offset + length);
      if (alteredPacks.has(key)) {
        bytes[0] = ((bytes[0] ?? 0) + 1) % 256;
      }
      return await Promise.resolve(bytes);
    },
  },
};

/** Keeps the document in the row, as a deployment without a corpus does. */
const postgresOnly: CaseLawCorpusDependencies = {
  mode: "off",
  transfer: {
    layout: "packs",
    putPacks: () => {
      throw new TypeError("a postgres-only write must not transfer packs");
    },
  },
};

/** A canonical write whose upload never lands, so its mirror stays pending. */
const unsettledUpload: CaseLawCorpusDependencies = {
  ...corpus,
  transfer: {
    layout: "packs",
    putPacks: async () =>
      await Promise.resolve(
        Result.err(new CorpusPackError({ message: "Fixture upload refused" })),
      ),
  },
};

let observationOrder = 0n;

/** Stores a decision through the ingestion writer and returns its row. */
const storeDecision = async (
  sourceId: SafeId<"caseLawSource">,
  input: IngestionResult,
  storage: CaseLawCorpusDependencies = corpus,
) => {
  observationOrder += 1n;
  await processDecision({
    input,
    observationOrder,
    sourceId,
    scopedDb,
    observedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, Number(observationOrder))),
    refresh: DECISION_REFRESH.WHEN_SOURCE_CHANGED,
    corpus: storage,
  });
  return (
    (await decisionRow(
      sourceId,
      input.sourceDocumentId ?? panic("Expected a keyed decision"),
    )) ?? panic(`Expected ${String(input.sourceDocumentId)} to be stored`)
  );
};

/** Whether a stored row keeps its document in the corpus, not in the row. */
const storedCanonically = (row: {
  fulltext: string | null;
  textS3Key: string | null;
  corpusMirrorStatus: string;
}) =>
  row.fulltext === null &&
  row.textS3Key !== null &&
  row.corpusMirrorStatus === "settled";

/** The pack a canonical row's text object lives in. */
const textPackOf = (row: { textS3Key: string | null }): string => {
  const location = parseCorpusLocation(
    row.textS3Key ?? panic("Expected a text object"),
  );
  return location.type === "packed"
    ? location.packKey
    : panic("Expected a packed text object");
};

/** A fresh source under the registered adapter key the tests drive. */
const crawlSource = async (
  adapterKey: AdapterKey = ADAPTER_KEYS.CZ_NS,
  cursor = "page-1",
): Promise<SafeId<"caseLawSource">> => {
  await db
    .update(caseLawSources)
    .set({ adapterKey: sql`'retired-' || ${caseLawSources.id}` })
    .where(eq(caseLawSources.adapterKey, adapterKey));
  const sourceId = createSafeId<"caseLawSource">();
  await db.insert(caseLawSources).values({
    id: sourceId,
    adapterKey,
    name: "unread items fixture",
    syncCursor: cursor,
  });
  return sourceId;
};

const BASE = {
  court: "Nejvyšší soud",
  country: "CZE",
  language: "cs",
  decisionDate: "2024-01-10",
  decisionType: "usnesení",
  textFields: absentDecisionTextFields(TEXT_ABSENCE_REASON.NOT_PUBLISHED),
} as const;

const fullDecision = (id: string): IngestionResult =>
  plainTextIngestionResult({
    ...BASE,
    caseNumber: `21 Cdo ${id}/2024`,
    sourceDocumentId: id,
    fulltext: `Nejvyšší soud rozhodl ve věci ${id}.`,
    metadata: { senate: "21" },
    rawHash: `full-${id}`,
    documentAst: {},
  });

const listingOf = (id: string): UnreadListedItem["listing"] => ({
  ...plainTextIngestionResult({
    ...BASE,
    caseNumber: `21 Cdo ${id}/2024`,
    sourceDocumentId: id,
    isListingOnly: true,
    metadata: { senate: "21" },
    rawHash: `listing-${id}`,
    documentAst: {},
  }),
  sourceDocumentId: id,
  isListingOnly: true,
});

const noContent = (id: string): UnreadListedItem => ({
  listing: listingOf(id),
  outcome: { type: "unavailable", cause: { kind: "no-content", status: 204 } },
});

const emptyServerError = (id: string): UnreadListedItem => ({
  listing: listingOf(id),
  outcome: { type: "unavailable", cause: { kind: "status", status: 500 } },
});

const forbidden = (id: string): UnreadListedItem => ({
  listing: listingOf(id),
  outcome: {
    type: "refused",
    status: 403,
    scope: "document",
    cause: { kind: "http-status", retryAfter: null },
  },
});

/** One crawl cycle over one page; returns where the cursor stands after it. */
const cycle = async (
  sourceId: SafeId<"caseLawSource">,
  page: Omit<SyncPage, "nextCursor" | "publisherRequest">,
  maxDecisions?: number,
  dbSlot?: Parameters<typeof runIngestionPipeline>[0]["dbSlot"],
) => {
  czNsAdapter.fetchPage = async () =>
    Result.ok({
      ...page,
      publisherRequest: PUBLISHER_REQUEST.ANSWERED,
      nextCursor: "page-2",
    });
  return await runSourceCycle(sourceId, maxDecisions, dbSlot);
};

const runSourceCycle = async (
  sourceId: SafeId<"caseLawSource">,
  maxDecisions?: number,
  dbSlot?: Parameters<typeof runIngestionPipeline>[0]["dbSlot"],
  cycleBudget?: StartCycleDeadlineOptions,
) => {
  const sourceLease =
    (await acquireCaseLawSourceIngestionLease({ scopedDb, sourceId })) ??
    panic("expected the source lease to be free");
  try {
    return await runIngestionPipeline({
      acquireStoredTotalAdmission: async () => "held",
      source: sourceLease.source,
      sourceLease,
      scopedDb,
      maxPages: 1,
      ...(maxDecisions === undefined ? {} : { maxDecisions }),
      ...(dbSlot === undefined ? {} : { dbSlot }),
      ...(cycleBudget === undefined ? {} : { cycle: cycleBudget }),
      ...(storedRawReader === undefined
        ? {}
        : { readStoredRaw: storedRawReader }),
      corpus,
    });
  } finally {
    await sourceLease.release();
  }
};

const fixtureText = async (
  name: string,
  directory = "adapters",
): Promise<string> => {
  const file = Bun.file(
    new URL(`${directory}/__fixtures__/${name}`, import.meta.url),
  );
  return name.endsWith(".gz")
    ? new TextDecoder().decode(Bun.gunzipSync(await file.bytes()))
    : await file.text();
};

const insertCanary = async ({
  sourceId,
  documentId,
  payload,
  createdAt,
  fulltext = "The stored ruling is preserved byte for byte.",
}: {
  sourceId: SafeId<"caseLawSource">;
  documentId: string;
  payload: unknown;
  createdAt: Date;
  fulltext?: string;
}) => {
  const id = createSafeId<"caseLawDecision">();
  await db.insert(caseLawDecisions).values({
    id,
    sourceId,
    sourceDocumentId: documentId,
    country: "POL",
    language: "pl",
    court: "Fixture court",
    caseNumber: `Decision ${documentId}`,
    fulltext,
    sourceRaw: encodeSourceRawEnvelope({ listing: JSON.stringify(payload) }),
    sourceRawContentType: SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
    createdAt,
  });
  return id;
};

const REDACTION_CHECK = "case_law_decisions_redacted_payload_erased";

/**
 * Redacts a row as one redacted before the erasure check existed: its
 * payload stays. The check is added without validating existing rows, so
 * such a row can be in a deployment's table.
 */
const redactAsBeforeTheCheck = async (
  decisionId: SafeId<"caseLawDecision">,
) => {
  const { rows } = await db.execute<{ definition: string }>(
    sql`select pg_get_constraintdef(oid) as definition from pg_constraint where conname = ${REDACTION_CHECK}`,
  );
  const definition = (
    rows[0]?.definition ?? panic("Expected the check")
  ).replace(/\s+NOT VALID$/u, "");
  await db.execute(
    sql`alter table case_law_decisions drop constraint ${sql.identifier(REDACTION_CHECK)}`,
  );
  try {
    await db
      .update(caseLawDecisions)
      .set({ redactedAt: new Date("2025-01-02T00:00:00Z") })
      .where(eq(caseLawDecisions.id, decisionId));
  } finally {
    await db.execute(
      sql`alter table case_law_decisions add constraint ${sql.identifier(REDACTION_CHECK)} ${sql.raw(definition)} not valid`,
    );
  }
};

const sourceState = async (sourceId: SafeId<"caseLawSource">) =>
  (
    await db
      .select({
        cursor: caseLawSources.syncCursor,
        config: caseLawSources.config,
      })
      .from(caseLawSources)
      .where(eq(caseLawSources.id, sourceId))
  ).at(0) ?? panic("the source row is gone");

const decisionRow = async (
  sourceId: SafeId<"caseLawSource">,
  sourceDocumentId: string,
) =>
  (
    await db
      .select()
      .from(caseLawDecisions)
      .where(
        and(
          eq(caseLawDecisions.sourceId, sourceId),
          eq(caseLawDecisions.sourceDocumentId, sourceDocumentId),
        ),
      )
  ).at(0);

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
        await tx.execute(sql`SET LOCAL enable_seqscan = off`);
        await tx.execute(sql`SET LOCAL enable_sort = off`);
        return await tx.execute(
          sql`EXPLAIN (COSTS OFF) ${selectDocumentCanary(tx, { sourceId, state })}`,
        );
      });
      const lines = JSON.stringify(plan);
      expect(lines).toContain(
        "Index Scan Backward using case_law_decisions_source_generation_cursor_idx",
      );
      expect(lines).not.toContain("Seq Scan");
      expect(lines).not.toContain("Sort");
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
      ...fullDecision(id),
      fulltext: " \t\n\u00a0 ",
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
          decisionId: redacted.id,
          scopedDb: async (callback) =>
            await db.transaction(async (tx) => await callback(asTestRaw(tx))),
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
    await storeDecision(inlineSource, blankText("inline-blank"), postgresOnly);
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
      storedKio("30313", rows[5], " \n\u00a0 "),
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
          storedKio(row.id ?? panic("Expected a listed id"), row, " \t\n "),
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
    beforePackRead = async () => {
      beforePackRead = undefined;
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
      beforePackRead = undefined;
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
    storedRawReader = async () => await Promise.resolve(Result.ok(null));
    try {
      for (let attempt = 1; attempt <= 3; attempt++) {
        expect(await runSourceCycle(sourceId)).toMatchObject({
          nextCursor: cursor,
          outcome: "failed",
        });
      }
    } finally {
      storedRawReader = undefined;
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

  test("real KIO cycles serve a canary whose blank stored text was stored again in full", async () => {
    resetPublisherGateFixtures();
    const cursor = "2025-09:0+0";
    const sourceId = await crawlSource(ADAPTER_KEYS.PL_KIO, cursor);
    const { rows, seen } = await kioPublisherServing(["30313"]);
    const blank = await storeDecision(
      sourceId,
      storedKio("30313", rows[5], " \t\n "),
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
    beforePackRead = async () => {
      await db
        .update(caseLawSources)
        .set({ ingestionLeaseToken: createSafeId<"caseLawSource">() })
        .where(eq(caseLawSources.id, sourceId));
    };
    const failures = watchStoredCopyFailures();
    try {
      const stopped = await runSourceCycle(sourceId).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(stopped).toBeInstanceOf(ConcurrentModificationError);
      // Nothing calls the stored text unreadable: it was never judged.
      expect(failures.records()).toEqual([]);
    } finally {
      failures.restore();
      beforePackRead = undefined;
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
    beforePackRead = async () => {
      ending.abort();
      throw new Error("The read ended with the cycle");
    };
    try {
      expect(
        await runSourceCycle(sourceId, undefined, undefined, {
          budgetMs: 600_000,
          abortEarlyOn: [ending.signal],
        }),
      ).toMatchObject({
        haltReason: CYCLE_HALT_REASON.TIMEOUT,
        stopKind: INGESTION_STOP_KIND.DEADLINE,
      });
    } finally {
      beforePackRead = undefined;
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
    contentOf: (id: string) => string | null,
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
          const content = contentOf(id);
          return content === null
            ? new Response(null, { status: 404 })
            : new Response(content);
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
      storedRawReader = async (key) => {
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
        const third = await runSourceCycle(sourceId, undefined, undefined, {
          budgetMs: 600_000,
          abortEarlyOn: [ending.signal],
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
        storedRawReader = undefined;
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

      storedRawReader = async (key) =>
        await Promise.resolve(
          listingFailure === "invalid UTF-8"
            ? Result.ok(Uint8Array.of(0xff))
            : Result.err(
                new StoredRawReadError({
                  message: "Stored payload is over its read budget",
                  key,
                  cause: new Error("Object larger than the read budget"),
                  permanent: true,
                }),
              ),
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
        storedRawReader = undefined;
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
        buildDecision: () => {
          publisherReads += 1;
          return Promise.resolve({ type: "unkeyable" });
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
        beforePackRead = async () => {
          ending.abort();
          throw new Error("The read ended with the cycle");
        };
      }
      try {
        expect(
          await runSourceCycle(
            sourceId,
            undefined,
            {
              acquire: async (signal) => {
                await Promise.resolve();
                signal?.throwIfAborted();
                if (canaryAnswered) {
                  ending.abort();
                }
              },
              release: () => undefined,
            },
            { budgetMs: 600_000, abortEarlyOn: [ending.signal] },
          ),
        ).toMatchObject({
          nextCursor: cursor,
          inserted: 0,
          haltReason: CYCLE_HALT_REASON.TIMEOUT,
          stopKind: INGESTION_STOP_KIND.DEADLINE,
        });
      } finally {
        beforePackRead = undefined;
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

  test("a page of only unread items writes under the database slot", async () => {
    const sourceId = await crawlSource();
    const sourceLease =
      (await acquireCaseLawSourceIngestionLease({ scopedDb, sourceId })) ??
      panic("expected the source lease to be free");
    czNsAdapter.fetchPage = async () =>
      await Promise.resolve(
        Result.ok({
          decisions: [],
          unreadItems: [forbidden("slotted")],
          publisherRequest: PUBLISHER_REQUEST.ANSWERED,
          nextCursor: "page-2",
        }),
      );
    const slot = { acquired: 0, released: 0 };

    await runIngestionPipeline({
      acquireStoredTotalAdmission: async () => "held",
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
    expect(await decisionRow(sourceId, "slotted")).toBeDefined();
  });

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
