import { panic, Result } from "better-result";
import type { SQL } from "bun";
import { afterEach, describe, expect, test } from "bun:test";
import * as v from "valibot";

import { compareCodeUnit } from "@stll/collation";
import { waitForExternalState } from "@stll/property-testing/external-state";
import { createTestClock } from "@stll/test-kit";

import { readOnlineIndexConfig } from "../env-online-index";
import { tryHoldCaseLawBulkLoadRun } from "../lib/db/aggregate-lock";
import { CASE_LAW_BULK_LOAD_RUN } from "../lib/db/case-law-bulk-load-run";
import type { RdsFreeStorageReading } from "../lib/db/ebs-balance-reader";
import { isPgError, PG_ERROR } from "../lib/pg-error";
import { withGatedTestClients } from "../tests/gated-test-database";
import { CORPUS_SCHEMA_LANE_LOCK_SQL } from "./corpus-schema-lane";
import type { OnlineIndexGateOptions } from "./online-index-gate";
import {
  openOnlineIndexObserver,
  openOnlineRepairConnection,
} from "./online-index-observer";
import type {
  OnlineMigrationConnection,
  OnlineMigrationParam,
} from "./online-migration-connection";
import { runSelectedOnlineMaintenance } from "./online-migrations";
import {
  estimateRebuiltIndexBytes,
  readRebuiltEstimate,
  requiredFreeBytes,
  SPACE_RECLAIM_INDEXES,
  SPACE_RECLAIM_MAINTENANCE,
} from "./space-reclaim-maintenance";
import { forceClosePool } from "./sql-close";

const runPostgresMaintenanceTests =
  process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";
const UNIT = "space-reclaim";
const PLENTY = Number.MAX_SAFE_INTEGER;
const testClock = createTestClock();

/** Marks a running load on a reserved test session, as the loader does. */
const tryLoadRun = async (session: SQL) =>
  await tryHoldCaseLawBulkLoadRun({
    query: async (query, params = []) =>
      await session.unsafe<unknown[]>(query, [...params]),
  });

/** Whether a statement is the unit raising its fence against bulk loads. */
const isLoadFence = (
  query: string,
  params: readonly OnlineMigrationParam[] | undefined,
) =>
  query.startsWith("SELECT pg_try_advisory_lock(") &&
  JSON.stringify(params) ===
    JSON.stringify([
      CASE_LAW_BULK_LOAD_RUN.domain,
      CASE_LAW_BULK_LOAD_RUN.lane,
    ]);
// A table both the declared list and the fixture writer touch, small enough
// to rebuild in the test database.
const LEFTOVER_TARGET =
  SPACE_RECLAIM_INDEXES.find(
    ({ name }) => name === "corpus_index_projection_states_pkey",
  ) ?? panic("The declared list names the projection states key");

const oids = async (client: SQL) =>
  Object.fromEntries(
    (
      await client<{ name: string; oid: number }[]>`
        SELECT c.relname AS name, c.oid::bigint::float8 AS oid
          FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public'
           AND c.relname = ANY(${SPACE_RECLAIM_INDEXES.map(({ name }) => name)})`
    ).map(({ name, oid }) => [name, oid]),
  );

const artifacts = async (client: SQL) => [
  ...(await client<{ name: string; valid: boolean }[]>`
    SELECT c.relname AS name, i.indisvalid AS valid
      FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relname ~ '_cc(new|old)[0-9]*$'`),
];

const savedReceiptSchema = v.object({
  indexes: v.record(
    v.string(),
    v.object({
      initialOid: v.number(),
      afterBytes: v.nullable(v.number()),
    }),
  ),
});

const receipt = async (client: SQL) => {
  const cursor =
    (
      await client<{ cursor: string }[]>`
        SELECT cursor FROM public.database_backfill_states WHERE name = ${UNIT}`
    ).at(0)?.cursor ?? panic("Missing receipt");
  const value: unknown = JSON.parse(cursor);
  return v.parse(savedReceiptSchema, value);
};

const sessionTimeoutsSchema = v.object({
  lock: v.string(),
  statement: v.string(),
});

