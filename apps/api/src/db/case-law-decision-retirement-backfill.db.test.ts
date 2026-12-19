/**
 * The decision retirement backfill loses nothing: it marks only decisions an
 * alias names that carry no mark, with the alias's registration time, through
 * the retirement guard, leaves every other column and every other decision
 * exactly as stored, and changes nothing when run again.
 */

import { panic, Result } from "better-result";
import type { ReservedSQL } from "bun";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { sql, type SQLChunk, TransactionRollbackError } from "drizzle-orm";

import type { Verdict } from "@stll/db-load-gate/health";
import { waitForExternalState } from "@stll/property-testing/external-state";

import { READ_COMMITTED_BEGIN } from "@/api/lib/db/raw-transaction";
import { getPgErrorCode, PG_ERROR } from "@/api/lib/pg-error";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  getTestDb,
  releaseTestDb,
  type TestDatabase,
  type TestDatabaseTransaction,
} from "@/api/tests/security/test-utils";

import {
  caseLawDecisionRetirementBatch,
  createCaseLawDecisionRetirementBackfill,
  createCaseLawDecisionRetirementBatch,
} from "./case-law-decision-retirement-backfill";
import type { PendingRowBatch } from "./pending-row-backfill";

let database: TestDatabase;
beforeAll(async () => {
  database = await getTestDb();
});
afterAll(async () => {
  await releaseTestDb();
});

const NORMAL = { kind: "normal", signals: [] } satisfies Verdict;
const SOURCE = "00000000-0000-4000-8000-0000000000d1";
const CANONICAL = "00000000-0000-4000-8000-0000000000d2";
/** Aliased before the mark existed, so no trigger marked them. */
const UNMARKED = [
  "00000000-0000-4000-8000-0000000000d3",
  "00000000-0000-4000-8000-0000000000d4",
  "00000000-0000-4000-8000-0000000000d5",
];
/** Aliased after the migration: the trigger marked it. */
const MARKED = "00000000-0000-4000-8000-0000000000d6";
/** Named by no alias. */
const LIVE = "00000000-0000-4000-8000-0000000000d7";
const REGISTERED_AT = "2026-11-02T10:00:00.000Z";

// Repairs own transactions; savepoints preserve their commit/rollback
// semantics while the surrounding test rolls the fixture back.
const translateTransactionControl = (query: string) => {
  switch (query) {
    case "BEGIN":
    case READ_COMMITTED_BEGIN:
      return "SAVEPOINT decision_retirement_backfill";
    case "COMMIT":
      return "RELEASE SAVEPOINT decision_retirement_backfill";
    case "ROLLBACK":
      return "ROLLBACK TO SAVEPOINT decision_retirement_backfill";
    default:
      return query;
  }
};

type Connection = {
  query: (query: string, params?: readonly unknown[]) => Promise<unknown[]>;
  execute: (query: string, params?: readonly unknown[]) => Promise<void>;
  release: () => undefined;
};

const onlineConnection = (transaction: TestDatabaseTransaction): Connection => {
  const run = async (query: string, params: readonly unknown[]) => {
    const statement = translateTransactionControl(query);
    const chunks: SQLChunk[] = [];
    for (const [index, segment] of statement.split(/\$(\d+)/gu).entries()) {
      chunks.push(
        index % 2 === 0
          ? sql.raw(segment)
          : sql`${params[Number(segment) - 1]}`,
      );
    }
    return (await transaction.execute(sql.join(chunks))).rows;
  };
  return {
    query: async (query, params = []) => await run(query, params),
    execute: async (query, params = []) => {
      await run(query, params);
    },
    release: () => undefined,
  };
};

const insertDecisions = async (
  transaction: TestDatabaseTransaction,
  ids: readonly string[],
) => {
  for (const id of ids) {
    await transaction.execute(
      sql`INSERT INTO case_law_decisions
            (id, source_id, country, language, court, case_number, content_hash)
          VALUES (${id}, ${SOURCE}, 'CZE', 'cs', 'Court', ${id}, md5(${id}))`,
    );
  }
};

const alias = async (transaction: TestDatabaseTransaction, retired: string) => {
  await transaction.execute(
    sql`INSERT INTO case_law_decision_aliases (retired_decision_id, canonical_decision_id, created_at, pair_kind)
        VALUES (${retired}, ${CANONICAL}, ${REGISTERED_AT}::timestamptz, 'republished')`,
  );
};

