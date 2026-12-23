import { Result } from "better-result";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import { encodePlNsaCursor } from "@stll/case-law-adapters/pl-nsa";
import { PL_NSA_SNAPSHOT } from "@stll/case-law-adapters/pl-nsa-dataset";
import { encodePlUodoCursor } from "@stll/case-law-adapters/pl-uodo";
import { encodePlUokikCursor } from "@stll/case-law-adapters/pl-uokik";
import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/case-law-consts";
import {
  EMPTY_AST,
  PUBLISHER_REQUEST,
} from "@stll/case-law-ingestion-core/ingestion-types";
import { plainTextIngestionResult } from "@stll/case-law-ingestion-core/plain-text-assembly";
import { getPublisherRequestGate } from "@stll/case-law-ingestion-core/publisher-request-gate-hook";
import { Temporal } from "@stll/time";

import { authRelationsPart } from "@/api/db/auth-schema";
import type { ScopedDb } from "@/api/db/safe-db";
import {
  caseLawDecisions,
  caseLawSources,
  legislationSources,
  relations,
} from "@/api/db/schema";
import {
  CZ_UOHS_SYNTHETIC_LISTING,
  czUohsSyntheticPdf,
} from "@/api/handlers/case-law/ingestion/adapters/__fixtures__/cz-uohs.synthetic";
import { czNsAdapter } from "@/api/handlers/case-law/ingestion/adapters/cz-ns";
import {
  CZ_UOHS_PAGE_SIZE,
  czUohsAdapter,
} from "@/api/handlers/case-law/ingestion/adapters/cz-uohs";
import { runIngestionPipeline } from "@/api/handlers/case-law/ingestion/pipeline";
import { createSafeId } from "@/api/lib/branded-types";
import {
  absentDecisionTextFields,
  TEXT_ABSENCE_REASON,
} from "@/api/lib/case-law/decision-text";
import {
  advanceCorpusIngestionCheckpoint,
  CORPUS_SOURCE_TYPE,
  INGESTION_CHECKPOINT_STATUS,
  PUBLISHER_CHECK,
} from "@/api/lib/corpus-ingestion-checkpoint";
import { AdapterFetchError } from "@/api/lib/errors/tagged-errors";
import { acquireCaseLawSourceIngestionLease } from "@/api/lib/legal-search/case-law-source-ingestion-lease";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import { createTestFetch } from "@/api/tests/helpers/test-fetch";
import { asFetchMock } from "@/api/tests/helpers/test-tool-set";
import {
  createIngestionRoleScopedDb,
  createTestPglite,
} from "@/api/tests/pglite-test-db";

const testFetchState = createTestFetch();

let client: Awaited<ReturnType<typeof createTestPglite>> | undefined;
let db: ReturnType<typeof drizzle>;
let scopedDb: ScopedDb;

const caseLawSourceId = createSafeId<"caseLawSource">();
const lifecycleSourceId = createSafeId<"caseLawSource">();
const officeCheckpointSourceId = createSafeId<"caseLawSource">();
const legislationSourceId = createSafeId<"legislationSource">();
const ingestionLeaseToken = createSafeId<"caseLawSourceIngestionLease">();

beforeAll(
  async () => {
    client = await createTestPglite();
    db = drizzle({
      client,
      relations: { ...relations, ...authRelationsPart },
    });

    await db.insert(caseLawSources).values({
      id: caseLawSourceId,
      adapterKey: "checkpoint-case-law",
      name: "Checkpoint case-law source",
    });
    await db.insert(caseLawSources).values({
      id: lifecycleSourceId,
      adapterKey: ADAPTER_KEYS.CZ_NS,
      name: "Lifecycle case-law source",
    });
    await db.insert(caseLawSources).values({
      id: officeCheckpointSourceId,
      adapterKey: ADAPTER_KEYS.CZ_UOHS,
      name: "Office listing checkpoint source",
    });
    await db.insert(legislationSources).values({
      id: legislationSourceId,
      adapterKey: "checkpoint-legislation",
      name: "Checkpoint legislation source",
    });

    scopedDb = createIngestionRoleScopedDb(db);
  },
  { timeout: 30_000 },
);

