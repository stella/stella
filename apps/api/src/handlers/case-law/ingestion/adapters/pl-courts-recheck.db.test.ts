import { panic, Result } from "better-result";
/**
 * A SAOS judgment whose detail read failed, carried through the store and the
 * reconciliation engine: the crawl keeps the dump's text in public and states
 * the failed read on the row, the engine's walk of the judgment's date selects
 * that row although it is held, and a detail read that succeeds restates the
 * row as read and enriched.
 */
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  test,
} from "bun:test";
import { and, eq, inArray, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import type { SaosItem } from "@stll/case-law-adapters/pl-courts";
import { plCourtsAdapter } from "@stll/case-law-adapters/pl-courts";
import { EMPTY_AST } from "@stll/case-law-ingestion-core/ingestion-types";
import type {
  SourceReconciliation,
  StoredRawResultReader,
} from "@stll/case-law-ingestion-core/ingestion-types";
import { plainTextIngestionResult } from "@stll/case-law-ingestion-core/plain-text-assembly";
import {
  PUBLISHER_REFUSAL_UNTIL,
  storedPublisherRefusalDeadline,
} from "@stll/case-law-ingestion-core/publisher-refusal-hold";
import { getPublisherRequestGate } from "@stll/case-law-ingestion-core/publisher-request-gate-hook";
import { defaultConfig } from "@stll/db-load-gate/health";
import { createReconciliationLoadGovernor } from "@stll/db-load-gate/reconciliation-governor";
import type { ReconciliationLoadGovernor } from "@stll/db-load-gate/reconciliation-governor";
import { DAY_IN_MS } from "@stll/time";

import { authRelationsPart } from "@/api/db/auth-schema";
import type { ScopedDb } from "@/api/db/safe-db";
import {
  caseLawCoverageSlices,
  caseLawDecisions,
  caseLawReconciliationItems,
  caseLawSources,
  relations,
} from "@/api/db/schema";
import { runIngestionPipeline } from "@/api/handlers/case-law/ingestion/pipeline";
import { processDecision } from "@/api/handlers/case-law/ingestion/pipeline/decision";
import {
  RECONCILIATION_INGEST_BUDGET_MS,
  runReconciliationWorkUnit,
  textlessHeldRecheckSelection,
} from "@/api/handlers/case-law/ingestion/reconciliation-engine";
import { getCaseLawIngestionMetadata } from "@/api/handlers/case-law/metadata";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  absentDecisionTextFields,
  TEXT_ABSENCE_REASON,
} from "@/api/lib/case-law/decision-text";
import { decisionTextShown } from "@/api/lib/case-law/decision-text-availability";
import { addUtcDays, toUtcDateString } from "@/api/lib/dates";
import { withCaseLawSourceIngestionLease } from "@/api/lib/legal-search/case-law-source-ingestion-lease";
import { partialObservationFromMetadata } from "@/api/lib/legal-search/ingestion-normalization";
import {
  PARTIAL_OBSERVATION_FIELD,
  PARTIAL_OBSERVATION_KEY,
} from "@/api/lib/legal-search/partial-observation-sql";
import { requireReconciliation } from "@/api/tests/helpers/case-law-adapter-test-utils";
import { planLines } from "@/api/tests/helpers/explain-plan";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import type { FakeS3 } from "@/api/tests/helpers/fake-s3";
import { postgresOnly } from "@/api/tests/helpers/ingestion-cycle-fixture";
import { createTestFetch } from "@/api/tests/helpers/test-fetch";
import {
  createIngestionRoleScopedDb,
  createTestPglite,
} from "@/api/tests/pglite-test-db";

const testFetchState = createTestFetch();

let claimStatements = 0;
let leaseRenewals = 0;
const connect = (client: Awaited<ReturnType<typeof createTestPglite>>) =>
  drizzle({
    client,
    relations: { ...relations, ...authRelationsPart },
    logger: {
      logQuery(query) {
        if (
          query.startsWith('update "case_law_decisions"') &&
          query.includes('"textless_detail_rechecked_at"')
        ) {
          claimStatements += 1;
        }
        if (
          query.startsWith('update "case_law_sources"') &&
          query.includes("> now()")
        ) {
          leaseRenewals += 1;
        }
      },
    },
  });

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof connect>;
let fake: FakeS3;

let scopedDb: ScopedDb;