const withFixture = async (
  work: (transaction: TestDatabaseTransaction) => Promise<void>,
) => {
  const result = await Result.tryPromise({
    try: async () =>
      await database.transaction(async (transaction) => {
        await transaction.execute(sql`RESET ROLE`);
        await transaction.execute(
          sql`TRUNCATE database_backfill_states CASCADE`,
        );
        await transaction.execute(
          sql`INSERT INTO case_law_sources (id, adapter_key, name)
              VALUES (${SOURCE}, 'decision-retirement-backfill', 'Source')`,
        );
        await insertDecisions(transaction, [
          CANONICAL,
          ...UNMARKED,
          MARKED,
          LIVE,
        ]);
        // The state an upgrade finds: aliases written before the triggers.
        await transaction.execute(
          sql`ALTER TABLE case_law_decision_aliases DISABLE TRIGGER case_law_decision_alias_retire`,
        );
        for (const id of UNMARKED) {
          await alias(transaction, id);
        }
        await transaction.execute(
          sql`ALTER TABLE case_law_decision_aliases ENABLE TRIGGER case_law_decision_alias_retire`,
        );
        await alias(transaction, MARKED);
        await work(transaction);
        transaction.rollback();
      }),
    catch: (error) => error,
  });
  if (result.isErr() && !(result.error instanceof TransactionRollbackError)) {
    throw result.error;
  }
};

type DecisionSnapshot = {
  id: string;
  retiredAt: string | null;
  published: boolean | null;
  rest: string;
};

/**
 * Every fixture decision: its mark, the publication flag its trigger derives
 * from the mark, and every other column.
 */
const snapshot = async (transaction: TestDatabaseTransaction) =>
  (
    await transaction.execute(
      sql`SELECT id::text AS id,
            to_char(retired_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "retiredAt",
            published,
            (to_jsonb(decision) - 'retired_at' - 'published')::text AS rest
          FROM case_law_decisions decision
          WHERE source_id = ${SOURCE}
          ORDER BY id`,
    )
  ).rows.map((row) => asTestRaw<DecisionSnapshot>(row));

const backfill = (batchSize = 2) =>
  createCaseLawDecisionRetirementBackfill({
    readVerdict: async () => NORMAL,
    sleep: async () => {},
    log: () => undefined,
    batchSize,
  });

test("aliased decisions get their mark from the alias, and nothing else changes", async () => {
  await withFixture(async (transaction) => {
    const before = await snapshot(transaction);
    // The fixture reaches the fault: the aliased rows carry no mark, and
    // more of them than one batch holds.
    expect(
      before
        .filter(({ id }) => UNMARKED.includes(id))
        .map((row) => row.retiredAt),
    ).toEqual([null, null, null]);
    const markedAt = before.find(({ id }) => id === MARKED)?.retiredAt;
    expect(markedAt).not.toBeNull();
    expect(markedAt).not.toBe(REGISTERED_AT);

    const connection = onlineConnection(transaction);
    expect((await backfill().readCompletion(connection)).type).toBe(
      "incomplete",
    );
    expect(await backfill().repair(connection)).toEqual({ type: "complete" });
    expect(await backfill().readCompletion(connection)).toEqual({
      type: "complete",
    });

    const after = await snapshot(transaction);
    expect(after).toEqual(
      before.map((row) =>
        UNMARKED.includes(row.id)
          ? { ...row, retiredAt: REGISTERED_AT, published: false }
          : row,
      ),
    );

    // Run again: nothing is owed, so nothing changes.
    expect(await backfill().repair(connection)).toEqual({ type: "complete" });
    expect(await snapshot(transaction)).toEqual(after);
  });
});

test("a decision aliased without its mark after a completed pass is owed again", async () => {
  await withFixture(async (transaction) => {
    const connection = onlineConnection(transaction);
    expect(await backfill().repair(connection)).toEqual({ type: "complete" });
    await transaction.execute(
      sql`ALTER TABLE case_law_decision_aliases DISABLE TRIGGER case_law_decision_alias_retire`,
    );
    await alias(transaction, LIVE);
    await transaction.execute(
      sql`ALTER TABLE case_law_decision_aliases ENABLE TRIGGER case_law_decision_alias_retire`,
    );
    expect((await backfill().readCompletion(connection)).type).not.toBe(
      "complete",
    );
    expect(await backfill().repair(connection)).toEqual({ type: "complete" });
    expect(
      (await snapshot(transaction)).find(({ id }) => id === LIVE)?.retiredAt,
    ).toBe(REGISTERED_AT);
  });
});

