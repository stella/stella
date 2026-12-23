import { panic, Result } from "better-result";
import { expect, spyOn, test } from "bun:test";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/case-law-consts";
import { PUBLISHER_REQUEST } from "@stll/case-law-ingestion-core/ingestion-types";
import { getPublisherRequestGate } from "@stll/case-law-ingestion-core/publisher-request-gate-hook";
import { defaultConfig } from "@stll/db-load-gate/health";

import { databaseRelations } from "@/api/db/database-relations";
import type { IngestionScopedDb } from "@/api/db/safe-db-types";
import {
  caseLawDecisions,
  caseLawSources,
  STORED_TOTAL_REFRESH_OUTCOME,
} from "@/api/db/schema";
import { czNsAdapter } from "@/api/handlers/case-law/ingestion/adapters/cz-ns";
import { runIngestionPipeline } from "@/api/handlers/case-law/ingestion/pipeline";
import type { SafeId } from "@/api/lib/branded-types";
import { createSafeId } from "@/api/lib/branded-types";
import { acquireCaseLawSourceIngestionLease } from "@/api/lib/legal-search/case-law-source-ingestion-lease";
import { logger } from "@/api/lib/observability/logger";
import {
  createIngestionRoleScopedDb,
  createTestPglite,
} from "@/api/tests/pglite-test-db";

import { createSourceStoredTotalAdmission } from "./source-total-admission";
import { SOURCE_STORED_TOTAL_HOLD_BACKOFF_MS } from "./source-total-hold";
import {
  runSourceStoredTotalMaintenanceTurn,
  sourceStoredTotalCountQuery,
} from "./source-totals";

type Database = ReturnType<typeof drizzle<typeof databaseRelations>>;

const openDatabase = async () => {
  const client = await createTestPglite();
  const db: Database = drizzle({ client, relations: databaseRelations });
  return { client, db, scopedDb: createIngestionRoleScopedDb(db) };
};

/** A due source with `decisions` stored decisions. */
const seedSource = async (
  db: Database,
  { slot, decisions = 0 }: { slot: Date; decisions?: number },
) => {
  const sourceId = createSafeId<"caseLawSource">();
  await db.insert(caseLawSources).values({
    id: sourceId,
    adapterKey: `stored-total-${sourceId}`,
    name: "Stored-total turn source",
    storedTotalNextRefreshAt: slot,
  });
  if (decisions > 0) {
    await db.insert(caseLawDecisions).values(
      Array.from({ length: decisions }, (_, index) => ({
        sourceId,
        caseNumber: `Stored-total turn ${sourceId} ${index}`,
        country: "CZE",
        court: "Court",
        language: "cs",
      })),
    );
  }
  return sourceId;
};

const readSource = async (db: Database, sourceId: SafeId<"caseLawSource">) =>
  (
    await db
      .select({
        total: caseLawSources.storedTotal,
        attemptedAt: caseLawSources.storedTotalAttemptedAt,
        slot: caseLawSources.storedTotalNextRefreshAt,
        heldSince: caseLawSources.storedTotalHeldSince,
        outcome: caseLawSources.storedTotalLastOutcome,
      })
      .from(caseLawSources)
      .where(eq(caseLawSources.id, sourceId))
      .limit(1)
  ).at(0);

/** The maintenance runtime with a load verdict the test sets. */
const turnRuntime = (
  scopedDb: IngestionScopedDb,
  verdict: () => "normal" | "stop",
) => ({
  scopedDb,
  acquireAdmission: createSourceStoredTotalAdmission({
    config: { ...defaultConfig, busyWindows: [] },
    readVerdict: async () => ({ kind: verdict(), signals: [] }),
  }),
  emitHoldHeartbeat: async () => {},
  observeHeartbeatFailure: () => {},
});

const exactCount =
  (db: Database, counted: SafeId<"caseLawSource">[]) =>
  async (sourceId: SafeId<"caseLawSource">) => {
    counted.push(sourceId);
    const total = (
      await db.execute(sourceStoredTotalCountQuery(sourceId))
    ).rows.at(0)?.["total"];
    if (typeof total !== "number") {
      return panic("Missing exact fixture total");
    }
    return total;
  };

const loggedTurns = (calls: readonly (readonly unknown[])[], event: string) =>
  calls.filter(([name]) => name === event).map(([, fields]) => fields);

