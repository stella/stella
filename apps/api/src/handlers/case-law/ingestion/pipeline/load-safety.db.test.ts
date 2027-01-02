import { panic, Result } from "better-result";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  test,
} from "bun:test";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/case-law-consts";
import {
  type IngestionResult,
  PUBLISHER_REQUEST,
} from "@stll/case-law-ingestion-core/ingestion-types";
import { plainTextIngestionResult } from "@stll/case-law-ingestion-core/plain-text-assembly";
import { getPublisherRequestGate } from "@stll/case-law-ingestion-core/publisher-request-gate-hook";
import { defaultConfig, type Verdict } from "@stll/db-load-gate/health";
import {
  CYCLE_OUTCOME,
  INGESTION_PAUSE_REASON,
} from "@stll/legal-atlas/ingestion-cycle";
import { propertyTestTimeout } from "@stll/property-testing";

import { authRelationsPart } from "@/api/db/auth-schema";
import type { ScopedDb } from "@/api/db/safe-db";
import {
  caseLawDecisions,
  caseLawDecisionSourceIdentities,
  caseLawSources,
  relations,
} from "@/api/db/schema";
import { markRlsDatabase } from "@/api/db/scoped";
import { czNsAdapter } from "@/api/handlers/case-law/ingestion/adapters/cz-ns";
import { runIngestionPipeline } from "@/api/handlers/case-law/ingestion/pipeline";
import type { CaseLawCorpusDependencies } from "@/api/handlers/case-law/ingestion/pipeline/dependencies";
import {
  assertCaseLawLoadLoginPosture,
  type CaseLawFreeStorageFloor,
  type CaseLawFreeStorageReading,
  type CaseLawLoadGovernor,
  checkCaseLawFreeStorageFloor,
  createCachedCaseLawFreeStorageFloor,
  createCaseLawLoadGovernor,
  FREE_STORAGE_CACHE_MAX_AGE_MS,
  GIBIBYTE_BYTES,
  verifyCaseLawLoadDatabaseLoginPosture,
} from "@/api/handlers/case-law/ingestion/pipeline/load-safety";
import { createCaseLawFreeStorageFloorFromEnv } from "@/api/handlers/case-law/ingestion/pipeline/load-safety-runtime";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import {
  absentDecisionTextFields,
  TEXT_ABSENCE_REASON,
} from "@/api/lib/case-law/decision-text";
import { acquireCaseLawSourceIngestionLease } from "@/api/lib/legal-search/case-law-source-ingestion-lease";
import { caseLawSourceRow } from "@/api/tests/helpers/case-law-source-row";
import { refuseObjectWrites } from "@/api/tests/helpers/corpus-transfer";
import { type FakeS3, startFakeS3 } from "@/api/tests/helpers/fake-s3";
import {
  createIngestionRoleScopedDb,
  createTestPglite,
} from "@/api/tests/pglite-test-db";
import type { TestDatabase } from "@/api/tests/security/test-utils";

const POSTGRES_CORPUS: CaseLawCorpusDependencies = {
  mode: "off",
  transfer: {
    layout: "objects",
    writeObjects: refuseObjectWrites,
  },
};

const originalFetchPage = czNsAdapter.fetchPage;
const originalMinRequestIntervalMs = czNsAdapter.minRequestIntervalMs;

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: TestDatabase;
let scopedDb: ScopedDb;
let fakeS3: FakeS3;
let sourceId: SafeId<"caseLawSource">;

beforeAll(async () => {
  fakeS3 = startFakeS3();
  client = await createTestPglite();
  db = markRlsDatabase(
    drizzle({ client, relations: { ...relations, ...authRelationsPart } }),
  );
  scopedDb = createIngestionRoleScopedDb(db);
}, propertyTestTimeout(120_000));

afterAll(async () => {
  czNsAdapter.fetchPage = originalFetchPage;
  czNsAdapter.minRequestIntervalMs = originalMinRequestIntervalMs;
  fakeS3.stop();
  await client.close();
});

