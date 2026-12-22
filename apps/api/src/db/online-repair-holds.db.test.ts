import { Result } from "better-result";
import type { ReservedSQL, SQL } from "bun";
import { describe, expect, test } from "bun:test";
import { getTableName } from "drizzle-orm";
import {
  type AnyPgColumn,
  getTableConfig,
  PgDialect,
} from "drizzle-orm/pg-core";

import { defaultConfig, type Verdict } from "@stll/db-load-gate/health";
import { waitForExternalState } from "@stll/property-testing/external-state";
import { Temporal } from "@stll/time";

import {
  loadGateHealthConfig,
  readOnlineIndexConfig,
} from "../env-online-index";
import { CASE_LAW_DECISION_DATE_BOUNDS_CONSTRAINT } from "../lib/decision-date-bounds-sql";
import { isPgError, PG_ERROR } from "../lib/pg-error";
import { isRecord } from "../lib/type-guards";
import { withGatedTestClients } from "../tests/gated-test-database";
import { installPopulationBacklogRead } from "../tests/pglite-schema";
import { createCorpusProjectionDeleteReceiptRepair } from "./corpus-projection-delete-receipt-repair";
import { createDecisionDateCeilingRepair } from "./decision-date-ceiling-repair";
import type {
  MigrationOwnedOnlineRepair,
  OnlineMigrationConnection,
  OnlineRepair,
  OnlineRepairCompletion,
} from "./online-migration-connection";
import {
  ONLINE_MIGRATION_INDEX_CUTOVERS,
  ONLINE_MIGRATION_INDEXES,
  type OnlineRepairOptions,
  reportOnlineMigrations as reportOnlineMigrationsWithOwnership,
  runOnlineMigrations,
  SETTLED_REPAIRS_STATE,
} from "./online-migrations";
import { APPLICATION_RLS_ROLE_NAME, INGESTION_ROLE_NAME } from "./role-names";
import {
  caseLawCitationArrivals,
  caseLawCitationHostReopens,
  caseLawCitations,
  caseLawDecisionAliases,
  caseLawDecisionIdentifiers,
  caseLawDecisions,
  caseLawSources,
  corpusIndexProjectionIntents,
} from "./schema";
import { terminateReserved } from "./sql-close";

const reportOnlineMigrations = async (
  ...args: Parameters<typeof reportOnlineMigrationsWithOwnership>
) => {
  const outcome = await reportOnlineMigrationsWithOwnership(...args);
  switch (outcome.type) {
    case "validated":
      return outcome.report;
    case "migrator_active":
      throw new TypeError("Expected startup validation ownership");
    default:
      outcome satisfies never;
      throw new TypeError("Unknown validation ownership");
  }
};

const databaseUrl = process.env["DATABASE_URL"];
const enabled = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";
const dialect = new PgDialect();
const readyIndexes = [
  ...ONLINE_MIGRATION_INDEXES,
  ...ONLINE_MIGRATION_INDEX_CUTOVERS.map(({ final }) => final),
];

/** Index handling has its own suite; this adapter routes every repair query to real PG. */
const repairConnection = (
  connection: ReservedSQL,
  newestAppliedMigration = "99999999999999_later_release",
): OnlineMigrationConnection => ({
  execute: async (statement, parameters = []) => {
    await connection.unsafe(statement, [...parameters]);
  },
  query: async (statement, parameters = []) => {
    if (statement.includes("FROM drizzle.__drizzle_migrations")) {
      return [{ name: newestAppliedMigration }];
    }
    if (statement.includes("pg_catalog.pg_index")) {
      if (statement.includes("starts_with")) {
        return [];
      }
      const index = readyIndexes.find(({ name }) => name === parameters.at(1));
      return index === undefined
        ? []
        : [
            {
              name: index.name,
              isReady: true,
              isUnique: index.isUnique,
              isValid: true,
              definition: `CREATE ${index.isUnique ? "UNIQUE " : ""}INDEX ${index.name} ${index.definitionBody}`,
            },
          ];
    }
    return await connection.unsafe(statement, [...parameters]);
  },
  release: async () => {
    await connection.release();
  },
  terminate: async () => {
    await terminateReserved(connection);
  },
});

