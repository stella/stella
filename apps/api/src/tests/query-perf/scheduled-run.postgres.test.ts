import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import { asc, eq, sql } from "drizzle-orm";

import { rejectionOf } from "@stll/property-testing/rejection";

import {
  auditLogs,
  organizationDataExports,
  requestIdempotencyReceipts as receipts,
  systemAuditRuns,
} from "@/api/db/schema";
import { createScopedDb, markRlsDatabase } from "@/api/db/scoped";
import { createSafeId } from "@/api/lib/branded-types";
import { QUEUE_REQUEUE_OUTCOME } from "@/api/lib/bullmq-requeue";
import { executedRows } from "@/api/lib/db/executed-rows";
import {
  DATA_EXPORT_HANDOFF_PAGE_SIZE,
  DATA_EXPORT_MAX_HANDOFF_PAGES,
  MAINTAIN_DATA_EXPORTS_TASK,
} from "@/api/lib/scheduler/tasks/data-export-maintenance";
import { SWEEP_REQUEST_RECEIPTS_TASK } from "@/api/lib/scheduler/tasks/request-receipt-retention";
import type { GatedTestDb } from "@/api/tests/gated-test-database";
import { flowReviewGateFixture } from "@/api/tests/helpers/flow-review-gate";

import { seedDataExportScenario } from "./data-export-seed";
import { withQueryPerfFixture } from "./fixture";
import {
  explainOwnerStatementWork,
  metricsFromPlan,
  scaleViolations,
  scheduledJobBudgetProblems,
} from "./measurement";
import { type SettledLayout, settleMeasuredLayout } from "./replay-state";
import { withQueryPerfRollback } from "./rollback";
import { measureScheduledJobRun } from "./scheduled-run";
import { QUERY_PERF_CONNECTION_SETTINGS } from "./settings";

const enabled = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

describe.skipIf(!enabled)("scheduled receipt measurement (postgres)", () => {
  test("measures the task's committed retention once and retains a live receipt", async () => {
    // A disposable clone: the measurement rewrites the tables the run wrote.
    await withQueryPerfFixture({
      databaseUrl:
        process.env["STELLA_POSTGRES_TEST_TEMPLATE_URL"] ??
        process.env["DATABASE_URL"] ??
        panic("Missing PostgreSQL test URL"),
      profileId: "corpus",
      run: async (_database, _deadline, openClient) => {
        const { db } = openClient();
        const fixture = await flowReviewGateFixture(db, {
          intermediate: false,
        });
        const expiredId = createSafeId<"requestIdempotencyReceipt">();
        const liveId = createSafeId<"requestIdempotencyReceipt">();
        const now = new Date("2026-01-10T12:00:00Z");
        try {
          const scopedDb = createScopedDb(
            markRlsDatabase(db),
            [],
            fixture.organizationId,
            fixture.userId,
          );
          await scopedDb(
            async (tx) =>
              await tx.insert(receipts).values([
                {
                  id: expiredId,
                  organizationId: fixture.organizationId,
                  userId: fixture.userId,
                  idempotencyKey: expiredId,
                  route: "/measurement",
                  requestFingerprint: "a".repeat(64),
                  state: "completed",
                  responseCode: 200,
                  claimedAt: new Date("2026-01-01T12:00:00Z"),
                  completedAt: new Date("2026-01-01T12:00:00Z"),
                },
                {
                  id: liveId,
                  organizationId: fixture.organizationId,
                  userId: fixture.userId,
                  idempotencyKey: liveId,
                  route: "/measurement",
                  requestFingerprint: "b".repeat(64),
                  state: "pending",
                  claimedAt: now,
                },
              ]),
          );
          const measured = await measureScheduledJobRun({
            database: db,
            jobId: "requests.sweepReceipts.hourly",
            task: SWEEP_REQUEST_RECEIPTS_TASK,
            now,
          });
          expect(
            measured.statements.some(({ statement }) =>
              /^delete\s/iu.test(statement),
            ),
          ).toBe(true);
          expect(await db.$count(receipts, eq(receipts.id, expiredId))).toBe(0);
          expect(await db.$count(receipts, eq(receipts.id, liveId))).toBe(1);
          expect(measured.metrics.sharedBlocks).toBeGreaterThan(0);
        } finally {
          await fixture.cleanup();
        }
      },
    });
  }, 180_000); // timeout: the clone and the measurement run inside the fixture's own 150-second deadline.
});

