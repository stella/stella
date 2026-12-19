import { panic, Result } from "better-result";
import type { SQL } from "bun";
import { describe, expect, test } from "bun:test";

import { waitForExternalState } from "@stll/property-testing/external-state";

import { readOnlineIndexConfig } from "../env-online-index";
import { isPgError, PG_ERROR } from "../lib/pg-error";
import { withGatedTestClients } from "../tests/gated-test-database";
import { countHeldLockWaiters } from "../tests/helpers/held-lock-waiters";
import { HAPPY_PATH_TIMEOUT_MS } from "../tests/test-timeouts";
import { CORPUS_SCHEMA_LANE_LOCK_SQL } from "./corpus-schema-lane";
import {
  openOnlineIndexObserver,
  openOnlineRepairConnection,
} from "./online-index-observer";
import { MAX_MAINTENANCE_WRITER_WAIT_MS } from "./online-maintenance-writer-window";
import type { OnlineMigrationConnection } from "./online-migration-connection";
import {
  ONLINE_MIGRATION_REPAIRS,
  onlineMaintenanceExitCode,
  runSelectedOnlineMaintenance,
} from "./online-migrations";

const runPostgresMaintenanceTests =
  process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";
const UNIT = "corpus-projection-revision-space";
const JOB = "corpusIndex.sweepSupersededRevisions.minutely";
const GENERATION = "case_law_v904442";

const prepare = async (client: SQL) => {
  await client`ALTER TABLE public.corpus_index_projection_revisions SET (autovacuum_enabled = false)`;
  await client`DELETE FROM public.database_backfill_states WHERE name = ${UNIT}`;
  await client`INSERT INTO public.scheduler_jobs
    (id, task, schedule, next_run_at, paused_until, paused_by, pause_reason)
    VALUES (${JOB}, 'corpusIndex.sweepSupersededRevisions',
      ${JSON.stringify({ type: "interval", everyMs: 60_000 })}::text::jsonb,
      now(), now() + interval '2 hours', 'fixture-operator', 'Space maintenance rehearsal')
    ON CONFLICT (id) DO UPDATE SET paused_until = excluded.paused_until,
      paused_by = excluded.paused_by, pause_reason = excluded.pause_reason`;
  await client`INSERT INTO public.corpus_index_generations (family, generation, cluster, manifest_digest, status)
    VALUES ('case_law', ${GENERATION}, 'q09', ${"a".repeat(64)}, 'building') ON CONFLICT DO NOTHING`;
  // Inserting the generation seeds a revision. Start the size fixture after that seed.
  await client`TRUNCATE public.corpus_index_projection_revisions`;
  await client`INSERT INTO public.corpus_index_projection_revisions (family, generation, transaction_id)
    SELECT 'case_law', ${GENERATION}, n FROM generate_series(1, 20000) AS n`;
  await client`DELETE FROM public.corpus_index_projection_revisions WHERE transaction_id > 2`;
};

const indexSizes = async (client: SQL) =>
  await client<{ oid: number; bytes: number; valid: boolean }[]>`
    SELECT i.indexrelid::bigint::float8 AS oid,
           pg_relation_size(i.indexrelid)::float8 AS bytes,
           i.indisvalid AND i.indisready AND i.indisunique AND i.indislive AS valid
    FROM pg_index AS i JOIN pg_class AS c ON c.oid = i.indexrelid
    WHERE i.indrelid = 'public.corpus_index_projection_revisions'::regclass ORDER BY c.relname
  `;

const sizes = async (client: SQL) => {
  const heap =
    (
      await client<{ bytes: number }[]>`
    SELECT pg_relation_size('public.corpus_index_projection_revisions')::float8 AS bytes
  `
    ).at(0)?.bytes ?? panic("Missing heap size");
  const indexes = await indexSizes(client);
  const rows =
    await client`SELECT revision, transaction_id FROM public.corpus_index_projection_revisions ORDER BY revision`;
  return { heap, indexes, rows };
};