beforeEach(async () => {
  await db
    .update(caseLawSources)
    .set({
      syncCursor: null,
      observationOrder: 1n,
      checkpointObservationOrder: 0n,
      ingestionLeaseToken,
      ingestionLeaseExpiresAt: new Date("2099-01-01T00:00:00.000Z"),
    })
    .where(eq(caseLawSources.id, caseLawSourceId));
  await db
    .update(caseLawSources)
    .set({
      syncCursor: null,
      observationOrder: 0n,
      checkpointObservationOrder: 0n,
      ingestionLeaseToken: null,
      ingestionLeaseExpiresAt: null,
    })
    .where(eq(caseLawSources.id, lifecycleSourceId));
  await db
    .delete(caseLawDecisions)
    .where(eq(caseLawDecisions.sourceId, lifecycleSourceId));
  await db
    .update(caseLawSources)
    .set({
      syncCursor: null,
      lastSyncAt: null,
      lastCompleteListingAt: null,
    })
    .where(eq(caseLawSources.id, officeCheckpointSourceId));
  await db
    .update(legislationSources)
    .set({ syncCursor: null })
    .where(eq(legislationSources.id, legislationSourceId));
});

afterAll(async () => {
  if (client !== undefined) {
    await client.close();
  }
});

describe("advanceCorpusIngestionCheckpoint", () => {
  test("advances both supported corpus source types", async () => {
    const caseLaw = await advanceCorpusIngestionCheckpoint({
      expectedCursor: null,
      nextCursor: "case-page-2",
      scopedDb,
      source: {
        id: caseLawSourceId,
        leaseToken: ingestionLeaseToken,
        observationOrder: 1n,
        publisherCheck: PUBLISHER_CHECK.ANSWERED,
        type: CORPUS_SOURCE_TYPE.CASE_LAW,
      },
    });
    const legislation = await advanceCorpusIngestionCheckpoint({
      expectedCursor: null,
      nextCursor: "legislation-page-2",
      scopedDb,
      source: {
        id: legislationSourceId,
        publisherCheck: PUBLISHER_CHECK.ANSWERED,
        type: CORPUS_SOURCE_TYPE.LEGISLATION,
      },
    });

    expect(caseLaw).toEqual({
      cursor: "case-page-2",
      status: INGESTION_CHECKPOINT_STATUS.ADVANCED,
    });
    expect(
      (
        await db
          .select({
            order: caseLawSources.checkpointObservationOrder,
          })
          .from(caseLawSources)
          .where(eq(caseLawSources.id, caseLawSourceId))
          .limit(1)
      ).at(0)?.order,
    ).toBe(1n);
    expect(legislation).toEqual({
      cursor: "legislation-page-2",
      status: INGESTION_CHECKPOINT_STATUS.ADVANCED,
    });
  });

  test("recognizes an exact checkpoint replay", async () => {
    const transition = {
      expectedCursor: null,
      nextCursor: "page-2",
      scopedDb,
      source: {
        id: caseLawSourceId,
        leaseToken: ingestionLeaseToken,
        observationOrder: 1n,
        publisherCheck: PUBLISHER_CHECK.ANSWERED,
        type: CORPUS_SOURCE_TYPE.CASE_LAW,
      },
    };

    await advanceCorpusIngestionCheckpoint(transition);
    const replay = await advanceCorpusIngestionCheckpoint(transition);

    expect(replay).toEqual({
      cursor: "page-2",
      status: INGESTION_CHECKPOINT_STATUS.ALREADY_CURRENT,
    });
  });

  test("allows only one divergent writer from the same cursor", async () => {
    const transitions = await Promise.all([
      advanceCorpusIngestionCheckpoint({
        expectedCursor: null,
        nextCursor: "winner-a",
        scopedDb,
        source: {
          id: caseLawSourceId,
          leaseToken: ingestionLeaseToken,
          observationOrder: 1n,
          publisherCheck: PUBLISHER_CHECK.ANSWERED,
          type: CORPUS_SOURCE_TYPE.CASE_LAW,
        },
      }),
      advanceCorpusIngestionCheckpoint({
        expectedCursor: null,
        nextCursor: "winner-b",
        scopedDb,
        source: {
          id: caseLawSourceId,
          leaseToken: ingestionLeaseToken,
          observationOrder: 1n,
          publisherCheck: PUBLISHER_CHECK.ANSWERED,
          type: CORPUS_SOURCE_TYPE.CASE_LAW,
        },
      }),
    ]);
    const [stored] = await db
      .select({ cursor: caseLawSources.syncCursor })
      .from(caseLawSources)
      .where(eq(caseLawSources.id, caseLawSourceId));
    if (!stored) {
      throw new Error("checkpoint source unexpectedly missing");
    }

    expect(
      transitions.filter(
        ({ status }) => status === INGESTION_CHECKPOINT_STATUS.ADVANCED,
      ),
    ).toHaveLength(1);
    for (const result of transitions) {
      if (result.status === INGESTION_CHECKPOINT_STATUS.MISSING) {
        throw new Error("checkpoint source unexpectedly missing");
      }
      expect(result.cursor).toBe(stored.cursor);
    }
  });

  test("does not let a stale writer move the cursor backward", async () => {
    await advanceCorpusIngestionCheckpoint({
      expectedCursor: null,
      nextCursor: "page-3",
      scopedDb,
      source: {
        id: caseLawSourceId,
        leaseToken: ingestionLeaseToken,
        observationOrder: 1n,
        publisherCheck: PUBLISHER_CHECK.ANSWERED,
        type: CORPUS_SOURCE_TYPE.CASE_LAW,
      },
    });

    const stale = await advanceCorpusIngestionCheckpoint({
      expectedCursor: null,
      nextCursor: "page-2",
      scopedDb,
      source: {
        id: caseLawSourceId,
        leaseToken: ingestionLeaseToken,
        observationOrder: 1n,
        publisherCheck: PUBLISHER_CHECK.ANSWERED,
        type: CORPUS_SOURCE_TYPE.CASE_LAW,
      },
    });

    expect(stale).toEqual({
      cursor: "page-3",
      status: INGESTION_CHECKPOINT_STATUS.SUPERSEDED,
    });
  });

  test("holds a cursor behind the greatest observation token", async () => {
    await db
      .update(caseLawSources)
      .set({
        syncCursor: "page-3",
        observationOrder: 3n,
        checkpointObservationOrder: 3n,
      })
      .where(eq(caseLawSources.id, caseLawSourceId));

    const delayedHold = await advanceCorpusIngestionCheckpoint({
      expectedCursor: "page-3",
      nextCursor: "page-3",
      scopedDb,
      source: {
        id: caseLawSourceId,
        leaseToken: ingestionLeaseToken,
        observationOrder: 1n,
        publisherCheck: PUBLISHER_CHECK.ANSWERED,
        type: CORPUS_SOURCE_TYPE.CASE_LAW,
      },
    });
    const delayedAdvance = await advanceCorpusIngestionCheckpoint({
      expectedCursor: "page-3",
      nextCursor: "page-4",
      scopedDb,
      source: {
        id: caseLawSourceId,
        leaseToken: ingestionLeaseToken,
        observationOrder: 2n,
        publisherCheck: PUBLISHER_CHECK.ANSWERED,
        type: CORPUS_SOURCE_TYPE.CASE_LAW,
      },
    });
    const currentAdvance = await advanceCorpusIngestionCheckpoint({
      expectedCursor: "page-3",
      nextCursor: "page-4",
      scopedDb,
      source: {
        id: caseLawSourceId,
        leaseToken: ingestionLeaseToken,
        observationOrder: 3n,
        publisherCheck: PUBLISHER_CHECK.ANSWERED,
        type: CORPUS_SOURCE_TYPE.CASE_LAW,
      },
    });

    expect(delayedHold.status).toBe(
      INGESTION_CHECKPOINT_STATUS.ALREADY_CURRENT,
    );
    expect(delayedAdvance.status).toBe(INGESTION_CHECKPOINT_STATUS.SUPERSEDED);
    expect(currentAdvance.status).toBe(INGESTION_CHECKPOINT_STATUS.ADVANCED);
    expect(
      (
        await db
          .select({
            cursor: caseLawSources.syncCursor,
            order: caseLawSources.checkpointObservationOrder,
          })
          .from(caseLawSources)
          .where(eq(caseLawSources.id, caseLawSourceId))
          .limit(1)
      ).at(0),
    ).toEqual({ cursor: "page-4", order: 3n });
  });

  test("reports a missing source", async () => {
    const result = await advanceCorpusIngestionCheckpoint({
      expectedCursor: null,
      nextCursor: "page-2",
      scopedDb,
      source: {
        id: createSafeId<"caseLawSource">(),
        leaseToken: ingestionLeaseToken,
        observationOrder: 1n,
        publisherCheck: PUBLISHER_CHECK.ANSWERED,
        type: CORPUS_SOURCE_TYPE.CASE_LAW,
      },
    });

    expect(result).toEqual({
      status: INGESTION_CHECKPOINT_STATUS.MISSING,
    });
  });
});