// Each case registers through its own test() call under a literal title: the
// flaky-test quarantine wraps plain test registrations by title, not test.each.
const EXPORT_CASES = [
  [
    "export measurement executes auto / quiet once without replaying writes",
    "auto",
    "quiet",
    "vacuumed",
  ],
  [
    "export measurement executes auto / transitions once without replaying writes",
    "auto",
    "transitions",
    "vacuumed",
  ],
  [
    "export measurement executes auto / queued once without replaying writes",
    "auto",
    "queued",
    "vacuumed",
  ],
  [
    "export measurement executes force_generic_plan / quiet once without replaying writes",
    "force_generic_plan",
    "quiet",
    "vacuumed",
  ],
  [
    "export measurement executes force_generic_plan / transitions once without replaying writes",
    "force_generic_plan",
    "transitions",
    "vacuumed",
  ],
  [
    "export measurement executes force_generic_plan / queued once without replaying writes",
    "force_generic_plan",
    "queued",
    "vacuumed",
  ],
  [
    "export measurement executes auto / quiet after heap updates without replaying writes",
    "auto",
    "quiet",
    "updated",
  ],
  [
    "export measurement executes auto / transitions after heap updates without replaying writes",
    "auto",
    "transitions",
    "updated",
  ],
  [
    "export measurement executes auto / queued after heap updates without replaying writes",
    "auto",
    "queued",
    "updated",
  ],
  [
    "export measurement executes force_generic_plan / quiet after heap updates without replaying writes",
    "force_generic_plan",
    "quiet",
    "updated",
  ],
  [
    "export measurement executes force_generic_plan / transitions after heap updates without replaying writes",
    "force_generic_plan",
    "transitions",
    "updated",
  ],
  [
    "export measurement executes force_generic_plan / queued after heap updates without replaying writes",
    "force_generic_plan",
    "queued",
    "updated",
  ],
] as const;

