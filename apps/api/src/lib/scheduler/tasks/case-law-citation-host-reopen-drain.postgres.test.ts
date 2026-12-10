import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import { eq, inArray, sql } from "drizzle-orm";

import {
  createScriptBackfillRuntime,
  onSuppliedSlot,
} from "@/api/db/backfill-runtime";
import {
  caseLawCitationHostReopens,
  caseLawDecisions,
  caseLawSources,
  databaseBackfillStates,
  schedulerJobs,
} from "@/api/db/schema";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { logger } from "@/api/lib/observability/logger";
import { SCHEDULER_BACKFILL_IDS } from "@/api/lib/scheduler/backfill-config";
import { DueSlot } from "@/api/lib/scheduler/due-slot";
import type { SchedulerDb } from "@/api/lib/scheduler/types";
import {
  type GatedTestDb,
  withGatedTestClients,
} from "@/api/tests/gated-test-database";
import { caseLawSourceRow } from "@/api/tests/helpers/case-law-source-row";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

import {
  createCaseLawCitationHostReopenDrainTask,
  DRAIN_CASE_LAW_CITATION_HOST_REOPENS_TASK,
} from "./case-law-citation-host-reopen-drain";

const enabled = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";
const DRAIN_TEST_TIMEOUT_MS = 120_000;

const databaseUrl = () =>
  process.env["DATABASE_URL"] ??
  panic("The host reopen drain proof requires DATABASE_URL");

/**
 * A committed source and one queued host of the test's own, removed at the
 * end: the task claims and pages in transactions of its own.
 */
const withQueuedHost = async (
  work: (db: GatedTestDb, host: SafeId<"caseLawDecision">) => Promise<void>,
) => {
  await withGatedTestClients(databaseUrl(), async ({ openClient }) => {
    const { db } = openClient({ max: 2 });
    const sourceId = createSafeId<"caseLawSource">();
    const host = createSafeId<"caseLawDecision">();
    await db.insert(caseLawSources).values(
      caseLawSourceRow({
        id: sourceId,
        adapterKey: "host-reopen-drain",
        name: `Host reopen drain ${sourceId}`,
      }),
    );
    try {
      await db.execute(sql`
        INSERT INTO case_law_decisions
          (id, source_id, case_number, country, court, language, decision_date)
        VALUES (${host}::uuid, ${sourceId}::uuid, '32 Cdo 1/2024', 'CZE',
          'Nejvyšší soud', 'cs', DATE '2024-03-01')
      `);
      // The queue admits only the ingestion role's writes.
      await db.transaction(async (tx) => {
        await tx.execute(
          sql`SELECT set_config('role', 'stella_ingestion', true)`,
        );
        await tx.insert(caseLawCitationHostReopens).values({
          hostDecisionId: host,
          reason: "identity-moved",
          cursorCitationId: createSafeId<"caseLawCitation">(),
        });
      });
      await work(db, host);
    } finally {
      await db
        .delete(caseLawDecisions)
        .where(eq(caseLawDecisions.sourceId, sourceId));
      await db.delete(caseLawSources).where(eq(caseLawSources.id, sourceId));
    }
  });
};

const checkpoints = async (db: GatedTestDb) =>
  await db
    .select({
      name: databaseBackfillStates.name,
      heldSince: sql<
        number | null
      >`(${databaseBackfillStates.batch} ->> 'heldSince')::bigint`,
    })
    .from(databaseBackfillStates)
    .where(
      eq(
        databaseBackfillStates.name,
        SCHEDULER_BACKFILL_IDS.citationHostReopens,
      ),
    );

const runTask = async (
  db: GatedTestDb,
  verdict: "normal" | "stop",
  afterRun: () => Promise<void> = async () => {},
): Promise<boolean> => {
  const runId = createSafeId<"schedulerJobRun">();
  const [job] = await db
    .insert(schedulerJobs)
    .values({
      id: `host-reopen-drain-${runId}`,
      description: "Host reopen drain fixture",
      nextRunAt: new Date("2026-12-08T12:00:00Z"),
      schedule: { type: "interval", everyMs: 60_000 },
      task: DRAIN_CASE_LAW_CITATION_HOST_REOPENS_TASK,
    })
    .returning();
  const scheduled = job ?? panic("The scheduler fixture was not inserted");
  try {
    const task = createCaseLawCitationHostReopenDrainTask({
      createRuntime: (options) =>
        createScriptBackfillRuntime({
          ...onSuppliedSlot(options, {
            tryAcquire: async () => true,
            release: () => {},
          }),
          readVerdict: async () => ({ kind: verdict, signals: [] }),
        }),
    });
    const outcome = await task({
      db: asTestRaw<SchedulerDb>(db),
      job: scheduled,
      dueAt: DueSlot.of(scheduled),
      payload: null,
      runId,
      scheduleContinuation: () => {},
      signal: new AbortController().signal,
      logger,
    });
    await afterRun();
    return outcome === undefined || outcome.isOk();
  } finally {
    await db.delete(schedulerJobs).where(eq(schedulerJobs.id, scheduled.id));
    await db
      .delete(databaseBackfillStates)
      .where(
        inArray(databaseBackfillStates.name, [
          SCHEDULER_BACKFILL_IDS.citationHostReopens,
        ]),
      );
  }
};

const queued = async (db: GatedTestDb, host: SafeId<"caseLawDecision">) =>
  await db
    .select({
      attempts: caseLawCitationHostReopens.attempts,
      due: sql<boolean>`${caseLawCitationHostReopens.nextAttemptAt} <= now()`,
      lastFailure: caseLawCitationHostReopens.lastFailure,
    })
    .from(caseLawCitationHostReopens)
    .where(eq(caseLawCitationHostReopens.hostDecisionId, host));

describe.skipIf(!enabled)("citation host reopen drain task", () => {
  test(
    "a run the load governor holds back hands the claimed attempt back",
    async () => {
      await withQueuedHost(async (db, host) => {
        expect(await runTask(db, "stop")).toBe(true);
        expect(await queued(db, host)).toEqual([
          { attempts: 0, due: true, lastFailure: null },
        ]);
      });
    },
    DRAIN_TEST_TIMEOUT_MS, // timeout: claims and pages in separate committed transactions on the shared test database.
  );

  test(
    "under a normal verdict the drain takes the host off the queue",
    async () => {
      await withQueuedHost(async (db, host) => {
        expect(await runTask(db, "normal")).toBe(true);
        expect(await queued(db, host)).toEqual([]);
      });
    },
    DRAIN_TEST_TIMEOUT_MS, // timeout: claims and pages in separate committed transactions on the shared test database.
  );

  test(
    "a run with no host queued writes a runnable checkpoint the heartbeat reads",
    async () => {
      await withGatedTestClients(databaseUrl(), async ({ openClient }) => {
        const { db } = openClient({ max: 2 });
        expect(await checkpoints(db)).toEqual([]);
        let afterRun: Awaited<ReturnType<typeof checkpoints>> = [];
        expect(
          await runTask(db, "stop", async () => {
            afterRun = await checkpoints(db);
          }),
        ).toBe(true);
        expect(afterRun).toEqual([
          { name: SCHEDULER_BACKFILL_IDS.citationHostReopens, heldSince: null },
        ]);
      });
    },
    DRAIN_TEST_TIMEOUT_MS, // timeout: claims and pages in separate committed transactions on the shared test database.
  );
});