beforeEach(async () => {
  fakeS3.objects.clear();
  czNsAdapter.minRequestIntervalMs = 0;
  await db.delete(caseLawDecisionSourceIdentities).where(sql`true`);
  await db.delete(caseLawDecisions).where(sql`true`);
  await db.delete(caseLawSources).where(sql`true`);
  sourceId = createSafeId<"caseLawSource">();
  await db.insert(caseLawSources).values(
    caseLawSourceRow({
      id: sourceId,
      adapterKey: ADAPTER_KEYS.CZ_NS,
      name: "Load Safety Fixture Source",
    }),
  );
});

afterEach(() => {
  czNsAdapter.fetchPage = originalFetchPage;
  czNsAdapter.minRequestIntervalMs = originalMinRequestIntervalMs;
});

const makeDecision = (index: number): IngestionResult =>
  plainTextIngestionResult({
    caseNumber: `21 Cdo ${index}/2025`,
    sourceDocumentId: `safety-doc-${index}`,
    court: "Nejvyšší soud",
    country: "CZE",
    language: "cs",
    decisionDate: "2025-05-12",
    decisionType: "rozsudek",
    fulltext: `Safety fixture text for decision ${index}.`,
    metadata: { item: index },
    textFields: absentDecisionTextFields(TEXT_ABSENCE_REASON.NOT_PUBLISHED),
    rawHash: `safety-hash-${index}`,
    sourceRaw: `<doc>${index}</doc>`,
    sourceRawContentType: "text/plain",
    documentAst: {},
  });

const normalVerdict: Verdict = { kind: "normal", signals: [] };
const degradedVerdict: Verdict = {
  kind: "degraded",
  signals: [
    {
      indicator: "ebs_balance",
      kind: "degraded",
      value: 70,
      threshold: 80,
      observedAt: "2027-01-02T00:00:00Z",
      reason: "EBS balance below start floor",
    },
  ],
};
const stopVerdict: Verdict = {
  kind: "stop",
  signals: [
    {
      indicator: "ebs_balance",
      kind: "stop",
      value: 30,
      threshold: 65,
      observedAt: "2027-01-02T00:00:00Z",
      reason: "EBS balance below hard floor",
    },
  ],
};
const unknownVerdict: Verdict = {
  kind: "unknown",
  signals: [
    {
      indicator: "long_transaction",
      kind: "unknown",
      value: null,
      threshold: null,
      observedAt: null,
      reason: "Database indicators are unavailable",
    },
  ],
};

const runPipelineWithPages = async ({
  pages,
  freeStorageFloor,
  loadGovernor,
  batchRecordLimit,
}: {
  pages: readonly {
    decisions: readonly IngestionResult[];
    nextCursor: string | null;
  }[];
  freeStorageFloor?: CaseLawFreeStorageFloor | undefined;
  loadGovernor?: CaseLawLoadGovernor | undefined;
  batchRecordLimit?: number | undefined;
}) => {
  let fetchedPages = 0;
  czNsAdapter.fetchPage = async () => {
    const page = pages[fetchedPages];
    fetchedPages += 1;
    if (page === undefined) {
      return await Promise.resolve(
        Result.ok({
          decisions: [],
          publisherRequest: PUBLISHER_REQUEST.ANSWERED,
          nextCursor: null,
        }),
      );
    }
    return await Promise.resolve(
      Result.ok({
        decisions: [...page.decisions],
        publisherRequest: PUBLISHER_REQUEST.ANSWERED,
        nextCursor: page.nextCursor,
      }),
    );
  };
  const sourceLease =
    (await acquireCaseLawSourceIngestionLease({ scopedDb, sourceId })) ??
    panic("expected free source lease");
  try {
    const result = await runIngestionPipeline({
      publisherGate: getPublisherRequestGate(),
      checkPublisherProceedings: undefined,
      source: sourceLease.source,
      sourceLease,
      scopedDb,
      maxPages: pages.length + 1,
      corpus: POSTGRES_CORPUS,
      ...(batchRecordLimit === undefined ? {} : { batchRecordLimit }),
      ...(freeStorageFloor === undefined ? {} : { freeStorageFloor }),
      ...(loadGovernor === undefined ? {} : { loadGovernor }),
    });
    const storedSource = (
      await db
        .select({ syncCursor: caseLawSources.syncCursor })
        .from(caseLawSources)
        .where(eq(caseLawSources.id, sourceId))
        .limit(1)
    ).at(0);
    return { result, fetchedPages, cursorAfter: storedSource?.syncCursor };
  } finally {
    await sourceLease.release();
  }
};