test("a wait resumed after the rescan time walks a new lap instead of waiting", async () => {
  await withFixture(async (transaction) => {
    const connection = onlineConnection(transaction);
    const batch = createCaseLawDecisionRetirementBatch({
      rescanAfterMs: 1000,
      clock: () => 10_000,
    });
    const stepFrom = async (cursor: string) =>
      await batch({ tx: connection, size: 2, cursor, owed: "true" });
    const unmarked = async () =>
      (await snapshot(transaction)).filter(
        ({ id, retiredAt }) => UNMARKED.includes(id) && retiredAt === null,
      ).length;
    // A wait the lock timeout ended long ago, one a clock ahead of this one
    // wrote, or a cursor no clock wrote: a new lap starts, and nothing is
    // waited for or written.
    for (const cursor of [
      "wait:0",
      "wait:9000",
      "wait:10001",
      "wait:soon",
      "wait:9.5e3",
    ]) {
      expect(await stepFrom(cursor)).toEqual({
        cursor: null,
        done: false,
        value: 0,
      });
    }
    expect(await unmarked()).toBe(3);
    // A recent one waits and marks the first page.
    expect(await stepFrom("wait:9500")).toEqual({
      cursor: null,
      done: false,
      value: 2,
    });
    expect(await unmarked()).toBe(1);
  });
});

// Rows another session holds: a scratch database whose two tables carry the
// columns the pass reads, committed so a second session can lock them.
const OWED_IDS = [
  "00000000-0000-4000-8000-000000000001",
  "00000000-0000-4000-8000-000000000002",
  "00000000-0000-4000-8000-000000000003",
  "00000000-0000-4000-8000-000000000004",
] as const;
const LOCK_TEST_CANONICAL = "00000000-0000-4000-8000-00000000000c";
/** A scratch database, its fixture and seven batches, with the 5 s wait. */
const SCENE_TIMEOUT_MS = 30_000;

type HeldRowsScene = {
  /** Runs one batch in its own transaction, as the runner does. */
  step: (
    cursor: string | null,
  ) => ReturnType<typeof caseLawDecisionRetirementBatch>;
  /** One batch with a batch and lock timeout of the test's own. */
  tryStep: (
    cursor: string | null,
    options?: { batch?: PendingRowBatch; lockTimeout?: string },
  ) => Promise<
    Result<Awaited<ReturnType<typeof caseLawDecisionRetirementBatch>>, unknown>
  >;
  repairPid: number;
  holder: ReservedSQL;
  /** A second writer, for rows held only for a while. */
  briefHolder: ReservedSQL;
  observer: ReservedSQL;
  marked: () => Promise<string[]>;
};

/** The fixture's fixed ids as SQL rows; never a value from outside. */
const uuidRows = (ids: readonly string[]) =>
  ids.map((id) => `('${id}'::uuid)`).join(", ");

