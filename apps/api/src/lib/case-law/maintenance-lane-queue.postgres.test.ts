/**
 * The lane's two scoped modes on a real Postgres, across sessions: a bounded
 * operator pass waits in line within its budget, trying without blocking and
 * sleeping in the process between tries, and a periodic tick tries once and
 * skips. A session-level advisory lock is only
 * meaningful across sessions, so PGlite cannot stand in. The suite runs in its
 * own database clone (`EXCLUSIVE_SHARED_TABLE_DDL_TEST_PATHS`): another suite
 * holding the same lane would move these timings.
 */
import { panic, Result } from "better-result";
import type { SQL } from "bun";
import { describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";

import { waitForExternalState } from "@stll/property-testing/external-state";
import { Temporal } from "@stll/time";

import { createLongRunningSession } from "@/api/db/long-running-connection";
import {
  type CaseLawScriptHandles,
  enterCaseLawMaintenanceLane,
  holdCaseLawMaintenanceLane,
  openMaintenanceLaneSession,
} from "@/api/lib/case-law/maintenance-lane";
import {
  CASE_LAW_MAINTENANCE_LANE,
  CASE_LAW_MAINTENANCE_LANE_LINE,
} from "@/api/lib/db/case-law-maintenance-lane-key";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import { installRecordingLogger } from "@/api/tests/helpers/recording-telemetry";

const databaseUrl = process.env["DATABASE_URL"];
const runPostgresTests = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

const HOLDER_APPLICATION = "maintenance-lane-holder";
const now = () => Temporal.Now.instant().epochMilliseconds;

/**
 * Handoffs measured under a held line, and the bound on their median: half
 * of what a waiter sleeping out its pauses takes at the median.
 */
const HANDOFF_SAMPLES = 8;
const HANDOFF_MEDIAN_BOUND_MS = 250;

/** Statement budgets shorter than every lane wait below, so a wait they capped would fail. */
const STATEMENT_BUDGET = { statementTimeout: 500, lockTimeout: 500 } as const;

const backendPid = async (client: SQL): Promise<number> => {
  const pid = (
    await client.unsafe<{ pid: number }[]>("SELECT pg_backend_pid() AS pid")
  ).at(0)?.pid;
  return pid ?? panic("Expected the holder's backend pid");
};

/** Backends holding or waiting for one advisory key, from the catalog. */
const sessionsOnKey = async (
  observer: SQL,
  key: { domain: string; lane: string },
  granted: boolean,
): Promise<number[]> =>
  (
    await observer.unsafe<{ pid: number }[]>(
      `SELECT pid FROM pg_locks
        WHERE locktype = 'advisory' AND granted = $3
          AND classid = hashtext($1)::oid AND objid = hashtext($2)::oid AND objsubid = 2
          AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`,
      [key.domain, key.lane, granted],
    )
  ).map(({ pid }) => pid);

const lanesHeld = async (observer: SQL) =>
  (await sessionsOnKey(observer, CASE_LAW_MAINTENANCE_LANE, true)).length;
const waitersInLine = async (observer: SQL) =>
  await sessionsOnKey(observer, CASE_LAW_MAINTENANCE_LANE_LINE, true);

/**
 * What the load brakes see of the waiters: each one's activity row, which
 * must be visible (a null state would make the check pass on nothing), and
 * no backend of this database waiting inside Postgres on any advisory lock.
 */
const assertWaitersIdleInPostgres = async (observer: SQL) => {
  const waiters = await waitersInLine(observer);
  expect(waiters.length).toBeGreaterThan(0);
  const rows = await observer.unsafe<
    { pid: number; state: string | null; waitEventType: string | null }[]
  >(
    `SELECT pid, state, wait_event_type AS "waitEventType"
       FROM pg_stat_activity WHERE pid = ANY($1::integer[])`,
    [waiters],
  );
  expect(rows).toHaveLength(waiters.length);
  for (const row of rows) {
    expect(row.state).not.toBeNull();
    expect(row.waitEventType).not.toBe("Lock");
  }
  const blocked = await observer.unsafe<{ blocked: number }[]>(
    `SELECT count(*)::integer AS blocked FROM pg_stat_activity
      WHERE datname = current_database()
        AND wait_event_type = 'Lock' AND wait_event = 'advisory'`,
  );
  expect(blocked.at(0)?.blocked).toBe(0);
  expect(
    await sessionsOnKey(observer, CASE_LAW_MAINTENANCE_LANE, false),
  ).toEqual([]);
};

const waitForBackendExit = async (observer: SQL, pid: number) =>
  await waitForExternalState({
    description: "the retired writer backend exits",
    read: async () => {
      const rows: readonly unknown[] = await observer.unsafe(
        "SELECT 1 FROM pg_stat_activity WHERE pid = $1",
        [pid],
      );
      return rows.length === 0;
    },
  });

const waitUntilQueued = async (observer: SQL) =>
  await waitForExternalState({
    description: "an operator pass waits in line for the held lane",
    read: async () => (await waitersInLine(observer)).length > 0,
  });

/** One promise and the function that settles it: a gate the test opens. */
const gate = () => {
  const { promise, resolve } = Promise.withResolvers<undefined>();
  return { opened: promise, open: () => resolve(undefined) };
};

if (!databaseUrl || !runPostgresTests) {
  describe.skip("case-law maintenance lane queue (postgres)", () => {
    test("requires STELLA_RUN_POSTGRES_TESTS=true and DATABASE_URL", () => {
      expect(true).toBe(true);
    });
  });
} else {
  describe("case-law maintenance lane queue (postgres)", () => {
    test("bounded entries share one checked backend, release the lane and replace a timed-out backend", async () => {
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const observer = openClient().sql;
        const logs = installRecordingLogger();
        const checks = () =>
          logs.records.filter(
            ({ message }) => message === "startup.database_login_posture",
          ).length;
        const options = {
          ...STATEMENT_BUDGET,
          signal: AbortSignal.timeout(60_000),
        };
        const session = await openMaintenanceLaneSession(options);
        const budgets = { laneWaitMs: 2000, workTimeoutMs: 5000 };
        const inspect = async ({ rootDb }: CaseLawScriptHandles) =>
          (
            await rootDb.execute<{
              pid: number;
              app: string;
              role: string;
              budget: string;
            }>(
              sql`SELECT pg_backend_pid() AS pid, current_setting('application_name') AS app,
              current_user AS role, current_setting('statement_timeout') AS budget`,
            )
          ).at(0) ?? panic("Missing session identity");
        const enter = async () => {
          const outcome = await session.enter({ ...budgets, work: inspect });
          if (outcome.status !== "ran") {
            return panic("Expected an available lane");
          }
          return outcome;
        };
        try {
          const first = await session.enter({
            ...budgets,
            work: async (handles) => {
              const identity = await inspect(handles);
              await handles.rootDb.execute(
                sql`SET application_name = 'changed'`,
              );
              await handles.rootDb.execute(sql`SET statement_timeout = '2s'`);
              await handles.rootDb.execute(sql`SET ROLE stella_ingestion`);
              return identity;
            },
          });
          if (first.status !== "ran") {
            panic("Expected first grant");
          }
          expect(checks()).toBe(1);
          expect(await lanesHeld(observer)).toBe(0);
          const other = await enterCaseLawMaintenanceLane({
            ...options,
            mode: "periodic",
            work: inspect,
          });
          expect(other.status).toBe("ran");
          const beforeReuse = checks();
          const reused = await enter();
          expect(reused.value).toEqual(first.value);
          expect(reused.sessionOpenMs).toBe(0);
          expect(checks()).toBe(beforeReuse);
          const expired = await session.enter({
            ...budgets,
            workTimeoutMs: 50,
            work: async ({ rootDb }) =>
              await rootDb.execute(sql`SELECT pg_sleep(2)`),
          });
          expect(expired).toMatchObject({
            status: "overran",
            workTimeoutMs: 50,
          });
          await waitForBackendExit(observer, first.value.pid);
          const replacement = await enter();
          expect(replacement.value.pid).not.toBe(first.value.pid);
          expect(checks()).toBe(beforeReuse + 1);
          await session.close();
          await waitForBackendExit(observer, replacement.value.pid);
          expect((await Result.tryPromise(enter)).isErr()).toBe(true);
        } finally {
          logs.restore();
          await session.close();
        }
      });
    });

    test("a borrower leaving a transaction open gets a different backend on its next entry", async () => {
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const observer = openClient().sql;
        const signal = AbortSignal.timeout(60_000);
        const session = createLongRunningSession(STATEMENT_BUDGET);
        const identify = async () =>
          await session.run(
            signal,
            async ({ connection }) => await backendPid(connection),
          );
        try {
          const first = await identify();
          let began = false;
          const leaked = await Result.tryPromise(
            async () =>
              await session.run(signal, async ({ connection }) => {
                await connection.unsafe("BEGIN").simple();
                began = true;
              }),
          );
          expect(began).toBe(true);
          expect(leaked.isErr()).toBe(true);
          await waitForBackendExit(observer, first);
          expect(await identify()).not.toBe(first);
        } finally {
          await session.close();
        }
      });
    });

    test("a busy entry retires the checked backend before the next grant", async () => {
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const observer = openClient().sql;
        const session = await openMaintenanceLaneSession({
          ...STATEMENT_BUDGET,
          signal: AbortSignal.timeout(60_000),
        });
        const enter = async () =>
          await session.enter({
            laneWaitMs: 200,
            workTimeoutMs: 5000,
            work: async ({ rootDb }) =>
              (
                await rootDb.execute<{ pid: number }>(
                  sql`SELECT pg_backend_pid() AS pid`,
                )
              ).at(0)?.pid ?? panic("Missing writer pid"),
          });
        try {
          const first = await enter();
          if (first.status !== "ran") {
            panic("Expected first grant");
          }
          const held = await holdCaseLawMaintenanceLane({
            sql: openClient().sql,
          });
          try {
            expect((await enter()).status).toBe("busy");
            await waitForBackendExit(observer, first.value);
          } finally {
            await held.release();
          }
          const next = await enter();
          if (next.status !== "ran") {
            panic("Expected next grant");
          }
          expect(next.value).not.toBe(first.value);
        } finally {
          await session.close();
        }
      });
    });

    // timeout: five idle samples 300 ms apart, then up to one jittered try
    // (at most 1.25 s) after the release, on a shared database.
    test("a bounded operator pass queues behind a holder and runs once it releases", async () => {
      await withGatedTestClients(
        databaseUrl,
        async ({ openClient }) => {
          const observer = openClient().sql;
          const held = await holdCaseLawMaintenanceLane({
            sql: openClient().sql,
          });
          const operator = enterCaseLawMaintenanceLane({
            mode: "bounded",
            laneWaitMs: 30_000,
            workTimeoutMs: 10_000,
            signal: AbortSignal.timeout(60_000),
            ...STATEMENT_BUDGET,
            work: async () => "operator ran",
          });
          await waitUntilQueued(observer);
          // Across several of its tries, the waiter is never a backend
          // waiting inside Postgres: each poll of the wait is one sample.
          let samples = 0;
          await waitForExternalState({
            description: "five samples of the waiter across its tries",
            intervalMs: 300,
            read: async () => {
              await assertWaitersIdleInPostgres(observer);
              samples += 1;
              return samples >= 5;
            },
          });
          await held.release();
          expect(await operator).toEqual({
            status: "ran",
            value: "operator ran",
          });
          expect(await waitersInLine(observer)).toEqual([]);
        },
        { closeMode: "force" },
      );
    }, 30_000);

    // timeout: a backend termination and its exit, then up to one jittered
    // try (at most 1.25 s), on a shared database.
    test("a holder whose session dies frees the lane for the pass waiting in line", async () => {
      await withGatedTestClients(
        databaseUrl,
        async ({ openClient }) => {
          const observer = openClient().sql;
          const holderClient = openClient().sql;
          await holdCaseLawMaintenanceLane({ sql: holderClient });
          const holderPid = await backendPid(holderClient);
          const operator = enterCaseLawMaintenanceLane({
            mode: "bounded",
            laneWaitMs: 30_000,
            workTimeoutMs: 10_000,
            signal: AbortSignal.timeout(60_000),
            ...STATEMENT_BUDGET,
            work: async () => "operator ran",
          });
          await waitUntilQueued(observer);
          // Never released: the holder's backend ends, and Postgres drops
          // its session-level lock with it.
          await observer.unsafe("SELECT pg_terminate_backend($1)", [holderPid]);
          await waitForBackendExit(observer, holderPid);
          expect(await operator).toEqual({
            status: "ran",
            value: "operator ran",
          });
        },
        { closeMode: "force" },
      );
    }, 30_000);

    // timeout: two waiters each take the lane after up to one jittered try
    // (at most 1.25 s), one after the other, on a shared database.
    test("two bounded passes in line both run, one at a time, once the holder releases", async () => {
      await withGatedTestClients(
        databaseUrl,
        async ({ openClient }) => {
          const observer = openClient().sql;
          const held = await holdCaseLawMaintenanceLane({
            sql: openClient().sql,
          });
          const events: string[] = [];
          const pass = async (name: string) =>
            await enterCaseLawMaintenanceLane({
              mode: "bounded",
              laneWaitMs: 30_000,
              workTimeoutMs: 10_000,
              signal: AbortSignal.timeout(60_000),
              ...STATEMENT_BUDGET,
              work: async () => {
                events.push(`${name} in`);
                // Holds the lane across a turn of the event loop, so an
                // overlapping grant would interleave the two names.
                await Promise.resolve();
                events.push(`${name} out`);
                return name;
              },
            });
          const first = pass("a");
          const second = pass("b");
          await waitForExternalState({
            description: "both passes wait in line for the held lane",
            read: async () => (await waitersInLine(observer)).length === 2,
          });
          await assertWaitersIdleInPostgres(observer);
          await held.release();
          expect(await Promise.all([first, second])).toEqual([
            { status: "ran", value: "a" },
            { status: "ran", value: "b" },
          ]);
          // One pass at a time, in either order.
          expect([
            ["a in", "a out", "b in", "b out"],
            ["b in", "b out", "a in", "a out"],
          ]).toContainEqual(events);
          expect(await waitersInLine(observer)).toEqual([]);
        },
        { closeMode: "force" },
      );
    }, 30_000);

    // timeout: the abort lands within one jittered pause (at most 1.25 s),
    // on a shared database.
    test("an abort between two tries ends the wait and leaves the line", async () => {
      await withGatedTestClients(
        databaseUrl,
        async ({ openClient }) => {
          const observer = openClient().sql;
          const held = await holdCaseLawMaintenanceLane({
            sql: openClient().sql,
          });
          const caller = new AbortController();
          const operator = Result.tryPromise(
            async () =>
              await enterCaseLawMaintenanceLane({
                mode: "bounded",
                laneWaitMs: 30_000,
                workTimeoutMs: 10_000,
                signal: caller.signal,
                ...STATEMENT_BUDGET,
                work: async () => "operator ran",
              }),
          );
          try {
            await waitUntilQueued(observer);
            caller.abort(new Error("The operator stopped the pass"));
            expect((await operator).isErr()).toBe(true);
            // The run rejects as soon as its signal aborts; the leave in the
            // wait's finally lands on the server a moment later.
            await waitForExternalState({
              description: "the aborted pass leaves the line",
              read: async () => (await waitersInLine(observer)).length === 0,
            });
            // The holder still has the lane: the abort ended only the wait.
            expect(await lanesHeld(observer)).toBe(1);
          } finally {
            await held.release();
          }
        },
        { closeMode: "force" },
      );
    }, 30_000);

    // A pass that takes the lane again right after releasing it makes a
    // first try, and a first try is refused while anyone is in line: the
    // loop cannot overtake the waiter however tightly it loops.
    // timeout: the loop re-enters on new sessions while the waiter makes up
    // to one jittered try (at most 1.25 s), on a shared database.
    test("a pass that loops on the lane cannot starve a pass waiting in line", async () => {
      await withGatedTestClients(
        databaseUrl,
        async ({ openClient }) => {
          const observer = openClient().sql;
          const events: string[] = [];
          const inside = gate();
          const leave = gate();
          const looping = { on: true };
          let entries = 0;
          const loopWork = async () => {
            events.push("loop entered");
            entries += 1;
            if (entries === 1) {
              // The first entry holds the lane until the operator is in
              // line, so the operator's first try is refused.
              inside.open();
              await leave.opened;
            }
            return "loop ran";
          };
          // Re-enters as soon as it leaves, until the test stops it.
          const reenter = async (): Promise<void> => {
            if (!looping.on) {
              return;
            }
            await enterCaseLawMaintenanceLane({
              mode: "periodic",
              signal: AbortSignal.timeout(60_000),
              ...STATEMENT_BUDGET,
              work: loopWork,
            });
            await reenter();
          };
          const loop = reenter();
          await inside.opened;
          const operator = enterCaseLawMaintenanceLane({
            mode: "bounded",
            laneWaitMs: 10_000,
            workTimeoutMs: 10_000,
            signal: AbortSignal.timeout(60_000),
            ...STATEMENT_BUDGET,
            work: async () => {
              events.push("operator entered");
              return "operator ran";
            },
          });
          try {
            await waitUntilQueued(observer);
            events.push("operator in line");
            leave.open();
            expect(await operator).toEqual({
              status: "ran",
              value: "operator ran",
            });
          } finally {
            looping.on = false;
            leave.open();
            await loop;
          }
          // From the moment the operator was in line until it ran, the loop
          // re-entered at once and never got the lane.
          const inLineAt = events.indexOf("operator in line");
          const ranAt = events.indexOf("operator entered");
          expect(events.slice(0, inLineAt)).toEqual(["loop entered"]);
          expect(ranAt).toBeGreaterThan(inLineAt);
          expect(events.slice(inLineAt + 1, ranAt)).toEqual([]);
        },
        { closeMode: "force" },
      );
    }, 30_000);

    test("a bounded operator pass refuses naming the holder once its budget runs out", async () => {
      await withGatedTestClients(
        databaseUrl,
        async ({ openClient }) => {
          const holderClient = openClient({
            connection: { application_name: HOLDER_APPLICATION },
          }).sql;
          const held = await holdCaseLawMaintenanceLane({ sql: holderClient });
          try {
            const holderPid = await backendPid(holderClient);
            const startedAt = now();
            const refused = await enterCaseLawMaintenanceLane({
              mode: "bounded",
              laneWaitMs: 1500,
              workTimeoutMs: 10_000,
              signal: AbortSignal.timeout(60_000),
              ...STATEMENT_BUDGET,
              work: async () =>
                panic("Work must not start while the lane is held"),
            });
            expect(now() - startedAt).toBeGreaterThanOrEqual(1400);
            expect(refused).toEqual({
              status: "busy",
              holder: expect.objectContaining({
                pid: holderPid,
                applicationName: HOLDER_APPLICATION,
              }),
            });
          } finally {
            await held.release();
          }
        },
        { closeMode: "force" },
      );
    });

    test("a bounded pass's work budget starts at the grant and ends work that outlives it as overran", async () => {
      await withGatedTestClients(
        databaseUrl,
        async ({ openClient }) => {
          const observer = openClient().sql;
          const startedAt = now();
          const outcome = await enterCaseLawMaintenanceLane({
            mode: "bounded",
            laneWaitMs: 30_000,
            workTimeoutMs: 300,
            signal: AbortSignal.timeout(60_000),
            statementTimeout: 30_000,
            lockTimeout: 30_000,
            work: async ({ rootDb }) =>
              await rootDb.execute(sql`SELECT pg_sleep(20)`),
          });
          expect(outcome).toEqual({ status: "overran", workTimeoutMs: 300 });
          expect(now() - startedAt).toBeLessThan(15_000);
          // The overrun session ended, and the lane with it.
          await waitForExternalState({
            description: "the overrun pass's session lets the lane go",
            read: async () => (await lanesHeld(observer)) === 0,
          });
        },
        { closeMode: "force" },
      );
    });

    // timeout: eight handoffs, each one holder session and one queued pass,
    // on a shared database.
    test("a pass in line takes the lane as soon as the holder releases it, without sleeping out a pause", async () => {
      await withGatedTestClients(
        databaseUrl,
        async ({ openClient }) => {
          const observer = openClient().sql;
          const handoffs: number[] = [];
          for (let handoff = 0; handoff < HANDOFF_SAMPLES; handoff += 1) {
            const held = await holdCaseLawMaintenanceLane({
              sql: openClient().sql,
            });
            const operator = enterCaseLawMaintenanceLane({
              mode: "bounded",
              laneWaitMs: 30_000,
              workTimeoutMs: 10_000,
              signal: AbortSignal.timeout(60_000),
              ...STATEMENT_BUDGET,
              work: async () => await Promise.resolve(now()),
            });
            await waitUntilQueued(observer);
            const releasedAt = now();
            await held.release();
            const outcome = await operator;
            if (outcome.status !== "ran") {
              panic(`Expected the queued pass to run: ${outcome.status}`);
            }
            handoffs.push(outcome.value - releasedAt);
          }
          // A poll pause is 750 to 1250 ms and the release lands anywhere in
          // it, so a waiter sleeping it out hands off in about half a pause
          // at the median. The median, not every sample, so one stalled
          // round trip on a loaded host does not decide.
          const median =
            handoffs.toSorted((a, b) => a - b).at(HANDOFF_SAMPLES / 2) ??
            panic("Expected every handoff to be measured");
          expect(median).toBeLessThan(HANDOFF_MEDIAN_BOUND_MS);
        },
        { closeMode: "force" },
      );
    }, 60_000);

    // timeout: eight lane entries, each on a new session, plus the waiting
    // pass's next real-clock try (up to 1.25 s) before it takes the freed lane.
    test("a periodic tick skips a held lane and never takes it ahead of a queued operator pass", async () => {
      await withGatedTestClients(
        databaseUrl,
        async ({ openClient }) => {
          const observer = openClient().sql;
          const holderClient = openClient().sql;
          const held = await holdCaseLawMaintenanceLane({ sql: holderClient });
          const holderPid = await backendPid(holderClient);
          const tick = async () =>
            await enterCaseLawMaintenanceLane({
              mode: "periodic",
              signal: AbortSignal.timeout(60_000),
              ...STATEMENT_BUDGET,
              work: async () => "tick ran",
            });

          expect(await tick()).toEqual({
            status: "busy",
            holder: expect.objectContaining({ pid: holderPid }),
          });

          const working = gate();
          const finish = gate();
          const operator = enterCaseLawMaintenanceLane({
            mode: "bounded",
            laneWaitMs: 30_000,
            workTimeoutMs: 10_000,
            signal: AbortSignal.timeout(60_000),
            ...STATEMENT_BUDGET,
            work: async () => {
              working.open();
              await finish.opened;
              return "operator ran";
            },
          });
          await waitUntilQueued(observer);
          expect((await tick()).status).toBe("busy");

          // The release hands the lane to the queued pass, never to a tick
          // that arrives after it.
          await held.release();
          const afterRelease = await tick();
          await working.opened;
          finish.open();
          expect(await operator).toEqual({
            status: "ran",
            value: "operator ran",
          });
          expect(afterRelease).toMatchObject({ status: "busy" });
          expect(afterRelease).not.toMatchObject({
            holder: { pid: holderPid },
          });
          // The operator's session ends on return; the server drops its lock
          // once that backend has gone, which this process does not observe.
          await waitForExternalState({
            description: "the operator pass's session has left the lane",
            read: async () => (await lanesHeld(observer)) === 0,
          });
          expect(await tick()).toEqual({ status: "ran", value: "tick ran" });
        },
        { closeMode: "force" },
      );
    }, 30_000);
  });
}