describe.skipIf(!enabled)("scheduled export measurement (postgres)", () => {
  const measureExport = async (
    planCacheMode: (typeof EXPORT_CASES)[number][1],
    cohort: (typeof EXPORT_CASES)[number][2],
    heapState: (typeof EXPORT_CASES)[number][3],
  ): Promise<void> => {
    await withQueryPerfFixture({
      databaseUrl:
        process.env["STELLA_POSTGRES_TEST_TEMPLATE_URL"] ??
        process.env["DATABASE_URL"] ??
        panic("Missing PostgreSQL test URL"),
      profileId: "corpus",
      run: async (_database, _deadline, openClient) => {
        const { db } = openClient({
          max: 1,
          connection: {
            ...QUERY_PERF_CONNECTION_SETTINGS,
            plan_cache_mode: planCacheMode,
          },
        });
        // The disposable clone owns both visibility states; background vacuum must not change either scale.
        await db.execute(
          sql`ALTER TABLE public.organization_data_exports SET (autovacuum_enabled = false)`,
        );
        expect(
          executedRows(
            await db.execute(
              sql`SELECT rolsuper, rolbypassrls FROM pg_catalog.pg_roles WHERE rolname = current_user`,
            ),
          ).at(0),
        ).toEqual({ rolsuper: false, rolbypassrls: false });
        const exportRows = async () =>
          await db
            .select({
              id: organizationDataExports.id,
              status: organizationDataExports.status,
              attempt: organizationDataExports.attempt,
              failures: organizationDataExports.failures,
            })
            .from(organizationDataExports)
            .orderBy(asc(organizationDataExports.id))
            .limit(12_000);
        const measuredRuns = new Map<
          string,
          Awaited<ReturnType<typeof measureScheduledJobRun>>
        >();
        for (const rows of [6000, 12_000]) {
          const scenario = {
            type: "data-exports",
            rows,
            cohort,
          } as const;
          await seedDataExportScenario(db, scenario);
          if (heapState === "updated") {
            await db.execute(
              sql`UPDATE organization_data_exports SET failures = failures`,
            );
            await db.execute(sql`ANALYZE organization_data_exports`);
          }
          const original = await exportRows();
          const originalById = new Map(original.map((row) => [row.id, row]));
          let enqueued = 0;
          const measured = await measureScheduledJobRun({
            database: db,
            jobId: "dataExports.maintain.fiveMinute",
            task: MAINTAIN_DATA_EXPORTS_TASK,
            now: new Date("2026-01-10T12:00:00Z"),
            dataExportMaintenance: {
              handoffPageSize: DATA_EXPORT_HANDOFF_PAGE_SIZE,
              enqueue: async () => {
                enqueued += 1;
                return QUEUE_REQUEUE_OUTCOME.REQUEUED;
              },
            },
          });
          if (heapState === "vacuumed") {
            expect(
              scheduledJobBudgetProblems(
                "scheduled.dataExports.maintain",
                measured,
              ),
            ).toEqual([]);
          }
          expect(
            measured.planViolations.filter(
              ({ kind }) =>
                kind === "large-scan" || kind === "deadline-missing",
            ),
          ).toEqual([]);
          let queuedReads = 0;
          for (const { statement, queuedExportRead } of measured.statements) {
            if (queuedExportRead === undefined) {
              continue;
            }
            queuedReads += 1;
            // One key scan and one primary-key detail read per lookahead row.
            expect(
              queuedExportRead.rowsVisited,
              JSON.stringify({
                planCacheMode,
                cohort,
                rows,
                statement,
                queuedExportRead,
              }),
            ).toBeLessThanOrEqual(2 * queuedExportRead.lookaheadLimit);
          }
          expect(queuedReads).toBeGreaterThan(0);
          expect(await db.$count(systemAuditRuns)).toBe(1);
          const changed = await exportRows();
          const audits = await db.$count(auditLogs);
          if (cohort === "transitions") {
            expect(changed).not.toEqual(original);
            expect(audits).toBeGreaterThan(0);
            for (const row of changed) {
              const before = originalById.get(row.id);
              expect(before).toBeDefined();
              if (before !== undefined) {
                expect(row.attempt - before.attempt).toBeLessThanOrEqual(1);
                expect(row.failures - before.failures).toBeLessThanOrEqual(1);
              }
            }
          } else {
            expect(changed).toEqual(original);
            expect(audits).toBe(0);
          }
          const smaller = measuredRuns.get(cohort);
          if (smaller !== undefined) {
            expect(
              scaleViolations({
                size: smaller.metrics.sharedBlocks,
                double: measured.metrics.sharedBlocks,
              }),
              JSON.stringify({
                planCacheMode,
                cohort,
                queuedReadPlans: smaller.statements
                  .flatMap((statement, index) => {
                    const doubled = measured.statements.at(index);
                    return statement.queuedReadPlan !== undefined &&
                      doubled?.queuedReadPlan !== undefined
                      ? [
                          {
                            statementIndex: index,
                            growth:
                              doubled.metrics.sharedBlocks -
                              statement.metrics.sharedBlocks,
                            queuedExportRead: [
                              statement.queuedExportRead,
                              doubled.queuedExportRead,
                            ],
                            plans: [
                              statement.queuedReadPlan,
                              doubled.queuedReadPlan,
                            ],
                          },
                        ]
                      : [];
                  })
                  .toSorted((a, b) => b.growth - a.growth)
                  .slice(0, 3),
                statementMetrics: [smaller, measured].map(({ statements }) =>
                  statements.map(({ statement, metrics }) => ({
                    statement,
                    metrics,
                  })),
                ),
              }),
            ).toEqual([]);
          }
          measuredRuns.set(cohort, measured);
          expect(measured.statements.length).toBeGreaterThan(0);
          expect(
            measured.statements.some(({ statement }) =>
              /^\s*explain\b/iu.test(statement),
            ),
          ).toBe(false);
          if (cohort === "queued") {
            expect(enqueued).toBe(
              DATA_EXPORT_HANDOFF_PAGE_SIZE * DATA_EXPORT_MAX_HANDOFF_PAGES,
            );
          }
          if (cohort === "quiet") {
            expect(enqueued).toBe(0);
          }
          if (cohort === "transitions") {
            expect(enqueued).toBeGreaterThan(0);
          }
        }
        expect(
          await rejectionOf(
            measureScheduledJobRun({
              database: db,
              jobId: "dataExports.maintain.fiveMinute",
              task: "requests.sweepReceipts",
            }),
          ),
        ).toMatchObject({
          message: expect.stringContaining("dataExports.maintain"),
        });
      },
    });
  };

  for (const [title, planCacheMode, cohort, heapState] of EXPORT_CASES) {
    test(title, async () => {
      await measureExport(planCacheMode, cohort, heapState);
    });
  }
});