const withHeldRowsScene = async (
  work: (scene: HeldRowsScene) => Promise<void>,
) => {
  const databaseUrl =
    process.env["DATABASE_URL"] ??
    panic("Decision retirement lock tests require DATABASE_URL");
  await withGatedTestClients(databaseUrl, async ({ openClient }) => {
    const admin = openClient().sql;
    const name = `retirement_locks_${Bun.randomUUIDv7().replaceAll("-", "")}`;
    await admin.unsafe(`CREATE DATABASE "${name}"`);
    try {
      const url = new URL(databaseUrl);
      url.pathname = `/${name}`;
      await withGatedTestClients(
        url.toString(),
        async ({ openClient: open }) => {
          const setup = open().sql;
          await setup.unsafe(
            "CREATE TABLE public.case_law_decisions (id uuid PRIMARY KEY, retired_at timestamptz)",
          );
          await setup.unsafe(
            `CREATE TABLE public.case_law_decision_aliases (
             retired_decision_id uuid PRIMARY KEY,
             canonical_decision_id uuid NOT NULL REFERENCES public.case_law_decisions (id),
             created_at timestamptz NOT NULL)`,
          );
          await setup.unsafe(
            `INSERT INTO public.case_law_decisions (id)
             VALUES ${uuidRows([LOCK_TEST_CANONICAL, ...OWED_IDS])}`,
          );
          await setup.unsafe(
            `INSERT INTO public.case_law_decision_aliases
             SELECT id, $1::uuid, $2::timestamptz FROM (VALUES ${uuidRows(OWED_IDS)}) AS owed (id)`,
            [LOCK_TEST_CANONICAL, REGISTERED_AT],
          );
          const repair = await open().sql.reserve();
          const holder = await open().sql.reserve();
          const briefHolder = await open().sql.reserve();
          const observer = await open().sql.reserve();
          try {
            const repairPid =
              (
                await repair.unsafe<{ pid: number }[]>(
                  "SELECT pg_backend_pid() AS pid",
                )
              ).at(0)?.pid ?? panic("Missing repair session pid");
            const tx = {
              query: async (query: string, params: readonly unknown[] = []) =>
                await repair.unsafe<unknown[]>(query, [...params]),
              execute: async (
                query: string,
                params: readonly unknown[] = [],
              ) => {
                await repair.unsafe(query, [...params]);
              },
            };
            const tryStep = async (
              cursor: string | null,
              {
                batch = caseLawDecisionRetirementBatch,
                lockTimeout = "10s",
              }: { batch?: PendingRowBatch; lockTimeout?: string } = {},
            ) => {
              await repair.unsafe("BEGIN");
              await repair.unsafe(`SET LOCAL lock_timeout = '${lockTimeout}'`);
              const result = await Result.tryPromise({
                try: async () =>
                  await batch({
                    tx,
                    size: 2,
                    cursor,
                    owed: "retired_at IS NULL",
                  }),
                catch: (error) => error,
              });
              await repair.unsafe(result.isOk() ? "COMMIT" : "ROLLBACK");
              return result;
            };
            const step = async (cursor: string | null) => {
              const result = await tryStep(cursor);
              return result.isOk()
                ? result.value
                : panic("Decision retirement batch failed", result.error);
            };
            const marked = async () =>
              (
                await observer.unsafe<{ id: string }[]>(
                  "SELECT id::text AS id FROM public.case_law_decisions WHERE retired_at = $1::timestamptz ORDER BY id",
                  [REGISTERED_AT],
                )
              ).map(({ id }) => id);
            await work({
              step,
              tryStep,
              repairPid,
              holder,
              briefHolder,
              observer,
              marked,
            });
          } finally {
            // Each step ends its own transaction; a holder a failed test left
            // open ends here (outside a transaction, ROLLBACK only warns).
            await holder.unsafe("ROLLBACK");
            await briefHolder.unsafe("ROLLBACK");
            await repair.release();
            await holder.release();
            await briefHolder.release();
            await observer.release();
          }
        },
      );
    } finally {
      // The scene's clients are closed by now: its client scope drains them.
      await admin.unsafe(`DROP DATABASE "${name}"`);
    }
  });
};

const hold = async (holder: ReservedSQL, ids: readonly string[]) => {
  await holder.unsafe("BEGIN");
  await holder.unsafe(
    `SELECT id FROM public.case_law_decisions
      WHERE id IN (SELECT id FROM (VALUES ${uuidRows(ids)}) AS held (id))
        FOR UPDATE`,
  );
};

