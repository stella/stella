import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";

import { deferred } from "@stll/test-kit";

import {
  POSTGRES_LOCK_SNAPSHOT_SQL,
  startLockMonitor,
} from "../../scripts/postgres-lock-diagnostics";
import {
  POSTGRES_TEST_MAINTENANCE_SQL,
  POSTGRES_TEST_MAINTENANCE_TIMEOUTS,
} from "../../scripts/postgres-test-maintenance";
import { openBoundedDatabaseObserver } from "../db/online-index-observer";
import { getPgErrorCode, PG_ERROR } from "../lib/pg-error";
import { withFreshIndicatorDatabase } from "./database-load-indicator-fixture";
import { withGatedTestClients } from "./gated-test-database";
import { waitForBlockedPid } from "./helpers/wait-for-blocked-pid";

const databaseUrl = process.env["DATABASE_URL"];
const enabled = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

describe.skipIf(!enabled)(
  "Postgres fixture maintenance and lock evidence",
  () => {
    test("bounded observers apply requested budgets and application name", async () => {
      if (!databaseUrl) {
        panic("Postgres observer test requires DATABASE_URL");
      }
      const observer = await openBoundedDatabaseObserver({
        url: databaseUrl,
        statementTimeoutMs: 1000,
        lockTimeoutMs: 100,
        applicationName: "stella_fixture_observer_test",
      });
      try {
        expect(
          (
            await observer.query(`SELECT
          current_setting('statement_timeout') AS statement_timeout,
          current_setting('lock_timeout') AS lock_timeout,
          current_setting('application_name') AS application_name`)
          ).at(0),
        ).toEqual({
          statement_timeout: "1s",
          lock_timeout: "100ms",
          application_name: "stella_fixture_observer_test",
        });
      } finally {
        await observer.release();
      }
    });
    test("fixture table maintenance is disabled without changing fresh database defaults", async () => {
      if (!databaseUrl) {
        panic("Postgres maintenance test requires DATABASE_URL");
      }
      await withFreshIndicatorDatabase(databaseUrl, async ({ client }) => {
        await client`CREATE TABLE public.fixture (id integer, payload text)`;
        await client.unsafe(POSTGRES_TEST_MAINTENANCE_SQL);
        const configured = await client<
          { reloptions: string[] | null }[]
        >`SELECT reloptions FROM pg_class WHERE oid = 'public.fixture'::regclass`;
        expect(configured.at(0)?.reloptions).toContain(
          "autovacuum_enabled=false",
        );
        const toast = await client<
          { reloptions: string[] | null }[]
        >`SELECT t.reloptions FROM pg_class c JOIN pg_class t ON t.oid = c.reltoastrelid WHERE c.oid = 'public.fixture'::regclass`;
        expect(toast.at(0)?.reloptions).toContain("autovacuum_enabled=false");
        expect(
          (await client<{ autovacuum: string }[]>`SHOW autovacuum`).at(0)
            ?.autovacuum,
        ).toBe("on");
        await withFreshIndicatorDatabase(
          databaseUrl,
          async ({ client: fresh }) => {
            await fresh`CREATE TABLE public.fixture (id integer)`;
            const defaults = await fresh<
              { reloptions: string[] | null }[]
            >`SELECT reloptions FROM pg_class WHERE oid = 'public.fixture'::regclass`;
            expect(defaults.at(0)?.reloptions).toBeNull();
            expect(
              (await fresh<{ autovacuum: string }[]>`SHOW autovacuum`).at(0)
                ?.autovacuum,
            ).toBe("on");
          },
        );
      });
    });

    test("fixture configuration waits for an active conflicting maintenance lock", async () => {
      if (!databaseUrl) {
        panic("Postgres maintenance test requires DATABASE_URL");
      }
      await withFreshIndicatorDatabase(databaseUrl, async ({ client }) => {
        await client`CREATE TABLE public.fixture (id integer)`;
        const database = (
          await client<{ name: string }[]>`SELECT current_database() AS name`
        ).at(0)?.name;
        if (typeof database !== "string") {
          panic("Expected the current PostgreSQL database name");
        }
        const url = new URL(databaseUrl);
        url.pathname = `/${database}`;
        const maintenance = await openBoundedDatabaseObserver({
          url: url.toString(),
          ...POSTGRES_TEST_MAINTENANCE_TIMEOUTS,
        });
        try {
          const acquired = deferred<number>();
          const releaseHolder = deferred();
          const maintenanceSession = (
            await maintenance.query("SELECT pg_backend_pid() AS pid")
          ).at(0);
          if (
            maintenanceSession === null ||
            typeof maintenanceSession !== "object" ||
            !("pid" in maintenanceSession) ||
            typeof maintenanceSession.pid !== "number"
          ) {
            panic("Expected the maintenance session pid");
          }
          const maintenancePid = maintenanceSession.pid;
          const holder = client.begin(async (tx) => {
            const pid = (
              await tx<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`
            ).at(0)?.pid;
            if (typeof pid !== "number") {
              panic("Expected the lock holder session pid");
            }
            await tx`LOCK TABLE public.fixture IN SHARE UPDATE EXCLUSIVE MODE`;
            acquired.resolve(pid);
            await releaseHolder.promise;
          });
          try {
            const holdingPid = await Promise.race([
              acquired.promise,
              holder.then(() =>
                panic("Lock holder ended before acquiring its lock"),
              ),
            ]);
            const configuring = Result.tryPromise(
              async () =>
                await maintenance.execute(POSTGRES_TEST_MAINTENANCE_SQL),
            );
            await waitForBlockedPid(client, {
              waitingPid: maintenancePid,
              holdingPid,
            });
            expect(releaseHolder.settled()).toBe(false);
            releaseHolder.resolve();
            const configuration = await configuring;
            if (configuration.isErr()) {
              throw configuration.error;
            }
            const configured = await client<
              { reloptions: string[] | null }[]
            >`SELECT reloptions FROM pg_class WHERE oid = 'public.fixture'::regclass`;
            expect(configured.at(0)?.reloptions).toContain(
              "autovacuum_enabled=false",
            );
          } finally {
            releaseHolder.resolve();
            await holder;
          }
        } finally {
          await maintenance.release();
        }
      });
    });

    test("a lock timeout report retains the real waiting pid and its lock owner", async () => {
      if (!databaseUrl) {
        panic("Postgres diagnostics test requires DATABASE_URL");
      }
      await withFreshIndicatorDatabase(databaseUrl, async ({ client }) => {
        await client`CREATE TABLE public.fixture (id integer)`;
        const database = (
          await client<{ name: string }[]>`SELECT current_database() AS name`
        ).at(0)?.name;
        if (typeof database !== "string") {
          panic("Expected the current PostgreSQL database name");
        }
        const url = new URL(databaseUrl);
        url.pathname = `/${database}`;
        await withGatedTestClients(url.toString(), async ({ openClient }) => {
          const observer = openClient().sql;
          const acquired = deferred<number>();
          const releaseHolder = deferred();
          const holder = client.begin(async (tx) => {
            const pid = (
              await tx<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`
            ).at(0)?.pid;
            if (pid === undefined) {
              panic("Expected the lock holder session pid");
            }
            await tx`LOCK TABLE public.fixture IN SHARE UPDATE EXCLUSIVE MODE`;
            acquired.resolve(pid);
            await releaseHolder.promise;
          });
          const holding = Promise.race([
            acquired.promise,
            holder.then(() =>
              panic("Lock holder ended before acquiring its lock"),
            ),
          ]);
          const waiting = deferred<number>();
          const waitingTransaction = holding.then(
            async () =>
              await client.begin(async (tx) => {
                const pid = (
                  await tx<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`
                ).at(0)?.pid;
                if (pid === undefined) {
                  panic("Expected the lock waiter session pid");
                }
                const lock = async () =>
                  await Result.tryPromise(async () =>
                    tx.savepoint(async (savepoint) => {
                      await savepoint`LOCK TABLE public.fixture IN ACCESS EXCLUSIVE MODE`;
                    }),
                  );
                // Keep the first wait observable until the snapshot completes.
                // The savepoint preserves the backend for the timed lock attempt.
                await tx`SET LOCAL lock_timeout = 0`;
                waiting.resolve(pid);
                const cancelled = await lock();
                await tx`SET LOCAL lock_timeout = '500ms'`;
                const timedOut = await lock();
                return { cancelled, timedOut };
              }),
          );
          try {
            const [holderPid, waiterPid] = await Promise.all([
              holding,
              Promise.race([
                waiting.promise,
                waitingTransaction.then(() =>
                  panic("Lock waiter ended before starting its wait"),
                ),
              ]),
            ]);
            await waitForBlockedPid(observer, {
              waitingPid: waiterPid,
              holdingPid: holderPid,
            });
            const captured = deferred();
            const monitor = startLockMonitor({
              capture: async () => {
                try {
                  return await observer.unsafe(POSTGRES_LOCK_SNAPSHOT_SQL);
                } finally {
                  captured.resolve();
                }
              },
              intervalMs: 10,
            });
            await captured.promise;
            const report = await monitor.stop();
            const cancellation = await observer<
              { cancelled: boolean }[]
            >`SELECT pg_cancel_backend(${waiterPid}) AS cancelled`;
            expect(cancellation.at(0)?.cancelled).toBe(true);
            const { cancelled, timedOut } = await waitingTransaction;
            expect(
              cancelled.isErr() ? getPgErrorCode(cancelled.error) : undefined,
            ).toBe(PG_ERROR.QUERY_CANCELED);
            expect(
              timedOut.isErr() ? getPgErrorCode(timedOut.error) : undefined,
            ).toBe(PG_ERROR.LOCK_NOT_AVAILABLE);
            const parsedReport: { samples: string[] } = JSON.parse(report);
            const samples: unknown[] = parsedReport.samples.map(
              (sample) => JSON.parse(sample) as unknown,
            );
            expect(
              samples.some(
                (snapshot) =>
                  typeof snapshot === "object" &&
                  snapshot !== null &&
                  "waiters" in snapshot &&
                  Array.isArray(snapshot.waiters) &&
                  snapshot.waiters.some(
                    (waiter: { pid?: unknown; blockers?: unknown }) =>
                      waiter.pid === waiterPid &&
                      Array.isArray(waiter.blockers) &&
                      waiter.blockers.includes(holderPid),
                  ),
              ),
            ).toBe(true);
            expect(report).toContain("ShareUpdateExclusiveLock");
            expect(report).toContain("AccessExclusiveLock");
            expect(report).toContain("client backend");
          } finally {
            releaseHolder.resolve();
            await Promise.all([holder, waitingTransaction]);
          }
        });
      });
    });
  },
);