describe("case-law source ingestion lease", () => {
  test("a cached continuation records document contact with the office without a complete listing checkpoint", async () => {
    const record = CZ_UOHS_SYNTHETIC_LISTING.rozhodnutí[0];
    if (record === undefined) {
      throw new Error("The ÚOHS export fixture needs a record");
    }
    const listing = Array.from(
      { length: CZ_UOHS_PAGE_SIZE + 1 },
      (_, index) => ({
        ...record,
        iri: record.iri.replace(
          "detail-90001.html",
          () => `detail-${90_001 + index}.html`,
        ),
        dokument: index === CZ_UOHS_PAGE_SIZE ? record.dokument : [],
      }),
    );
    let listingReads = 0;
    let documentReads = 0;
    testFetchState.set(
      asFetchMock(async (input: string | URL | Request) => {
        const url = input instanceof Request ? input.url : String(input);
        if (url.endsWith("/opendata/rozhodnuti.jsonld")) {
          listingReads += 1;
          return Response.json({ rozhodnutí: listing });
        }
        documentReads += 1;
        return new Response(czUohsSyntheticPdf());
      }),
    );

    const primed = (
      await czUohsAdapter.fetchPage(null, {}, undefined)
    ).unwrap();
    expect(primed.decisions).toHaveLength(CZ_UOHS_PAGE_SIZE);
    const sourceId = officeCheckpointSourceId;
    await db
      .update(caseLawSources)
      .set({ syncCursor: primed.nextCursor })
      .where(eq(caseLawSources.id, sourceId));
    const lease = await acquireCaseLawSourceIngestionLease({
      scopedDb,
      sourceId,
    });
    if (lease === null) {
      throw new Error(
        "The cached listing checkpoint fixture must hold the ingestion lease",
      );
    }
    const fakeS3 = startFakeS3();
    try {
      const cycle = await runIngestionPipeline({
        publisherGate: getPublisherRequestGate(),
        checkPublisherProceedings: undefined,
        maxPages: 1,
        scopedDb,
        source: lease.source,
        sourceLease: lease,
      });
      expect(cycle).toMatchObject({ inserted: 1, pagesProcessed: 1 });
      expect(listingReads).toBe(1);
      expect(documentReads).toBe(1);
      const checkpoint = (
        await db
          .select({
            cursor: caseLawSources.syncCursor,
            listingAt: caseLawSources.lastCompleteListingAt,
            lastSyncAt: caseLawSources.lastSyncAt,
          })
          .from(caseLawSources)
          .where(eq(caseLawSources.id, sourceId))
          .limit(1)
      ).at(0);
      expect(checkpoint).toEqual({
        cursor: cycle.nextCursor,
        listingAt: null,
        lastSyncAt: expect.any(Date),
      });
      expect(checkpoint?.cursor).not.toBe(primed.nextCursor);
    } finally {
      fakeS3.stop();
      await lease.release();
    }
  });

  test.each([
    ["empty", 0, false, false],
    ["halted", 1, true, false],
    ["applied and nonempty", 1, false, true],
  ] as const)(
    "the office's %s listing page records only eligible recovery evidence",
    async (_label, completeListingCount, halt, expectProof) => {
      const sourceId = officeCheckpointSourceId;
      const lease = await acquireCaseLawSourceIngestionLease({
        scopedDb,
        sourceId,
      });
      if (lease === null) {
        throw new Error(
          "The office checkpoint fixture must hold the ingestion lease",
        );
      }
      const originalFetchPage = czUohsAdapter.fetchPage;
      czUohsAdapter.fetchPage = async () =>
        Result.ok({
          decisions: [],
          publisherRequest: PUBLISHER_REQUEST.ANSWERED,
          completeListingCount,
          itemBuildFailures: halt
            ? [{ kind: "build_failed" as const, reference: null }]
            : undefined,
          nextCursor: "office-listing-page",
        });
      try {
        const cycle = await runIngestionPipeline({
          publisherGate: getPublisherRequestGate(),
          checkPublisherProceedings: undefined,
          maxPages: 1,
          scopedDb,
          source: lease.source,
          sourceLease: lease,
        });
        expect(cycle.pagesProcessed).toBe(halt ? 0 : 1);
        const row = (
          await db
            .select({
              cursor: caseLawSources.syncCursor,
              listingAt: caseLawSources.lastCompleteListingAt,
              lastSyncAt: caseLawSources.lastSyncAt,
            })
            .from(caseLawSources)
            .where(eq(caseLawSources.id, sourceId))
            .limit(1)
        ).at(0);
        expect(row).toEqual({
          cursor: halt ? null : "office-listing-page",
          listingAt: expectProof ? expect.any(Date) : null,
          lastSyncAt: expect.any(Date),
        });
      } finally {
        czUohsAdapter.fetchPage = originalFetchPage;
        await lease.release();
      }
    },
  );

  test("admits one fetch owner and reloads the cursor after handoff", async () => {
    await db
      .update(caseLawSources)
      .set({ ingestionLeaseToken: null, ingestionLeaseExpiresAt: null })
      .where(eq(caseLawSources.id, caseLawSourceId));

    const first = await acquireCaseLawSourceIngestionLease({
      scopedDb,
      sourceId: caseLawSourceId,
    });
    if (!first) {
      throw new Error("first source lease was not acquired");
    }

    const overlapping = await acquireCaseLawSourceIngestionLease({
      scopedDb,
      sourceId: caseLawSourceId,
    });
    expect(overlapping).toBeNull();

    await db
      .update(caseLawSources)
      .set({ syncCursor: "page-after-first-owner" })
      .where(eq(caseLawSources.id, caseLawSourceId));
    await first.release();

    const replacement = await acquireCaseLawSourceIngestionLease({
      scopedDb,
      sourceId: caseLawSourceId,
    });
    expect(replacement?.source.syncCursor).toBe("page-after-first-owner");
    await replacement?.release();
  });

  test("owns one complete fetch-to-checkpoint lifecycle", async () => {
    const originalFetchPage = czNsAdapter.fetchPage;
    czNsAdapter.fetchPage = async (cursor) => {
      expect(cursor).toBeNull();
      return Result.ok({
        decisions: [
          plainTextIngestionResult({
            caseNumber: "lifecycle/1/2026",
            sourceDocumentId: "lifecycle-document-1",
            court: "Nejvyšší soud",
            country: "CZE",
            language: "cs",
            fulltext: "Lifecycle decision text.",
            metadata: {},
            textFields: absentDecisionTextFields(
              TEXT_ABSENCE_REASON.NOT_PUBLISHED,
            ),
            rawHash: "lifecycle-hash-1",
            documentAst: EMPTY_AST,
          }),
        ],
        publisherRequest: PUBLISHER_REQUEST.ANSWERED,
        nextCursor: "lifecycle-page-2",
      });
    };

    const lease = await acquireCaseLawSourceIngestionLease({
      scopedDb,
      sourceId: lifecycleSourceId,
    });
    if (!lease) {
      throw new Error("lifecycle source lease was not acquired");
    }

    try {
      const result = await runIngestionPipeline({
        publisherGate: getPublisherRequestGate(),
        checkPublisherProceedings: undefined,
        maxPages: 1,
        scopedDb,
        source: lease.source,
        sourceLease: lease,
      });
      expect(result).toMatchObject({
        inserted: 1,
        nextCursor: "lifecycle-page-2",
        pagesProcessed: 1,
      });
    } finally {
      czNsAdapter.fetchPage = originalFetchPage;
      await lease.release();
    }

    expect(
      (
        await db
          .select({
            checkpointOrder: caseLawSources.checkpointObservationOrder,
            cursor: caseLawSources.syncCursor,
            leaseToken: caseLawSources.ingestionLeaseToken,
            observationOrder: caseLawSources.observationOrder,
          })
          .from(caseLawSources)
          .where(eq(caseLawSources.id, lifecycleSourceId))
          .limit(1)
      ).at(0),
    ).toEqual({
      checkpointOrder: 1n,
      cursor: "lifecycle-page-2",
      leaseToken: null,
      observationOrder: 1n,
    });
    expect(
      await db
        .select({
          sourceDocumentId: caseLawDecisions.sourceDocumentId,
          sourceObservationOrder: caseLawDecisions.sourceObservationOrder,
        })
        .from(caseLawDecisions)
        .where(eq(caseLawDecisions.sourceId, lifecycleSourceId)),
    ).toEqual([
      {
        sourceDocumentId: "lifecycle-document-1",
        sourceObservationOrder: 1n,
      },
    ]);
  });
});

