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
import {
  type GatedTestDb,
  withGatedTestClients,
} from "@/api/tests/gated-test-database";
import { flowReviewGateFixture } from "@/api/tests/helpers/flow-review-gate";

import { seedDataExportScenario } from "./data-export-seed";
import { createQueryPerfDeadline } from "./deadline";
import { dropRetainedQueryPerfFixture, withQueryPerfFixture } from "./fixture";
import {
  explainOwnerStatementWork,
  type MeasurementSessionKind,
  metricsFromPlan,
  scaleViolations,
  scheduledJobBudgetProblems,
  withDedicatedMeasurementSession,
} from "./measurement";
import { migratedTemplateOf, queryPerfDatabaseName } from "./profiles";
import { withQueryPerfRollback } from "./rollback";
import { measureScheduledJobRun } from "./scheduled-run";
import { QUERY_PERF_CONNECTION_SETTINGS } from "./settings";

const enabled = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

describe.skipIf(!enabled)("scheduled receipt measurement (postgres)", () => {
  test("measures the task's committed retention once and retains a live receipt", async () => {
    await withGatedTestClients(
      process.env["DATABASE_URL"] ?? panic("Missing PostgreSQL test URL"),
      async ({ openClient }) => {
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
    );
  });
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

describe.skipIf(!enabled)("scheduled job clones (postgres)", () => {
  test("a job measured in a fresh clone of its template reads and writes the same pages every time", async () => {
    const databaseUrl =
      process.env["STELLA_POSTGRES_TEST_TEMPLATE_URL"] ??
      process.env["DATABASE_URL"] ??
      panic("Missing PostgreSQL test URL");
    const seeded = `${queryPerfDatabaseName("scheduled_job", migratedTemplateOf(databaseUrl))}_pair`;
    const deadline = createQueryPerfDeadline({
      profileId: "scheduled_job",
      timeoutMs: 240_000,
    });
    // Each job updates its own table in place, joined to the other's.
    const jobs = {
      a: sql`UPDATE clone_job_a SET v = clone_job_a.v + 1
        FROM clone_job_b WHERE clone_job_b.id = clone_job_a.id AND clone_job_a.id <= 3000`,
      b: sql`UPDATE clone_job_b SET v = clone_job_b.v + 1
        FROM clone_job_a WHERE clone_job_a.id = clone_job_b.id AND clone_job_b.id <= 3000`,
    };
    // Measured, rolled back, then run for real, as an in-place job is.
    const measureJob = async (db: GatedTestDb, job: keyof typeof jobs) => {
      const { plan } = await withQueryPerfRollback(
        db,
        async (tx) =>
          await explainOwnerStatementWork(tx, jobs[job], `UPDATE ${job}`),
      );
      await db.execute(jobs[job]);
      return metricsFromPlan(plan).sharedBlocks;
    };
    // The jobs' template, seeded once.
    await withQueryPerfFixture({
      databaseUrl,
      profileId: "scheduled_job",
      deadline,
      retainAs: seeded,
      run: async (db) => {
        for (const table of ["clone_job_a", "clone_job_b"]) {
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
      },
    });
    const inClone = async (order: readonly (keyof typeof jobs)[]) =>
      await withQueryPerfFixture({
        databaseUrl,
        profileId: "scheduled_job",
        deadline,
        template: seeded,
        run: async (db) => {
          const pages: number[] = [];
          for (const job of order) {
            // db-await-in-loop: a job's committed work is the next job's history.
            pages.push(await measureJob(db, job));
          }
          return pages;
        },
      });
    try {
      const [alone] = await inClone(["b"]);
      const [again] = await inClone(["b"]);
      expect(again).toBe(alone);
      // In a database another job wrote first, the same job reads its dead rows.
      const [, afterAnother] = await inClone(["a", "b"]);
      expect(afterAnother).not.toBe(alone);
    } finally {
      await dropRetainedQueryPerfFixture({
        databaseUrl,
        name: seeded,
        profileId: "scheduled_job",
      });
    }
  }, 270_000); // timeout: the seeded template and three clones of it run inside the test's own 240-second deadline.
});

describe.skipIf(!enabled)("measurement session locks (postgres)", () => {
  const takeText =
    "SELECT pg_try_advisory_lock(hashtext('query-perf sampled session lock'), 1) AS granted";
  const take = sql.raw(takeText);
  const leave = sql`SELECT pg_advisory_unlock(hashtext('query-perf sampled session lock'), 1)`;
  const leaveAll = sql`SELECT pg_catalog.pg_advisory_unlock_all()`;

  test("a session lock rolled-back samples took ends only with their session", async () => {
    await withGatedTestClients(
      process.env["DATABASE_URL"] ?? panic("Missing PostgreSQL test URL"),
      async ({ openClient }) => {
        const { db: other } = openClient();
        const { db: pooled } = openClient();
        const grantedToOther = async () =>
          executedRows(await other.execute(take)).at(0);
        const sample = async (
          database: Pick<GatedTestDb, "transaction">,
          session: MeasurementSessionKind,
        ) =>
          await withQueryPerfRollback(
            database,
            async (tx) =>
              await explainOwnerStatementWork(tx, take, takeText, session),
          );

        // The defect: two samples roll back and the run leaves its lock once,
        // yet the session still holds it, so the next run's session cannot
        // take it.
        for (let index = 0; index < 2; index += 1) {
          // db-await-in-loop: the samples run one after another on one session.
          await withQueryPerfRollback(
            pooled,
            async (tx) => await tx.execute(sql`EXPLAIN (ANALYZE) ${take}`),
          );
        }
        await pooled.execute(leave);
        expect(await grantedToOther()).toEqual({ granted: false });
        await pooled.execute(leaveAll);
        expect(await grantedToOther()).toEqual({ granted: true });
        await other.execute(leaveAll);

        // A session that outlives the measurement may not take one.
        expect(await rejectionOf(sample(pooled, "shared"))).toMatchObject({
          message: expect.stringContaining(
            "session advisory locks on a session that outlives the measurement: pg_try_advisory_lock",
          ),
        });

        // A dedicated session may: it holds what its samples took until it
        // ends, and ending it leaves every lock.
        await withDedicatedMeasurementSession(openClient, async (session) => {
          for (let index = 0; index < 2; index += 1) {
            // db-await-in-loop: the samples run one after another on one session.
            await sample(session.database, session.kind);
          }
          expect(await grantedToOther()).toEqual({ granted: false });
        });
        expect(await grantedToOther()).toEqual({ granted: true });
        await other.execute(leaveAll);
      },
    );
  });
});