test("refuses unset expected login, elevated attributes, policy table ownership, and rds_superuser", async () => {
  const cleanPosture = {
    loginName: "worker_login",
    isSuperuser: false,
    bypassesRls: false,
    ownedPolicyTables: 0,
    hasRdsSuperuser: false,
    hasElevatedRoleAttribute: false,
    hasExtraRoleMembership: false,
    hasDirectObjectGrant: false,
    runtimePrivilegesOk: true,
  };

  expect(
    assertCaseLawLoadLoginPosture(cleanPosture, "worker_login").isOk(),
  ).toBe(true);
  // Missing or blank expected login is always refused in load mode.
  expect(assertCaseLawLoadLoginPosture(cleanPosture, undefined).isErr()).toBe(
    true,
  );
  expect(assertCaseLawLoadLoginPosture(cleanPosture, "").isErr()).toBe(true);
  expect(assertCaseLawLoadLoginPosture(cleanPosture, "   ").isErr()).toBe(true);
  expect(assertCaseLawLoadLoginPosture(undefined, "worker_login").isErr()).toBe(
    true,
  );
  expect(
    assertCaseLawLoadLoginPosture(cleanPosture, "other_login").isErr(),
  ).toBe(true);
  expect(
    assertCaseLawLoadLoginPosture(
      { ...cleanPosture, isSuperuser: true },
      "worker_login",
    ).isErr(),
  ).toBe(true);
  expect(
    assertCaseLawLoadLoginPosture(
      { ...cleanPosture, bypassesRls: true },
      "worker_login",
    ).isErr(),
  ).toBe(true);
  expect(
    assertCaseLawLoadLoginPosture(
      { ...cleanPosture, ownedPolicyTables: 1 },
      "worker_login",
    ).isErr(),
  ).toBe(true);
  expect(
    assertCaseLawLoadLoginPosture(
      { ...cleanPosture, hasRdsSuperuser: true },
      "worker_login",
    ).isErr(),
  ).toBe(true);
  expect(
    assertCaseLawLoadLoginPosture(
      { ...cleanPosture, hasElevatedRoleAttribute: true },
      "worker_login",
    ).isErr(),
  ).toBe(true);
  const extraRoleVerdict = assertCaseLawLoadLoginPosture(
    { ...cleanPosture, hasExtraRoleMembership: true },
    "worker_login",
  );
  expect(extraRoleVerdict.isErr()).toBe(true);
  if (extraRoleVerdict.isErr()) {
    expect(extraRoleVerdict.error.message).toMatch(/stella_ingestion/u);
  }
  const directGrantVerdict = assertCaseLawLoadLoginPosture(
    { ...cleanPosture, hasDirectObjectGrant: true },
    "worker_login",
  );
  expect(directGrantVerdict.isErr()).toBe(true);
  if (directGrantVerdict.isErr()) {
    expect(directGrantVerdict.error.message).toMatch(/direct.*grant/iu);
  }
  expect(
    assertCaseLawLoadLoginPosture(
      { ...cleanPosture, runtimePrivilegesOk: false },
      "worker_login",
    ).isErr(),
  ).toBe(true);

  // PGlite default superuser login is refused even when expectedLogin matches.
  const superClient = await createTestPglite();
  try {
    const superDb = drizzle({ client: superClient });
    expect(
      (
        await verifyCaseLawLoadDatabaseLoginPosture(superDb, "postgres")
      ).isErr(),
    ).toBe(true);
    expect(
      (await verifyCaseLawLoadDatabaseLoginPosture(superDb, undefined)).isErr(),
    ).toBe(true);
  } finally {
    await superClient.close();
  }
});