const withScratch = async (
  work: (client: SQL, openClient: () => SQL) => Promise<void>,
) => {
  if (databaseUrl === undefined) {
    throw new TypeError("DATABASE_URL required");
  }
  await withGatedTestClients(databaseUrl, async ({ openClient }) => {
    const admin = openClient().sql;
    await admin.unsafe(
      `DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${APPLICATION_RLS_ROLE_NAME}') THEN CREATE ROLE "${APPLICATION_RLS_ROLE_NAME}" NOLOGIN; END IF; END $$`,
    );
    await admin.unsafe(
      `DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${INGESTION_ROLE_NAME}') THEN CREATE ROLE "${INGESTION_ROLE_NAME}" NOLOGIN; END IF; END $$`,
    );
    const name = `repair_hold_${Bun.randomUUIDv7().replaceAll("-", "")}`;
    await admin.unsafe(`CREATE DATABASE "${name}"`);
    try {
      const url = new URL(databaseUrl);
      url.pathname = `/${name}`;
      await withGatedTestClients(
        url.toString(),
        async ({ openClient: openScratchClient }) => {
          const { sql: client, db } = openScratchClient();
          const version = (
            await client.unsafe<{ version: number }[]>(
              "SELECT current_setting('server_version_num')::int AS version",
            )
          ).at(0);
          expect(version?.version).toBeGreaterThanOrEqual(180_000);
          expect(version?.version).toBeLessThan(190_000);
          const migration = await Bun.file(
            new URL(
              "../../drizzle/20261001123000_database_backfill_state/migration.sql",
              import.meta.url,
            ),
          ).text();
          for (const statement of migration.split("--> statement-breakpoint")) {
            await client.unsafe(statement);
          }
          await installPopulationBacklogRead(db);
          await work(client, () => openScratchClient().sql);
        },
      );
    } finally {
      await admin.unsafe(`DROP DATABASE "${name}"`);
    }
  });
};

const createFixture = async (client: SQL, kind: "date" | "receipt") => {
  const createTable = async (name: string, columns: readonly AnyPgColumn[]) => {
    // The fixture uses the real owner columns and SQL types instead of mirroring a schema.
    await client.unsafe(
      `CREATE TABLE "${name}" (${columns.map((column) => `"${column.name}" ${column.getSQLType()}`).join(", ")}, repair_count int NOT NULL DEFAULT 0)`,
    );
  };
  if (kind === "date") {
    await createTable(getTableName(caseLawSources), [
      caseLawSources.id,
      caseLawSources.adapterKey,
    ]);
    // The repair writes through the resolution owner, which reads every
    // input resolution reads about a decision, requeues and reopens the
    // citations it answers differently, and queues arrivals: the decision,
    // alias, identifier, citation and arrival tables carry all their columns. The
    // sources table carries what the snapshot's retype read joins on.
    await createTable(
      getTableName(caseLawDecisions),
      getTableConfig(caseLawDecisions).columns,
    );
    await createTable(
      getTableName(caseLawDecisionAliases),
      getTableConfig(caseLawDecisionAliases).columns,
    );
    await createTable(
      getTableName(caseLawDecisionIdentifiers),
      getTableConfig(caseLawDecisionIdentifiers).columns,
    );
    await createTable(
      getTableName(caseLawCitationArrivals),
      getTableConfig(caseLawCitationArrivals).columns,
    );
    await createTable(
      getTableName(caseLawCitations),
      getTableConfig(caseLawCitations).columns,
    );
    // The repair reopens citations as the ingestion role, as in production,
    // and queues each host cited past the write's budget.
    const hostReopens = getTableName(caseLawCitationHostReopens);
    await createTable(
      hostReopens,
      getTableConfig(caseLawCitationHostReopens).columns,
    );
    await client.unsafe(
      `CREATE UNIQUE INDEX ON "${hostReopens}" ("${caseLawCitationHostReopens.hostDecisionId.name}")`,
    );
    await client.unsafe(
      `GRANT SELECT, INSERT, UPDATE, DELETE ON case_law_sources, case_law_decisions, case_law_citations, "${hostReopens}", "${getTableName(caseLawDecisionAliases)}", "${getTableName(caseLawDecisionIdentifiers)}", "${getTableName(caseLawCitationArrivals)}" TO "${INGESTION_ROLE_NAME}"`,
    );
    await client.unsafe(
      "INSERT INTO case_law_sources (id, adapter_key) VALUES ('00000000-0000-0000-0000-000000000001', 'cz-regional')",
    );
    await client.unsafe(
      "INSERT INTO case_law_decisions (id, source_id, country, language, decision_date) SELECT overlay(overlay(md5(i::text) placing '4' from 13) placing '8' from 17)::uuid, '00000000-0000-0000-0000-000000000001'::uuid, 'CZE', 'cs', '9999-01-01'::date FROM generate_series(1, 100) i",
    );
  } else {
    await createTable(getTableName(corpusIndexProjectionIntents), [
      corpusIndexProjectionIntents.id,
      corpusIndexProjectionIntents.deleteOpstamp,
      corpusIndexProjectionIntents.deleteTaskCreatedAt,
      corpusIndexProjectionIntents.updatedAt,
    ]);
    await client.unsafe(
      "INSERT INTO corpus_index_projection_intents (id, delete_opstamp, updated_at) SELECT overlay(overlay(md5(i::text) placing '4' from 13) placing '8' from 17)::uuid, 1, '2026-01-01T00:00:00Z'::timestamptz FROM generate_series(1, 1001) i",
    );
  }
  const table =
    kind === "date" ? caseLawDecisions : corpusIndexProjectionIntents;
  const checkName =
    kind === "date"
      ? CASE_LAW_DECISION_DATE_BOUNDS_CONSTRAINT
      : "corpus_index_projection_intents_delete_receipt_paired";
  const check = getTableConfig(table).checks.find(
    ({ name }) => name === checkName,
  );
  if (check === undefined) {
    throw new TypeError("Repair constraint missing from schema owner");
  }
  const constraint = dialect.sqlToQuery(check.value);
  expect(constraint.params).toHaveLength(0);
  const tableName = getTableName(table);
  await client.unsafe(
    `ALTER TABLE "${tableName}" ADD CONSTRAINT "${checkName}" CHECK (${constraint.sql}) NOT VALID`,
  );
  const column =
    kind === "date"
      ? caseLawDecisions.decisionDate.name
      : corpusIndexProjectionIntents.deleteTaskCreatedAt.name;
  await client.unsafe(
    "CREATE FUNCTION count_repair() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.repair_count := OLD.repair_count + 1; RETURN NEW; END $$",
  );
  await client.unsafe(
    `CREATE TRIGGER repair_counter BEFORE UPDATE OF "${column}" ON "${tableName}" FOR EACH ROW WHEN (OLD."${column}" IS DISTINCT FROM NEW."${column}") EXECUTE FUNCTION count_repair()`,
  );
  await client.unsafe(
    `CREATE TABLE oracle AS SELECT id, ${kind === "date" ? "NULL::date" : "updated_at"} AS expected FROM "${tableName}"`,
  );
  return {
    tableName,
    column,
    firstBatch: kind === "date" ? 50 : 1000,
    total: kind === "date" ? 100 : 1001,
  };
};