describe("case-law last sync", () => {
  const previousSync = new Date("2026-01-01T00:00:00.000Z");

  const runOnePage = async (
    fetchPage: typeof czNsAdapter.fetchPage,
  ): Promise<Date | null> => {
    await db
      .update(caseLawSources)
      .set({ lastSyncAt: previousSync })
      .where(eq(caseLawSources.id, lifecycleSourceId));
    const originalFetchPage = czNsAdapter.fetchPage;
    czNsAdapter.fetchPage = fetchPage;
    const lease = await acquireCaseLawSourceIngestionLease({
      scopedDb,
      sourceId: lifecycleSourceId,
    });
    if (!lease) {
      throw new Error("last-sync source lease was not acquired");
    }
    try {
      await runIngestionPipeline({
        publisherGate: getPublisherRequestGate(),
        checkPublisherProceedings: undefined,
        maxPages: 1,
        scopedDb,
        source: lease.source,
        sourceLease: lease,
      });
    } finally {
      czNsAdapter.fetchPage = originalFetchPage;
      await lease.release();
    }
    const stored = (
      await db
        .select({ lastSyncAt: caseLawSources.lastSyncAt })
        .from(caseLawSources)
        .where(eq(caseLawSources.id, lifecycleSourceId))
        .limit(1)
    ).at(0);
    if (stored === undefined) {
      throw new Error("last-sync source unexpectedly missing");
    }
    return stored.lastSyncAt;
  };

  // A quiet court that answered with nothing new is current: the answer is
  // the check, not what it held.
  test("moves when the publisher answered, even with nothing new", async () => {
    const lastSyncAt = await runOnePage(async () =>
      Result.ok({
        decisions: [],
        nextCursor: "quiet-page",
        publisherRequest: PUBLISHER_REQUEST.ANSWERED,
      }),
    );
    expect(lastSyncAt?.getTime()).toBeGreaterThan(previousSync.getTime());
  });

  test("stays when the adapter answered without asking the publisher", async () => {
    const lastSyncAt = await runOnePage(async () =>
      Result.ok({
        decisions: [],
        nextCursor: "parked-at-end",
        publisherRequest: PUBLISHER_REQUEST.NONE,
      }),
    );
    expect(lastSyncAt).toEqual(previousSync);
  });

  test("stays when the page states its requests failed", async () => {
    const lastSyncAt = await runOnePage(async () =>
      Result.ok({
        decisions: [],
        nextCursor: "held-page",
        publisherRequest: PUBLISHER_REQUEST.FAILED,
      }),
    );
    expect(lastSyncAt).toEqual(previousSync);
  });

  test("stays when every request failed", async () => {
    const lastSyncAt = await runOnePage(async () =>
      Result.err(
        new AdapterFetchError({
          message: "publisher unavailable",
          adapterKey: ADAPTER_KEYS.CZ_NS,
          cursor: null,
          httpStatus: 503,
        }),
      ),
    );
    expect(lastSyncAt).toEqual(previousSync);
  });
});