const originalFetch = globalThis.fetch;

beforeAll(async () => {
  client = await createTestPglite();
  db = connect(client);
  scopedDb = createIngestionRoleScopedDb(db);
}, 120_000);

afterAll(async () => {
  await client.close();
});

beforeEach(() => {
  claimStatements = 0;
  leaseRenewals = 0;
  fake = startFakeS3();
});

afterEach(() => {
  testFetchState.restore();
  fake.stop();
});

/** Yesterday's noon: a retry due minutes later stays on the same day. */
const NOW = new Date(
  `${toUtcDateString(addUtcDays(new Date(), -1))}T12:00:00.000Z`,
);
const day = (offset: number): string =>
  toUtcDateString(addUtcDays(NOW, offset));
/** The judgment date the walk reconciles; also the walk's first slice. */
const SLICE = day(-5);

/** A real SAOS district-court record, carrying its text as the dump does. */
const JUDGMENT = {
  id: 130_600,
  href: "https://www.saos.org.pl/api/judgments/130600",
  courtType: "COMMON",
  courtCases: [{ caseNumber: "II Co 433/15" }],
  judgmentType: "DECISION",
  judgmentDate: SLICE,
  textContent: "<p>Sąd Rejonowy postanawia oddalić wniosek.</p>",
  division: {
    id: 203,
    name: "II Wydział Cywilny Sekcja Egzekucyjna",
    court: { id: 36, code: "15050505", name: "Sąd Rejonowy w Białymstoku" },
  },
} as const satisfies SaosItem;

const RAPPORTEUR = "Anna Nowak";

/** SAOS, with the per-judgment endpoint answering as `detail` says. */
const serveSaos = (detail: () => Response): void => {
  testFetchState.set(
    Object.assign(
      async (
        input: string | URL | Request,
        init?: RequestInit,
      ): Promise<Response> => {
        const url = input instanceof Request ? input.url : String(input);
        if (!url.startsWith("https://www.saos.org.pl/")) {
          return await originalFetch(input, init);
        }
        if (url.includes("/api/dump/judgments")) {
          return Response.json({ items: [JUDGMENT] });
        }
        if (url.includes("/api/search/judgments")) {
          return Response.json({
            items: [JUDGMENT],
            info: { totalResults: 1 },
          });
        }
        if (url.endsWith(`/api/judgments/${JUDGMENT.id}`)) {
          return detail();
        }
        return new Response("Not found", { status: 404 });
      },
      { preconnect: originalFetch.preconnect.bind(originalFetch) },
    ),
  );
};

const seedSource = async (): Promise<SafeId<"caseLawSource">> => {
  const id = createSafeId<"caseLawSource">();
  await db.insert(caseLawSources).values({
    id,
    adapterKey: `pl-courts-recheck-${id}`,
    name: "pl-courts recheck fixture",
    config: {},
    // The crawl's write below takes the first observation order.
    observationOrder: 1n,
  });
  return id;
};

/** The walk's days after the judgment's date; a day with no row is owed. */
const LATER_DAYS = [0, -1, -2, -3, -4].map(day);

/** Every later day settled, the judgment's date a stale slice owing a record. */
const seedLedger = async (sourceId: SafeId<"caseLawSource">): Promise<void> => {
  const rows = [
    ...LATER_DAYS.map((slice) => ({
      slice,
      reported: 0,
      collected: 0,
      checkedAt: NOW,
    })),
    { slice: SLICE, reported: 1, collected: 0, checkedAt: addUtcDays(NOW, -2) },
  ];
  for (const row of rows) {
    await db.insert(caseLawCoverageSlices).values({
      id: createSafeId<"caseLawCoverageSlice">(),
      sourceId,
      ...row,
    });
  }
};

/** The adapter's own reconciliation, over a walk of recent days. */
const reconciliation: SourceReconciliation = {
  ...requireReconciliation(plCourtsAdapter),
  firstSlice: SLICE,
  sliceOf: toUtcDateString,
  nextSlice: (slice) => {
    const next = toUtcDateString(
      addUtcDays(new Date(`${slice}T00:00:00.000Z`), 1),
    );
    return next > day(0) ? null : next;
  },
  previousSlice: (slice) => {
    const previous = toUtcDateString(
      addUtcDays(new Date(`${slice}T00:00:00.000Z`), -1),
    );
    return previous < SLICE ? null : previous;
  },
  tipWindowDays: 2,
};