/**
 * Leaves the invalid copy a cancelled `REINDEX INDEX CONCURRENTLY` commits:
 * a writer's open transaction holds the build at its wait, and the build is
 * cancelled there.
 */
const leaveRebuildLeftover = async (owner: SQL, openClient: () => SQL) => {
  const writer = await openClient().reserve();
  const builder = await openClient().reserve();
  try {
    await writer`BEGIN`;
    await writer.unsafe(
      `LOCK TABLE public.${LEFTOVER_TARGET.tableName} IN ROW EXCLUSIVE MODE`,
    );
    const pid =
      (await builder<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`).at(0)
        ?.pid ?? panic("Missing reindex backend PID");
    const reindex = Result.tryPromise({
      try: async () => {
        await builder.unsafe(
          `REINDEX INDEX CONCURRENTLY public.${LEFTOVER_TARGET.name}`,
        );
      },
      catch: (cause: unknown) => cause,
    });
    try {
      await waitForExternalState({
        description: "PostgreSQL committed an invalid rebuild leftover",
        read: async () =>
          (await artifacts(owner)).some(
            ({ name, valid }) =>
              name.startsWith(`${LEFTOVER_TARGET.name}_ccnew`) && !valid,
          ) || undefined,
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
        result.isErr() && isPgError(result.error, PG_ERROR.QUERY_CANCELED),
      ).toBe(true);
    } finally {
      await writer`ROLLBACK`;
      await reindex;
    }
  } finally {
    await builder.release();
    await writer.release();
  }
};

type RunChecks = {
  freeStorage?: () => RdsFreeStorageReading;
  ebs?: OnlineIndexGateOptions["ebs"];
  beforeReindex?: (
    statement: string,
    connection: OnlineMigrationConnection,
  ) => Promise<void>;
  /** Answers each rebuild as done without running it. */
  dropRebuilds?: boolean;
  beforeQuery?: (
    query: string,
    params: readonly OnlineMigrationParam[] | undefined,
  ) => Promise<void>;
};

type RunMaintenance = (
  checks?: RunChecks,
) => ReturnType<typeof runSelectedOnlineMaintenance>;

// Each resume case rebuilds three, then two, and needs at least one more
// to force the second deferral. Partition the whole list in declaration order
// so every index gets both scenarios without a single long chain of DDL.
const count = SPACE_RECLAIM_INDEXES.length;
const groupCount = Math.max(1, Math.floor(count / 6));
const indexGroups = Array.from({ length: groupCount }, (_, index) => ({
  targets: SPACE_RECLAIM_INDEXES.slice(
    Math.floor((index * count) / groupCount),
    Math.floor(((index + 1) * count) / groupCount),
  ),
}));

// Start from the unit's real baseline and mark only unrelated entries complete.
const resumeWithPending = async (
  owner: SQL,
  run: RunMaintenance,
  targets: typeof SPACE_RECLAIM_INDEXES,
) => {
  expect(
    await run({ freeStorage: () => ({ type: "available", freeBytes: 0 }) }),
  ).toMatchObject({
    type: "deferred-busy",
    step: "free-storage",
  });
  await owner`UPDATE public.database_backfill_states
    SET cursor = jsonb_set(cursor::jsonb, '{indexes}', (
      SELECT jsonb_object_agg(key, CASE WHEN key = ANY(${targets.map(({ name }) => name)}::text[]) THEN value
        ELSE jsonb_set(value, '{afterBytes}', value->'beforeBytes') END)
      FROM jsonb_each(cursor::jsonb->'indexes')
    ))::text WHERE name = ${UNIT}`;
};

// A Bun timeout can start the next test before the previous run's finally
// releases its session locks. Track only this fixture's PostgreSQL sessions.
const activeFixtures = new Set<() => Promise<void>>();

const closeActiveFixtures = async () => {
  const interrupted = [...activeFixtures];
  activeFixtures.clear();
  await Promise.all(interrupted.map(async (close) => await close()));
};

const withFixture = async (
  work: (fixture: {
    owner: SQL;
    openClient: () => SQL;
    run: RunMaintenance;
  }) => Promise<void>,
) => {
  const databaseUrl =
    process.env["DATABASE_URL"] ?? panic("DATABASE_URL required");
  const fixture = new URL(databaseUrl);
  const name = `space-reclaim-${Bun.randomUUIDv7()}`;
  fixture.searchParams.set("application_name", name);
  const url = fixture.toString();
  const controller = new AbortController();
  const clients: SQL[] = [];
  let originalArtifacts: Set<string> | undefined;
  const reserveSession = async (
    open: (url: string) => Promise<OnlineMigrationConnection>,
  ) => {
    controller.signal.throwIfAborted();
    const session = await open(url);
    if (controller.signal.aborted) {
      await session.release();
      controller.signal.throwIfAborted();
    }
    return session;
  };
  const close = async () => {
    controller.abort();
    // A delayed callback must not reconnect through a surviving pool.
    await Promise.all(clients.map(forceClosePool));
    await withGatedTestClients(databaseUrl, async ({ openClient }) => {
      const admin = openClient().sql;
      await admin`SELECT pg_terminate_backend(pid)
        FROM pg_stat_activity
        WHERE datname = current_database() AND application_name = ${name}
          AND usename = current_user AND pid <> pg_backend_pid()`;
      // A backend may exit before the signal arrives. Wait for actual exit.
      await waitForExternalState({
        description: "space reclaim fixture sessions released their locks",
        read: async () => {
          const sessions = await admin<
            { pid: number }[]
          >`SELECT pid FROM pg_stat_activity
            WHERE datname = current_database() AND application_name = ${name}
              AND usename = current_user AND pid <> pg_backend_pid()`;
          return sessions.length === 0 || undefined;
        },
      });
      // An interrupted concurrent rebuild can leave an invalid index
      // behind. Preserve anything present before this fixture.
      if (originalArtifacts !== undefined) {
        for (const artifact of await artifacts(admin)) {
          const base = artifact.name.replace(/_cc(?:new|old)[0-9]*$/u, "");
          if (
            !artifact.valid &&
            !originalArtifacts.has(artifact.name) &&
            SPACE_RECLAIM_INDEXES.some(
              (target) => target.name.slice(0, 63 - "_ccnew".length) === base,
            )
          ) {
            await admin`DROP INDEX public.${admin(artifact.name)}`;
          }
        }
      }
    });
  };
  activeFixtures.add(close);
  const baseConfig = readOnlineIndexConfig();
  const config = {
    ...baseConfig,
    health: { ...baseConfig.health, busyWindows: [] },
    parallelWorkers: 0,
    longHolderMs: 60_000,
    idleHolderMs: 60_000,
  };
  await withGatedTestClients(url, async ({ openClient }) => {
    const openFixtureClient = () => {
      controller.signal.throwIfAborted();
      const client = openClient().sql;
      clients.push(client);
      return client;
    };
    const owner = openFixtureClient();
    originalArtifacts = new Set(
      (await artifacts(owner)).map((entry) => entry.name),
    );
    controller.signal.throwIfAborted();
    await owner`DELETE FROM public.database_backfill_states WHERE name = ${UNIT}`;
    await work({
      owner,
      openClient: openFixtureClient,
      run: async (checks) =>
        await runSelectedOnlineMaintenance(
          UNIT,
          {
            reserve: async () => {
              const connection = await reserveSession(
                openOnlineRepairConnection,
              );
              return {
                ...connection,
                query: async (query, params) => {
                  await checks?.beforeQuery?.(query, params);
                  return await connection.query(query, params);
                },
                execute: async (statement, params) => {
                  if (statement.startsWith("REINDEX INDEX CONCURRENTLY ")) {
                    await checks?.beforeReindex?.(statement, connection);
                    if (checks?.dropRebuilds === true) {
                      return;
                    }
                  }
                  await connection.execute(statement, params);
                },
              };
            },
          },
          {
            indexGate: {
              ebs: checks?.ebs ?? { type: "disabled" },
              config,
              ...(checks?.ebs === undefined
                ? {}
                : { clock: () => testClock.now() }),
            },
            readFreeStorage: async () =>
              checks?.freeStorage?.() ?? {
                type: "available",
                freeBytes: PLENTY,
              },
            reserveObserver: async () =>
              await reserveSession(openOnlineIndexObserver),
          },
        ),
    });
  });
  activeFixtures.delete(close);
};

test("only a readable receipt with every index rebuilt completes the unit", () => {
  const recorded = (afterBytes: number | null) =>
    JSON.stringify({
      version: 1,
      indexes: Object.fromEntries(
        SPACE_RECLAIM_INDEXES.map(({ name }) => [
          name,
          { initialOid: 1, beforeBytes: 2, afterBytes },
        ]),
      ),
    });
  expect(SPACE_RECLAIM_MAINTENANCE.isComplete(recorded(1))).toBe(true);
  for (const unfinished of [
    null,
    "",
    "{",
    "null",
    '{"version":2}',
    '{"version":1,"indexes":{}}',
    recorded(null),
  ]) {
    expect(SPACE_RECLAIM_MAINTENANCE.isComplete(unfinished)).toBe(false);
  }
});

test("the free-space floor covers the rebuilt index twice, the WAL reserve and the floor", () => {
  const gib = 1024 ** 3;
  expect(
    requiredFreeBytes({ rebuiltBytes: 10 * gib, walReserveBytes: 16 * gib }),
  ).toBe(56 * gib);
  expect(requiredFreeBytes({ rebuiltBytes: 0, walReserveBytes: 0 })).toBe(
    20 * gib,
  );
});

test("a rebuilt btree estimate packs aligned entries into fillfactor pages", () => {
  // 8 KiB pages at fillfactor 90 hold (8192 - 40) * 0.9 = 7336 usable bytes.
  // A bigint key aligns to 8 + 8 + 4 = 20 bytes per entry: 366 per page.
  expect(
    estimateRebuiltIndexBytes({
      tuples: 366_000,
      blockSize: 8192,
      fillfactor: 90,
      dataWidth: 8,
      hasNulls: false,
    }),
  ).toBe(1001 * 8192);
  // A null bitmap and an odd width both round up to the next 8 bytes.
  expect(
    estimateRebuiltIndexBytes({
      tuples: 1000,
      blockSize: 8192,
      fillfactor: 100,
      dataWidth: 13,
      hasNulls: true,
    }),
  ).toBe(
    (1 + Math.ceil(1000 / Math.floor((8192 - 40) / (16 + 16 + 4)))) * 8192,
  );
});

describe.skipIf(!runPostgresMaintenanceTests)(
  "space reclaim maintenance (PostgreSQL)",
  () => {
    afterEach(closeActiveFixtures);

    test("every declared index exists in the migrated schema exactly as declared", async () => {
      expect(indexGroups.flatMap(({ targets }) => targets)).toEqual([
        ...SPACE_RECLAIM_INDEXES,
      ]);
      await withFixture(async ({ owner }) => {
        const rows = await owner<
          { name: string; table: string; unique: boolean; body: string }[]
        >`
          SELECT c.relname AS name, t.relname AS table, i.indisunique AS unique,
                 substring(pg_get_indexdef(c.oid) FROM ' (ON .*)$') AS body
            FROM pg_index i
            JOIN pg_class c ON c.oid = i.indexrelid
            JOIN pg_class t ON t.oid = i.indrelid
            JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE n.nspname = 'public'
             AND c.relname = ANY(${SPACE_RECLAIM_INDEXES.map(({ name }) => name)})
           ORDER BY c.relname`;
        expect([...rows]).toEqual(
          SPACE_RECLAIM_INDEXES.map((index) => ({
            name: index.name,
            table: index.tableName,
            unique: index.isUnique,
            body: index.definitionBody,
          })).toSorted((left, right) => compareCodeUnit(left.name, right.name)),
        );
      });
    });

    test.each(indexGroups)(
      "group %# rebuilds every declared index once, without a lock or statement deadline, and records each",
      async ({ targets }) => {
        await withFixture(async ({ owner, run }) => {
          await resumeWithPending(owner, run, targets);
          const before = await oids(owner);
          const settings: { lock: string; statement: string }[] = [];
          expect(
            await run({
              beforeReindex: async (_statement, connection) => {
                const row = (
                  await connection.query(
                    "SELECT current_setting('lock_timeout') AS lock, current_setting('statement_timeout') AS statement",
                  )
                ).at(0);
                settings.push(v.parse(sessionTimeoutsSchema, row));
              },
            }),
          ).toMatchObject({ type: "done" });
          expect(settings).toHaveLength(targets.length);
          expect(
            new Set(settings.map((s) => `${s.lock}/${s.statement}`)),
          ).toEqual(new Set(["0/0"]));
          const after = await oids(owner);
          for (const { name } of SPACE_RECLAIM_INDEXES) {
            expect(after[name]).toBeDefined();
            if (targets.some((target) => target.name === name)) {
              expect(after[name]).not.toBe(before[name]);
            } else {
              expect(after[name]).toBe(before[name]);
            }
          }
          const saved = await receipt(owner);
          for (const { name } of SPACE_RECLAIM_INDEXES) {
            expect(saved.indexes[name]?.initialOid).toBe(before[name]);
            expect(saved.indexes[name]?.afterBytes).toBeGreaterThan(0);
          }
          expect(await artifacts(owner)).toEqual([]);
          // A rerun finds every receipt complete and rebuilds nothing.
          expect(await run()).toMatchObject({ type: "done" });
          expect(await oids(owner)).toEqual(after);
        });
      },
    );

    test("an index rebuilt before its receipt was saved is recorded, not built again", async () => {
      await withFixture(async ({ owner, run }) => {
        const lost = SPACE_RECLAIM_INDEXES.at(1) ?? panic("Short list");
        await resumeWithPending(owner, run, [lost]);
        expect(await run()).toMatchObject({ type: "done" });
        const after = await oids(owner);
        // The run stopped between the rebuild and the receipt write.
        await owner`UPDATE public.database_backfill_states
          SET cursor = jsonb_set(cursor::jsonb, ${`{indexes,${lost.name},afterBytes}`}::text[], 'null')::text
          WHERE name = ${UNIT}`;
        let rebuilds = 0;
        expect(
          await run({
            beforeReindex: async () => {
              rebuilds += 1;
            },
          }),
        ).toMatchObject({ type: "done" });
        expect(rebuilds).toBe(0);
        expect(await oids(owner)).toEqual(after);
        const saved = await receipt(owner);
        expect(saved.indexes[lost.name]?.afterBytes).toBeGreaterThan(0);
      });
    });

    test("the rebuilt-size estimate covers a partial index over a mostly null column, and gives none without an entry count", async () => {
      await withFixture(async ({ owner }) => {
        const table = "space_reclaim_estimate_fixture";
        const target = {
          name: `${table}_label_idx`,
          tableName: table,
          isUnique: false,
          definitionBody: `ON public.${table} USING btree (label) WHERE (label IS NOT NULL)`,
        };
        const reader: Pick<OnlineMigrationConnection, "query"> = {
          query: async (query, params = []) => [
            ...(await owner.unsafe<unknown[]>(query, [...params])),
          ],
        };
        const actualBytes = async () =>
          (
            await owner<{ bytes: number }[]>`
              SELECT pg_relation_size(${`public.${target.name}`}::regclass)::float8 AS bytes`
          ).at(0)?.bytes ?? panic("Missing index size");
        await owner.unsafe(`DROP TABLE IF EXISTS public.${table}`);
        await owner.unsafe(
          // Only the explicit ANALYZE and VACUUM should refresh this fixture.
          `CREATE TABLE public.${table} (id bigint, label text) WITH (autovacuum_enabled = false)`,
        );
        try {
          // Nine rows in ten have no label, so the table's null fraction is 0.9
          // while every entry of the partial index holds one.
          await owner.unsafe(`INSERT INTO public.${table}
            SELECT n, CASE WHEN n % 10 = 0 THEN 'label-' || lpad(n::text, 40, '0') END
              FROM generate_series(1, 50000) AS n`);
          // Publish the writer's pending inserts before ANALYZE resets
          // n_mod_since_analyze, or a later flush can add them back.
          await owner.unsafe("SELECT pg_stat_force_next_flush()");
          await owner.unsafe(`ANALYZE public.${table}`);
          await owner.unsafe(
            `CREATE INDEX ${target.name} ON public.${table} (label) WHERE label IS NOT NULL`,
          );
          // Simulate a stats flush during the index build. The initial load
          // must not show up as new changes since ANALYZE.
          await owner.unsafe("SELECT pg_stat_force_next_flush()");
          const estimate =
            (await readRebuiltEstimate(reader, target)) ??
            panic("Missing estimate");
          const actual = await actualBytes();
          expect(estimate).toBeGreaterThanOrEqual(actual * 0.8);
          expect(estimate).toBeLessThanOrEqual(actual * 3);
          // Substantial inserts without ANALYZE or VACUUM make reltuples stale;
          // fall back to the index's current size instead of undercounting.
          await owner.unsafe(`INSERT INTO public.${table}
            SELECT n + 50000, CASE WHEN n % 10 = 0 THEN 'label-' || lpad(n::text, 40, '0') END
              FROM generate_series(1, 50000) AS n`);
          await owner.unsafe("SELECT pg_stat_force_next_flush()");
          expect(await readRebuiltEstimate(reader, target)).toBeNull();
          // Statistics outlive the rows: truncating empties the table even
          // when concurrent transactions hold older snapshots, leaving no estimate.
          await owner.unsafe(`TRUNCATE public.${table}`);
          await owner.unsafe(`REINDEX INDEX public.${target.name}`);
          expect(await readRebuiltEstimate(reader, target)).toBeNull();
          // And a vacuum keeps the empty index's count non-positive (0 or -1).
          await owner.unsafe(`VACUUM public.${table}`);
          expect(
            (
              await owner<{ tuples: number }[]>`
                SELECT reltuples::float8 AS tuples FROM pg_class
                 WHERE oid = ${`public.${target.name}`}::regclass`
            ).at(0)?.tuples,
          ).toBeLessThanOrEqual(0);
          expect(await readRebuiltEstimate(reader, target)).toBeNull();
        } finally {
          await owner.unsafe(`DROP TABLE IF EXISTS public.${table}`);
        }
      });
    });

    test("too little free space defers before any rebuild and changes no index", async () => {
      await withFixture(async ({ owner, run }) => {
        const before = await oids(owner);
        const gib = 1024 ** 3;
        expect(
          await run({
            freeStorage: () => ({ type: "available", freeBytes: 20 * gib }),
          }),
        ).toMatchObject({
          type: "deferred-busy",
          step: "free-storage",
          reason: "insufficient-storage",
          completed: ["baseline"],
        });
        expect(
          await run({
            freeStorage: () => ({
              type: "unavailable",
              reason: "stale-sample",
            }),
          }),
        ).toMatchObject({ type: "deferred-busy", step: "free-storage" });
        expect(await oids(owner)).toEqual(before);
      });
    });

    test.each(indexGroups)(
      "group %# resumes a deferred run where it stopped and rebuilds no index twice",
      async ({ targets }) => {
        await withFixture(async ({ owner, run }) => {
          await resumeWithPending(owner, run, targets);
          const before = await oids(owner);
          let readings = 0;
          const first = await run({
            freeStorage: () => {
              readings += 1;
              return {
                type: "available",
                freeBytes: readings <= 3 ? PLENTY : 0,
              };
            },
          });
          expect(first).toMatchObject({
            type: "deferred-busy",
            step: "free-storage",
          });
          const middle = await oids(owner);
          const rebuiltFirst = targets.slice(0, 3).map(({ name }) => name);
          for (const { name } of SPACE_RECLAIM_INDEXES) {
            expect(middle[name] !== before[name]).toBe(
              rebuiltFirst.includes(name),
            );
          }
          // The next run starts at the fourth index: its report names only
          // the steps it did itself.
          readings = 0;
          expect(
            await run({
              freeStorage: () => {
                readings += 1;
                return {
                  type: "available",
                  freeBytes: readings <= 2 ? PLENTY : 0,
                };
              },
            }),
          ).toMatchObject({
            type: "deferred-busy",
            step: "free-storage",
            completed: [
              "baseline",
              ...targets.slice(3, 5).map(({ name }) => name),
            ],
          });
          expect(await run()).toMatchObject({ type: "done" });
          const after = await oids(owner);
          for (const name of rebuiltFirst) {
            expect(after[name]).toBe(middle[name]);
          }
          for (const { name } of targets.slice(3)) {
            expect(after[name]).not.toBe(before[name]);
          }
          for (const target of SPACE_RECLAIM_INDEXES) {
            if (!targets.includes(target)) {
              expect(after[target.name]).toBe(before[target.name]);
            }
          }
        });
      },
    );

    test("a running bulk load defers the unit, before the first rebuild and between two", async () => {
      await withFixture(async ({ owner, openClient, run }) => {
        const before = await oids(owner);
        const loader = await openClient().reserve();
        try {
          expect(await tryLoadRun(loader)).toBe(true);
          expect(await run()).toMatchObject({
            type: "deferred-busy",
            step: "loader-idle",
            reason: "bulk-load-running",
            completed: ["baseline"],
          });
          expect(await oids(owner)).toEqual(before);
        } finally {
          // A pooled session keeps its advisory lock until told otherwise.
          await loader`SELECT pg_advisory_unlock_all()`;
          await loader.release();
        }
        // A load cannot start during a rebuild; one that starts after the
        // first rebuild stops the unit before the second.
        const lateLoader = await openClient().reserve();
        try {
          let rebuilds = 0;
          let fences = 0;
          const duringRebuild: boolean[] = [];
          expect(
            await run({
              beforeReindex: async () => {
                rebuilds += 1;
                duringRebuild.push(await tryLoadRun(lateLoader));
              },
              beforeQuery: async (query, params) => {
                if (isLoadFence(query, params)) {
                  fences += 1;
                  if (fences === 2) {
                    expect(await tryLoadRun(lateLoader)).toBe(true);
                  }
                }
              },
            }),
          ).toMatchObject({
            type: "deferred-busy",
            step: "loader-idle",
            reason: "bulk-load-running",
          });
          expect(rebuilds).toBe(1);
          expect(duringRebuild).toEqual([false]);
          const after = await oids(owner);
          const first = SPACE_RECLAIM_INDEXES.at(0) ?? panic("Empty list");
          expect(after[first.name]).not.toBe(before[first.name]);
          for (const { name } of SPACE_RECLAIM_INDEXES.slice(1)) {
            expect(after[name]).toBe(before[name]);
          }
        } finally {
          await lateLoader`SELECT pg_advisory_unlock_all()`;
          await lateLoader.release();
        }
      });
    });

    test("a running schema migration defers the unit before any rebuild", async () => {
      await withFixture(async ({ owner, openClient, run }) => {
        const before = await oids(owner);
        await openClient().begin(async (tx) => {
          await tx.unsafe(
            CORPUS_SCHEMA_LANE_LOCK_SQL.replace(
              "pg_advisory_lock(",
              "pg_advisory_xact_lock(",
            ),
          );
          expect(await run()).toMatchObject({
            type: "deferred-busy",
            step: "schema-lane",
            completed: [],
          });
        });
        expect(await oids(owner)).toEqual(before);
      });
    });

    test("a rebuild that times out reports the index it stopped at", async () => {
      await withFixture(async ({ openClient, run }) => {
        const first = SPACE_RECLAIM_INDEXES.at(0) ?? panic("Empty list");
        await openClient().begin(async (tx) => {
          await tx.unsafe(
            `LOCK TABLE public.${first.tableName} IN ROW EXCLUSIVE MODE`,
          );
          const outcome = await run({
            beforeReindex: async (_statement, connection) => {
              await connection.execute("SET statement_timeout = '25ms'");
            },
          });
          expect(outcome).toMatchObject({
            type: "failed-step",
            step: first.name,
          });
          expect(
            outcome.type === "failed-step" &&
              isPgError(outcome.cause, PG_ERROR.QUERY_CANCELED),
          ).toBe(true);
        });
      });
    });

    test("the shared gate holds the unit at an unhealthy start", async () => {
      await withFixture(async ({ owner, run }) => {
        const before = await oids(owner);
        expect(
          await run({
            ebs: {
              type: "reader",
              read: async () => ({
                indicator: "ebs_balance",
                kind: "stop",
                value: 1,
                threshold: 40,
                observedAt: new Date(testClock.now()).toISOString(),
                reason: "injected low balance",
              }),
            },
          }),
        ).toMatchObject({ type: "deferred-busy" });
        expect(await oids(owner)).toEqual(before);
      });
    });

    test("an interrupted rebuild's leftover is dropped before the index is built again", async () => {
      await withFixture(async ({ owner, openClient, run }) => {
        await resumeWithPending(owner, run, [LEFTOVER_TARGET]);
        await leaveRebuildLeftover(owner, openClient);
        const before = await oids(owner);
        expect((await artifacts(owner)).length).toBeGreaterThan(0);
        expect(await run()).toMatchObject({ type: "done" });
        expect(await artifacts(owner)).toEqual([]);
        expect((await oids(owner))[LEFTOVER_TARGET.name]).not.toBe(
          before[LEFTOVER_TARGET.name],
        );
      });
    });

    test("a leftover beside an index already rebuilt is dropped, and the index is recorded without a second build", async () => {
      await withFixture(async ({ owner, openClient, run }) => {
        await resumeWithPending(owner, run, [LEFTOVER_TARGET]);
        const before = await oids(owner);
        expect(await run()).toMatchObject({ type: "done" });
        const after = await oids(owner);
        expect(after[LEFTOVER_TARGET.name]).not.toBe(
          before[LEFTOVER_TARGET.name],
        );
        // The run stopped after the swap and before the receipt write, and an
        // earlier attempt left an invalid copy behind.
        await owner`UPDATE public.database_backfill_states
          SET cursor = jsonb_set(cursor::jsonb, ${`{indexes,${LEFTOVER_TARGET.name},afterBytes}`}::text[], 'null')::text
          WHERE name = ${UNIT}`;
        await leaveRebuildLeftover(owner, openClient);
        expect((await artifacts(owner)).length).toBeGreaterThan(0);
        let rebuilds = 0;
        expect(
          await run({
            beforeReindex: async () => {
              rebuilds += 1;
            },
          }),
        ).toMatchObject({ type: "done" });
        expect(rebuilds).toBe(0);
        expect(await artifacts(owner)).toEqual([]);
        expect(await oids(owner)).toEqual(after);
        expect(
          (await receipt(owner)).indexes[LEFTOVER_TARGET.name]?.afterBytes,
        ).toBeGreaterThan(0);
      });
    });

    test("teardown releases an interrupted run's lane before its finally executes", async () => {
      await withFixture(async ({ owner, openClient, run }) => {
        await leaveRebuildLeftover(owner, openClient);
        expect((await artifacts(owner)).length).toBeGreaterThan(0);
        let next: Awaited<ReturnType<typeof run>> | undefined;
        const held = await run({
          beforeQuery: async (query, params) => {
            if (isLoadFence(query, params)) {
              // The online lane is held and the first rebuild has not started.
              await closeActiveFixtures();
              await withFixture(async ({ owner: nextOwner, run: runNext }) => {
                expect(await artifacts(nextOwner)).toEqual([]);
                next = await runNext({ dropRebuilds: true });
              });
            }
          },
        });
        expect(held).toMatchObject({
          type: "failed-step",
          step: "loader-idle",
        });
        expect(next).toMatchObject({ type: "failed-step", step: "verify" });
      });
    });

    test("a rebuild that leaves the original index in place fails verification and records nothing", async () => {
      await withFixture(async ({ owner, run }) => {
        const before = await oids(owner);
        const first = SPACE_RECLAIM_INDEXES.at(0) ?? panic("Empty list");
        expect(await run({ dropRebuilds: true })).toMatchObject({
          type: "failed-step",
          step: "verify",
        });
        expect(await oids(owner)).toEqual(before);
        const saved = await receipt(owner);
        expect(saved.indexes[first.name]?.afterBytes).toBeNull();
      });
    });
  },
);