/**
 * Real adapters, parked where their own cursor says there is nothing to ask
 * this cycle, run through the real pipeline. Each answers without a request,
 * so the source's last sync must stay where its last request left it.
 */
describe("a parked adapter run keeps the last sync", () => {
  const previousSync = new Date("2026-01-01T00:00:00.000Z");
  const parkedUntil = Temporal.Now.plainDateISO("UTC")
    .add({ days: 1 })
    .toString();
  const parked = [
    {
      adapterKey: ADAPTER_KEYS.PL_UODO,
      cursor: encodePlUodoCursor({
        mtimeMs: 1,
        afterId: undefined,
        parkedOn: parkedUntil,
      }),
    },
    {
      adapterKey: ADAPTER_KEYS.PL_UOKIK,
      cursor: encodePlUokikCursor({
        phase: "tip",
        read: 1,
        total: 1,
        anchor: undefined,
        parkedOn: parkedUntil,
      }),
    },
    {
      adapterKey: ADAPTER_KEYS.PL_NSA,
      cursor: encodePlNsaCursor(
        { shard: PL_NSA_SNAPSHOT.shards.length, row: 0 },
        PL_NSA_SNAPSHOT,
      ),
    },
  ] as const;

  test.each(parked)(
    "$adapterKey parked asks nothing and keeps its last sync",
    async ({ adapterKey, cursor }) => {
      const sourceId = createSafeId<"caseLawSource">();
      await db.insert(caseLawSources).values({
        id: sourceId,
        adapterKey,
        name: `parked ${adapterKey}`,
        syncCursor: cursor,
        lastSyncAt: previousSync,
      });
      try {
        const lease = await acquireCaseLawSourceIngestionLease({
          scopedDb,
          sourceId,
        });
        if (!lease) {
          throw new Error("parked source lease was not acquired");
        }
        try {
          const result = await runIngestionPipeline({
            publisherGate: getPublisherRequestGate(),
            checkPublisherProceedings: undefined,
            maxPages: 1,
            scopedDb,
            source: lease.source,
            sourceLease: lease,
          });
          expect(result.haltReason).toBeNull();
          expect(result.nextCursor).toBe(cursor);
        } finally {
          await lease.release();
        }
        const stored = (
          await db
            .select({ lastSyncAt: caseLawSources.lastSyncAt })
            .from(caseLawSources)
            .where(eq(caseLawSources.id, sourceId))
            .limit(1)
        ).at(0);
        expect(stored?.lastSyncAt).toEqual(previousSync);
      } finally {
        await db.delete(caseLawSources).where(eq(caseLawSources.id, sourceId));
      }
    },
  );
});
