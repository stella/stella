import { panic, Result } from "better-result";
import type { SQL } from "bun";
import { describe, expect, test } from "bun:test";

import { waitForExternalState } from "@stll/property-testing/external-state";

import { readOnlineIndexConfig } from "../env-online-index";
import { isPgError, PG_ERROR } from "../lib/pg-error";
import { withGatedTestClients } from "../tests/gated-test-database";
import { HAPPY_PATH_TIMEOUT_MS } from "../tests/test-timeouts";
import { CORPUS_SCHEMA_LANE_LOCK_SQL } from "./corpus-schema-lane";
import {
  openOnlineIndexObserver,
  openOnlineRepairConnection,
} from "./online-index-observer";
import type { OnlineMigrationConnection } from "./online-migration-connection";
import {
  ONLINE_MIGRATION_REPAIRS,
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

const sizes = async (client: SQL) => {
  const heap =
    (
      await client<{ bytes: number }[]>`
    SELECT pg_relation_size('public.corpus_index_projection_revisions')::float8 AS bytes
  `
    ).at(0)?.bytes ?? panic("Missing heap size");
  const indexes = await client<
    { oid: number; bytes: number; valid: boolean }[]
  >`
    SELECT i.indexrelid::bigint::float8 AS oid,
           pg_relation_size(i.indexrelid)::float8 AS bytes,
           i.indisvalid AND i.indisready AND i.indisunique AND i.indislive AS valid
    FROM pg_index AS i JOIN pg_class AS c ON c.oid = i.indexrelid
    WHERE i.indrelid = 'public.corpus_index_projection_revisions'::regclass ORDER BY c.relname
  `;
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
      checks?: { budgetMs?: number; freeBytes?: number },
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
                execute: async (statement, params) => {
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
        expect(ONLINE_MIGRATION_REPAIRS.some(({ name }) => name === UNIT)).toBe(
          false,
        );
        const before = await sizes(owner);
        expect(before.rows).toHaveLength(2);
        expect(before.indexes).toHaveLength(2);
        expect(before.heap).toBeGreaterThan(100_000);
        expect(await run()).toMatchObject({
          type: "done",
        });
        const after = await sizes(owner);
        expect(after.rows).toEqual(before.rows);
        expect(after.heap).toBe(before.heap);
        expect(after.indexes).toHaveLength(2);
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
            step: "writer-window",
          });
        });
        expect(await sizes(owner)).toEqual(before);
      });
    });

    test("a writer arriving after the reindex table lock makes maintenance defer and can append", async () => {
      await withFixture(async ({ owner, openClient, run }) => {
        const blocker = await openClient().reserve();
        const writer = await openClient().reserve();
        let writerResult: Promise<Result<void, unknown>> | undefined;
        try {
          await blocker`BEGIN`;
          await blocker`LOCK TABLE public.corpus_index_projection_revisions IN ROW EXCLUSIVE MODE`;
          const deferred = await run(async (connection) => {
            // Let the test wait on the concurrent reindex phase barrier.
            await connection.execute("SET lock_timeout = '5s'");
            writerResult = Result.tryPromise({
              try: async () => {
                await waitForExternalState({
                  timeoutMs: HAPPY_PATH_TIMEOUT_MS,
                  description:
                    "reindex has granted its table lock and is waiting for the old writer",
                  read: async () =>
                    (
                      await owner<{ present: boolean }[]>`
                    SELECT EXISTS (
                      SELECT 1 FROM pg_stat_progress_create_index AS p
                      JOIN pg_locks AS l ON l.pid = p.pid AND l.relation = p.relid
                      WHERE p.relid = 'public.corpus_index_projection_revisions'::regclass
                        AND p.phase = 'waiting for writers before build'
                        AND l.mode = 'ShareUpdateExclusiveLock' AND l.granted
                      ) AS present
                  `
                    ).at(0)?.present,
                });
                await writer`BEGIN`;
                await writer`SET LOCAL lock_timeout = '2s'`;
                await writer`LOCK TABLE public.corpus_index_projection_revisions IN ROW EXCLUSIVE MODE NOWAIT`;
                await writer`SELECT public.lock_corpus_projection_mutations_shared()`;
                await writer`INSERT INTO public.corpus_index_projection_revisions (family, generation, transaction_id)
                  VALUES ('case_law', ${GENERATION}, 60001)`;
                await writer`COMMIT`;
              },
              catch: (cause: unknown) => cause,
            });
          });
          expect(deferred).toMatchObject({
            type: "deferred-busy",
            step: "corpus_index_projection_revisions_pkey",
          });
          expect((await writerResult)?.isOk()).toBe(true);
          expect((await sizes(owner)).rows).toHaveLength(3);
          await blocker`ROLLBACK`;
          expect(await run()).toMatchObject({ type: "done" });
        } finally {
          await blocker`ROLLBACK`;
          await Result.tryPromise(async () => await writerResult);
          await writer`ROLLBACK`;
          await blocker.release();
          await writer.release();
        }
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
