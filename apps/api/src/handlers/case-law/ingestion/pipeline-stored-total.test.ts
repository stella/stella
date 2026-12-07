import { panic, Result } from "better-result";
import { expect, spyOn, test } from "bun:test";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/case-law-consts";
import { PUBLISHER_REQUEST } from "@stll/case-law-ingestion-core/ingestion-types";

import { databaseRelations } from "@/api/db/database-relations";
import type { ScopedDb } from "@/api/db/safe-db";
import {
  caseLawDecisions,
  caseLawSources,
  STORED_TOTAL_REFRESH_OUTCOME,
} from "@/api/db/schema";
import { czNsAdapter } from "@/api/handlers/case-law/ingestion/adapters/cz-ns";
import { runIngestionPipeline } from "@/api/handlers/case-law/ingestion/pipeline";
import { createSafeId } from "@/api/lib/branded-types";
import { acquireCaseLawSourceIngestionLease } from "@/api/lib/legal-search/case-law-source-ingestion-lease";
import { remainingCycleMs } from "@/api/lib/legal-search/cycle-deadline";
import { logger } from "@/api/lib/observability/logger";
import {
  createIngestionRoleScopedDb,
  createTestPglite,
} from "@/api/tests/pglite-test-db";

import {
  createSourceStoredTotalAdmission,
  SOURCE_STORED_TOTAL_OPERATION_BUDGET_MS,
} from "./source-total-admission";
import { sourceStoredTotalCountQuery } from "./source-totals";

test("a real pipeline deadline admits one exact count and persists its pair", async () => {
  const client = await createTestPglite();
  const db = drizzle({ client, relations: databaseRelations });
  const scopedDb: ScopedDb = createIngestionRoleScopedDb(db);
  const sourceId = createSafeId<"caseLawSource">();
  const originalFetchPage = czNsAdapter.fetchPage;
  try {
    await db.insert(caseLawSources).values({
      id: sourceId,
      adapterKey: ADAPTER_KEYS.CZ_NS,
      name: "Pipeline total source",
      storedTotalNextRefreshAt: new Date(0),
    });
    await db.insert(caseLawDecisions).values(
      [1, 2].map((index) => ({
        sourceId,
        caseNumber: `Pipeline total ${index}`,
        country: "CZE",
        court: "Court",
        language: "cs",
      })),
    );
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
    const budgetMs = 300_000;
    const startedAt = performance.now();
    let admissions = 0;
    let counts = 0;
    const admit = createSourceStoredTotalAdmission({
      readVerdict: async () => ({ kind: "normal", signals: [] }),
    });
    try {
      await runIngestionPipeline({
        checkPublisherProceedings: undefined,
        scopedDb,
        source: lease.source,
        sourceLease: lease,
        cycle: { budgetMs },
        acquireStoredTotalAdmission: async ({ deadline, phase }) => {
          if (phase === "start") {
            return await admit({ deadline, phase });
          }
          admissions += 1;
          expect(deadline.expiresAt).toBeGreaterThanOrEqual(
            startedAt + budgetMs,
          );
          expect(deadline.expiresAt).toBeLessThanOrEqual(
            performance.now() + budgetMs,
          );
          const before = remainingCycleMs(deadline);
          const result = await admit({ deadline });
          expect(result).toBe("granted");
          expect(before - remainingCycleMs(deadline)).toBeGreaterThanOrEqual(
            SOURCE_STORED_TOTAL_OPERATION_BUDGET_MS,
          );
          return result;
        },
        countStoredTotalSource: async (id) => {
          counts += 1;
          expect(admissions).toBe(1);
          expect(id).toBe(sourceId);
          const total = (
            await db.execute(sourceStoredTotalCountQuery(id))
          ).rows.at(0)?.["total"];
          if (typeof total !== "number") {
            return panic("Missing exact fixture total");
          }
          return total;
        },
      });
    } finally {
      await lease.release();
    }
    expect(admissions).toBe(1);
    expect(counts).toBe(1);
    const row = (
      await db
        .select({
          total: caseLawSources.storedTotal,
          asOf: caseLawSources.storedTotalAsOf,
        })
        .from(caseLawSources)
        .where(eq(caseLawSources.id, sourceId))
        .limit(1)
    ).at(0);
    expect(row?.total).toBe(2);
    expect(row?.asOf).toBeInstanceOf(Date);
  } finally {
    czNsAdapter.fetchPage = originalFetchPage;
    await client.close();
  }
}, 120_000);

// timeout: The test creates a PGlite database and applies every migration before the run.
test("a pipeline run without a cycle budget holds its own source and says so", async () => {
  const client = await createTestPglite();
  const db = drizzle({ client, relations: databaseRelations });
  const scopedDb: ScopedDb = createIngestionRoleScopedDb(db);
  const sourceId = createSafeId<"caseLawSource">();
  const originalFetchPage = czNsAdapter.fetchPage;
  const warn = spyOn(logger, "warn").mockImplementation(() => {});
  try {
    await db.insert(caseLawSources).values({
      id: sourceId,
      adapterKey: ADAPTER_KEYS.CZ_NS,
      // No refresh slot yet: the run schedules it, and it is due at once.
      name: "Pipeline unbudgeted source",
    });
    // Another source, more overdue: never the run's to hold.
    const otherId = createSafeId<"caseLawSource">();
    await db.insert(caseLawSources).values({
      id: otherId,
      adapterKey: `stored-total-${otherId}`,
      name: "Pipeline other source",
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
        checkPublisherProceedings: undefined,
        scopedDb,
        source: lease.source,
        sourceLease: lease,
        acquireStoredTotalAdmission: async () =>
          panic("A run without a cycle budget must not request admission"),
        countStoredTotalSource: async () =>
          panic("A run without a cycle budget must not count"),
      });
    } finally {
      await lease.release();
    }
    const row = (
      await db
        .select({
          outcome: caseLawSources.storedTotalLastOutcome,
          since: caseLawSources.storedTotalLastOutcomeSince,
          total: caseLawSources.storedTotal,
        })
        .from(caseLawSources)
        .where(eq(caseLawSources.id, sourceId))
        .limit(1)
    ).at(0);
    expect(row?.outcome).toBe(STORED_TOTAL_REFRESH_OUTCOME.HELD_NO_BUDGET);
    expect(row?.since).toBeInstanceOf(Date);
    expect(row?.total).toBeNull();
    const other = (
      await db
        .select({ outcome: caseLawSources.storedTotalLastOutcome })
        .from(caseLawSources)
        .where(eq(caseLawSources.id, otherId))
        .limit(1)
    ).at(0);
    expect(other?.outcome).toBeNull();
    expect(
      warn.mock.calls.filter(
        ([event]) => event === "case_law.source_stored_total.no_cycle_budget",
      ),
    ).toHaveLength(1);
  } finally {
    warn.mockRestore();
    czNsAdapter.fetchPage = originalFetchPage;
    await client.close();
  }
}, 120_000);
