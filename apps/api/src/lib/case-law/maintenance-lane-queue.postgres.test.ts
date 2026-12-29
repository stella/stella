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
import { describe, expect, spyOn, test } from "bun:test";
import { sql } from "drizzle-orm";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";
import { waitForExternalState } from "@stll/property-testing/external-state";
import { rejectionOf } from "@stll/property-testing/rejection";
import { deferred, settledWithin } from "@stll/test-kit";
import { Temporal } from "@stll/time";

import {
  createLongRunningSession,
  openMaintenanceSql,
} from "@/api/db/long-running-connection";
import { terminateReserved } from "@/api/db/sql-close";
import * as captureModule from "@/api/lib/analytics/capture";
import {
  type CaseLawScriptHandles,
  enterCaseLawMaintenanceLane,
  holdCaseLawMaintenanceLane,
  holdCaseLawMaintenanceLaneWithin,
  openMaintenanceLaneSession,
} from "@/api/lib/case-law/maintenance-lane";
import { pollAdvisoryLockInLine } from "@/api/lib/db/advisory-lock-poll";
import {
  ADVISORY_LINE_TICKET_CLASS,
  caseLawMaintenanceLaneLine,
} from "@/api/lib/db/aggregate-lock";
import {
  CASE_LAW_MAINTENANCE_LANE,
  CASE_LAW_MAINTENANCE_LANE_LINE,
} from "@/api/lib/db/case-law-maintenance-lane-key";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import { countHeldLockWaiters } from "@/api/tests/helpers/held-lock-waiters";
import { installRecordingLogger } from "@/api/tests/helpers/recording-telemetry";

const databaseUrl = process.env["DATABASE_URL"];
const runPostgresTests = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

const HOLDER_APPLICATION = "maintenance-lane-holder";
const now = () => Temporal.Now.instant().epochMilliseconds;

/** Handoffs made in a row, each to a waiter that only a signal can wake. */
const HANDOFF_SAMPLES = 8;

/** A pause that never ends by itself, so only a release signal ends it. */
const endlessPause = async (): Promise<void> => {
  await new Promise<void>(() => {
    // Never settles.
  });
};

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

/** Sessions in this database holding a line arrival ticket, by pid. */
const ticketedSessions = async (observer: SQL): Promise<number[]> =>
  (
    await observer.unsafe<{ pid: number }[]>(
      `SELECT pid FROM pg_locks
        WHERE locktype = 'advisory' AND granted AND objsubid = 1
          AND classid = $1::integer::oid
          AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
        ORDER BY pid`,
      [ADVISORY_LINE_TICKET_CLASS],
    )
  ).map(({ pid }) => pid);

/** The holder's turn in a schedule; never a waiter's name. */
const RELEASE = "release the lane";

/**
 * Poll pauses the test owns: a waiter's pause parks until the test wakes
 * it, so the order in which waiters try is the test's choice, not the
 * clock's. A waiter parks only after a refused try, so a parked waiter has
 * joined the line and drawn its ticket.
 */
const pauseDesk = () => {
  const parked = new Map<string, { resolve: () => void }>();
  let changed = deferred();
  const notify = () => {
    const current = changed;
    changed = deferred();
    current.resolve();
  };
  return {
    pauseOf: (name: string) => async () => {
      const pause = deferred();
      // Re-parked waiters go to the back, so waking the first parked one
      // in turn reaches every waiter.
      parked.delete(name);
      parked.set(name, pause);
      notify();
      await pause.promise;
    },
    parked: () => [...parked.keys()],
    wake: (name: string) => {
      const pause = parked.get(name) ?? panic(`${name} is not parked`);
      parked.delete(name);
      pause.resolve();
    },
    notify,
    /** Waits until `ready` holds, re-checking after every park or grant. */
    until: async (description: string, ready: () => boolean) => {
      while (!ready()) {
        await settledWithin(changed.promise, { description });
      }
    },
  };
};