describe.skipIf(!enabled)(
  "online repairs survive durable holds on PostgreSQL 18",
  () => {
    for (const reason of ["wait", "cancel"] as const) {
      test(`a staged index ${reason} preserves the existing cutover index on PostgreSQL`, async () => {
        await withScratch(async (client, openClient) => {
          const cutover = ONLINE_MIGRATION_INDEX_CUTOVERS.at(0);
          if (cutover === undefined) {
            throw new TypeError("Expected an online index cutover");
          }
          const { final, staged } = cutover;
          await client.unsafe(
            "CREATE TABLE case_law_decisions (id uuid PRIMARY KEY, updated_at timestamptz NOT NULL)",
          );
          await client.unsafe(
            "INSERT INTO case_law_decisions VALUES ('00000000-0000-0000-0000-000000000001', now())",
          );
          await client.unsafe(
            `CREATE INDEX "${final.name}" ON case_law_decisions (updated_at, id)`,
          );
          const readFinal = async () =>
            await client.unsafe<
              { oid: number; definition: string; valid: boolean }[]
            >(
              "SELECT i.indexrelid::int AS oid, pg_get_indexdef(i.indexrelid) AS definition, i.indisvalid AS valid FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid WHERE c.relname = $1",
              [final.name],
            );
          const before = await readFinal();
          expect(before).toHaveLength(1);
          expect(before.at(0)?.valid).toBe(true);
          expect(before.at(0)?.definition).not.toContain("DESC");

          const builder = await openClient().reserve();
          const observer = await openClient().reserve();
          const blocker = await openClient().reserve();
          try {
            const pid = (
              await builder.unsafe<{ pid: number }[]>(
                "SELECT pg_backend_pid() AS pid",
              )
            ).at(0)?.pid;
            if (pid === undefined) {
              throw new TypeError("Missing online builder pid");
            }
            if (reason === "cancel") {
              await blocker.unsafe("BEGIN");
              await blocker.unsafe(
                "UPDATE case_law_decisions SET updated_at = now()",
              );
            }
            const prerequisites = repairConnection(builder);
            const statements: string[] = [];
            // Only unrelated catalog prerequisites are faked. The staged build,
            // cancellation, final index, and both sessions use real PostgreSQL.
            const connection: OnlineMigrationConnection = {
              execute: async (statement, parameters = []) => {
                statements.push(statement);
                await builder.unsafe(statement, [...parameters]);
              },
              query: async (statement, parameters = []) => {
                const isCutover = [final.name, staged.name].some((name) =>
                  statement.includes("starts_with")
                    ? parameters.at(2) === `${name.slice(0, 57)}_ccnew`
                    : parameters.at(1) === name,
                );
                if (statement.includes("pg_catalog.pg_index") && !isCutover) {
                  return await prerequisites.query(statement, parameters);
                }
                return await builder.unsafe(statement, [...parameters]);
              },
              terminate: async () => {
                await terminateReserved(builder);
              },
              release: () => undefined,
            };
            let readings = 0;
            let repairs = 0;
            const now = Date.now() + 60_000;
            const config = {
              ...readOnlineIndexConfig({}),
              health: {
                ...defaultConfig,
                busyWindows: [],
                longTxMaxAgeMs: 3_600_000,
              },
              pollMs: 1,
              retryMs: 7,
              // The writer this test holds is the wait under test.
              idleHolderMs: 3_600_000,
              longHolderMs: 3_600_000,
            };
            const outcome = await runOnlineMigrations(
              { reserve: async () => connection },
              {
                indexGate: {
                  config,
                  clock: () => now,
                  log: () => undefined,
                  ebs: {
                    type: "reader",
                    read: async () => {
                      readings += 1;
                      const reading =
                        reason === "wait"
                          ? ({ kind: "unknown", value: null } as const)
                          : ({
                              kind: readings === 1 ? "normal" : "stop",
                              value: readings === 1 ? 100 : 1,
                            } as const);
                      return {
                        indicator: "ebs_balance",
                        ...reading,
                        threshold:
                          reading.kind === "stop"
                            ? config.health.hardFloor
                            : config.health.startFloor,
                        observedAt:
                          reading.kind === "unknown"
                            ? null
                            : new Date(now).toISOString(),
                        reason: "Injected staged build health",
                      };
                    },
                  },
                  wait: async () => {
                    await waitForExternalState({
                      description:
                        "the staged index reaches its writer barrier",
                      intervalMs: 5,
                      read: async () =>
                        (
                          await observer.unsafe<{ phase: string }[]>(
                            "SELECT phase FROM pg_stat_progress_create_index WHERE pid = $1",
                            [pid],
                          )
                        ).at(0)?.phase === "waiting for writers before build",
                    });
                  },
                },
                reserveObserver: async () => ({
                  execute: async (statement, parameters = []) => {
                    await observer.unsafe(statement, [...parameters]);
                  },
                  query: async (statement, parameters = []) =>
                    await observer.unsafe(statement, [...parameters]),
                  release: () => undefined,
                }),
                repairs: [
                  {
                    introducedBy: cutover.introducedBy,
                    name: "later-repair",
                    readCompletion: async () => {
                      repairs += 1;
                      return { type: "complete" };
                    },
                    repair: async () => {
                      throw new TypeError("Completed repair ran");
                    },
                  },
                ],
              },
            );
            expect(outcome).toEqual({
              type: "deferred",
              step: staged.name,
              retryAfterMs: config.retryMs,
            });
            expect(await readFinal()).toEqual(before);
            expect(repairs).toBe(0);
            expect(
              statements.filter(
                (statement) =>
                  statement.startsWith("DROP INDEX") ||
                  statement.startsWith("ALTER INDEX"),
              ),
            ).toEqual([]);
            const stageState = await client.unsafe<{ valid: boolean }[]>(
              "SELECT i.indisvalid AS valid FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid WHERE c.relname = $1",
              [staged.name],
            );
            expect([...stageState]).toEqual(
              reason === "cancel" ? [{ valid: false }] : [],
            );
            expect(readings).toBe(reason === "cancel" ? 3 : 1);
          } finally {
            await blocker.unsafe("ROLLBACK");
            await blocker.release();
            await observer.release();
            await builder.release();
          }
        });
      });
    }

    for (const kind of ["date", "receipt"] as const) {
      test(`${kind} repair deploys pending and resumes its committed batch exactly once`, async () => {
        await withScratch(async (client, openClient) => {
          const fixture = await createFixture(client, kind);
          let now = Date.parse("2026-10-01T12:00:00Z");
          let readings = 0;
          let resume = false;
          const decisions: unknown[] = [];
          const events: unknown[] = [];
          const readVerdict = async (): Promise<Verdict> => {
            readings += 1;
            const signalKind = resume || readings === 1 ? "normal" : "unknown";
            return {
              kind: signalKind,
              signals: [
                {
                  indicator: "ebs_balance",
                  kind: signalKind,
                  value: signalKind === "normal" ? 90 : null,
                  threshold: defaultConfig.startFloor,
                  observedAt:
                    Temporal.Instant.fromEpochMilliseconds(now).toString(),
                  reason: "Injected batch boundary health",
                },
              ],
            };
          };
          const options = {
            clock: () => now,
            readVerdict,
            sleep: async () => {
              await Promise.resolve();
            },
            log: (record: unknown) => {
              decisions.push(record);
            },
          };
          const repair =
            kind === "date"
              ? createDecisionDateCeilingRepair(options)
              : createCorpusProjectionDeleteReceiptRepair(options);
          const pool = {
            reserve: async () =>
              repairConnection(await client.reserve(), repair.introducedBy),
          };
          const runnerOptions = {
            repairs: [repair],
            // The adapter reports every index ready, so only the repair's
            // constraint validation opens the gate, on a session of its own.
            indexGate: {
              ebs: { type: "disabled" },
              config: {
                ...readOnlineIndexConfig({}),
                health: { ...defaultConfig, busyWindows: [] },
              },
            },
            reserveObserver: async () => {
              const observer = await openClient().reserve();
              return {
                execute: async (statement, parameters = []) => {
                  await observer.unsafe(statement, [...parameters]);
                },
                query: async (statement, parameters = []) =>
                  await observer.unsafe(statement, [...parameters]),
                release: async () => {
                  await observer.release();
                },
              };
            },
            log: (record: unknown) => {
              events.push(record);
            },
          } satisfies OnlineRepairOptions;
          await runOnlineMigrations(pool, runnerOptions);
          const processed = (
            await client.unsafe<{ processed: number }[]>(
              `SELECT sum(repair_count)::int AS processed FROM "${fixture.tableName}"`,
            )
          ).at(0)?.processed;
          expect(processed).toBe(fixture.firstBatch);
          const connection = repairConnection(await client.reserve());
          const pending = await repair.readCompletion(connection);
          await connection.release();
          expect(pending).toMatchObject({
            type: "pending",
            heldSince: now,
            holdUntil: now + defaultConfig.holdBackoffMs,
          });
          if (pending.type !== "pending" || pending.holdUntil === null) {
            throw new TypeError("Repair hold lacks a durable deadline");
          }
          if (kind === "receipt") {
            const cursorCount = (
              await client.unsafe<{ count: number }[]>(
                `SELECT count(*)::int AS count FROM "${fixture.tableName}" WHERE id <= $1::uuid`,
                [pending.cursor],
              )
            ).at(0)?.count;
            expect(cursorCount).toBe(fixture.firstBatch);
          }
          // Startup reads no repair; the held one is the migrate run's.
          expect((await reportOnlineMigrations(pool)).pending).toEqual([]);
          expect(events).toHaveLength(1);
          for (const event of events) {
            expect(structuredClone(event)).toMatchObject({
              event: "online_repair_pending",
              completion: {
                type: "pending",
                holdUntil: expect.any(Number),
                heldSince: expect.any(Number),
              },
            });
          }
          resume = true;
          now = pending.holdUntil;
          await runOnlineMigrations(pool, runnerOptions);
          await reportOnlineMigrations(pool);
          await runOnlineMigrations(pool, runnerOptions);
          const counts = (
            await client.unsafe<{ count: number; once: number }[]>(
              `SELECT count(*)::int AS count, count(*) FILTER (WHERE repair_count = 1)::int AS once FROM "${fixture.tableName}"`,
            )
          ).at(0);
          expect(counts).toEqual({ count: fixture.total, once: fixture.total });
          const differences = await client.unsafe(
            `(SELECT id, "${fixture.column}" FROM "${fixture.tableName}" EXCEPT SELECT id, expected FROM oracle) UNION ALL (SELECT id, expected FROM oracle EXCEPT SELECT id, "${fixture.column}" FROM "${fixture.tableName}")`,
          );
          expect(differences).toHaveLength(0);
          for (const record of decisions) {
            // Bun replaces nested values with asymmetric matchers; preserve shared verdicts.
            expect(structuredClone(record)).toMatchObject({
              config: { hardFloor: defaultConfig.hardFloor },
              verdict: { signals: expect.any(Array) },
            });
          }
        });
      });
    }
  },
);