describe.skipIf(process.env["STELLA_RUN_POSTGRES_TESTS"] !== "true")(
  "rows another session holds",
  () => {
    // timeout: creates and drops a scratch database around eight batches, and allows the 5 s budget of the lock-wait observation.
    test(
      "a lap over rows writers hold whole waits only at its end, then marks them",
      async () => {
        await withHeldRowsScene(
          async ({ step, repairPid, holder, observer, marked }) => {
            const [first, second, third, fourth] = OWED_IDS;
            await hold(holder, OWED_IDS);
            // The lap passes over every held page without waiting.
            expect(await step(null)).toEqual({
              cursor: `idle:${second}`,
              done: false,
              value: 0,
            });
            expect(await step(`idle:${second}`)).toEqual({
              cursor: `idle:${fourth}`,
              done: false,
              value: 0,
            });
            expect(await marked()).toEqual([]);
            // The lap marked nothing: its end hands over to a wait, and the
            // next batch waits for the writer.
            const lapEnd = await step(`idle:${fourth}`);
            expect(lapEnd).toMatchObject({ done: false, value: 0 });
            expect(lapEnd.cursor).toMatch(/^wait:\d+$/u);
            const waiting = Result.tryPromise({
              try: async () => await step(lapEnd.cursor),
              catch: (error) => error,
            });
            // The holder lets go whether or not the wait was seen, so the
            // waiting batch always settles before the scene closes.
            const seen = await Result.tryPromise({
              try: async () =>
                await waitForExternalState({
                  description: "the repair waits for the held decisions",
                  intervalMs: 5,
                  read: async () =>
                    (
                      await observer.unsafe<{ waiting: boolean }[]>(
                        "SELECT wait_event_type = 'Lock' AS waiting FROM pg_stat_activity WHERE pid = $1",
                        [repairPid],
                      )
                    ).at(0)?.waiting === true,
                }),
              catch: (error) => error,
            });
            await holder.unsafe("COMMIT");
            const settled = await waiting;
            expect(seen.isOk() ? true : seen.error).toBe(true);
            expect(settled.isOk() ? settled.value : settled.error).toEqual({
              cursor: null,
              done: false,
              value: 2,
            });
            expect(await marked()).toEqual([first, second]);
            // A new lap marks the rest; the pass ends only on a read from the start.
            expect(await step(null)).toEqual({
              cursor: fourth,
              done: false,
              value: 2,
            });
            expect(await step(fourth)).toEqual({
              cursor: null,
              done: false,
              value: 0,
            });
            expect(await step(null)).toEqual({
              cursor: null,
              done: true,
              value: 0,
            });
            expect(await marked()).toEqual([first, second, third, fourth]);
          },
        );
      },
      SCENE_TIMEOUT_MS,
    );

    // timeout: creates and drops a scratch database around seven batches.
    test(
      "a held first page is passed over and the free page after it is marked in the same lap",
      async () => {
        await withHeldRowsScene(async ({ step, holder, marked }) => {
          const [first, second, third, fourth] = OWED_IDS;
          await hold(holder, [first, second]);
          expect(await step(null)).toEqual({
            cursor: `idle:${second}`,
            done: false,
            value: 0,
          });
          expect(await step(`idle:${second}`)).toEqual({
            cursor: fourth,
            done: false,
            value: 2,
          });
          expect(await marked()).toEqual([third, fourth]);
          // The lap marked rows, so its end starts a new lap instead of waiting.
          expect(await step(fourth)).toEqual({
            cursor: null,
            done: false,
            value: 0,
          });
          await holder.unsafe("COMMIT");
          expect(await step(null)).toEqual({
            cursor: second,
            done: false,
            value: 2,
          });
          expect(await step(second)).toEqual({
            cursor: null,
            done: false,
            value: 0,
          });
          expect(await step(null)).toEqual({
            cursor: null,
            done: true,
            value: 0,
          });
          expect(await marked()).toEqual([first, second, third, fourth]);
        });
      },
      SCENE_TIMEOUT_MS,
    );

    // timeout: creates and drops a scratch database around seven batches, one of which waits out a 100 ms lock timeout.
    test(
      "a wait the lock timeout ends is tried again only briefly, then a new lap marks the rows freed behind the held one",
      async () => {
        await withHeldRowsScene(
          async ({ step, tryStep, holder, briefHolder, marked }) => {
            const [first, second, third, fourth] = OWED_IDS;
            await hold(holder, [first]);
            await hold(briefHolder, [second, third, fourth]);
            const lapEndedAt = 1_000_000;
            const at = (now: number) =>
              createCaseLawDecisionRetirementBatch({
                rescanAfterMs: 1000,
                clock: () => now,
              });
            expect(await step(null)).toEqual({
              cursor: `idle:${second}`,
              done: false,
              value: 0,
            });
            expect(await step(`idle:${second}`)).toEqual({
              cursor: `idle:${fourth}`,
              done: false,
              value: 0,
            });
            const lapEnd = await tryStep(`idle:${fourth}`, {
              batch: at(lapEndedAt),
            });
            expect(lapEnd.isOk() ? lapEnd.value : lapEnd.error).toEqual({
              cursor: `wait:${String(lapEndedAt)}`,
              done: false,
              value: 0,
            });
            // The wait is lost to the lock timeout and rolls back whole; the
            // runner resumes from the same cursor.
            const lost = await tryStep(`wait:${String(lapEndedAt)}`, {
              batch: at(lapEndedAt + 10),
              lockTimeout: "100ms",
            });
            expect(lost.isErr() ? getPgErrorCode(lost.error) : lost.value).toBe(
              PG_ERROR.LOCK_NOT_AVAILABLE,
            );
            await briefHolder.unsafe("COMMIT");
            // Resumed past the rescan time, it walks a new lap instead of
            // waiting on the row still held, and marks the rows freed since.
            const resumed = await tryStep(`wait:${String(lapEndedAt)}`, {
              batch: at(lapEndedAt + 5000),
              lockTimeout: "100ms",
            });
            expect(resumed.isOk() ? resumed.value : resumed.error).toEqual({
              cursor: null,
              done: false,
              value: 0,
            });
            expect(await step(null)).toEqual({
              cursor: second,
              done: false,
              value: 1,
            });
            expect(await step(second)).toEqual({
              cursor: fourth,
              done: false,
              value: 2,
            });
            expect(await marked()).toEqual([second, third, fourth]);
          },
        );
      },
      SCENE_TIMEOUT_MS,
    );
  },
);
