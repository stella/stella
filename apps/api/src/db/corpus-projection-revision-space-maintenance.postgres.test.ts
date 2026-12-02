import { panic, Result } from "better-result";
import type { SQL } from "bun";
import { describe, expect, test } from "bun:test";

import { waitForExternalState } from "@stll/property-testing/external-state";

import { readOnlineIndexConfig } from "../env-online-index";
import { isPgError, PG_ERROR } from "../lib/pg-error";
import { withGatedTestClients } from "../tests/gated-test-database";
import {
  openOnlineIndexObserver,
  openOnlineRepairConnection,
} from "./online-index-observer";
import {
  ONLINE_MIGRATION_REPAIRS,
  runNextPendingOnlineUnit,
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
      now(), now() + interval '30 minutes', 'fixture-operator', 'Space maintenance rehearsal')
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
      beforeVacuum?: () => Promise<void>,
    ) => ReturnType<typeof runNextPendingOnlineUnit>;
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
      run: async (beforeVacuum) =>
        await runNextPendingOnlineUnit(
          {
            reserve: async () => {
              const connection = await openOnlineRepairConnection(url);
              return {
                ...connection,
                execute: async (statement, params) => {
                  if (statement.startsWith("VACUUM ")) {
                    await beforeVacuum?.();
                  }
                  await connection.execute(statement, params);
                },
              };
            },
          },
          {
            indexGate: { ebs: { type: "disabled" }, config },
            reserveObserver: async () => await openOnlineIndexObserver(url),
            repairs: [],
            maintenanceUnit: UNIT,
          },
        ),
    });
  });
};

describe.skipIf(!runPostgresMaintenanceTests)(
  "revision space maintenance (PostgreSQL)",
  () => {
    test("compacts both constraint indexes and the heap once through explicit selection", async () => {
      await withFixture(async ({ owner, run }) => {
        expect(ONLINE_MIGRATION_REPAIRS.some(({ name }) => name === UNIT)).toBe(
          false,
        );
        const before = await sizes(owner);
        expect(before.rows).toHaveLength(2);
        expect(before.indexes).toHaveLength(2);
        expect(before.heap).toBeGreaterThan(100_000);
        expect(await run()).toMatchObject({
          type: "ran",
          outcome: { type: "complete" },
        });
        const after = await sizes(owner);
        expect(after.rows).toEqual(before.rows);
        expect(after.heap).toBeLessThan(before.heap / 10);
        expect(after.indexes).toHaveLength(2);
        for (const [position, rebuilt] of after.indexes.entries()) {
          const original =
            before.indexes.at(position) ?? panic("Missing original index");
          expect(rebuilt.valid).toBe(true);
          expect(rebuilt.bytes).toBeLessThan(original.bytes / 10);
          expect(rebuilt.oid).not.toBe(original.oid);
        }
        expect(await run()).toMatchObject({
          type: "ran",
          outcome: { type: "complete" },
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
            type: "ran",
            outcome: { type: "complete" },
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

    test("a reader prevents truncation while completed index phases survive retry", async () => {
      await withFixture(async ({ owner, openClient, run }) => {
        const before = await sizes(owner);
        const reader = await openClient().reserve();
        try {
          const deferred = await run(async () => {
            await reader`BEGIN`;
            await reader`LOCK TABLE public.corpus_index_projection_revisions IN ACCESS SHARE MODE`;
          });
          expect(deferred).toMatchObject({
            type: "ran",
            outcome: { type: "deferred", step: `${UNIT}:vacuum` },
          });
          const held = await sizes(owner);
          expect(held.heap).toBe(before.heap);
          expect(held.indexes.map(({ oid }) => oid)).not.toEqual(
            before.indexes.map(({ oid }) => oid),
          );
          await reader`ROLLBACK`;
          expect(await run()).toMatchObject({
            type: "ran",
            outcome: { type: "complete" },
          });
          const after = await sizes(owner);
          expect(after.heap).toBeLessThan(held.heap);
          expect(after.indexes.map(({ oid }) => oid)).toEqual(
            held.indexes.map(({ oid }) => oid),
          );
          expect(after.rows).toEqual(before.rows);
        } finally {
          await reader`ROLLBACK`;
          await reader.release();
        }
      });
    });
  },
);