const storedRow = async (sourceId: SafeId<"caseLawSource">) => {
  const [row] = await db
    .select({
      metadata: caseLawDecisions.metadata,
      fulltext: caseLawDecisions.fulltext,
      textlessDetailRecheckedAt: caseLawDecisions.textlessDetailRecheckedAt,
    })
    .from(caseLawDecisions)
    .where(eq(caseLawDecisions.sourceId, sourceId));
  if (row === undefined) {
    throw new Error("expected the judgment to be stored");
  }
  return { ...row, metadata: row.metadata ?? {} };
};

const seedTextlessListing = async (
  sourceId: SafeId<"caseLawSource">,
  updatedAt: Date,
): Promise<void> => {
  serveSaos(() => new Response("temporarily unavailable", { status: 503 }));
  const crawled = (await plCourtsAdapter.fetchPage(null, {})).unwrap()
    .decisions[0];
  if (crawled === undefined) {
    throw new Error("expected the listing to build the judgment");
  }
  (
    await processDecision({
      input: plainTextIngestionResult({
        ...crawled,
        fulltext: undefined,
        sections: undefined,
        documentAst: EMPTY_AST,
        textFields: absentDecisionTextFields(TEXT_ABSENCE_REASON.NOT_PUBLISHED),
        isListingOnly: true,
        metadata: {
          ...crawled.metadata,
          detailReadState: "read",
        },
      }),
      sourceId,
      scopedDb,
      observedAt: updatedAt,
      observationOrder: 1n,
    })
  ).unwrap();
  await db
    .update(caseLawDecisions)
    .set({ updatedAt })
    .where(eq(caseLawDecisions.sourceId, sourceId));
};

const seedSettledLedger = async (
  sourceId: SafeId<"caseLawSource">,
): Promise<void> => {
  for (const slice of [...LATER_DAYS, SLICE]) {
    await db.insert(caseLawCoverageSlices).values({
      id: createSafeId<"caseLawCoverageSlice">(),
      sourceId,
      slice,
      reported: 0,
      collected: 0,
      checkedAt: NOW,
    });
  }
};

type SeedTextlessQueueOptions = {
  sourceId: SafeId<"caseLawSource">;
  count: number;
  updatedAt: Date;
};
const seedTextlessQueue = async ({
  sourceId,
  count,
  updatedAt,
}: SeedTextlessQueueOptions) => {
  await db.insert(caseLawDecisions).values(
    Array.from({ length: count }, (_, index) => ({
      id: createSafeId<"caseLawDecision">(),
      sourceId,
      caseNumber: `recheck-${index}`,
      court: "Sąd Rejonowy w Białymstoku",
      country: "PL",
      language: "pl",
      sourceDocumentId: `saos-recheck-${index}`,
      sourceRawS3Key: "textless-recheck-fixture",
      sourceRawContentType: "application/json",
      updatedAt,
      metadata: {
        detailReadState: "read",
        [PARTIAL_OBSERVATION_KEY]: {
          [PARTIAL_OBSERVATION_FIELD.IS_LISTING_ONLY]: true,
        },
      },
    })),
  );
};

type RunUnitOptions = {
  sourceId: SafeId<"caseLawSource">;
  readStoredRaw?: StoredRawResultReader;
  now?: () => Date;
  governor?: ReconciliationLoadGovernor;
};
const runUnit = async ({
  sourceId,
  readStoredRaw,
  now = () => NOW,
  governor,
}: RunUnitOptions) =>
  await runReconciliationWorkUnit({
    publisherGate: getPublisherRequestGate(),
    adapterKey: "pl-courts",
    sourceId,
    reconciliation,
    reparseStoredRaw: undefined,
    scopedDb,
    now,
    fetchDelayMs: 0,
    sleep: async () => {
      await Promise.resolve();
    },
    sliceRetries: new Map(),
    readStoredRaw,
    admitOwedBatch: governor?.admitOwedBatch,
    listingAdmission: governor?.listingAdmission,
  });