test("caches free-storage readings at most once a minute and never serves a value older than a minute", async () => {
  expect(FREE_STORAGE_CACHE_MAX_AGE_MS).toBe(60_000);

  let now = 1_000_000;
  let calls = 0;
  let currentReading: CaseLawFreeStorageReading = {
    type: "available",
    freeBytes: 120 * GIBIBYTE_BYTES,
  };
  const cached = createCachedCaseLawFreeStorageFloor({
    minFreeBytes: 90 * GIBIBYTE_BYTES,
    clock: () => now,
    readFreeStorage: async () => {
      calls += 1;
      // Simulate a 5-second slow metric read so expiry is anchored at read start.
      now += 5000;
      return await Promise.resolve(currentReading);
    },
  });

  // First read at t = 1_000_000 (completes at 1_005_000).
  expect(await checkCaseLawFreeStorageFloor(cached)).toEqual({
    type: "ok",
    freeBytes: 120 * GIBIBYTE_BYTES,
  });
  expect(calls).toBe(1);

  // Multiple checks within < 60s of read start reuse the cached reading.
  now = 1_030_000;
  expect(await checkCaseLawFreeStorageFloor(cached)).toEqual({
    type: "ok",
    freeBytes: 120 * GIBIBYTE_BYTES,
  });
  now = 1_059_999;
  expect(await checkCaseLawFreeStorageFloor(cached)).toEqual({
    type: "ok",
    freeBytes: 120 * GIBIBYTE_BYTES,
  });
  expect(calls).toBe(1);

  // At exactly 60,000 ms from read start, the cache expires and re-reads.
  now = 1_060_000;
  currentReading = { type: "available", freeBytes: 85 * GIBIBYTE_BYTES };
  expect(await checkCaseLawFreeStorageFloor(cached)).toEqual({
    type: "below-floor",
    freeBytes: 85 * GIBIBYTE_BYTES,
    minFreeBytes: 90 * GIBIBYTE_BYTES,
  });
  expect(calls).toBe(2);

  // When the next fresh read after 60s is unreadable, it stops immediately
  // and never falls back to the earlier available value.
  now = 1_120_000;
  currentReading = { type: "unavailable", reason: "request-failed" };
  expect(await checkCaseLawFreeStorageFloor(cached)).toEqual({
    type: "unreadable",
    reason: "request-failed",
  });
  expect(calls).toBe(3);

  // Clock moving backwards forces a fresh read rather than serving stale cache.
  now = 1_119_000;
  currentReading = { type: "available", freeBytes: 100 * GIBIBYTE_BYTES };
  expect(await checkCaseLawFreeStorageFloor(cached)).toEqual({
    type: "ok",
    freeBytes: 100 * GIBIBYTE_BYTES,
  });
  expect(calls).toBe(4);

  // Thrown errors are converted to fail-closed readings, cached within the
  // one-minute window without throwing, and never fall back to earlier readings.
  now = 1_200_000;
  let throwCalls = 0;
  const throwingFloor = createCachedCaseLawFreeStorageFloor({
    minFreeBytes: 90 * GIBIBYTE_BYTES,
    clock: () => now,
    readFreeStorage: async () => {
      throwCalls += 1;
      if (throwCalls === 1) {
        return await Promise.resolve({
          type: "available",
          freeBytes: 110 * GIBIBYTE_BYTES,
        });
      }
      return await Promise.reject(new Error("metrics offline"));
    },
  });
  expect(await checkCaseLawFreeStorageFloor(throwingFloor)).toEqual({
    type: "ok",
    freeBytes: 110 * GIBIBYTE_BYTES,
  });
  now = 1_260_000;
  expect(await checkCaseLawFreeStorageFloor(throwingFloor)).toEqual({
    type: "unreadable",
    reason: "threw",
    detail: "metrics offline",
  });
  now = 1_290_000;
  expect(await checkCaseLawFreeStorageFloor(throwingFloor)).toEqual({
    type: "unreadable",
    reason: "threw",
    detail: "metrics offline",
  });
  expect(throwCalls).toBe(2);
});