describe.skipIf(!enabled)("measured layout (postgres)", () => {
  const withLayoutFixture = async (run: (db: GatedTestDb) => Promise<void>) => {
    await withQueryPerfFixture({
      databaseUrl:
        process.env["STELLA_POSTGRES_TEST_TEMPLATE_URL"] ??
        process.env["DATABASE_URL"] ??
        panic("Missing PostgreSQL test URL"),
      profileId: "corpus",
      run: async (_database, _deadline, openClient) => {
        const { db } = openClient({
          max: 1,
          connection: QUERY_PERF_CONNECTION_SETTINGS,
        });
        await run(db);
      },
    });
  };
  const settledNames = (settled: SettledLayout) =>
    settled.tables.map(({ name }) => name).toSorted();
  const tableState = async (db: GatedTestDb, table: string) => {
    await db.execute(sql`SELECT pg_catalog.pg_stat_force_next_flush()`);
    return executedRows(
      await db.execute(sql`SELECT pg_relation_size(relid)::int AS bytes,
          n_dead_tup::int AS dead
        FROM pg_catalog.pg_stat_user_tables WHERE relname = ${table}`),
    );
  };

  test("a write inside a rolled-back savepoint is settled from the dead tuples it left", async () => {
    await withLayoutFixture(async (db) => {
      await db.execute(
        sql`CREATE TABLE layout_savepoint (id integer PRIMARY KEY, label text NOT NULL) WITH (autovacuum_enabled = false)`,
      );
      await db.execute(
        sql`INSERT INTO layout_savepoint SELECT n, 'row ' || n FROM generate_series(1, 2000) n`,
      );
      expect(settledNames(await settleMeasuredLayout(db))).toContain(
        "layout_savepoint",
      );
      const settledState = await tableState(db, "layout_savepoint");
      class SavepointRollbackError extends Error {
        override readonly name = "SavepointRollbackError";
      }
      await db.transaction(async (tx) => {
        await tx
          .transaction(async (child) => {
            await child.execute(
              sql`INSERT INTO layout_savepoint SELECT n, 'row ' || n FROM generate_series(2001, 4000) n`,
            );
            throw new SavepointRollbackError();
          })
          .then(
            () => panic("The savepoint committed"),
            (error: unknown) => {
              if (!(error instanceof SavepointRollbackError)) {
                throw error;
              }
            },
          );
      });
      const written = await tableState(db, "layout_savepoint");
      expect(written).not.toEqual(settledState);
      // No transaction reports it: the dead tuples alone name the table.
      expect(settledNames(await settleMeasuredLayout(db))).toEqual([
        "layout_savepoint",
      ]);
      expect(await tableState(db, "layout_savepoint")).toEqual(settledState);
      expect(settledNames(await settleMeasuredLayout(db))).toEqual([]);
    });
  }, 180_000); // timeout: the clone and its settles run inside the fixture's own 150-second deadline.

  test("jobs measured in either order read and write the same pages", async () => {
    await withLayoutFixture(async (db) => {
      // Each job updates its own table in place, joined to the other's.
      const jobs = {
        a: sql`UPDATE layout_job_a SET v = layout_job_a.v + 1
          FROM layout_job_b WHERE layout_job_b.id = layout_job_a.id AND layout_job_a.id <= 3000`,
        b: sql`UPDATE layout_job_b SET v = layout_job_b.v + 1
          FROM layout_job_a WHERE layout_job_a.id = layout_job_b.id AND layout_job_b.id <= 3000`,
      };
      const measureInOrder = async (
        order: readonly (keyof typeof jobs)[],
        settle: boolean,
      ) => {
        await db.execute(sql`DROP TABLE IF EXISTS layout_job_a, layout_job_b`);
        for (const table of ["layout_job_a", "layout_job_b"]) {
          // db-await-in-loop: one table per statement.
          await db.execute(
            sql`CREATE TABLE ${sql.identifier(table)} (id integer PRIMARY KEY, v integer NOT NULL) WITH (autovacuum_enabled = false)`,
          );
          // db-await-in-loop: each table gets the same rows.
          await db.execute(
            sql`INSERT INTO ${sql.identifier(table)} SELECT n, 0 FROM generate_series(1, 6000) n`,
          );
          // db-await-in-loop: current statistics for the planner.
          await db.execute(sql`ANALYZE ${sql.identifier(table)}`);
        }
        const pages = new Map<keyof typeof jobs, number>();
        for (const job of order) {
          if (settle) {
            // db-await-in-loop: each job starts from the layout its live rows decide.
            await settleMeasuredLayout(db);
          }
          // db-await-in-loop: measured, rolled back, then run for real, as an in-place job is.
          const { plan } = await withQueryPerfRollback(
            db,
            async (tx) =>
              await explainOwnerStatementWork(tx, jobs[job], `UPDATE ${job}`),
          );
          pages.set(job, metricsFromPlan(plan).sharedBlocks);
          // db-await-in-loop: the job's committed work is the next job's history.
          await db.execute(jobs[job]);
        }
        await db.execute(sql`DROP TABLE layout_job_a, layout_job_b`);
        return pages;
      };
      const forward = await measureInOrder(["a", "b"], true);
      const backward = await measureInOrder(["b", "a"], true);
      expect(backward).toEqual(forward);
      // Without settling, the job that runs second reads the first's dead rows.
      const unsettledForward = await measureInOrder(["a", "b"], false);
      const unsettledBackward = await measureInOrder(["b", "a"], false);
      expect(unsettledBackward).not.toEqual(unsettledForward);
    });
  }, 180_000); // timeout: the clone and four seeded job orders run inside the fixture's own 150-second deadline.
});