test.each(["crawl", "reconciliation"])(
  "SAOS detail 429 holds the %s and the listed judgment is read after expiry",
  async (lane) => {
    const sourceId = await seedSource();
    let requests = 0;
    serveSaos(() => {
      requests++;
      return requests === 1
        ? new Response(null, { status: 429 })
        : Response.json({ data: JUDGMENT });
    });
    const crawl = async () =>
      await withCaseLawSourceIngestionLease(
        { scopedDb, sourceId },
        async (sourceLease) =>
          await runIngestionPipeline({
            source: sourceLease.source,
            sourceLease,
            scopedDb,
            publisherGate: getPublisherRequestGate(),
            checkPublisherProceedings: undefined,
            maxPages: 1,
            corpus: postgresOnly,
          }),
      );
    if (lane === "crawl") {
      await db
        .update(caseLawSources)
        .set({ adapterKey: plCourtsAdapter.key })
        .where(eq(caseLawSources.id, sourceId));
      expect(await crawl()).toMatchObject({ stopKind: "publisher_refusal" });
    } else {
      await seedLedger(sourceId);
      expect(await runUnit({ sourceId })).toMatchObject({
        summary: { slice: SLICE, scheduled: 1 },
      });
      expect(await runUnit({ sourceId })).toMatchObject({
        summary: { unit: "parked-retries", written: 0 },
      });
    }
    const [held] = await db
      .select({
        cursor: caseLawSources.syncCursor,
        config: caseLawSources.config,
      })
      .from(caseLawSources)
      .where(eq(caseLawSources.id, sourceId));
    expect(held?.cursor).toBeNull();
    expect(storedPublisherRefusalDeadline(held?.config) ?? 0).toBeGreaterThan(
      NOW.getTime(),
    );
    expect(
      await db
        .select({ id: caseLawDecisions.id })
        .from(caseLawDecisions)
        .where(eq(caseLawDecisions.sourceId, sourceId)),
    ).toEqual([]);
    if (lane === "crawl") {
      expect(await crawl()).toMatchObject({ outcome: "held" });
    } else {
      expect(await runUnit({ sourceId })).toEqual({ type: "idle" });
    }
    expect(requests).toBe(1);

    // The database clock owns the hold. Expire only its deadline and leave
    // both the crawl checkpoint and any owed reconciliation payload intact.
    await db
      .update(caseLawSources)
      .set({
        config: sql`jsonb_set(${caseLawSources.config}, array[${PUBLISHER_REFUSAL_UNTIL}::text], '0')`,
      })
      .where(eq(caseLawSources.id, sourceId));
    if (lane === "crawl") {
      await crawl();
    } else {
      const [owed] = await db
        .select({ due: caseLawReconciliationItems.nextAttemptAt })
        .from(caseLawReconciliationItems)
        .where(eq(caseLawReconciliationItems.sourceId, sourceId));
      const due =
        owed?.due ?? panic("Expected the refused judgment to remain due");
      expect(await runUnit({ sourceId, now: () => due })).toMatchObject({
        summary: { unit: "parked-retries", written: 1 },
      });
    }
    expect(requests).toBe(2);
    expect((await storedRow(sourceId)).metadata["detailReadState"]).toBe(
      "read",
    );
  },
);

test("a judgment whose detail read failed is read again by the reconciliation and settles enriched", async () => {
  const sourceId = await seedSource();

  // The crawl: SAOS fails the detail read, and the dump row is stored.
  serveSaos(() => new Response("upstream failure", { status: 503 }));
  const crawled = (await plCourtsAdapter.fetchPage(null, {})).unwrap()
    .decisions[0];
  if (crawled === undefined) {
    throw new Error("expected the crawl to build the judgment");
  }
  const stored = (
    await processDecision({
      input: crawled,
      sourceId,
      scopedDb,
      observedAt: NOW,
      observationOrder: 1n,
    })
  ).unwrap();
  expect(stored.status).toBe("complete");
  const before = await storedRow(sourceId);
  expect(before.fulltext).toContain("oddalić wniosek");
  expect(
    partialObservationFromMetadata(before.metadata).detail === "listing-only",
  ).toBe(false);
  expect(before.metadata["detailReadState"]).toBe("failed");

  // The walk of the judgment's date: SAOS now answers the detail.
  await seedLedger(sourceId);
  serveSaos(() =>
    Response.json({
      data: { ...JUDGMENT, judges: [{ name: RAPPORTEUR }] },
    }),
  );
  // The walk selects the held row and owes it; the next turn builds it from
  // its detail and writes it.
  expect(await runUnit({ sourceId })).toMatchObject({
    type: "worked",
    summary: {
      slice: SLICE,
      keyable: 1,
      heldBefore: 0,
      scheduled: 1,
      written: 0,
    },
  });
  expect(await runUnit({ sourceId })).toMatchObject({
    type: "worked",
    summary: { unit: "parked-retries", keyable: 1, written: 1 },
  });
  const after = await storedRow(sourceId);
  expect(after.metadata["detailReadState"]).toBe("read");
  expect(getCaseLawIngestionMetadata(after.metadata)?.sourceTier).toBe(
    "detail",
  );
  expect(JSON.stringify(after.metadata["judges"])).toContain(RAPPORTEUR);
  expect(after.fulltext).toContain("oddalić wniosek");
});