/**
 * Waits until `count` waiters have arrived. Arrival is the ticket: the line
 * key comes first, so a gate on that key could let a later waiter draw the
 * lower ticket.
 */
const waitUntilArrived = async (observer: SQL, count: number) =>
  await waitForExternalState({
    description: `${String(count)} waiters hold an arrival ticket`,
    read: async () => (await ticketedSessions(observer)).length === count,
  });

const waitUntilQueued = async (observer: SQL) =>
  await waitUntilArrived(observer, 1);

/** An advisory key only these tests take. */
const DRAW_GATE_KEY = 7_311_204;

/**
 * A lane session whose first ticket draw stops between reading the highest
 * ticket and taking the next one, until the test opens the gate. Sessions
 * stopped there together have all read the same number.
 */
const gatedFirstDraw = (
  client: SQL,
  onDraw: (draw: { first: boolean; granted: boolean }) => void,
) => {
  let draws = 0;
  return {
    unsafe: async (statement: string, values: readonly string[] = []) => {
      if (!statement.includes("next.ticket")) {
        return await client.unsafe<Record<string, unknown>[]>(statement, [
          ...values,
        ]);
      }
      draws += 1;
      const first = draws === 1;
      // The gate's own key is a transaction lock, so it ends with the
      // statement; its length is 0 and leaves the ticket key as it was.
      const sent = first
        ? statement.replace(
            "pg_try_advisory_lock(",
            () =>
              `pg_try_advisory_lock(length(pg_advisory_xact_lock_shared(${String(DRAW_GATE_KEY)})::text) + `,
          )
        : statement;
      expect(sent !== statement).toBe(first);
      const rows = await client.unsafe<Record<string, unknown>[]>(sent, [
        ...values,
      ]);
      onDraw({ first, granted: rows.at(0)?.["granted"] === true });
      return rows;
    },
    end: async () => {
      await client.end();
    },
  };
};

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
          await waitUntilArrived(observer, 2);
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

    // timeout: the abort lands within one jittered pause (at most 1.25 s),
    // on a shared database.
    test("a stopped whole run leaves the line, and the holder keeps the lane", async () => {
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
                mode: "until-stopped",
                signal: caller.signal,
              }),
          );
          try {
            await waitUntilQueued(observer);
            caller.abort(new Error("The operator stopped the run"));
            expect((await operator).isErr()).toBe(true);
            // The run rejects as soon as its signal aborts; the leave in the
            // wait's finally lands on the server a moment later.
            await waitForExternalState({
              description: "the stopped run leaves the line",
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

    // timeout: a holder, a bounded pass whose backend is ended, and the
    // retired session's close, on a shared database.
    test("a pass whose backend dies in line, then is aborted, records the failed leave once and leaves nothing behind", async () => {
      const capture = spyOn(captureModule, "captureError");
      try {
        await withGatedTestClients(
          databaseUrl,
          async ({ openClient }) => {
            const observer = openClient().sql;
            const held = await holdCaseLawMaintenanceLane({
              sql: openClient().sql,
            });
            const caller = new AbortController();
            const stopped = new Error("The operator stopped the pass");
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
              const [waiterPid] = await waitersInLine(observer);
              await observer.unsafe("SELECT pg_terminate_backend($1)", [
                waiterPid,
              ]);
              await waitForBackendExit(
                observer,
                waiterPid ?? panic("Expected a waiter in line"),
              );
              caller.abort(stopped);
              const ended = await operator;
              // Postgres has ended the backend, but this process may not have
              // read that yet. If it has, closing the session fails with the
              // backend's own error, which the caller receives over the abort
              // (as over overran); if not, the session closes and the caller
              // receives the abort. Nothing else is right.
              const received = ended.isErr() ? ended.error.cause : null;
              expect([
                expect.objectContaining({ errno: "57P01" }),
                expect.objectContaining({ name: "AbortError", cause: stopped }),
              ]).toContainEqual(received);
              // The leave failed on the dead backend: recorded once, since
              // the caller receives a different error. The run rejects as
              // soon as its signal aborts, and the wait's leave lands a
              // moment later, so the record is awaited.
              const leaveFailures = () =>
                capture.mock.calls.filter(([, context]) =>
                  JSON.stringify(context).includes(
                    "case_law.maintenance_lane.line_failed",
                  ),
                ).length;
              await waitForExternalState({
                description: "the failed leave is recorded",
                read: async () => await Promise.resolve(leaveFailures() > 0),
              });
              // Postgres dropped the dead backend's line key and ticket.
              expect(await waitersInLine(observer)).toEqual([]);
              expect(await ticketedSessions(observer)).toEqual([]);
              expect(await lanesHeld(observer)).toBe(1);
              // Once, not once per cleanup step.
              expect(leaveFailures()).toBe(1);
            } finally {
              await held.release();
            }
            // Nothing the dead pass left keeps the next pass from the lane.
            const next = await enterCaseLawMaintenanceLane({
              mode: "bounded",
              laneWaitMs: 5000,
              workTimeoutMs: 10_000,
              signal: AbortSignal.timeout(20_000),
              ...STATEMENT_BUDGET,
              work: async () => "next ran",
            });
            expect(next).toEqual({ status: "ran", value: "next ran" });
          },
          { closeMode: "force" },
        );
      } finally {
        capture.mockRestore();
      }
    }, 30_000);

    // timeout: a holder and one reserved session that is retired halfway in.
    test("a session that took the line key but drew no ticket is retired, so it keeps no place", async () => {
      await withGatedTestClients(
        databaseUrl,
        async ({ openClient }) => {
          const observer = openClient().sql;
          const held = await holdCaseLawMaintenanceLane({
            sql: openClient().sql,
          });
          const reserved = await openClient().sql.reserve();
          const pid = await backendPid(reserved);
          const refused = new Error("The ticket statement failed");
          const captured: unknown[] = [];
          const line = caseLawMaintenanceLaneLine(
            {
              unsafe: async (statement, values) => {
                if (statement.includes("next.ticket")) {
                  // The line key is held by now; only the ticket is missing.
                  expect(await waitersInLine(observer)).toEqual([pid]);
                  throw refused;
                }
                return await reserved.unsafe(statement, values);
              },
            },
            async () => {
              await terminateReserved(reserved);
            },
          );
          const joining = await Result.tryPromise(
            async () =>
              await pollAdvisoryLockInLine({
                line,
                waitMs: null,
                now: () => Temporal.Now.instant().epochMilliseconds,
                sleep: endlessPause,
                captureLineFailure: async (failure) => {
                  captured.push(failure);
                  await Promise.resolve();
                },
              }),
          );
          // The caller receives the failure itself, so nothing is captured.
          expect(joining.isErr() ? joining.error.cause : null).toBe(refused);
          expect(captured).toEqual([]);
          await waitForBackendExit(observer, pid);
          expect(await waitersInLine(observer)).toEqual([]);
          expect(await ticketedSessions(observer)).toEqual([]);
          await held.release();
        },
        { closeMode: "force" },
      );
    }, 30_000);

    // timeout: one reserved session joins the line and is retired.
    test("a retired session leaves no line key and no ticket behind", async () => {
      await withGatedTestClients(
        databaseUrl,
        async ({ openClient }) => {
          const observer = openClient().sql;
          const reserved = await openClient().sql.reserve();
          const pid = await backendPid(reserved);
          const line = caseLawMaintenanceLaneLine(reserved, async () => {
            await terminateReserved(reserved);
          });
          expect(await line.enter()).toBe(true);
          expect(await waitersInLine(observer)).toEqual([pid]);
          expect(await ticketedSessions(observer)).toEqual([pid]);
          await line.retire();
          await waitForBackendExit(observer, pid);
          expect(await waitersInLine(observer)).toEqual([]);
          expect(await ticketedSessions(observer)).toEqual([]);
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

    test("a whole run refuses naming the holder once its wait runs out, and leaves nothing behind", async () => {
      await withGatedTestClients(
        databaseUrl,
        async ({ openClient }) => {
          const holderClient = openClient({
            connection: { application_name: HOLDER_APPLICATION },
          }).sql;
          const held = await holdCaseLawMaintenanceLane({ sql: holderClient });
          const holderPid = await backendPid(holderClient);
          const refused = await holdCaseLawMaintenanceLaneWithin({
            laneWaitMs: 1500,
            sql: openClient().sql,
          });
          expect(refused).toEqual({
            status: "busy",
            holder: expect.objectContaining({
              pid: holderPid,
              applicationName: HOLDER_APPLICATION,
            }),
          });
          await held.release();
          // The refused run kept no place in line and no lane.
          const next = await holdCaseLawMaintenanceLaneWithin({
            laneWaitMs: 1500,
            sql: openClient().sql,
          });
          if (next.status === "busy") {
            return panic("The refused run still blocks the lane");
          }
          await next.hold.release();
          return undefined;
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

    // timeout: eight handoffs, each two lane sessions and one LISTEN, on a
    // shared database; a missed signal hangs until this timeout.
    test("a waiter in line takes the lane as soon as the holder releases it, without sleeping out a pause", async () => {
      await withGatedTestClients(
        databaseUrl,
        async ({ openClient }) => {
          const observer = openClient().sql;
          for (let handoff = 0; handoff < HANDOFF_SAMPLES; handoff += 1) {
            const held = await holdCaseLawMaintenanceLane({
              sql: openClient().sql,
            });
            // Every pause of this waiter is endless: only the holder's
            // release signal (or the LISTEN acknowledgement) ends one, so a
            // missed signal never acquires at all.
            const waiting = holdCaseLawMaintenanceLane({
              sleep: endlessPause,
            });
            await waitUntilQueued(observer);
            await held.release();
            // Being granted at all is the proof, however long a loaded
            // machine takes over it.
            const waiter = await waiting;
            expect(await lanesHeld(observer)).toBe(1);
            await waiter.release();
            expect(await lanesHeld(observer)).toBe(0);
          }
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

    // timeout: opens four sessions and ends one backend on a shared database.
    test("a waiter whose session dies leaves the line by itself, and the next in order takes the lane", async () => {
      await withGatedTestClients(
        databaseUrl,
        async ({ openClient }) => {
          const observer = openClient().sql;
          const desk = pauseDesk();
          const held = await holdCaseLawMaintenanceLane({
            sql: openClient().sql,
          });
          const firstClient = openClient().sql;
          const firstPid = await backendPid(firstClient);
          const first = Result.tryPromise(
            async () =>
              await holdCaseLawMaintenanceLane({
                sql: firstClient,
                sleep: desk.pauseOf("first"),
                listen: null,
              }),
          );
          await desk.until("the first waiter parks in line", () =>
            desk.parked().includes("first"),
          );
          const secondClient = openClient().sql;
          const secondPid = await backendPid(secondClient);
          const second = holdCaseLawMaintenanceLane({
            sql: secondClient,
            sleep: desk.pauseOf("second"),
            listen: null,
          });
          await desk.until("the second waiter parks in line", () =>
            desk.parked().includes("second"),
          );
          expect(await ticketedSessions(observer)).toEqual(
            [firstPid, secondPid].toSorted((a, b) => a - b),
          );
          // Nobody calls leave for the first waiter: its backend ends, and
          // Postgres drops its line key and ticket with it.
          await observer.unsafe("SELECT pg_terminate_backend($1)", [firstPid]);
          await waitForBackendExit(observer, firstPid);
          expect(await ticketedSessions(observer)).toEqual([secondPid]);
          // Its next try runs on the backend the pool opened in its place,
          // which holds neither key, and ends the wait instead of polling on
          // without a place in line.
          desk.wake("first");
          const ended = await first;
          expect(ended.isErr() ? ended.error.cause : null).toMatchObject({
            message: expect.stringContaining("its place in line with it"),
          });
          await held.release();
          desk.wake("second");
          const secondHeld = await second;
          expect(await lanesHeld(observer)).toBe(1);
          await secondHeld.release();
          expect(await waitersInLine(observer)).toEqual([]);
          expect(await ticketedSessions(observer)).toEqual([]);
        },
        { closeMode: "force" },
      );
    }, 30_000);

    // timeout: every run opens a session per waiter on a shared database.
    test("waiters take the lane in the order they arrived", async () => {
      await withGatedTestClients(
        databaseUrl,
        async ({ openClient }) => {
          const observer = openClient().sql;
          await assertProperty(
            "waiters take the lane in the order they arrived",
            fc.asyncProperty(
              fc.record({
                arrivals: fc.shuffledSubarray(["a", "b", "c", "d"], {
                  minLength: 2,
                }),
                // Which parked waiter tries next, or whether the holder
                // lets go, one pick per step; past the end, waiters are
                // woken in turn so every run ends.
                schedule: fc.array(fc.nat({ max: 7 }), { maxLength: 24 }),
              }),
              async ({ arrivals, schedule }) => {
                await withGatedTestClients(
                  databaseUrl,
                  async ({ openClient: trialClient }) => {
                    const desk = pauseDesk();
                    const held = await holdCaseLawMaintenanceLane({
                      sql: trialClient().sql,
                    });
                    const taken: string[] = [];
                    const holding: { release: () => Promise<void> }[] = [];
                    const waiters: Promise<string>[] = [];
                    for (const name of arrivals) {
                      waiters.push(
                        holdCaseLawMaintenanceLane({
                          sql: trialClient().sql,
                          sleep: desk.pauseOf(name),
                          // The desk alone decides when each waiter tries.
                          listen: null,
                        }).then((lane) => {
                          taken.push(name);
                          holding.push(lane);
                          desk.notify();
                          return name;
                        }),
                      );
                      // Arrived: refused once, in line with its ticket.
                      await desk.until(`${name} parks in line`, () =>
                        desk.parked().includes(name),
                      );
                    }
                    holding.push(held);
                    for (
                      let step = 0;
                      taken.length < arrivals.length;
                      step += 1
                    ) {
                      await desk.until(
                        "every waiter parks or holds the lane",
                        () =>
                          desk.parked().length + taken.length ===
                          arrivals.length,
                      );
                      // Exclusive: at most one holder at any step.
                      expect(holding.length).toBeLessThanOrEqual(1);
                      const choices = [
                        ...(holding.length > 0 ? [RELEASE] : []),
                        ...desk.parked(),
                      ];
                      const pick = schedule.at(step);
                      const chosen =
                        choices.at(
                          pick === undefined ? 0 : pick % choices.length,
                        ) ?? panic("Expected a waiter or a holder");
                      const lane =
                        chosen === RELEASE ? holding.pop() : undefined;
                      if (lane) {
                        await lane.release();
                      } else {
                        desk.wake(chosen);
                      }
                    }
                    await Promise.all(
                      holding.map(async (lane) => await lane.release()),
                    );
                    expect(await Promise.all(waiters)).toEqual(arrivals);
                    expect(taken).toEqual(arrivals);
                    expect(await ticketedSessions(observer)).toEqual([]);
                  },
                  { closeMode: "force" },
                );
              },
            ),
            { numRuns: 15 },
          );
        },
        { closeMode: "force" },
      );
    }, 60_000);

    // timeout: a holder, four waiters and a gate session on a shared database.
    test("waiters that arrive at the same moment draw distinct tickets and take the lane in ticket order", async () => {
      await withGatedTestClients(
        databaseUrl,
        async ({ openClient }) => {
          const observer = openClient().sql;
          const desk = pauseDesk();
          const gateSession = await openClient().sql.reserve();
          await gateSession.unsafe("SELECT pg_advisory_lock($1::bigint)", [
            DRAW_GATE_KEY,
          ]);
          const held = await holdCaseLawMaintenanceLane({
            sql: openClient().sql,
          });
          const names = ["a", "b", "c", "d"];
          const nameOf = new Map<number, string>();
          const firstDraws: boolean[] = [];
          const taken: string[] = [];
          const holding: { release: () => Promise<void> }[] = [];
          const waiters: Promise<void>[] = [];
          for (const name of names) {
            const client = openClient().sql;
            nameOf.set(await backendPid(client), name);
            waiters.push(
              holdCaseLawMaintenanceLane({
                sql: gatedFirstDraw(client, ({ first, granted }) => {
                  if (first) {
                    firstDraws.push(granted);
                  }
                }),
                sleep: desk.pauseOf(name),
                listen: null,
              }).then((lane) => {
                taken.push(name);
                holding.push(lane);
                desk.notify();
                return undefined;
              }),
            );
          }
          await waitForExternalState({
            description: "every waiter has read the same highest ticket",
            read: async () =>
              (await countHeldLockWaiters(
                async (text): Promise<unknown> =>
                  await gateSession.unsafe(text),
                { locktypes: ["advisory"] },
              )) === names.length,
          });
          // Released by key: a released reservation keeps its session locks.
          await gateSession.unsafe("SELECT pg_advisory_unlock($1::bigint)", [
            DRAW_GATE_KEY,
          ]);
          await gateSession.release();
          await desk.until(
            "every waiter parks in line",
            () => desk.parked().length === names.length,
          );
          // All four drew the same number: one took it, three drew again.
          expect(firstDraws.toSorted((a, b) => Number(a) - Number(b))).toEqual([
            false,
            false,
            false,
            true,
          ]);
          const tickets = await observer.unsafe<
            { pid: number; ticket: number }[]
          >(
            `SELECT pid, objid::bigint::integer AS ticket FROM pg_locks
              WHERE locktype = 'advisory' AND granted AND objsubid = 1
                AND classid = $1::integer::oid
                AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
              ORDER BY objid::bigint`,
            [ADVISORY_LINE_TICKET_CLASS],
          );
          expect(new Set(tickets.map(({ ticket }) => ticket)).size).toBe(
            names.length,
          );
          const order = tickets.map(
            ({ pid }) => nameOf.get(pid) ?? panic(`Unknown waiter ${pid}`),
          );
          expect(order.toSorted()).toEqual(names);

          let lane: { release: () => Promise<void> } = held;
          for (const [turn, name] of order.entries()) {
            await lane.release();
            // Every later ticket tries the free lane first and is refused.
            for (const later of order.slice(turn + 1).toReversed()) {
              desk.wake(later);
              await desk.until(`${later} is refused and parks again`, () =>
                desk.parked().includes(later),
              );
            }
            desk.wake(name);
            await desk.until(
              `${name} takes the lane`,
              () => taken.length === turn + 1,
            );
            lane = holding.pop() ?? panic("Expected the new holder's lane");
          }
          await lane.release();
          await Promise.all(waiters);
          expect(taken).toEqual(order);
          expect(await waitersInLine(observer)).toEqual([]);
          expect(await ticketedSessions(observer)).toEqual([]);
        },
        { closeMode: "force" },
      );
    }, 30_000);

    // timeout: three holds in turn on the process's one maintenance
    // connection; a slot that is not given back hangs until this timeout.
    test("a hold on a real maintenance connection that cannot join or leave the line gives its slot back once", async () => {
      await withGatedTestClients(
        databaseUrl,
        async ({ openClient }) => {
          const observer = openClient().sql;
          for (const failing of ["next.ticket", "pg_advisory_unlock_shared"]) {
            const desk = pauseDesk();
            const held = await holdCaseLawMaintenanceLane({
              sql: openClient().sql,
            });
            const refused = new Error(`Refused: ${failing}`);
            const waiting = rejectionOf(
              holdCaseLawMaintenanceLane({
                openConnection: async () => {
                  const connection = await openMaintenanceSql(databaseUrl);
                  return {
                    unsafe: async (statement, values) => {
                      if (statement.includes(failing)) {
                        throw refused;
                      }
                      return await connection.unsafe(statement, values);
                    },
                    end: connection.end,
                  };
                },
                sleep: desk.pauseOf("waiter"),
                listen: null,
              }),
            );
            if (failing === "next.ticket") {
              // The failure itself, never a second release of the slot.
              expect(await waiting).toBe(refused);
              await held.release();
            } else {
              await desk.until("the waiter parks in line", () =>
                desk.parked().includes("waiter"),
              );
              await held.release();
              desk.wake("waiter");
              expect(await waiting).toBe(refused);
            }
            await waitForExternalState({
              description: "the retired session holds neither lane nor line",
              read: async () =>
                (await lanesHeld(observer)) === 0 &&
                (await waitersInLine(observer)).length === 0 &&
                (await ticketedSessions(observer)).length === 0,
            });
          }
          const again = await holdCaseLawMaintenanceLane({
            openConnection: async () => await openMaintenanceSql(databaseUrl),
          });
          expect(await lanesHeld(observer)).toBe(1);
          await again.release();
        },
        { closeMode: "force" },
      );
    }, 30_000);

    // timeout: five lane sessions and four LISTENs on a shared database; a
    // missed release signal hangs until this timeout.
    test("waiters woken only by release signals take the lane in the order they arrived", async () => {
      await withGatedTestClients(
        databaseUrl,
        async ({ openClient }) => {
          const observer = openClient().sql;
          const held = await holdCaseLawMaintenanceLane({
            sql: openClient().sql,
          });
          const arrivals = ["a", "b", "c", "d"];
          const taken: string[] = [];
          const waiters: Promise<string>[] = [];
          for (const [arrived, name] of arrivals.entries()) {
            waiters.push(
              // Endless pauses: only a release signal (or the LISTEN
              // acknowledgement) brings the next try.
              holdCaseLawMaintenanceLane({
                sql: openClient().sql,
                sleep: endlessPause,
              }).then(async (lane) => {
                taken.push(name);
                // Hands straight on, so every later waiter is woken by a
                // release while others still stand in line.
                await lane.release();
                return name;
              }),
            );
            await waitUntilArrived(observer, arrived + 1);
          }
          await held.release();
          expect(await Promise.all(waiters)).toEqual(arrivals);
          expect(taken).toEqual(arrivals);
          expect(await lanesHeld(observer)).toBe(0);
          expect(await ticketedSessions(observer)).toEqual([]);
        },
        { closeMode: "force" },
      );
    }, 30_000);

    // timeout: a holder, a 5 s operator pass and a later script session, on a
    // shared database.
    test("a 5 s operator pass in line runs before a script that queued after it", async () => {
      await withGatedTestClients(
        databaseUrl,
        async ({ openClient }) => {
          const observer = openClient().sql;
          const held = await holdCaseLawMaintenanceLane({
            sql: openClient().sql,
          });
          const order: string[] = [];
          // The budget of the two operator applies (refresh projections,
          // EU ECJ maintenance).
          const operator = enterCaseLawMaintenanceLane({
            mode: "bounded",
            laneWaitMs: 5000,
            workTimeoutMs: 10_000,
            signal: AbortSignal.timeout(20_000),
            ...STATEMENT_BUDGET,
            work: async () => {
              order.push("operator");
              return await Promise.resolve("operator ran");
            },
          });
          await waitUntilQueued(observer);
          const script = holdCaseLawMaintenanceLane({
            sql: openClient().sql,
          }).then(async (lane) => {
            order.push("script");
            await lane.release();
            return "script ran";
          });
          await waitUntilArrived(observer, 2);
          await held.release();
          // Both are woken by the same release; the pass arrived first.
          expect(await operator).toEqual({
            status: "ran",
            value: "operator ran",
          });
          expect(await script).toBe("script ran");
          expect(order).toEqual(["operator", "script"]);
          expect(await lanesHeld(observer)).toBe(0);
          expect(await ticketedSessions(observer)).toEqual([]);
        },
        { closeMode: "force" },
      );
    }, 30_000);
  });
}