const LOCK_WAIT_REPAIR = "lock-wait-repair";
const LOCK_WAIT_CHECKPOINT = {
  /** The walk committed a batch, so a durable cursor exists. */
  committed: "committed",
  /** The very first batch lost its wait; nothing durable exists yet. */
  absent: "absent",
} as const;
type LockWaitCheckpoint =
  (typeof LOCK_WAIT_CHECKPOINT)[keyof typeof LOCK_WAIT_CHECKPOINT];

/**
 * A walk whose batch marks every row in one transaction behind a short
 * `lock_timeout`, so a row lock held by another session makes PostgreSQL
 * refuse it with 55P03 and roll the batch back.
 */
const lockWaitRepair = (
  checkpoint: LockWaitCheckpoint,
): MigrationOwnedOnlineRepair => ({
  introducedBy: "20261001123000_database_backfill_state",
  name: LOCK_WAIT_REPAIR,
  readCompletion: async (connection) => {
    const row = (
      await connection.query(
        "SELECT cursor FROM database_backfill_states WHERE name = $1",
        [LOCK_WAIT_REPAIR],
      )
    ).at(0);
    if (row === undefined) {
      return { type: "incomplete", reason: "Walk not started" };
    }
    if (isRecord(row) && row["cursor"] === "complete") {
      return { type: "complete" };
    }
    return {
      type: "pending",
      reason: "Walk interrupted",
      cursor: "1",
      holdUntil: null,
      heldSince: null,
    };
  },
  repair: async (connection) => {
    if (checkpoint === LOCK_WAIT_CHECKPOINT.committed) {
      await connection.execute(
        "INSERT INTO database_backfill_states (name, cursor, batch) VALUES ($1, '1', '{}'::jsonb) ON CONFLICT (name) DO NOTHING",
        [LOCK_WAIT_REPAIR],
      );
    }
    await connection.execute("BEGIN");
    const batch = await Result.tryPromise(async () => {
      await connection.execute("SET LOCAL lock_timeout = '100ms'");
      await connection.execute("UPDATE lock_wait_rows SET marked = true");
      await connection.execute(
        "INSERT INTO database_backfill_states (name, cursor, batch) VALUES ($1, 'complete', '{}'::jsonb) ON CONFLICT (name) DO UPDATE SET cursor = 'complete'",
        [LOCK_WAIT_REPAIR],
      );
    });
    if (Result.isError(batch)) {
      await connection.execute("ROLLBACK");
      // Wrapped like a failed migrate statement: the SQLSTATE sits in `cause`.
      throw batch.error;
    }
    await connection.execute("COMMIT");
    return { type: "complete" };
  },
});