test("textless listing-only rows become due after seven days and publish recovered detail once", async () => {
  const sourceId = await seedSource();
  await seedTextlessListing(sourceId, new Date(NOW.getTime() - 8 * DAY_IN_MS));
  await seedSettledLedger(sourceId);

  let detailReads = 0;
  serveSaos(() => {
    detailReads += 1;
    return Response.json({
      data: { ...JUDGMENT, judges: [{ name: RAPPORTEUR }] },
    });
  });

  const outcome = await runUnit({ sourceId });
  expect(outcome).toMatchObject({
    type: "worked",
    summary: { unit: "textless-detail-rechecks", keyable: 1, written: 1 },
  });
  const restored = await storedRow(sourceId);
  expect(restored.textlessDetailRecheckedAt).toEqual(NOW);
  expect(restored.fulltext).toContain("oddalić wniosek");
  expect(
    partialObservationFromMetadata(restored.metadata).detail === "listing-only",
  ).toBe(false);
  expect(getCaseLawIngestionMetadata(restored.metadata)?.sourceTier).toBe(
    "detail",
  );
  expect(detailReads).toBe(1);

  expect(await runUnit({ sourceId })).toEqual({ type: "idle" });
  expect(detailReads).toBe(1);
});

test("a withdrawn textless listing-only row is not rechecked and stays withdrawn", async () => {
  const sourceId = await seedSource();
  await seedTextlessListing(sourceId, new Date(NOW.getTime() - 8 * DAY_IN_MS));
  await seedSettledLedger(sourceId);
  const withdrawnAt = new Date(NOW.getTime() - DAY_IN_MS);
  await db
    .update(caseLawDecisions)
    .set({ textWithdrawnAt: withdrawnAt })
    .where(eq(caseLawDecisions.sourceId, sourceId));
  // The detail is gone: a recheck could only rebuild from the stored listing.
  let detailReads = 0;
  serveSaos(() => {
    detailReads += 1;
    return new Response("Not found", { status: 404 });
  });

  expect(await runUnit({ sourceId })).toEqual({ type: "idle" });

  const [row] = await db
    .select({
      fulltext: caseLawDecisions.fulltext,
      redactedAt: caseLawDecisions.redactedAt,
      textWithdrawnAt: caseLawDecisions.textWithdrawnAt,
      textlessDetailRecheckedAt: caseLawDecisions.textlessDetailRecheckedAt,
    })
    .from(caseLawDecisions)
    .where(eq(caseLawDecisions.sourceId, sourceId));
  if (row === undefined) {
    throw new Error("expected the judgment to be stored");
  }
  expect(row.textWithdrawnAt).toEqual(withdrawnAt);
  expect(row.textlessDetailRecheckedAt).toBeNull();
  expect(row.fulltext).toBeNull();
  expect(decisionTextShown(row)).toBe(false);
  expect(detailReads).toBe(0);
});

test("textless listing-only rows younger than seven days remain untouched", async () => {
  const sourceId = await seedSource();
  await seedTextlessListing(sourceId, new Date(NOW.getTime() - 6 * DAY_IN_MS));
  await seedSettledLedger(sourceId);
  let detailReads = 0;
  serveSaos(() => {
    detailReads += 1;
    return Response.json({ data: { ...JUDGMENT } });
  });

  expect(await runUnit({ sourceId })).toEqual({ type: "idle" });
  const row = await storedRow(sourceId);
  expect(row.textlessDetailRecheckedAt).toBeNull();
  expect(row.fulltext).toBeNull();
  expect(detailReads).toBe(0);
});