const withFixture = async (
  work: (fixture: {
    owner: SQL;
    openClient: () => SQL;
    run: (
      beforeReindex?: (connection: OnlineMigrationConnection) => Promise<void>,
      checks?: {
        budgetMs?: number;
        freeBytes?: number;
        beforeQuery?: (
          query: string,
          connection: OnlineMigrationConnection,
        ) => Promise<void>;
        record?: (statement: string) => void;
      },
    ) => ReturnType<typeof runSelectedOnlineMaintenance>;
  }) => Promise<void>,
) => {
  const url = process.env["DATABASE_URL"] ?? panic("DATABASE_URL required");
  const baseConfig = readOnlineIndexConfig();
  const config = {
    ...baseConfig,
    health: { ...baseConfig.health, busyWindows: [] },
    parallelWorkers: 0,
    longHolderMs: 60_000,
    idleHolderMs: 60_000,
  };
  await withGatedTestClients(url, async ({ openClient }) => {
    const owner = openClient().sql;
    await prepare(owner);
    await work({
      owner,
      openClient: () => openClient().sql,
      run: async (beforeReindex, checks) =>
        await runSelectedOnlineMaintenance(
          UNIT,
          {
            reserve: async () => {
              const connection = await openOnlineRepairConnection(url);
              return {
                ...connection,
                query: async (query, params) => {
                  checks?.record?.(query);
                  await checks?.beforeQuery?.(query, connection);
                  return await connection.query(query, params);
                },
                execute: async (statement, params) => {
                  checks?.record?.(statement);
                  if (statement.startsWith("REINDEX INDEX CONCURRENTLY ")) {
                    await beforeReindex?.(connection);
                  }
                  await connection.execute(statement, params);
                },
              };
            },
          },
          {
            indexGate: {
              ebs: { type: "disabled" },
              config,
              projectionMaintenanceBudgetMs: checks?.budgetMs,
            },
            readFreeStorage: async () => ({
              type: "available",
              freeBytes: checks?.freeBytes ?? Number.MAX_SAFE_INTEGER,
            }),
            reserveObserver: async () => await openOnlineIndexObserver(url),
          },
        ),
    });
  });
};