type BlockedRowRun = {
  client: SQL;
  run: () => Promise<unknown>;
  release: () => Promise<void>;
  events: unknown[];
  repair: MigrationOwnedOnlineRepair;
};

/** Runs the real runner while a second session holds one row's lock. */
const withBlockedRow = async (
  checkpoint: LockWaitCheckpoint,
  work: (run: BlockedRowRun) => Promise<void>,
) => {
  await withScratch(async (client, openClient) => {
    await client.unsafe(
      "CREATE TABLE lock_wait_rows (id int PRIMARY KEY, marked boolean NOT NULL DEFAULT false)",
    );
    await client.unsafe(
      "INSERT INTO lock_wait_rows (id) SELECT generate_series(1, 3)",
    );
    const repair = lockWaitRepair(checkpoint);
    const events: unknown[] = [];
    const pool = {
      reserve: async () =>
        repairConnection(await client.reserve(), repair.introducedBy),
    };
    const runnerOptions = {
      repairs: [repair],
      indexGate: {
        ebs: { type: "disabled" },
        config: {
          ...readOnlineIndexConfig({}),
          health: { ...defaultConfig, busyWindows: [] },
        },
      },
      reserveObserver: async () => {
        const observer = await openClient().reserve();
        return {
          execute: async (statement, parameters = []) => {
            await observer.unsafe(statement, [...parameters]);
          },
          query: async (statement, parameters = []) =>
            await observer.unsafe(statement, [...parameters]),
          release: async () => {
            await observer.release();
          },
        };
      },
      log: (record: unknown) => {
        events.push(record);
      },
    } satisfies OnlineRepairOptions;
    const blocker = await openClient().reserve();
    const lock = { held: true };
    await blocker.unsafe("BEGIN");
    await blocker.unsafe(
      "SELECT id FROM lock_wait_rows WHERE id = 2 FOR UPDATE",
    );
    const release = async () => {
      if (lock.held) {
        lock.held = false;
        await blocker.unsafe("ROLLBACK");
      }
    };
    try {
      await work({
        client,
        run: async () => await runOnlineMigrations(pool, runnerOptions),
        release,
        events,
        repair,
      });
    } finally {
      await release();
      await blocker.release();
    }
  });
};