// timeout: each test creates a PGlite database and applies every migration first.
test("a held most overdue source moves back, and the next turn counts the next due source", async () => {
  const { client, db, scopedDb } = await openDatabase();
  const info = spyOn(logger, "info").mockImplementation(() => {});
  try {
    const heldId = await seedSource(db, { slot: new Date(0) });
    const nextId = await seedSource(db, {
      slot: new Date(60_000),
      decisions: 2,
    });
    let verdict: "normal" | "stop" = "stop";
    const counted: SafeId<"caseLawSource">[] = [];
    const runtime = turnRuntime(scopedDb, () => verdict);
    const countSource = exactCount(db, counted);

    expect(
      await runSourceStoredTotalMaintenanceTurn(runtime, { countSource }),
    ).toBe("held");
    verdict = "normal";
    expect(
      await runSourceStoredTotalMaintenanceTurn(runtime, { countSource }),
    ).toBe("refreshed");

    expect(counted).toEqual([nextId]);
    const held = await readSource(db, heldId);
    expect(held?.outcome).toBe(STORED_TOTAL_REFRESH_OUTCOME.HELD_GATE);
    expect(held?.total).toBeNull();
    expect(held?.attemptedAt).toBeNull();
    expect(held?.heldSince).toBeInstanceOf(Date);
    // Moved back by the backoff from the due read the hold is dated by, so
    // behind every source still due.
    expect(held?.slot?.getTime()).toBe(
      Number(held?.heldSince) + SOURCE_STORED_TOTAL_HOLD_BACKOFF_MS,
    );
    const next = await readSource(db, nextId);
    expect(next?.outcome).toBe(STORED_TOTAL_REFRESH_OUTCOME.REFRESHED);
    expect(next?.total).toBe(2);

    expect(
      loggedTurns(info.mock.calls, "case_law.source_stored_total.turn"),
    ).toEqual([
      expect.objectContaining({
        "storedTotalTurn.result": "held",
        "storedTotalTurn.step": "admission",
        "storedTotalTurn.admission": "held",
        "storedTotalTurn.admissionPhase": "reserve",
      }),
      expect.objectContaining({
        "storedTotalTurn.result": "refreshed",
        "storedTotalTurn.step": "settle",
        "storedTotalTurn.admission": "granted",
      }),
    ]);
  } finally {
    info.mockRestore();
    await client.close();
  }
}, 120_000);

// timeout: each test creates a PGlite database and applies every migration first.
test("a turn still running past its bound is logged as overrunning, then as it ends", async () => {
  const { client, db, scopedDb } = await openDatabase();
  const overranEvent = "case_law.source_stored_total.turn_overran";
  const overran = Promise.withResolvers<unknown>();
  const info = spyOn(logger, "info").mockImplementation(() => {});
  const warn = spyOn(logger, "warn").mockImplementation((event, fields) => {
    if (event === overranEvent) {
      overran.resolve(fields);
    }
  });
  try {
    const sourceId = await seedSource(db, { slot: new Date(0), decisions: 1 });
    const release = Promise.withResolvers<undefined>();
    // The first database call waits as a stalled connection would.
    const stalled: IngestionScopedDb = async (fn) => {
      await release.promise;
      return await scopedDb(fn);
    };
    const counted: SafeId<"caseLawSource">[] = [];
    const turn = runSourceStoredTotalMaintenanceTurn(
      turnRuntime(stalled, () => "normal"),
      { boundMs: 50, countSource: exactCount(db, counted) },
    );
    // The bound fires while the stalled selection still waits.
    expect(await overran.promise).toEqual(
      expect.objectContaining({ "storedTotalTurn.step": "select" }),
    );
    expect(loggedTurns(warn.mock.calls, overranEvent)).toHaveLength(1);
    expect(
      loggedTurns(info.mock.calls, "case_law.source_stored_total.turn"),
    ).toEqual([]);

    release.resolve(undefined);
    expect(await turn).toBe("refreshed");
    expect(counted).toEqual([sourceId]);
    expect(
      loggedTurns(info.mock.calls, "case_law.source_stored_total.turn"),
    ).toEqual([
      expect.objectContaining({ "storedTotalTurn.result": "refreshed" }),
    ]);
  } finally {
    info.mockRestore();
    warn.mockRestore();
    await client.close();
  }
}, 120_000);

// timeout: each test creates a PGlite database and applies every migration first.
test("an ingestion cycle neither counts its source nor records a stored-total outcome", async () => {
  const { client, db, scopedDb } = await openDatabase();
  const originalFetchPage = czNsAdapter.fetchPage;
  try {
    const sourceId = createSafeId<"caseLawSource">();
    await db.insert(caseLawSources).values({
      id: sourceId,
      adapterKey: ADAPTER_KEYS.CZ_NS,
      name: "Stored-total cycle source",
      storedTotalNextRefreshAt: new Date(0),
    });
    const lease = await acquireCaseLawSourceIngestionLease({
      scopedDb,
      sourceId,
    });
    if (lease === null) {
      panic("Expected source ingestion lease");
    }
    czNsAdapter.fetchPage = async () =>
      Result.ok({
        decisions: [],
        publisherRequest: PUBLISHER_REQUEST.ANSWERED,
        nextCursor: null,
      });
    try {
      await runIngestionPipeline({
        publisherGate: getPublisherRequestGate(),
        checkPublisherProceedings: undefined,
        scopedDb,
        source: lease.source,
        sourceLease: lease,
        cycle: { budgetMs: 300_000 },
      });
    } finally {
      await lease.release();
    }
    const row = await readSource(db, sourceId);
    expect(row?.total).toBeNull();
    expect(row?.attemptedAt).toBeNull();
    expect(row?.outcome).toBeNull();
    expect(row?.slot).toEqual(new Date(0));
  } finally {
    czNsAdapter.fetchPage = originalFetchPage;
    await client.close();
  }
}, 120_000);