test("textless held rechecks claim each capped page in one statement before reading raw", async () => {
  const sourceId = await seedSource();
  const old = new Date(NOW.getTime() - 8 * DAY_IN_MS);
  await seedTextlessQueue({ sourceId, count: 205, updatedAt: old });
  await seedSettledLedger(sourceId);

  // Published rows make the due queue a small fraction of the corpus,
  // rather than requiring an index scan over a tiny all-eligible table.
  const publishedSourceId = await seedSource();
  await db.insert(caseLawDecisions).values(
    Array.from({ length: 3000 }, (_, index) => ({
      id: createSafeId<"caseLawDecision">(),
      sourceId: publishedSourceId,
      caseNumber: `published-${index}`,
      court: "Synthetic court",
      country: "PL",
      language: "pl",
      fulltext: "Published decision text.",
    })),
  );
  const recheck = reconciliation.textlessHeldRecheck;
  if (recheck === undefined) {
    panic("expected the adapter's textless recheck capability");
  }
  await db.execute(sql`ANALYZE case_law_decisions`);
  const explained = await scopedDb(
    async (tx) =>
      await tx.execute(sql`
      EXPLAIN ${textlessHeldRecheckSelection({
        tx,
        sourceId,
        before: new Date(NOW.getTime() - 7 * DAY_IN_MS),
        recheck,
        limit: 200,
      })}
    `),
  );
  const plan = planLines(explained).join("\n");
  expect(plan).toContain("case_law_decisions_textless_detail_recheck_idx");
  expect(plan).not.toContain("Seq Scan");

  let rawReads = 0;
  let claimsBeforeFirstRead: number | undefined;
  const readMissingRaw: StoredRawResultReader = async () => {
    if (rawReads === 0) {
      claimsBeforeFirstRead = claimStatements;
    }
    rawReads += 1;
    return Result.ok(null);
  };
  const outcome = await runUnit({ sourceId, readStoredRaw: readMissingRaw });
  const attempts = await db
    .select({ id: caseLawDecisions.id, updatedAt: caseLawDecisions.updatedAt })
    .from(caseLawDecisions)
    .where(eq(caseLawDecisions.sourceId, sourceId));
  const claimed = await db
    .select({ id: caseLawDecisions.id })
    .from(caseLawDecisions)
    .where(
      and(
        eq(caseLawDecisions.sourceId, sourceId),
        // oxlint-disable-next-line no-truncated-timestamp-comparison/no-truncated-timestamp-comparison -- NOW is a whole hour, so it carries no lost microseconds
        eq(caseLawDecisions.textlessDetailRecheckedAt, NOW),
      ),
    );

  expect(outcome).toMatchObject({
    type: "worked",
    summary: { unit: "textless-detail-rechecks", keyable: 200 },
  });
  expect(attempts).toHaveLength(205);
  expect(
    attempts.every(({ updatedAt }) => updatedAt.getTime() === old.getTime()),
  ).toBe(true);
  expect(claimed).toHaveLength(200);
  expect(rawReads).toBe(200);
  expect(claimStatements).toBe(1);
  expect(claimsBeforeFirstRead).toBe(1);

  const nextUnit = await runUnit({ sourceId, readStoredRaw: readMissingRaw });
  expect(nextUnit).toMatchObject({
    type: "worked",
    summary: { unit: "textless-detail-rechecks", keyable: 5 },
  });
  expect(rawReads).toBe(205);
  expect(claimStatements).toBe(2);
});