const readMarked = async (client: SQL) =>
  (
    await client.unsafe<{ marked: number }[]>(
      "SELECT count(*) FILTER (WHERE marked)::int AS marked FROM lock_wait_rows",
    )
  ).at(0)?.marked;

describe.skipIf(!enabled)(
  "an online repair batch that loses its lock wait on PostgreSQL 18",
  () => {
    test("deploys pending behind a durable checkpoint and the rerun completes", async () => {
      await withBlockedRow(
        LOCK_WAIT_CHECKPOINT.committed,
        async ({ client, run, release, events, repair }) => {
          expect(await run()).toEqual({ type: "complete" });
          expect(await readMarked(client)).toBe(0);
          expect(events).toHaveLength(1);
          expect(structuredClone(events.at(0))).toMatchObject({
            event: "online_repair_pending",
            repair: repair.name,
            completion: { type: "pending" },
          });

          await release();
          expect(await run()).toEqual({ type: "complete" });
          expect(await readMarked(client)).toBe(3);
          const connection = repairConnection(await client.reserve());
          const completion = await repair.readCompletion(connection);
          await connection.release();
          expect(completion).toEqual({ type: "complete" });
          expect(events).toHaveLength(1);
        },
      );
    });

    test("fails the run when nothing durable can resume the walk", async () => {
      await withBlockedRow(
        LOCK_WAIT_CHECKPOINT.absent,
        async ({ client, run, events }) => {
          const failure = await run()
            .then(
              () =>
                new TypeError("Expected the lost lock wait to fail the run"),
            )
            .catch((error: unknown) => error);
          expect(isPgError(failure, PG_ERROR.LOCK_NOT_AVAILABLE)).toBe(true);
          expect(await readMarked(client)).toBe(0);
          expect(events).toEqual([]);
        },
      );
    });
  },
);