test("stops before page 1, between pages, and between batches when free storage is below floor or unreadable, caching within a minute", async () => {
  const floorBytes = 40 * GIBIBYTE_BYTES;

  // Below floor before page 1 -> zero pages fetched, zero rows inserted.
  const below = await runPipelineWithPages({
    pages: [{ decisions: [makeDecision(1)], nextCursor: "page-2" }],
    freeStorageFloor: {
      minFreeBytes: floorBytes,
      readFreeStorage: async () =>
        await Promise.resolve({
          type: "available",
          freeBytes: 39 * GIBIBYTE_BYTES,
        }),
    },
  });
  expect(below.result.outcome).toBe(CYCLE_OUTCOME.FAILED);
  expect(below.fetchedPages).toBe(0);
  expect(below.result.inserted).toBe(0);
  expect(below.cursorAfter).toBe("cursor-1");
  expect(below.result.haltReason).toContain("free storage");

  // Unreadable readings and thrown errors fail closed.
  const unreadableReadings: CaseLawFreeStorageReading[] = [
    { type: "unavailable", reason: "request-failed" },
    { type: "unavailable", reason: "invalid-sample" },
    { type: "unavailable", reason: "stale-sample" },
    { type: "unavailable", reason: "unconfigured" },
  ];
  for (const reading of unreadableReadings) {
    const stopped = await runPipelineWithPages({
      pages: [{ decisions: [makeDecision(2)], nextCursor: "page-2" }],
      freeStorageFloor: {
        minFreeBytes: floorBytes,
        readFreeStorage: async () => await Promise.resolve(reading),
      },
    });
    expect(stopped.result.outcome).toBe(CYCLE_OUTCOME.FAILED);
    expect(stopped.fetchedPages).toBe(0);
    expect(stopped.result.inserted).toBe(0);
  }

  const thrown = await runPipelineWithPages({
    pages: [{ decisions: [makeDecision(3)], nextCursor: "page-2" }],
    freeStorageFloor: {
      minFreeBytes: floorBytes,
      readFreeStorage: async () =>
        await Promise.reject(new Error("metrics endpoint unreachable")),
    },
  });
  expect(thrown.result.outcome).toBe(CYCLE_OUTCOME.FAILED);
  expect(thrown.fetchedPages).toBe(0);
  expect(thrown.result.inserted).toBe(0);

  // Missing RDS instance identifier fails closed.
  const unconfiguredFloor = createCaseLawFreeStorageFloorFromEnv({
    minFreeGib: 40,
    instanceIdentifier: undefined,
  });
  expect(await checkCaseLawFreeStorageFloor(unconfiguredFloor)).toEqual({
    type: "unreadable",
    reason: "unconfigured",
  });

  // Multiple pages and batches within one minute read storage at most once.
  let withinMinuteReads = 0;
  const fixedClock = () => 2_000_000;
  const withinMinute = await runPipelineWithPages({
    pages: [
      {
        decisions: [makeDecision(4), makeDecision(5)],
        nextCursor: "page-2",
      },
      { decisions: [makeDecision(6)], nextCursor: null },
    ],
    batchRecordLimit: 1,
    freeStorageFloor: createCachedCaseLawFreeStorageFloor({
      minFreeBytes: floorBytes,
      clock: fixedClock,
      readFreeStorage: async () => {
        withinMinuteReads += 1;
        return await Promise.resolve({
          type: "available",
          freeBytes: 80 * GIBIBYTE_BYTES,
        });
      },
    }),
  });
  expect(withinMinute.result.outcome).toBe(CYCLE_OUTCOME.COMPLETED);
  expect(withinMinute.result.inserted).toBe(3);
  expect(withinMinuteReads).toBe(1);
});

test("stops mid-page between batches once a minute elapses and free storage drops, holding the cursor", async () => {
  const floorBytes = 40 * GIBIBYTE_BYTES;
  let midPageClock = 3_000_000;
  let midPageReads = 0;
  const midPage = await runPipelineWithPages({
    pages: [
      {
        decisions: [makeDecision(20), makeDecision(21)],
        nextCursor: "page-3",
      },
    ],
    batchRecordLimit: 1,
    freeStorageFloor: createCachedCaseLawFreeStorageFloor({
      minFreeBytes: floorBytes,
      clock: () => {
        const current = midPageClock;
        midPageClock += FREE_STORAGE_CACHE_MAX_AGE_MS;
        return current;
      },
      readFreeStorage: async () => {
        midPageReads += 1;
        return await Promise.resolve({
          type: "available",
          freeBytes: (midPageReads <= 2 ? 60 : 30) * GIBIBYTE_BYTES,
        });
      },
    }),
  });
  expect(midPage.result.outcome).toBe(CYCLE_OUTCOME.FAILED);
  expect(midPage.result.inserted).toBe(1);
  expect(midPage.cursorAfter).toBe("cursor-1");
});

