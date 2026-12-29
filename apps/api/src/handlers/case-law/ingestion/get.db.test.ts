import { panic, Result } from "better-result";
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { eq, inArray, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import * as fc from "fast-check";

import { ADAPTER_SCHEDULE } from "@stll/case-law-ingestion-core/adapter-manifest";
import {
  ADAPTER_KEYS,
  type AdapterKey,
} from "@stll/case-law-ingestion-core/ingestion-constants";
import {
  CYCLE_OUTCOME,
  CYCLE_OUTCOMES,
  INGESTION_PAUSE_REASON,
} from "@stll/legal-atlas/ingestion-cycle";
import {
  assertProperty,
  propertyConfig,
  propertyTestTimeout,
} from "@stll/property-testing";

import { authRelationsPart } from "@/api/db/auth-schema";
import type { ScopedDb } from "@/api/db/safe-db";
import {
  caseLawCoverageSlices,
  caseLawDecisions,
  caseLawIngestionEvents,
  caseLawIngestionFailures,
  caseLawReconciliationItems,
  caseLawReconciliationWalks,
  caseLawSources,
  RECONCILIATION_ITEM_STATUS,
  relations,
  SOURCE_TOTAL_ORIGIN,
} from "@/api/db/schema";
import {
  coverageAttemptTimeOf,
  coverageSourceAttempts,
} from "@/api/handlers/case-law/decisions/coverage";
import {
  caseLawSourceCompleteness,
  caseLawSourceHealth,
  FAILING_MIN_ATTEMPTS,
} from "@/api/handlers/case-law/decisions/coverage-health";
import { readAdapterFailureRunsIn } from "@/api/handlers/case-law/ingestion/adapter-park";
import {
  recordSliceCoverage,
  recordSliceUnfinished,
} from "@/api/handlers/case-law/ingestion/coverage-ledger";
import {
  getIngestionStatus,
  latestIngestionEventsQuery,
  reconciliationCountsQuery,
} from "@/api/handlers/case-law/ingestion/get";
import type { SafeId } from "@/api/lib/branded-types";
import { createSafeId } from "@/api/lib/branded-types";
import { CASE_LAW_COVERAGE_HEALTH } from "@/api/lib/case-law/coverage-verdict-contract";
import { isRecord } from "@/api/lib/type-guards";
import { transactionScopedDb } from "@/api/tests/helpers/test-transaction";
import { createTestPglite } from "@/api/tests/pglite-test-db";

/**
 * Two seeded sources with different counts catch a group key going astray.
 */

const connect = (client: Awaited<ReturnType<typeof createTestPglite>>) =>
  drizzle({ client, relations: { ...relations, ...authRelationsPart } });

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof connect>;

const scopedDb: ScopedDb = async (callback) =>
  await transactionScopedDb(db)(callback);

const busyId = createSafeId<"caseLawSource">();
const quietId = createSafeId<"caseLawSource">();
const parkedId = createSafeId<"caseLawSource">();
const briefFailureId = createSafeId<"caseLawSource">();

const FIXED_NOW = new Date("2026-09-28T12:00:00.000Z");
const minutesAgo = (minutes: number) =>
  new Date(FIXED_NOW.getTime() - minutes * 60 * 1000);
const readStatus = async () =>
  await getIngestionStatus(scopedDb, { now: FIXED_NOW });

test("the source census shows continuation progress before any slice settles", async () => {
  const sourceId = createSafeId<"caseLawSource">();
  const adapterKey = "continuing-annual-listing";
  await db
    .insert(caseLawSources)
    .values({ id: sourceId, adapterKey, name: "Annual listing" });
  try {
    await db.insert(caseLawReconciliationWalks).values({
      sourceId,
      slice: "2025",
      reason: "sweep",
      readerRevision: "1:0",
      observedAt: minutesAgo(16),
      expiresAt: new Date(FIXED_NOW.getTime() + 60_000),
      phase: "verification",
      pagesDone: 3,
      totalPages: 12,
      appliedThrough: 0,
    });
    const progress = (await readStatus()).sources.find(
      (source) => source.adapterKey === adapterKey,
    )?.reconciliation;
    expect(progress).toMatchObject({
      slices: 0,
      inProgress: {
        slice: "2025",
        phase: "verification",
        pagesDone: 3,
        totalPages: 12,
      },
    });
    const expired = await getIngestionStatus(scopedDb, {
      now: new Date(FIXED_NOW.getTime() + 60_000),
    });
    expect(
      expired.sources.find((source) => source.adapterKey === adapterKey)
        ?.reconciliation,
    ).toBeNull();
  } finally {
    await db.delete(caseLawSources).where(eq(caseLawSources.id, sourceId));
  }
});

const planLines = (explained: unknown): string[] => {
  const rows =
    typeof explained === "object" && explained !== null && "rows" in explained
      ? explained.rows
      : explained;
  if (!Array.isArray(rows)) {
    return panic("EXPLAIN did not return plan rows");
  }
  return rows.map((row: unknown) => {
    const line = isRecord(row) ? row["QUERY PLAN"] : undefined;
    return typeof line === "string"
      ? line
      : panic("EXPLAIN row has no plan text");
  });
};

const decision = (sourceId: SafeId<"caseLawSource">, ordinal: number) => ({
  sourceId,
  id: createSafeId<"caseLawDecision">(),
  court: "Krajský soud",
  country: "CZE",
  language: "cs",
  caseNumber: `11 C ${ordinal}/2025`,
  citationKey: `11c/${ordinal}/2025`,
  decisionDate: "2025-03-01",
  slug: `decision-${ordinal}`,
  languageGroupKey: `decision-${ordinal}`,
});

beforeAll(async () => {
  client = await createTestPglite();
  db = connect(client);
}, 120_000);

// Fleet totals and table estimates include every source, even query-plan fixtures.
beforeEach(async () => {
  await client.exec("TRUNCATE TABLE case_law_sources CASCADE");
  await db.insert(caseLawSources).values([
    {
      id: busyId,
      adapterKey: ADAPTER_KEYS.CZ_REGIONAL,
      name: "busy source",
      // Deliberately behind the three rows below: the report must carry the
      // counted figure, not recount.
      storedTotal: 2,
      storedTotalAsOf: minutesAgo(90),
    },
    { id: quietId, adapterKey: ADAPTER_KEYS.CZ_NS, name: "quiet source" },
    // Counted, so the fleet total below still depends on the quiet source alone.
    {
      id: parkedId,
      adapterKey: ADAPTER_KEYS.PL_SN,
      name: "parked source",
      storedTotal: 0,
      storedTotalAsOf: minutesAgo(5),
    },
    {
      id: briefFailureId,
      adapterKey: ADAPTER_KEYS.PL_COURTS,
      name: "briefly failing source",
      storedTotal: 0,
      storedTotalAsOf: minutesAgo(5),
    },
  ]);

  await db
    .insert(caseLawDecisions)
    .values([
      decision(busyId, 1),
      decision(busyId, 2),
      decision(busyId, 3),
      decision(quietId, 4),
    ]);

  await db.insert(caseLawIngestionEvents).values([
    {
      sourceId: busyId,
      status: "completed",
      inserted: 5,
      skipped: 1,
      durationMs: 100,
      startedAt: minutesAgo(30),
      finishedAt: minutesAgo(29),
    },
    {
      // Inside the day window, outside the hour window.
      sourceId: busyId,
      status: "failed",
      inserted: 7,
      skipped: 2,
      durationMs: 200,
      errorMessage: "publisher timeout",
      startedAt: minutesAgo(300),
      finishedAt: minutesAgo(299),
    },
    {
      sourceId: quietId,
      status: "completed",
      inserted: 1,
      skipped: 0,
      durationMs: 50,
      startedAt: minutesAgo(10),
      finishedAt: minutesAgo(9),
    },
  ]);

  const failedCycle = (
    sourceId: SafeId<"caseLawSource">,
    finishedMinutesAgo: number,
  ) => ({
    sourceId,
    status: "failed" as const,
    durationMs: 1,
    errorMessage: "Page fetch failed: the same refusal",
    startedAt: minutesAgo(finishedMinutesAgo),
    finishedAt: minutesAgo(finishedMinutesAgo),
  });
  await db.insert(caseLawIngestionEvents).values([
    // A run the park reads from: it began after the last cycle that worked,
    // failed the same way six times across seven hours, last 30 minutes ago.
    {
      sourceId: parkedId,
      status: "completed",
      inserted: 3,
      durationMs: 1,
      startedAt: minutesAgo(600),
      finishedAt: minutesAgo(600),
    },
    ...[450, 300, 200, 120, 60, 30].map((ago) => failedCycle(parkedId, ago)),
    // The same failure, but for 20 minutes: never a park, however it fails.
    ...[20, 10, 5].map((ago) => failedCycle(briefFailureId, ago)),
  ]);

  await db.insert(caseLawIngestionFailures).values([
    {
      sourceId: busyId,
      caseNumber: "11 C 1/2025",
      errorType: "parse",
      errorMessage: "bad document",
      createdAt: minutesAgo(20),
    },
    {
      sourceId: busyId,
      caseNumber: "11 C 2/2025",
      errorType: "parse",
      errorMessage: "bad document",
      createdAt: minutesAgo(21),
    },
    {
      sourceId: busyId,
      caseNumber: "11 C 3/2025",
      errorType: "fetch",
      errorMessage: "timeout",
      createdAt: minutesAgo(22),
    },
    {
      sourceId: quietId,
      caseNumber: "22 C 1/2025",
      errorType: "fetch",
      errorMessage: "timeout",
      createdAt: minutesAgo(23),
    },
  ]);

  await db.insert(caseLawCoverageSlices).values([
    { sourceId: busyId, slice: "2025-03-01", reported: 10, collected: 4 },
    { sourceId: busyId, slice: "2025-03-02", reported: 3, collected: 3 },
    { sourceId: busyId, slice: "2025-03-03", walkError: "listing refused" },
  ]);

  await db.insert(caseLawReconciliationItems).values([
    {
      sourceId: busyId,
      slice: "2025-03-01",
      identityKey: "document:1",
      payload: {},
      status: RECONCILIATION_ITEM_STATUS.PARKED,
      nextAttemptAt: minutesAgo(-60),
    },
    {
      sourceId: busyId,
      slice: "2025-03-01",
      identityKey: "document:2",
      payload: {},
      status: RECONCILIATION_ITEM_STATUS.TERMINAL,
    },
  ]);
});

afterAll(async () => {
  await client.close();
});

test("per-source figures stay with their own source", async () => {
  const report = await readStatus();

  const busy = report.sources.find((source) => source.name === "busy source");
  const quiet = report.sources.find((source) => source.name === "quiet source");

  expect(busy?.totalDecisions).toBe(2);
  expect(busy?.totalDecisionsAsOf).toBe(minutesAgo(90).toISOString());
  expect(quiet?.totalDecisions).toBeNull();
  expect(quiet?.totalDecisionsAsOf).toBeNull();

  expect(busy?.insertedLastHour).toBe(5);
  expect(busy?.inserted24h).toBe(12);
  expect(quiet?.insertedLastHour).toBe(1);
  expect(quiet?.inserted24h).toBe(1);

  expect(busy?.failures24h).toBe(3);
  expect(quiet?.failures24h).toBe(1);

  // One source uncounted: no fleet total rather than a short one.
  expect(report.totalDecisions).toBeNull();
  expect(report.estimatedTotalEvents).toBeGreaterThanOrEqual(0);
  expect(report.failures24h).toBe(4);
});

test("the fleet total is the sum once every source is counted", async () => {
  await db
    .update(caseLawSources)
    .set({ storedTotal: 1, storedTotalAsOf: minutesAgo(5) })
    .where(eq(caseLawSources.id, quietId));

  const status = await readStatus();

  expect(status.totalDecisions).toBe(3);
});

test("a parked source says since when it fails and when it asks again", async () => {
  const status = await readStatus();
  const park = (name: string) =>
    status.sources.find((source) => source.name === name)?.park;

  expect(park("parked source")).toEqual({
    failingSince: minutesAgo(450).toISOString(),
    sameFailureCycles: 6,
    nextAttemptAt: new Date(
      minutesAgo(30).getTime() + 24 * 60 * 60 * 1000,
    ).toISOString(),
  });
  // A failed last event alone is not a park, and neither is a working source.
  expect(park("briefly failing source")).toBeNull();
  expect(park("busy source")).toBeNull();
  expect(park("quiet source")).toBeNull();
});

test("a park ends once its daily attempt is due", async () => {
  const status = await getIngestionStatus(scopedDb, {
    now: new Date(minutesAgo(30).getTime() + 24 * 60 * 60 * 1000),
  });

  expect(
    status.sources.find((source) => source.name === "parked source")?.park,
  ).toBeNull();
});

test("the last event is the source's own newest run", async () => {
  const status = await readStatus();

  const busy = status.sources.find((source) => source.name === "busy source");
  const quiet = status.sources.find((source) => source.name === "quiet source");

  expect(busy?.lastEvent?.inserted).toBe(5);
  expect(busy?.lastEvent?.status).toBe("completed");
  expect(busy?.lastEvent?.failed).toBe(false);
  expect(quiet?.lastEvent?.inserted).toBe(1);
});

test("top error types are ranked within each source", async () => {
  const status = await readStatus();

  const busy = status.sources.find((source) => source.name === "busy source");
  const quiet = status.sources.find((source) => source.name === "quiet source");

  expect(busy?.topErrors).toEqual([
    { errorType: "parse", count: 2 },
    { errorType: "fetch", count: 1 },
  ]);
  expect(quiet?.topErrors).toEqual([{ errorType: "fetch", count: 1 }]);
});

test("reconciliation totals are grouped per source", async () => {
  const status = await readStatus();

  const busy = status.sources.find((source) => source.name === "busy source");
  const quiet = status.sources.find((source) => source.name === "quiet source");

  expect(busy?.reconciliation).toMatchObject({
    slices: 2,
    shortSlices: 1,
    failedSlices: 1,
    parked: 1,
    terminal: 1,
  });
  expect(quiet?.reconciliation).toBeNull();
});

test("ingestion status includes active cannot-fit ranges and their check time", async () => {
  const sourceId = createSafeId<"caseLawSource">();
  const checkedAt = minutesAgo(5);
  await db.insert(caseLawSources).values({
    id: sourceId,
    adapterKey: ADAPTER_KEYS.CZ_US,
    name: "publication status fixture",
  });
  try {
    const reconciliation = async () =>
      (await readStatus()).sources.find(
        ({ name }) => name === "publication status fixture",
      )?.reconciliation;
    await db.insert(caseLawCoverageSlices).values({
      sourceId,
      slice: "0000pub:2026-07-01:cannot-fit",
      walkError: "cannot-fit",
      checkedAt,
    });
    expect(await reconciliation()).toMatchObject({
      slices: 0,
      shortSlices: 0,
      failedSlices: 1,
      lastCheckedAt: checkedAt.toISOString(),
    });
    await db.insert(caseLawCoverageSlices).values([
      {
        sourceId,
        slice: "0000pub:2026-07:split",
        walkError: "split",
        checkedAt: minutesAgo(1),
      },
      {
        sourceId,
        slice: "0000pub:2026-07",
        reported: 2,
        collected: 1,
        checkedAt: minutesAgo(2),
      },
      {
        sourceId,
        slice: "0000pub:2026-07-02:cannot-fit",
        walkError: "cannot-fit",
        checkedAt: minutesAgo(20),
      },
      {
        sourceId,
        slice: "0000pub:2026-07-02",
        reported: 1,
        collected: 1,
        checkedAt: minutesAgo(10),
      },
    ]);
    expect(await reconciliation()).toMatchObject({
      slices: 1,
      shortSlices: 0,
      failedSlices: 1,
      lastCheckedAt: checkedAt.toISOString(),
    });
    const failedAt = minutesAgo(1);
    await db.insert(caseLawCoverageSlices).values({
      sourceId,
      slice: "0000pub:2026-07-02:recheck",
      reported: 2,
      collected: 2,
      checkedAt: minutesAgo(8),
      proofObservedAt: failedAt,
    });
    expect(await reconciliation()).toMatchObject({
      slices: 1,
      shortSlices: 0,
      failedSlices: 2,
      lastCheckedAt: failedAt.toISOString(),
    });
  } finally {
    await db
      .delete(caseLawCoverageSlices)
      .where(eq(caseLawCoverageSlices.sourceId, sourceId));
    await db.delete(caseLawSources).where(eq(caseLawSources.id, sourceId));
  }
});

test("a non-publication source with only a failed slice reports reconciliation status", async () => {
  const sourceId = createSafeId<"caseLawSource">();
  const checkedAt = minutesAgo(5);
  await db.insert(caseLawSources).values({
    id: sourceId,
    adapterKey: "annual-status-fixture",
    name: "annual status fixture",
  });
  try {
    await db.insert(caseLawCoverageSlices).values({
      sourceId,
      slice: "2026",
      walkError: "deadline",
      checkedAt,
    });
    expect(
      (await readStatus()).sources.find(
        ({ name }) => name === "annual status fixture",
      )?.reconciliation,
    ).toMatchObject({
      slices: 0,
      failedSlices: 1,
      lastCheckedAt: checkedAt.toISOString(),
    });
  } finally {
    await db.delete(caseLawSources).where(eq(caseLawSources.id, sourceId));
  }
});

test("an unread slice and never-tried items read as owed, not failed and not as a read in 1970", async () => {
  const sourceId = createSafeId<"caseLawSource">();
  const checkedAt = minutesAgo(5);
  await db.insert(caseLawSources).values({
    id: sourceId,
    adapterKey: "owed-status-fixture",
    name: "owed status fixture",
  });
  try {
    await db.insert(caseLawCoverageSlices).values([
      // Listed and proven: owes the items below.
      { sourceId, slice: "2026-12-13", reported: 2, collected: 0, checkedAt },
      // Owed a listing that no walk has finished.
      {
        sourceId,
        slice: "2026-12-14",
        walkError: "listing unfinished",
        checkedAt: new Date(0),
      },
    ]);
    await db.insert(caseLawReconciliationItems).values(
      ["document:owed-1", "document:owed-2"].map((identityKey) => ({
        sourceId,
        slice: "2026-12-13",
        identityKey,
        payload: {},
        status: RECONCILIATION_ITEM_STATUS.OWED,
        attempts: 0,
        nextAttemptAt: checkedAt,
      })),
    );
    expect(
      (await readStatus()).sources.find(
        ({ name }) => name === "owed status fixture",
      )?.reconciliation,
    ).toMatchObject({
      slices: 1,
      shortSlices: 1,
      failedSlices: 0,
      unreadSlices: 1,
      owed: 2,
      parked: 0,
      lastCheckedAt: checkedAt.toISOString(),
    });
  } finally {
    await db.delete(caseLawSources).where(eq(caseLawSources.id, sourceId));
  }
});

test("a surveyed slice whose later walk is unfinished stays surveyed and keeps its last read time", async () => {
  const sourceId = createSafeId<"caseLawSource">();
  const slice = "2026-12-13";
  const readAt = minutesAgo(5);
  await db.insert(caseLawSources).values({
    id: sourceId,
    adapterKey: "rewalk-status-fixture",
    name: "rewalk status fixture",
  });
  const reconciliation = async () =>
    (await readStatus()).sources.find(
      ({ name }) => name === "rewalk status fixture",
    )?.reconciliation;
  const listedAt = async (checkedAt: Date) => {
    await recordSliceCoverage(scopedDb, {
      sourceId,
      coverage: { slice, reported: 3, collected: 3 },
      checkedAt,
    });
  };
  try {
    await listedAt(readAt);
    // Twice: the second unfinished walk finds the first one's stamp.
    for (const _walk of ["first", "second"]) {
      // db-await-in-loop: one unfinished walk after another
      await recordSliceUnfinished(scopedDb, { sourceId, slices: [slice] });
      // db-await-in-loop: the status after each of them
      expect(await reconciliation()).toMatchObject({
        slices: 1,
        failedSlices: 0,
        unreadSlices: 0,
        lastCheckedAt: readAt.toISOString(),
      });
    }
    const relistedAt = minutesAgo(1);
    await listedAt(relistedAt);
    expect(await reconciliation()).toMatchObject({
      slices: 1,
      unreadSlices: 0,
      lastCheckedAt: relistedAt.toISOString(),
    });
    // The time kept for the unfinished walk goes with the counts it dated.
    expect(
      await db
        .select({
          checkedAt: caseLawCoverageSlices.checkedAt,
          proofObservedAt: caseLawCoverageSlices.proofObservedAt,
        })
        .from(caseLawCoverageSlices)
        .where(eq(caseLawCoverageSlices.sourceId, sourceId)),
    ).toEqual([{ checkedAt: relistedAt, proofObservedAt: null }]);
  } finally {
    await db.delete(caseLawSources).where(eq(caseLawSources.id, sourceId));
  }
});

const RETIRED_YEAR_SLICES_MIGRATION = new URL(
  "../../../../drizzle/20261216130134_case_law_coverage_retired_year_slices/migration.sql",
  import.meta.url,
);

test("the retired year slices go by their exact names, whatever number a database holds", async () => {
  const sourceId = createSafeId<"caseLawSource">();
  const otherId = createSafeId<"caseLawSource">();
  const retired = Array.from(
    { length: 8 },
    (_, index) => `decision-year:${String(1993 + index)}`,
  );
  const kept = ["0000pub:2026-01", "1993", "2000", "decision-year:2001"];
  const statements = (await Bun.file(RETIRED_YEAR_SLICES_MIGRATION).text())
    .split("--> statement-breakpoint")
    .map((statement) => statement.trim())
    .filter((statement) => statement.length > 0);
  const row = (source: SafeId<"caseLawSource">, slice: string) => ({
    sourceId: source,
    slice,
    reported: 1,
    collected: 1,
    checkedAt: minutesAgo(5),
  });
  const slicesOf = async (source: SafeId<"caseLawSource">) =>
    (
      await db
        .select({ slice: caseLawCoverageSlices.slice })
        .from(caseLawCoverageSlices)
        .where(eq(caseLawCoverageSlices.sourceId, source))
    )
      .map(({ slice }) => slice)
      .toSorted();
  await db.insert(caseLawSources).values([
    { id: sourceId, adapterKey: ADAPTER_KEYS.CZ_US, name: "Retired slices" },
    { id: otherId, adapterKey: "other-year-slices", name: "Other slices" },
  ]);
  try {
    await db
      .insert(caseLawCoverageSlices)
      .values([
        ...kept.map((slice) => row(sourceId, slice)),
        ...retired.map((slice) => row(otherId, slice)),
      ]);
    for (const held of [[], retired.slice(2, 5), retired]) {
      if (held.length > 0) {
        // db-await-in-loop: one database state after another
        await db
          .insert(caseLawCoverageSlices)
          .values(held.map((slice) => row(sourceId, slice)));
      }
      // db-await-in-loop: the migration on that state
      await db.transaction(async (tx) => {
        for (const statement of statements) {
          // db-await-in-loop: the statements of one migration, in order
          await tx.execute(
            sql.raw(statement.replace(/^SET (?!LOCAL)/u, "SET LOCAL ")),
          );
        }
      });
      // db-await-in-loop: what that run left
      expect(await slicesOf(sourceId)).toEqual(kept);
      // db-await-in-loop: what that run left
      expect(await slicesOf(otherId)).toEqual(retired);
    }
  } finally {
    await db
      .delete(caseLawSources)
      .where(inArray(caseLawSources.id, [sourceId, otherId]));
  }
});

test("the fleet event estimate is labelled and follows table statistics", async () => {
  await db.execute(sql`ANALYZE case_law_ingestion_events`);
  const report = await readStatus();

  // Three runs for the busy and quiet sources, seven and three for the failing ones.
  expect(report.estimatedTotalEvents).toBe(13);
  expect(report).not.toHaveProperty("totalEvents");
});

test("latest-event and reconciliation reads use their per-source indexes", async () => {
  await db.execute(sql`
    INSERT INTO case_law_sources (id, adapter_key, name)
    SELECT gen_random_uuid(), 'plan-' || i, 'plan-' || i
    FROM generate_series(1, 50) AS i
  `);
  await db.execute(sql`
    INSERT INTO case_law_ingestion_events
      (id, source_id, status, duration_ms, started_at, finished_at)
    SELECT gen_random_uuid(), s.id, 'completed', 1,
      ${FIXED_NOW}::timestamptz - interval '2 minutes',
      ${FIXED_NOW}::timestamptz - interval '1 minute' + i * interval '1 millisecond'
    FROM case_law_sources AS s
    CROSS JOIN generate_series(1, 30) AS i
    WHERE s.adapter_key LIKE 'plan-%'
  `);
  await db.execute(sql`ANALYZE case_law_ingestion_events`);
  await db.execute(sql`VACUUM case_law_ingestion_events`);
  await db.execute(sql`ANALYZE case_law_reconciliation_items`);
  await db.execute(sql`VACUUM case_law_reconciliation_items`);
  await db.execute(sql`ANALYZE case_law_removal_reconciliation_items`);
  await db.execute(sql`VACUUM case_law_removal_reconciliation_items`);

  const plans = await scopedDb(async (tx) => {
    await tx.execute(sql`SET LOCAL enable_seqscan = off`);
    await tx.execute(sql`SET LOCAL enable_bitmapscan = off`);
    await tx.execute(sql`SET LOCAL seq_page_cost = 100`);
    await tx.execute(sql`SET LOCAL random_page_cost = 100`);

    const sources = [busyId, quietId];
    const latest = await tx.execute(
      sql`EXPLAIN ${latestIngestionEventsQuery(tx, sources).getSQL()}`,
    );
    const reconciliation = await tx.execute(
      sql`EXPLAIN ${reconciliationCountsQuery(tx, sources).getSQL()}`,
    );
    return { latest, reconciliation };
  });

  const latestPlan = planLines(plans.latest).join("\n");
  const reconciliationPlan = planLines(plans.reconciliation).join("\n");
  expect(latestPlan).toContain(
    "Index Only Scan using case_law_ingestion_events_source_finished_idx",
  );
  expect(latestPlan).toContain("Limit");
  expect(latestPlan).not.toContain("Seq Scan on case_law_ingestion_events");
  expect(reconciliationPlan).toContain(
    "Index Only Scan using case_law_reconciliation_items_slice_idx",
  );
  expect(reconciliationPlan).toContain(
    "Index Only Scan using case_law_removal_items_due_idx",
  );
  // An erasure's held judgments are found by key, not by scanning decisions.
  expect(reconciliationPlan).not.toContain("Seq Scan on case_law_decisions");
});

test("a paused cycle exposes its typed reason without becoming a failure", async () => {
  const id = createSafeId<"caseLawIngestionEvent">();
  const values = {
    id,
    sourceId: quietId,
    status: CYCLE_OUTCOME.PAUSED,
    pauseReason: INGESTION_PAUSE_REASON.DECISION_ALLOWANCE_EXHAUSTED,
    durationMs: 10,
    startedAt: FIXED_NOW,
    finishedAt: FIXED_NOW,
  } satisfies typeof caseLawIngestionEvents.$inferInsert;
  try {
    await db.insert(caseLawIngestionEvents).values(values);
    const status = await readStatus();
    expect(
      status.sources.find((source) => source.name === "quiet source")
        ?.lastEvent,
    ).toMatchObject({
      status: CYCLE_OUTCOME.PAUSED,
      pauseReason: INGESTION_PAUSE_REASON.DECISION_ALLOWANCE_EXHAUSTED,
      failed: false,
    });
    const missingReason = await Result.tryPromise(
      async () =>
        await db.insert(caseLawIngestionEvents).values({
          ...values,
          id: createSafeId<"caseLawIngestionEvent">(),
          pauseReason: null,
        }),
    );
    expect(Result.isError(missingReason)).toBe(true);
    const spuriousReason = await Result.tryPromise(
      async () =>
        await db.insert(caseLawIngestionEvents).values({
          ...values,
          id: createSafeId<"caseLawIngestionEvent">(),
          status: CYCLE_OUTCOME.COMPLETED,
        }),
    );
    expect(Result.isError(spuriousReason)).toBe(true);
  } finally {
    await db
      .delete(caseLawIngestionEvents)
      .where(eq(caseLawIngestionEvents.id, id));
  }
});

test("a failure that shares its finish time with the success before it still starts a run", async () => {
  const sourceId = createSafeId<"caseLawSource">();
  // The reads order by finish time, then id: the failure sorts after the
  // success it ties with, so it is the latest event and the run's start.
  const [successId, failureId] = [
    createSafeId<"caseLawIngestionEvent">(),
    createSafeId<"caseLawIngestionEvent">(),
  ].toSorted();
  const tied = minutesAgo(15);
  await db.insert(caseLawSources).values({
    id: sourceId,
    adapterKey: ADAPTER_KEYS.AT_BKS,
    name: "tied source",
  });
  await db.insert(caseLawIngestionEvents).values([
    {
      id: successId ?? panic("two ids were generated"),
      sourceId,
      status: "completed",
      inserted: 1,
      durationMs: 1,
      startedAt: tied,
      finishedAt: tied,
    },
    {
      id: failureId ?? panic("two ids were generated"),
      sourceId,
      status: "failed",
      durationMs: 1,
      errorMessage: "Page fetch failed: the same refusal",
      startedAt: tied,
      finishedAt: tied,
    },
  ]);

  const runs = await scopedDb(
    async (tx) => await readAdapterFailureRunsIn(tx, [sourceId]),
  );
  expect(runs.get(sourceId)).toEqual({
    failedCycles: 1,
    failingSinceMs: tied.getTime(),
    lastAtMs: tied.getTime(),
    park: { cycles: 1, startedAtMs: tied.getTime(), lastAtMs: tied.getTime() },
  });
});

/** One source with these events, oldest first, a minute apart. */
const seedEvents = async (
  adapterKey: AdapterKey,
  events: readonly SeededEvent[],
  endMinutesAgo = 1,
) => {
  const sourceId = createSafeId<"caseLawSource">();
  await db.insert(caseLawSources).values({
    id: sourceId,
    adapterKey,
    name: "failure run source",
  });
  const { at, runs } = await replaceEvents(sourceId, events, endMinutesAgo);
  return { runs, at, sourceId };
};

type SeededEvent = {
  status: (typeof CYCLE_OUTCOMES)[number];
  pagesProcessed?: number;
  errorMessage?: string;
};

/**
 * Replaces one source's events with these, oldest first, a minute apart, and
 * reads its failure runs.
 */
const replaceEvents = async (
  sourceId: SafeId<"caseLawSource">,
  events: readonly SeededEvent[],
  endMinutesAgo = 1,
) => {
  await db
    .delete(caseLawIngestionEvents)
    .where(eq(caseLawIngestionEvents.sourceId, sourceId));
  const at = (index: number) =>
    minutesAgo(endMinutesAgo + events.length - 1 - index);
  // One statement for any length; Postgres takes at most 65535 parameters.
  for (let start = 0; start < events.length; start += 2000) {
    await db.insert(caseLawIngestionEvents).values(
      events.slice(start, start + 2000).map((event, offset) => ({
        id: createSafeId<"caseLawIngestionEvent">(),
        sourceId,
        status: event.status,
        pauseReason:
          event.status === CYCLE_OUTCOME.PAUSED
            ? INGESTION_PAUSE_REASON.DECISION_ALLOWANCE_EXHAUSTED
            : null,
        pagesProcessed: event.pagesProcessed ?? 0,
        durationMs: 1,
        errorMessage: event.errorMessage ?? null,
        startedAt: at(start + offset),
        finishedAt: at(start + offset),
      })),
    );
  }
  const runs = await scopedDb(
    async (tx) => await readAdapterFailureRunsIn(tx, [sourceId]),
  );
  return { runs: runs.get(sourceId), at };
};

test("the coverage read states a source's last attempt, whatever its status", async () => {
  const { at, sourceId } = await seedEvents(ADAPTER_KEYS.AT_ASYLGH, [
    completed,
    { status: "failed", pagesProcessed: 0 },
  ]);
  const readAttempt = async (id: SafeId<"caseLawSource">) => {
    const [row] = await db
      .select({ attempts: coverageSourceAttempts })
      .from(caseLawSources)
      .where(eq(caseLawSources.id, id));
    return coverageAttemptTimeOf(
      row?.attempts ?? panic("the seeded source is read"),
      id,
    );
  };
  expect((await readAttempt(sourceId))?.getTime()).toBe(at(1).getTime());
  // A source with no events has no last attempt.
  const silentId = createSafeId<"caseLawSource">();
  await db.insert(caseLawSources).values({
    id: silentId,
    adapterKey: ADAPTER_KEYS.AT_UBAS,
    name: "silent source",
  });
  expect(await readAttempt(silentId)).toBeNull();
});

test("future failures and completions leave the last valid attempt and failure tail intact", async () => {
  const { at, runs, sourceId } = await seedEvents(ADAPTER_KEYS.AT_COURTS, [
    completed,
    { status: CYCLE_OUTCOME.FAILED, pagesProcessed: 1 },
  ]);
  const finishedAt = new Date("2099-01-01T00:00:00.000Z");
  await db.insert(caseLawIngestionEvents).values(
    [CYCLE_OUTCOME.FAILED, CYCLE_OUTCOME.COMPLETED].map((status) => ({
      sourceId,
      status,
      startedAt: finishedAt,
      finishedAt,
      durationMs: 1,
      pagesProcessed: 0,
    })),
  );
  const actual = await scopedDb(
    async (tx) => await readAdapterFailureRunsIn(tx, [sourceId]),
  );
  expect(runs?.failedCycles).toBe(1);
  expect(actual.get(sourceId)).toEqual(runs);
  const [row] = await db
    .select({ attempts: coverageSourceAttempts })
    .from(caseLawSources)
    .where(eq(caseLawSources.id, sourceId));
  expect(
    coverageAttemptTimeOf(
      row?.attempts ?? panic("the seeded source is read"),
      sourceId,
    )?.getTime(),
  ).toBe(at(1).getTime());
});

const failed = (errorMessage: string, pagesProcessed = 0) =>
  ({ status: "failed", errorMessage, pagesProcessed }) as const;
const completed = { status: "completed", pagesProcessed: 1 } as const;

test("a cycle that stores page one and then fails is in the failing run, and parks nothing", async () => {
  const { runs, at } = await seedEvents(ADAPTER_KEYS.AT_VFGH, [
    completed,
    failed("[x] page two refused", 1),
    failed("[x] page two refused", 1),
    failed("[x] page two refused", 1),
  ]);
  expect(runs).toEqual({
    failedCycles: 3,
    failingSinceMs: at(1).getTime(),
    lastAtMs: at(3).getTime(),
    park: null,
  });
});

test("an error text that varies does not end the failing run; the park run is the identical tail", async () => {
  const { runs, at } = await seedEvents(ADAPTER_KEYS.AT_VWGH, [
    completed,
    failed("[x] request 1 refused"),
    failed("[x] request 2 refused"),
    failed("[x] the same refusal"),
    failed("[x] the same refusal"),
  ]);
  expect(runs).toEqual({
    failedCycles: 4,
    failingSinceMs: at(1).getTime(),
    lastAtMs: at(4).getTime(),
    park: {
      cycles: 2,
      startedAtMs: at(3).getTime(),
      lastAtMs: at(4).getTime(),
    },
  });
});

test("a failure with no message is in the failing run, and parks nothing", async () => {
  const { runs, at } = await seedEvents(ADAPTER_KEYS.AT_BVWG, [
    completed,
    { status: "failed" },
    { status: "failed" },
    { status: "failed" },
  ]);
  expect(runs).toEqual({
    failedCycles: 3,
    failingSinceMs: at(1).getTime(),
    lastAtMs: at(3).getTime(),
    park: null,
  });
});

test("a source that never succeeded dates its run from its first attempt and counts it up to the bound", async () => {
  const { runs, at } = await seedEvents(
    ADAPTER_KEYS.AT_LVWG,
    Array.from({ length: 1002 }, () => failed("[x] the same refusal")),
  );
  expect(runs).toEqual({
    failedCycles: 1000,
    failingSinceMs: at(0).getTime(),
    lastAtMs: at(1001).getTime(),
    park: {
      cycles: 1000,
      startedAtMs: at(2).getTime(),
      lastAtMs: at(1001).getTime(),
    },
  });
});

const timedOut = (pagesProcessed = 0) =>
  ({
    status: "timeout",
    errorMessage: "[x] the cycle deadline passed",
    pagesProcessed,
  }) as const;
const paused = { status: "paused" } as const;

test("a timed-out cycle is a failed attempt: failed, failed, timed out is three, and parks nothing", async () => {
  const { runs, at } = await seedEvents(ADAPTER_KEYS.AT_UVS, [
    completed,
    failed("[x] the same refusal"),
    failed("[x] the same refusal"),
    timedOut(),
  ]);
  expect(runs).toEqual({
    failedCycles: 3,
    failingSinceMs: at(1).getTime(),
    lastAtMs: at(3).getTime(),
    park: null,
  });
});

test("a source whose every cycle stores a page and then times out is in a failing run", async () => {
  const { runs, at } = await seedEvents(ADAPTER_KEYS.AT_VERG, [
    completed,
    timedOut(1),
    timedOut(1),
    timedOut(1),
  ]);
  expect(runs).toEqual({
    failedCycles: 3,
    failingSinceMs: at(1).getTime(),
    lastAtMs: at(3).getTime(),
    park: null,
  });
});

test("only a completed cycle ends a run; a paused one neither extends nor ends it", async () => {
  const { runs, at } = await seedEvents(ADAPTER_KEYS.AT_UMSE, [
    completed,
    failed("[x] the same refusal"),
    paused,
    timedOut(),
    paused,
    failed("[x] the same refusal"),
    paused,
  ]);
  expect(runs).toEqual({
    failedCycles: 3,
    failingSinceMs: at(1).getTime(),
    lastAtMs: at(5).getTime(),
    park: {
      cycles: 1,
      startedAtMs: at(5).getTime(),
      lastAtMs: at(5).getTime(),
    },
  });
});

test("a timeout ends the park run of identical failures", async () => {
  const { runs, at } = await seedEvents(ADAPTER_KEYS.AT_FINDOK, [
    failed("[x] the same refusal"),
    failed("[x] the same refusal"),
    timedOut(),
    failed("[x] the same refusal"),
    failed("[x] the same refusal"),
  ]);
  expect(runs).toEqual({
    failedCycles: 5,
    failingSinceMs: at(0).getTime(),
    lastAtMs: at(4).getTime(),
    park: {
      cycles: 2,
      startedAtMs: at(3).getTime(),
      lastAtMs: at(4).getTime(),
    },
  });
});

/**
 * The attempts the rule counts, read straight off the sequence: a paused
 * cycle is no attempt.
 */
const attemptsIn = (events: readonly SeededEvent[]) =>
  events.flatMap((event, index) =>
    event.status === CYCLE_OUTCOME.PAUSED ? [] : [{ ...event, index }],
  );

/** The attempts since the latest completed one, oldest first. */
const notCompletedTail = (events: readonly SeededEvent[]) => {
  const attempts = attemptsIn(events);
  const lastCompleted = attempts.findLastIndex(
    ({ status }) => status === CYCLE_OUTCOME.COMPLETED,
  );
  return attempts.slice(lastCompleted + 1);
};

const FRESH_COUNTS = {
  reconciliation: { type: "whole", missing: 0 },
  publisherTotal: {
    type: "count",
    basis: "publisher-stated",
    statement: { type: "stated-total" },
    unit: { type: "stored-row" },
  },
  reportedTotal: 120,
  reportedTotalOrigin: SOURCE_TOTAL_ORIGIN.ADAPTER_POLL,
  publishedTotalRead: { state: "read" },
  storedTotal: 120,
} as const;

test(
  "generated cycle histories: never up to date or complete while the last three attempts did not complete",
  async () => {
    const sourceId = createSafeId<"caseLawSource">();
    await db.insert(caseLawSources).values({
      id: sourceId,
      adapterKey: ADAPTER_KEYS.UK_FCL,
      name: "generated history source",
    });
    const seen = new Set<string>();
    const event = fc.record({
      status: fc.constantFrom(...CYCLE_OUTCOMES),
      stored: fc.boolean(),
      message: fc.constantFrom("[x] the same refusal", "[x] another refusal"),
    });
    await assertProperty(
      "generated cycle histories: never up to date or complete while the last three attempts did not complete",
      fc.asyncProperty(
        fc.array(event, { minLength: 1, maxLength: 9 }),
        async (generated) => {
          const events: SeededEvent[] = generated.map(
            ({ status, stored, message }) => {
              seen.add(status);
              return status === CYCLE_OUTCOME.PAUSED
                ? { status }
                : {
                    status,
                    pagesProcessed: stored ? 1 : 0,
                    ...(status === CYCLE_OUTCOME.COMPLETED
                      ? {}
                      : { errorMessage: message }),
                  };
            },
          );
          const { runs, at } = await replaceEvents(sourceId, events);
          const tail = notCompletedTail(events);
          const latestAttempt = attemptsIn(events).at(-1);

          // The run is exactly the attempts since the latest completed one.
          if (tail.length === 0) {
            expect(runs).toBeUndefined();
          } else {
            const first = tail[0] ?? panic("a non-empty tail has a first");
            const latest =
              latestAttempt ?? panic("a tail has a latest attempt");
            expect(runs?.failedCycles).toBe(tail.length);
            expect(runs?.failingSinceMs).toBe(at(first.index).getTime());
            expect(runs?.lastAtMs).toBe(at(latest.index).getTime());
          }

          // The worst case for the reader: every attempt stored a page, so the
          // sync is as fresh as it can be, and both counts are fresh and equal.
          const health = caseLawSourceHealth({
            edition: { type: "live" },
            schedule: ADAPTER_SCHEDULE.STANDING,
            enabled: true,
            failureRun: runs ?? null,
            lastAttemptAt: at(events.length - 1),
            lastEventAt: at(events.length - 1),
            lastSyncAt: at(events.length - 1),
            now: FIXED_NOW,
          });
          const completeness = caseLawSourceCompleteness({
            ...FRESH_COUNTS,
            edition: { type: "live" },
            health,
            reportedTotalAsOf: FIXED_NOW,
            storedTotalAsOf: FIXED_NOW,
            now: FIXED_NOW,
          });
          if (tail.length >= FAILING_MIN_ATTEMPTS) {
            expect(health.state === CASE_LAW_COVERAGE_HEALTH.FAILING).toBe(
              true,
            );
            expect(completeness.state).not.toBe("complete");
          }
          if (completeness.state === "complete") {
            expect(health.state).toBe(CASE_LAW_COVERAGE_HEALTH.CURRENT);
          }
        },
      ),
      { numRuns: 200 },
    );
    // Every status was generated, the timeout included.
    if (propertyConfig().path === undefined) {
      expect([...seen].toSorted()).toEqual([...CYCLE_OUTCOMES].toSorted());
    }
  },
  propertyTestTimeout(60_000),
);
