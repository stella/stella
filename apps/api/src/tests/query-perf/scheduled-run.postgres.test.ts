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
import { withQueryPerfFixture } from "./fixture";
import {
  explainCapturedStatement,
  type MeasurementSessionKind,
  scaleViolations,
  scheduledJobBudgetProblems,
  withDedicatedMeasurementSession,
} from "./measurement";
import { seedRequestReceiptScenario } from "./request-receipt-seed";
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
          // One row per cursor stored: expiry, heartbeat and abandoned
          // exports, or the queue's.
          expect(await db.$count(systemAuditRuns)).toBe(
            { quiet: 0, transitions: 3, queued: 1 }[cohort],
          );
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
                indexSearches: {
                  size: smaller.readIndexSearches,
                  double: measured.readIndexSearches,
                },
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
              await explainCapturedStatement(tx, take, takeText, session),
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

  test("a measured statement calling an unplaced volatile function is refused before it runs", async () => {
    await withGatedTestClients(
      process.env["DATABASE_URL"] ?? panic("Missing PostgreSQL test URL"),
      async ({ openClient }) => {
        const { db } = openClient();
        await withQueryPerfRollback(db, async (tx) => {
          await tx.execute(
            sql`CREATE TEMP TABLE hidden_writer_rows (id integer NOT NULL)`,
          );
          // Its plan is a Result node: nothing in it shows the insert.
          await tx.execute(sql`CREATE FUNCTION pg_temp.query_perf_hidden_writer() RETURNS integer
            LANGUAGE plpgsql AS $body$ BEGIN
              INSERT INTO hidden_writer_rows VALUES (1); RETURN 1;
            END $body$`);
          for (const text of [
            "SELECT pg_temp.query_perf_hidden_writer()",
            'SELECT pg_temp."query_perf_hidden_writer"()',
          ]) {
            // db-await-in-loop: each spelling is refused on the same transaction.
            expect(
              await rejectionOf(
                explainCapturedStatement(tx, sql.raw(text), text),
              ),
            ).toMatchObject({
              message: expect.stringContaining(
                "volatile functions the measurement cannot place: query_perf_hidden_writer",
              ),
            });
          }
          expect(
            executedRows(
              await tx.execute(
                sql`SELECT count(*)::int AS rows FROM hidden_writer_rows`,
              ),
            ),
          ).toEqual([{ rows: 0 }]);
        });
      },
    );
  });
});

describe.skipIf(!enabled)("receipt scenario seed (postgres)", () => {
  // timeout: a database clone, a 1 s refusal and the seed after its release.
  test("an open snapshot refuses the seed instead of leaving it partly visible", async () => {
    await withQueryPerfFixture({
      databaseUrl:
        process.env["STELLA_POSTGRES_TEST_TEMPLATE_URL"] ??
        process.env["DATABASE_URL"] ??
        panic("Missing PostgreSQL test URL"),
      profileId: "corpus",
      run: async (_database, _deadline, openClient) => {
        const connection = QUERY_PERF_CONNECTION_SETTINGS;
        const { db } = openClient({ max: 1, connection });
        const holder = openClient({ max: 1, connection });
        const scenario = {
          type: "request-receipts",
          rows: 6000,
          cohort: "expired",
        } as const;
        const held = Promise.withResolvers<undefined>();
        const release = Promise.withResolvers<undefined>();
        const holding = holder.sql.begin(
          "isolation level repeatable read",
          async (tx) => {
            await tx`SELECT 1`;
            held.resolve(undefined);
            await release.promise;
          },
        );
        try {
          // A holder that fails to open rejects here instead of hanging.
          await Promise.race([held.promise, holding]);
          const refusal = await rejectionOf(
            seedRequestReceiptScenario(db, scenario, {
              timeoutMs: 1000, // timeout under test
            }),
          );
          expect(refusal instanceof Error ? refusal.message : "").toMatch(
            /^Visibility precondition: request_idempotency_receipts has \d+ of [1-9]\d* pages all-visible/u,
          );
        } finally {
          release.resolve(undefined);
          await holding;
        }
        await seedRequestReceiptScenario(db, scenario);
        expect(
          executedRows(
            await db.execute(sql`SELECT relallvisible = relpages AS all_visible
              FROM pg_class
              WHERE oid = 'public.request_idempotency_receipts'::regclass`),
          ),
        ).toEqual([{ all_visible: true }]);
      },
    });
  }, 60_000);
});