/** The newest migration the ledger adapter reports applied. */
const LEDGER_NEWEST = "20261201000000_ledger_newest";

/** Runs the real runner over `repairs` on a scratch database's sessions. */
const withRepairRunner = async (
  work: (context: {
    client: SQL;
    run: (
      repairs: OnlineRepairOptions["repairs"],
      options?: Partial<OnlineRepairOptions>,
    ) => Promise<unknown>;
    events: unknown[];
  }) => Promise<void>,
) => {
  await withScratch(async (client, openClient) => {
    const events: unknown[] = [];
    const pool = {
      reserve: async () =>
        repairConnection(await client.reserve(), LEDGER_NEWEST),
    };
    await work({
      client,
      events,
      run: async (repairs, options = {}) =>
        await runOnlineMigrations(pool, {
          repairs,
          indexGate: {
            ebs: { type: "disabled" },
            config: {
              ...readOnlineIndexConfig({}),
              health: { ...defaultConfig, busyWindows: [] },
            },
          },
          reserveObserver: async () => {
            const observer = await openClient().reserve();
            return {
              execute: async (statement, parameters = []) => {
                await observer.unsafe(statement, [...parameters]);
              },
              query: async (statement, parameters = []) =>
                await observer.unsafe(statement, [...parameters]),
              release: async () => {
                await observer.release();
              },
            };
          },
          log: (record: unknown) => {
            events.push(record);
          },
          ...options,
        }),
    });
  });
};

describe.skipIf(!enabled)("a repair probe on PostgreSQL 18", () => {
  test("a probe past the online gate's reading budget is cancelled, and the read after it runs under the walk's budget", async () => {
    await withRepairRunner(async ({ run, events }) => {
      const budgetMs = loadGateHealthConfig().readTimeoutMs;
      const budgets: unknown[] = [];
      let reads = 0;
      const repair = {
        name: "probe-budget-fixture",
        introducedBy: LEDGER_NEWEST,
        readCompletion: async (connection) => {
          reads += 1;
          budgets.push(
            (await connection.query("SHOW statement_timeout")).at(0),
          );
          if (reads === 1) {
            await connection.query("SELECT pg_sleep($1::float8)", [
              budgetMs / 1000 + 1,
            ]);
          }
          return { type: "complete" };
        },
        repair: async () =>
          await Promise.reject(new Error("A complete repair is not walked")),
      } satisfies OnlineRepair;
      expect(await run([repair])).toEqual({ type: "complete" });
      expect(reads).toBe(2);
      expect(budgets).toEqual([
        { statement_timeout: `${String(budgetMs / 1000)}s` },
        { statement_timeout: "0" },
      ]);
      expect(events).toEqual([
        {
          event: "migrate.online_repair_probe_timed_out",
          repair: repair.name,
          budgetMs,
        },
      ]);
    });
  });
});