test("a governor hold during a recheck page gives the untried rows their due time back, and the first turn after it runs them", async () => {
  const sourceId = await seedSource();
  await seedTextlessQueue({
    sourceId,
    count: 4,
    updatedAt: new Date(NOW.getTime() - 20 * DAY_IN_MS),
  });
  await seedSettledLedger(sourceId);
  // Two rows were rechecked before, so both kinds of due time are restored.
  const earlier = new Date(NOW.getTime() - 10 * DAY_IN_MS);
  await db
    .update(caseLawDecisions)
    .set({
      textlessDetailRecheckedAt: earlier,
      updatedAt: sql`${caseLawDecisions.updatedAt}`,
    })
    .where(
      and(
        eq(caseLawDecisions.sourceId, sourceId),
        inArray(caseLawDecisions.caseNumber, ["recheck-0", "recheck-1"]),
      ),
    );
  const recheckTimes = async () =>
    (
      await db
        .select({
          at: caseLawDecisions.textlessDetailRecheckedAt,
          updatedAt: caseLawDecisions.updatedAt,
        })
        .from(caseLawDecisions)
        .where(eq(caseLawDecisions.sourceId, sourceId))
    )
      .map(({ at: recheckedAt, updatedAt }) => ({
        recheckedAt: recheckedAt?.getTime() ?? null,
        updatedAt: updatedAt.getTime(),
      }))
      .toSorted(
        (left, right) => (left.recheckedAt ?? 0) - (right.recheckedAt ?? 0),
      );
  const updatedAt = NOW.getTime() - 20 * DAY_IN_MS;
  // Noon, so the turns after each hold never cross into an unseeded tip.
  let at = new Date(`${day(0)}T12:00:00.000Z`);
  let verdicts = 0;
  let healthyVerdicts = 0;
  const governor = createReconciliationLoadGovernor({
    readVerdict: async () => {
      verdicts += 1;
      return await Promise.resolve({
        kind: verdicts > healthyVerdicts ? "stop" : "normal",
        signals: [],
      } as const);
    },
    config: defaultConfig,
    clock: () => at.getTime(),
  });
  let rawReads = 0;
  const run = async () =>
    await runUnit({
      sourceId,
      now: () => at,
      governor,
      readStoredRaw: async () => {
        rawReads += 1;
        return await Promise.resolve(Result.ok(null));
      },
    });
  // Busy from the start: nothing is claimed or read, held turn after turn.
  const before = await recheckTimes();
  expect(await run()).toEqual({ type: "idle" });
  at = new Date(at.getTime() + 5000);
  expect(await run()).toEqual({ type: "idle" });
  expect(rawReads).toBe(0);
  expect(await recheckTimes()).toEqual(before);

  // One verdict admits the turn and one each of two rows; the third is held.
  at = new Date(at.getTime() + defaultConfig.holdBackoffCapMs);
  const claimedAt = at.getTime();
  healthyVerdicts = verdicts + 3;
  expect(await run()).toMatchObject({
    type: "worked",
    summary: {
      unit: "textless-detail-rechecks",
      keyable: 4,
      failed: 2,
      deferred: 2,
    },
  });
  expect(rawReads).toBe(2);
  // The never rechecked rows, due the longest, went first.
  expect(await recheckTimes()).toEqual([
    { recheckedAt: earlier.getTime(), updatedAt },
    { recheckedAt: earlier.getTime(), updatedAt },
    { recheckedAt: claimedAt, updatedAt },
    { recheckedAt: claimedAt, updatedAt },
  ]);
  expect(await run()).toEqual({ type: "idle" });
  expect(rawReads).toBe(2);

  healthyVerdicts = Number.POSITIVE_INFINITY;
  at = new Date(at.getTime() + defaultConfig.holdBackoffCapMs);
  expect(await run()).toMatchObject({
    type: "worked",
    summary: { unit: "textless-detail-rechecks", keyable: 2, deferred: 0 },
  });
  expect(rawReads).toBe(4);
});

test("textless rechecks renew the lease on missing raw and stop at the ingest deadline", async () => {
  const sourceId = await seedSource();
  await seedTextlessQueue({
    sourceId,
    count: 3,
    updatedAt: new Date(NOW.getTime() - 8 * DAY_IN_MS),
  });
  await seedSettledLedger(sourceId);
  let clock = NOW;
  let rawReads = 0;
  let renewalsAtRead: number | undefined;
  const outcome = await runUnit({
    sourceId,
    now: () => clock,
    readStoredRaw: async () => {
      rawReads += 1;
      renewalsAtRead = leaseRenewals;
      clock = new Date(NOW.getTime() + RECONCILIATION_INGEST_BUDGET_MS);
      return Result.ok(null);
    },
  });
  expect(outcome).toMatchObject({
    type: "worked",
    summary: { keyable: 3, failed: 1, deferred: 2 },
  });
  expect(rawReads).toBe(1);
  expect(renewalsAtRead).toBe(2);
  const rows = await db
    .select({ attemptedAt: caseLawDecisions.textlessDetailRecheckedAt })
    .from(caseLawDecisions)
    .where(eq(caseLawDecisions.sourceId, sourceId));
  expect(rows).toHaveLength(3);
  expect(
    rows.every(({ attemptedAt }) => attemptedAt?.getTime() === NOW.getTime()),
  ).toBe(true);
});