test("load governor brakes degraded manual loads and pauses on stop or unknown verdicts", async () => {
  const config = {
    ...defaultConfig,
    minSleepMs: 100,
    maxSleepMs: 30_000,
  };

  // Stop verdict before page 1 pauses cleanly before fetching any page.
  let clock = 5_000_000;
  const stopGovernor = createCaseLawLoadGovernor({
    config,
    clock: () => clock,
    sleep: async (ms) => {
      clock += ms;
      await Promise.resolve();
    },
    readVerdict: async () => await Promise.resolve(stopVerdict),
  });
  const heldOnStop = await runPipelineWithPages({
    pages: [{ decisions: [makeDecision(40)], nextCursor: "page-2" }],
    loadGovernor: stopGovernor,
  });
  expect(heldOnStop.result.outcome).toBe(CYCLE_OUTCOME.PAUSED);
  if (heldOnStop.result.outcome === CYCLE_OUTCOME.PAUSED) {
    expect(heldOnStop.result.pauseReason).toBe(
      INGESTION_PAUSE_REASON.LOAD_GOVERNOR_YIELD,
    );
  }
  expect(heldOnStop.fetchedPages).toBe(0);
  expect(heldOnStop.result.inserted).toBe(0);
  expect(heldOnStop.cursorAfter).toBe("cursor-1");

  // Unknown verdict also holds fail-closed before fetching.
  const unknownGovernor = createCaseLawLoadGovernor({
    config,
    clock: () => clock,
    sleep: async (ms) => {
      clock += ms;
      await Promise.resolve();
    },
    readVerdict: async () => await Promise.resolve(unknownVerdict),
  });
  const heldOnUnknown = await runPipelineWithPages({
    pages: [{ decisions: [makeDecision(41)], nextCursor: "page-2" }],
    loadGovernor: unknownGovernor,
  });
  expect(heldOnUnknown.result.outcome).toBe(CYCLE_OUTCOME.PAUSED);
  expect(heldOnUnknown.fetchedPages).toBe(0);

  // Degraded verdict actively slows the manual load with growing sleeps.
  const sleeps: number[] = [];
  const degradedGovernor = createCaseLawLoadGovernor({
    config,
    clock: () => clock,
    sleep: async (ms) => {
      sleeps.push(ms);
      clock += ms;
      await Promise.resolve();
    },
    readVerdict: async () => await Promise.resolve(degradedVerdict),
  });
  const braked = await runPipelineWithPages({
    pages: [
      {
        decisions: [makeDecision(42), makeDecision(43)],
        nextCursor: "page-2",
      },
      { decisions: [makeDecision(44)], nextCursor: null },
    ],
    batchRecordLimit: 1,
    loadGovernor: degradedGovernor,
  });
  expect(braked.result.outcome).toBe(CYCLE_OUTCOME.COMPLETED);
  expect(braked.result.inserted).toBe(3);
  expect(sleeps.length).toBeGreaterThanOrEqual(3);
  expect(sleeps.at(1)).toBeGreaterThan(sleeps.at(0) ?? 0);

  // Unexpected sleep failure returns Result.err instead of throwing.
  const failingSleepGovernor = createCaseLawLoadGovernor({
    config,
    clock: () => clock,
    sleep: async () => await Promise.reject(new Error("sleep failed")),
    readVerdict: async () => await Promise.resolve(degradedVerdict),
  });
  const failedSleep = await failingSleepGovernor.admitStep();
  expect(failedSleep.isErr()).toBe(true);
  if (failedSleep.isErr()) {
    expect(failedSleep.error).toBe("sleep failed");
  }
});