describe.skipIf(!enabled)(
  "the repairs migrate runs read complete, on PostgreSQL 18",
  () => {
    const readSettled = async (client: SQL): Promise<unknown> =>
      (
        await client.unsafe<{ names: unknown }[]>(
          "SELECT cursor::jsonb AS names FROM database_backfill_states WHERE name = $1",
          [SETTLED_REPAIRS_STATE],
        )
      ).at(0)?.names;
    const fixture = (
      name: string,
      completions: OnlineRepairCompletion[],
      repair: OnlineRepair["repair"] = async () =>
        await Promise.resolve({ type: "complete" }),
    ) =>
      ({
        name,
        // Older than every migration the other repairs name: merged late.
        introducedBy: "20200101000000_merged_late",
        readCompletion: async () =>
          await Promise.resolve(completions.shift() ?? { type: "complete" }),
        repair,
      }) satisfies OnlineRepair;
    const regressions = (events: readonly unknown[]) =>
      events.filter(
        (event) =>
          isRecord(event) &&
          event["event"] === "migrate.online_repair_regressed",
      );
    const rowsRemain = {
      type: "incomplete",
      reason: "fixture rows remain",
    } as const;

    test("a late-merged repair is not reported until a run reads it complete, an overlapping run never drops a name, and a real regression is reported", async () => {
      await withRepairRunner(async ({ client, run, events }) => {
        await client.unsafe(
          "INSERT INTO database_backfill_states (name, cursor, batch) VALUES ($1, $2, '{}'::jsonb)",
          [SETTLED_REPAIRS_STATE, JSON.stringify(["earlier-repair"])],
        );
        // A repair merged with an older migration than the earlier runs saw
        // defers on its first run, and reads incomplete again after a
        // restart: no run read it complete, so neither reports it.
        const deferring = fixture(
          "late-repair",
          [rowsRemain],
          async () =>
            await Promise.resolve({
              type: "deferred",
              step: "late-repair",
              retryAfterMs: 1,
            }),
        );
        expect(await run([deferring], { settlement: "tracked" })).toMatchObject(
          { type: "deferred" },
        );
        expect(await readSettled(client)).toEqual(["earlier-repair"]);
        expect(
          await run([fixture("late-repair", [rowsRemain])], {
            settlement: "tracked",
          }),
        ).toEqual({ type: "complete" });
        expect(regressions(events)).toEqual([]);
        expect(await readSettled(client)).toEqual([
          "earlier-repair",
          "late-repair",
        ]);
        // An overlapping run of an older bundle knows only its own repairs:
        // its write adds to the record and drops nothing.
        expect(
          await run([fixture("older-bundle-repair", [])], {
            settlement: "tracked",
          }),
        ).toEqual({ type: "complete" });
        expect(await readSettled(client)).toEqual([
          "earlier-repair",
          "late-repair",
          "older-bundle-repair",
        ]);
        expect(regressions(events)).toEqual([]);
        // A repair a run read complete that reads incomplete again is one.
        expect(
          await run([fixture("late-repair", [rowsRemain])], {
            settlement: "tracked",
          }),
        ).toEqual({ type: "complete" });
        expect(regressions(events)).toEqual([
          {
            event: "migrate.online_repair_regressed",
            severity: "ERROR",
            repairs: [
              {
                name: "late-repair",
                introducedBy: "20200101000000_merged_late",
                reason: "fixture rows remain",
              },
            ],
          },
        ]);
        // A run outside the migrator neither reads nor adds to the record.
        expect(await run([fixture("outside-repair", [])])).toEqual({
          type: "complete",
        });
        expect(await readSettled(client)).toEqual([
          "earlier-repair",
          "late-repair",
          "older-bundle-repair",
        ]);
      });
    });

    test("a run that reads no new repair complete leaves the record's text as the first run wrote it", async () => {
      await withRepairRunner(async ({ client, run }) => {
        const readText = async (): Promise<unknown> =>
          (
            await client.unsafe<{ cursor: unknown }[]>(
              "SELECT cursor FROM database_backfill_states WHERE name = $1",
              [SETTLED_REPAIRS_STATE],
            )
          ).at(0)?.cursor;
        // Mixed case: byte order and a linguistic collation disagree.
        const names = ["b-repair", "B-repair", "a-repair"];
        const repairs = () => names.map((name) => fixture(name, []));
        expect(await run(repairs(), { settlement: "tracked" })).toEqual({
          type: "complete",
        });
        const first = await readText();
        expect(await readSettled(client)).toEqual(names.toSorted());
        expect(await run(repairs(), { settlement: "tracked" })).toEqual({
          type: "complete",
        });
        expect(await readText()).toBe(first);
        // A later name joins in the same text form a first write uses.
        expect(
          await run([fixture("c-repair", [])], { settlement: "tracked" }),
        ).toEqual({ type: "complete" });
        const merged = await readText();
        await client.unsafe(
          "DELETE FROM database_backfill_states WHERE name = $1",
          [SETTLED_REPAIRS_STATE],
        );
        expect(
          await run([...repairs(), fixture("c-repair", [])], {
            settlement: "tracked",
          }),
        ).toEqual({ type: "complete" });
        expect(await readText()).toBe(merged);
      });
    });

    test("a record that is not a JSON list of names is read as empty and replaced", async () => {
      await withRepairRunner(async ({ client, run, events }) => {
        for (const stored of ['{"earlier-repair":true}', "not json", null]) {
          await client.unsafe(
            `INSERT INTO database_backfill_states (name, cursor, batch)
             VALUES ($1, $2, '{}'::jsonb)
             ON CONFLICT (name) DO UPDATE SET cursor = excluded.cursor`,
            [SETTLED_REPAIRS_STATE, stored],
          );
          events.length = 0;
          expect(
            await run([fixture("fresh-repair", [])], { settlement: "tracked" }),
          ).toEqual({ type: "complete" });
          expect(events).toContainEqual({
            event: "migrate.online_repair_settled_record_unreadable",
            severity: "WARN",
          });
          expect(await readSettled(client)).toEqual(["fresh-repair"]);
        }
        // Entries that are not names do not carry over into the union.
        await client.unsafe(
          "UPDATE database_backfill_states SET cursor = $2 WHERE name = $1",
          [SETTLED_REPAIRS_STATE, JSON.stringify(["earlier-repair", 7])],
        );
        expect(
          await run([fixture("fresh-repair", [])], { settlement: "tracked" }),
        ).toEqual({ type: "complete" });
        expect(await readSettled(client)).toEqual([
          "earlier-repair",
          "fresh-repair",
        ]);
      });
    });
  },
);