describe.skipIf(!runPostgresMaintenanceTests)(
  "revision space maintenance (PostgreSQL)",
  () => {
    test("compacts both constraint indexes once through explicit selection", async () => {
      await withFixture(async ({ owner, run }) => {
        await owner`ALTER TABLE public.corpus_index_projection_revisions
          CLUSTER ON corpus_index_projection_revisions_pkey`;
        await owner`ALTER TABLE public.corpus_index_projection_revisions
          REPLICA IDENTITY USING INDEX corpus_index_projection_revisions_pkey`;
        expect(ONLINE_MIGRATION_REPAIRS.some(({ name }) => name === UNIT)).toBe(
          false,
        );
        const before = await sizes(owner);
        expect(before.rows).toHaveLength(2);
        expect(before.indexes).toHaveLength(2);
        expect(before.heap).toBeGreaterThan(100_000);
        const statements: string[] = [];
        expect(
          await run(undefined, {
            record: (statement) => {
              statements.push(statement);
            },
          }),
        ).toMatchObject({
          type: "done",
        });
        const touchesRevisions = statements.filter((statement) =>
          statement.includes("corpus_index_projection_revisions"),
        );
        expect(
          touchesRevisions.some((statement) =>
            statement.startsWith("REINDEX INDEX CONCURRENTLY"),
          ),
        ).toBe(true);
        expect(
          touchesRevisions.every((statement) =>
            /^(?:SELECT|REINDEX INDEX CONCURRENTLY|DROP INDEX CONCURRENTLY)\b/u.test(
              statement.trimStart(),
            ),
          ),
        ).toBe(true);
        expect(
          statements
            .filter((statement) =>
              /^(?:INSERT|UPDATE|DELETE|TRUNCATE|COPY|MERGE)\b/u.test(
                statement.trimStart(),
              ),
            )
            .every((statement) =>
              statement.startsWith(
                "INSERT INTO public.database_backfill_states",
              ),
            ),
        ).toBe(true);
        const after = await sizes(owner);
        expect(after.rows).toEqual(before.rows);
        expect(after.heap).toBe(before.heap);
        expect(after.indexes).toHaveLength(2);
        expect(
          await owner`SELECT indisclustered, indisreplident FROM pg_index
          WHERE indexrelid = 'public.corpus_index_projection_revisions_pkey'::regclass`,
        ).toEqual([{ indisclustered: true, indisreplident: true }]);
        for (const [position, rebuilt] of after.indexes.entries()) {
          const original =
            before.indexes.at(position) ?? panic("Missing original index");
          expect(rebuilt.valid).toBe(true);
          expect(rebuilt.bytes).toBeLessThan(original.bytes / 10);
          expect(rebuilt.oid).not.toBe(original.oid);
        }
        expect(await run()).toMatchObject({
          type: "done",
        });
        expect(await sizes(owner)).toEqual(after);
      });
    });

    test("a server-cancelled reindex leaves an invalid artifact the unit cleans on retry", async () => {
      await withFixture(async ({ owner, openClient, run }) => {
        const writer = await openClient().reserve();
        const builder = await openClient().reserve();
        try {
          await writer`BEGIN`;
          await writer`LOCK TABLE public.corpus_index_projection_revisions IN ROW EXCLUSIVE MODE`;
          const pid =
            (
              await builder<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`
            ).at(0)?.pid ?? panic("Missing reindex backend PID");
          const reindex = Result.tryPromise({
            try: async () => {
              await builder`REINDEX INDEX CONCURRENTLY public.corpus_index_projection_revisions_pkey`;
            },
            catch: (cause: unknown) => cause,
          });
          try {
            await waitForExternalState({
              description:
                "PostgreSQL committed an invalid transient reindex artifact",
              read: async () =>
                (
                  await owner<{ present: boolean }[]>`
              SELECT EXISTS (SELECT 1 FROM pg_index
                WHERE indexrelid = to_regclass('public.corpus_index_projection_revisions_pkey_ccnew')
                AND NOT indisvalid) AS present
            `
                ).at(0)?.present,
            });
            expect(
              (
                await owner<
                  { cancelled: boolean }[]
                >`SELECT pg_cancel_backend(${pid}) AS cancelled`
              ).at(0)?.cancelled,
            ).toBe(true);
            const result = await reindex;
            expect(
              result.isErr() &&
                isPgError(result.error, PG_ERROR.QUERY_CANCELED),
            ).toBe(true);
          } finally {
            await writer`ROLLBACK`;
            await reindex;
          }
          expect(
            (await sizes(owner)).indexes.map(({ valid }) => valid),
          ).toContain(false);
          expect(await run()).toMatchObject({
            type: "done",
          });
          expect(
            (await sizes(owner)).indexes.map(({ valid }) => valid),
          ).toEqual([true, true]);
        } finally {
          await builder.release();
          await writer.release();
        }
      });
    });

    test("an active schema migration or projection writer makes maintenance defer before reindex", async () => {
      await withFixture(async ({ owner, openClient, run }) => {
        const before = await sizes(owner);
        const blocker = openClient();
        await blocker.begin(async (tx) => {
          await tx.unsafe(
            CORPUS_SCHEMA_LANE_LOCK_SQL.replace(
              "pg_advisory_lock(",
              "pg_advisory_xact_lock(",
            ),
          );
          expect(await run()).toMatchObject({
            type: "deferred-busy",
            step: "schema-lane",
          });
        });
        await blocker.begin(async (tx) => {
          await tx`SELECT public.lock_corpus_projection_mutations_shared()`;
          expect(await run()).toMatchObject({
            type: "deferred-busy",
            step: "baseline",
            reason: "writer-active",
          });
        });
        expect(await sizes(owner)).toEqual(before);
      });
    });

    test("projection writes succeed during both concurrent rebuilds", async () => {
      await withFixture(async ({ owner, openClient, run }) => {
        const blocker = await openClient().reserve();
        const snapshot = await openClient().reserve();
        const writer = openClient();
        const writes: Promise<Result<void, unknown>>[] = [];
        let transactionId = 60_000;
        const write = async (id: number) => {
          await writer.begin(async (tx) => {
            await tx`SET LOCAL lock_timeout = '2s'`;
            await tx`SET LOCAL statement_timeout = '2s'`;
            await tx`SELECT public.lock_corpus_projection_mutations_shared()`;
            await tx`INSERT INTO public.corpus_index_projection_revisions (family, generation, transaction_id)
              VALUES ('case_law', ${GENERATION}, ${id})`;
          });
        };
        const waitForPhase = async (phase: string) =>
          await waitForExternalState({
            timeoutMs: HAPPY_PATH_TIMEOUT_MS,
            description: `concurrent rebuild reaches ${phase}`,
            read: async () =>
              (
                await owner<{ present: boolean }[]>`
                  SELECT EXISTS (
                    SELECT 1 FROM pg_stat_progress_create_index AS p
                    JOIN pg_locks AS l ON l.pid = p.pid AND l.relation = p.relid
                    WHERE p.relid = 'public.corpus_index_projection_revisions'::regclass
                      AND p.phase = ${phase}
                      AND l.mode = 'ShareUpdateExclusiveLock' AND l.granted
                  ) AS present
                `
              ).at(0)?.present,
          });
        try {
          const outcome = await run(async (connection) => {
            await connection.execute("SET lock_timeout = '5s'");
            await snapshot`BEGIN ISOLATION LEVEL REPEATABLE READ`;
            await snapshot`SELECT 1 FROM pg_class LIMIT 1`;
            await blocker`BEGIN`;
            await blocker`LOCK TABLE public.corpus_index_projection_revisions IN ROW EXCLUSIVE MODE`;
            writes.push(
              Result.tryPromise(async () => {
                try {
                  try {
                    await waitForPhase("waiting for writers before build");
                    await write(++transactionId);
                    await write(++transactionId);
                  } finally {
                    await blocker`ROLLBACK`;
                  }
                  await waitForPhase("waiting for old snapshots");
                  await write(++transactionId);
                } finally {
                  await snapshot`ROLLBACK`;
                }
              }),
            );
          });
          expect(outcome).toMatchObject({ type: "done" });
          expect(writes).toHaveLength(2);
          expect(
            (await Promise.all(writes)).every((result) => result.isOk()),
          ).toBe(true);
          expect((await sizes(owner)).rows).toHaveLength(8);
        } finally {
          await Promise.all(writes);
          await blocker.release();
          await snapshot.release();
        }
      });
    });

    test("a writer queued at the start of a slow catalog window commits within the fence budget", async () => {
      await withFixture(async ({ owner, openClient, run }) => {
        const writer = openClient();
        let passes = 0;
        let waiting: Promise<Result<number, unknown>> | undefined;
        const outcome = await run(
          async () => {
            passes++;
          },
          {
            beforeQuery: async (query, connection) => {
              if (
                passes !== 2 ||
                waiting !== undefined ||
                !query.includes("AS signature")
              ) {
                return;
              }
              // Exercise the absolute watchdog independently of the shorter per-statement backstop.
              await connection.execute("SET LOCAL statement_timeout = '0'");
              waiting = Result.tryPromise(async () => {
                const writerStart = await writer.begin(async (tx) => {
                  await tx`SET LOCAL lock_timeout = '2s'`;
                  await tx`SET LOCAL statement_timeout = '2s'`;
                  const started =
                    (
                      await tx<{ at: number }[]>`
                      SELECT (extract(epoch FROM clock_timestamp()) * 1000)::float8 AS at
                    `
                    ).at(0)?.at ?? panic("Missing writer start time");
                  await tx`SELECT public.lock_corpus_projection_mutations_shared()`;
                  await tx`INSERT INTO public.corpus_index_projection_revisions (family, generation, transaction_id)
                      VALUES ('case_law', ${GENERATION}, 60001)`;
                  return started;
                });
                return (
                  (
                    await writer<{ elapsed: number }[]>`
                      SELECT (extract(epoch FROM clock_timestamp()) * 1000)::float8 - ${writerStart} AS elapsed
                    `
                  ).at(0)?.elapsed ?? panic("Missing writer commit time")
                );
              });
              await waitForExternalState({
                timeoutMs: HAPPY_PATH_TIMEOUT_MS,
                description:
                  "projection writer is waiting on the catalog fence",
                // Read on the maintenance session, which holds the fence.
                read: async () =>
                  (await countHeldLockWaiters(
                    async (text) => await connection.query(text),
                    { locktypes: ["advisory"] },
                  )) > 0,
              });
              await connection.query("SELECT pg_sleep(10)");
            },
          },
        );
        expect(outcome).toMatchObject({
          type: "deferred-busy",
          step: "verify",
          reason: "writer-window-expired",
        });
        const waited = await waiting;
        expect(waited?.isOk()).toBe(true);
        expect(waited?.unwrapOr(Infinity) ?? Infinity).toBeLessThan(
          MAX_MAINTENANCE_WRITER_WAIT_MS,
        );
        expect(
          await owner`SELECT 1 FROM public.corpus_index_projection_revisions
          WHERE family = 'case_law' AND generation = ${GENERATION} AND transaction_id = 60001`,
        ).toHaveLength(1);
        expect(await run()).toMatchObject({ type: "done" });
      });
    });

    test("the final catalog check rejects a change to an index's dependent objects", async () => {
      await withFixture(async ({ owner, run }) => {
        await owner`CREATE TABLE public.maintenance_index_reference (
          family text, generation text, transaction_id bigint,
          FOREIGN KEY (family, generation, transaction_id)
            REFERENCES public.corpus_index_projection_revisions (family, generation, transaction_id)
        )`;
        try {
          let rebuilds = 0;
          let removed = false;
          const outcome = await run(
            async () => {
              rebuilds++;
            },
            {
              beforeQuery: async (query) => {
                if (
                  rebuilds === 2 &&
                  !removed &&
                  query.includes("AS signature")
                ) {
                  removed = true;
                  await owner`DROP TABLE public.maintenance_index_reference`;
                }
              },
            },
          );
          expect(removed).toBe(true);
          expect(outcome).toMatchObject({
            type: "failed-step",
            step: "verify",
          });
        } finally {
          await owner`DROP TABLE IF EXISTS public.maintenance_index_reference`;
        }
      });
    });

    test("a retry refreshes the catalog receipt after legitimate index growth", async () => {
      await withFixture(async ({ owner, run }) => {
        const firstIndexBytes = async () =>
          (await indexSizes(owner)).at(0)?.bytes ??
          panic("Missing primary index");
        const readReceipt = async () => {
          const rows = await owner<
            { bytes: number; completed: boolean }[]
          >`SELECT
            (cursor::jsonb -> 'attemptIndexes' -> 0 ->> 'bytes')::float8 AS bytes,
            (cursor::jsonb ->> 'completed')::boolean AS completed
            FROM public.database_backfill_states WHERE name = ${UNIT}`;
          expect(rows).toHaveLength(1);
          return rows.at(0);
        };
        const before = await firstIndexBytes();
        expect(await run(undefined, { freeBytes: 0 })).toMatchObject({
          type: "deferred-busy",
          reason: "insufficient-storage",
        });
        await owner`INSERT INTO public.corpus_index_projection_revisions (family, generation, transaction_id)
          SELECT 'case_law', ${GENERATION}, seq FROM generate_series(70000, 120000) AS seq`;
        const grown = await firstIndexBytes();
        expect(grown).toBeGreaterThan(before);
        expect(await readReceipt()).toEqual({
          bytes: before,
          completed: false,
        });
        const outcome = await run();
        if (outcome.type === "deferred-busy") {
          // The watchdog can expire after COMMIT. Prove this attempt already
          // refreshed the receipt before resuming on a fresh connection.
          expect(outcome).toMatchObject({
            step: "baseline",
            reason: "writer-window-expired",
            completed: ["baseline"],
          });
          expect(await readReceipt()).toEqual({
            bytes: grown,
            completed: false,
          });
          expect(await run()).toMatchObject({ type: "done" });
        } else {
          expect(outcome).toMatchObject({ type: "done" });
        }
        expect(await readReceipt()).toEqual({ bytes: grown, completed: true });
      });
    });

    test("a shortened sweep pause defers the second rebuild", async () => {
      await withFixture(async ({ owner, run }) => {
        const before = await sizes(owner);
        const outcome = await run(async () => {
          await owner`UPDATE public.scheduler_jobs SET paused_until = now()
            WHERE id = ${JOB}`;
        });
        expect(outcome).toMatchObject({
          type: "deferred-busy",
          step: "writer-window",
          reason: "sweep-not-paused",
          completed: ["baseline", "corpus_index_projection_revisions_pkey"],
        });
        const after = await sizes(owner);
        expect(after.indexes.at(0)?.oid).not.toEqual(before.indexes.at(0)?.oid);
        expect(after.indexes.at(1)).toEqual(before.indexes.at(1));
      });
    });

    test("insufficient free storage defers without changing either index", async () => {
      await withFixture(async ({ owner, run }) => {
        const before = await sizes(owner);
        expect(
          await run(undefined, { freeBytes: 4 * 1024 ** 3 }),
        ).toMatchObject({
          type: "deferred-busy",
          step: "free-storage",
          completed: ["baseline"],
        });
        expect(await sizes(owner)).toEqual(before);
      });
    });

    test("the observer budget cancels a rebuild, keeping its original usable until retry", async () => {
      await withFixture(async ({ owner, openClient, run }) => {
        const blocker = openClient();
        const original =
          (await sizes(owner)).indexes.at(0) ?? panic("Missing original index");
        await blocker.begin(async (tx) => {
          await tx`LOCK TABLE public.corpus_index_projection_revisions IN ROW EXCLUSIVE MODE`;
          expect(
            await run(
              async (connection) => {
                await connection.execute("SET lock_timeout = '5s'");
              },
              { budgetMs: 200 },
            ),
          ).toMatchObject({
            type: "deferred-busy",
            step: "corpus_index_projection_revisions_pkey",
          });
          const interrupted = await sizes(owner);
          expect(interrupted.indexes.at(0)).toEqual(original);
          expect(interrupted.indexes.map(({ valid }) => valid)).toContain(
            false,
          );
          await tx`SET LOCAL enable_seqscan = off`;
          const plan = await tx`EXPLAIN (FORMAT JSON) SELECT revision
            FROM public.corpus_index_projection_revisions
            WHERE family = 'case_law' AND generation = ${GENERATION}
            ORDER BY revision DESC LIMIT 1`;
          expect(JSON.stringify(plan)).toContain(
            "corpus_index_projection_revisions_pkey",
          );
        });
        expect(
          await run(undefined, { freeBytes: 4 * 1024 ** 3 }),
        ).toMatchObject({
          type: "deferred-busy",
          step: "free-storage",
        });
        expect((await sizes(owner)).indexes.at(0)).toEqual(original);
        expect((await sizes(owner)).indexes).toHaveLength(2);
        expect(await run()).toMatchObject({ type: "done" });
        const after = await sizes(owner);
        expect(after.indexes).toHaveLength(2);
        expect(after.indexes.every(({ valid }) => valid)).toBe(true);
        expect(after.indexes.at(0)?.oid).not.toBe(original.oid);
      });
    });

    test("a statement timeout inside the writer window defers the unit", async () => {
      await withFixture(async ({ run }) => {
        let timedOut = false;
        const outcome = await run(undefined, {
          beforeQuery: async (query, connection) => {
            if (timedOut || !query.includes("AS signature")) {
              return;
            }
            timedOut = true;
            // Outlasts the window's own statement backstop.
            await connection.query("SELECT pg_sleep(2)");
          },
        });
        expect(timedOut).toBe(true);
        expect(outcome).toMatchObject({
          type: "deferred-busy",
          step: "baseline",
          reason: "writer-window-expired",
          completed: [],
        });
        expect(onlineMaintenanceExitCode(outcome)).toBe(75);
        expect(await run()).toMatchObject({ type: "done" });
      });
    });

    test("a statement cancelled by request inside the writer window fails the step", async () => {
      await withFixture(async ({ owner, run }) => {
        const marker = "SELECT pg_sleep(5) /* writer-window-cancel */";
        let cancelled = false;
        const outcome = await run(undefined, {
          beforeQuery: async (query, connection) => {
            if (cancelled || !query.includes("AS signature")) {
              return;
            }
            cancelled = true;
            // The window's statement and transaction budgets would end this
            // first; lift the statement one so only the request cancels it.
            await connection.execute("SET LOCAL statement_timeout = '0'");
            // Await both together: the cancelled statement can reject while
            // the poll that cancelled it is still returning.
            await Promise.all([
              connection.query(marker),
              waitForExternalState({
                timeoutMs: HAPPY_PATH_TIMEOUT_MS,
                description: "the sleeping statement was cancelled by request",
                read: async () =>
                  (
                    await owner<{ cancelled: boolean }[]>`
                      SELECT COALESCE(bool_or(pg_cancel_backend(pid)), false) AS cancelled
                      FROM pg_stat_activity
                      WHERE query = ${marker} AND state = 'active'
                    `
                  ).at(0)?.cancelled,
              }),
            ]);
          },
        });
        expect(cancelled).toBe(true);
        expect(outcome).toMatchObject({
          type: "failed-step",
          step: "baseline",
        });
        expect(
          outcome.type === "failed-step" &&
            isPgError(outcome.cause, PG_ERROR.QUERY_CANCELED),
        ).toBe(true);
        expect(onlineMaintenanceExitCode(outcome)).toBe(1);
      });
    });

    test("a real statement timeout reports the failed index step", async () => {
      await withFixture(async ({ openClient, run }) => {
        const blocker = openClient();
        await blocker.begin(async (tx) => {
          await tx`LOCK TABLE public.corpus_index_projection_revisions IN ROW EXCLUSIVE MODE`;
          const outcome = await run(async (connection) => {
            await connection.execute("SET statement_timeout = '25ms'");
          });
          expect(outcome).toMatchObject({
            type: "failed-step",
            step: "corpus_index_projection_revisions_pkey",
          });
          expect(
            outcome.type === "failed-step" &&
              isPgError(outcome.cause, PG_ERROR.QUERY_CANCELED),
          ).toBe(true);
        });
      });
    });
  },
);