test("load governor holds cursor when verdict transitions from normal to stop mid-page", async () => {
  const config = {
    ...defaultConfig,
    minSleepMs: 100,
    maxSleepMs: 30_000,
  };
  let clock = 6_000_000;
  let verdictReads = 0;
  const midPageGovernor = createCaseLawLoadGovernor({
    config,
    clock: () => clock,
    sleep: async (ms) => {
      clock += ms;
      await Promise.resolve();
    },
    readVerdict: async () => {
      verdictReads += 1;
      // Read 1 (before page) & Read 2 (before batch 1) normal; Read 3 (before batch 2) stop.
      return await Promise.resolve(
        verdictReads <= 2 ? normalVerdict : stopVerdict,
      );
    },
  });
  const midPageHeld = await runPipelineWithPages({
    pages: [
      {
        decisions: [makeDecision(50), makeDecision(51)],
        nextCursor: "page-3",
      },
    ],
    batchRecordLimit: 1,
    loadGovernor: midPageGovernor,
  });
  expect(midPageHeld.result.outcome).toBe(CYCLE_OUTCOME.PAUSED);
  if (midPageHeld.result.outcome === CYCLE_OUTCOME.PAUSED) {
    expect(midPageHeld.result.pauseReason).toBe(
      INGESTION_PAUSE_REASON.LOAD_GOVERNOR_YIELD,
    );
  }
  expect(midPageHeld.result.inserted).toBe(1);
  expect(midPageHeld.cursorAfter).toBe("cursor-1");
});

test("consumes lastDurationMs once and clears it so one slow batch halves the size once", async () => {
  const config = {
    ...defaultConfig,
    targetDurationMs: 1000,
    minSleepMs: 100,
    maxSleepMs: 30_000,
  };
  let clock = 7_000_000;
  const governor = createCaseLawLoadGovernor({
    config,
    clock: () => clock,
    sleep: async (ms) => {
      clock += ms;
      await Promise.resolve();
    },
    readVerdict: async () => await Promise.resolve(normalVerdict),
  });

  const admitBatchSize = async (): Promise<number> => {
    const admitted = await governor.admitStep();
    expect(admitted.isOk()).toBe(true);
    const step = admitted.unwrap();
    expect(step.type).toBe("run");
    if (step.type !== "run") {
      return panic("expected run admission");
    }
    return step.batchSize;
  };

  // One slow batch halves 100 -> 50 once; unmeasured follow-up steps stay at 50.
  governor.recordBatchDuration(5000);
  expect([
    await admitBatchSize(),
    await admitBatchSize(),
    await admitBatchSize(),
  ]).toEqual([50, 50, 50]);

  // A second recorded slow batch resizes once more (50 -> 25), then stays at 25.
  governor.recordBatchDuration(5000);
  expect([await admitBatchSize(), await admitBatchSize()]).toEqual([25, 25]);

  // One fast batch does not replay across unmeasured steps to inflate batch size.
  const fastGovernor = createCaseLawLoadGovernor({
    config: { ...config, stableBatchesBeforeGrow: 2 },
    clock: () => clock,
    sleep: async (ms) => {
      clock += ms;
      await Promise.resolve();
    },
    readVerdict: async () => await Promise.resolve(normalVerdict),
  });
  fastGovernor.recordBatchDuration(50);
  const fastSizes: number[] = [];
  for (let i = 0; i < 4; i += 1) {
    const step = (await fastGovernor.admitStep()).unwrap();
    expect(step.type).toBe("run");
    if (step.type === "run") {
      fastSizes.push(step.batchSize);
    }
  }
  expect(fastSizes).toEqual([100, 100, 100, 100]);
});

test("daily mode without storage floor or load governor runs unchanged", async () => {
  const live = await runPipelineWithPages({
    pages: [
      { decisions: [makeDecision(60)], nextCursor: "live-page-2" },
      { decisions: [makeDecision(61)], nextCursor: null },
    ],
  });
  expect(live.result.outcome).toBe(CYCLE_OUTCOME.COMPLETED);
  expect(live.fetchedPages).toBe(2);
  expect(live.result.pagesProcessed).toBe(2);
  expect(live.result.inserted).toBe(2);
  expect(live.cursorAfter).toBeNull();
});
