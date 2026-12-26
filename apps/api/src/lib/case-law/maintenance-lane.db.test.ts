/**
 * Two sessions contend for the maintenance lane on a real Postgres: the
 * second may not start until the first releases. PGlite cannot stand in here
 * because it serves one session, and a session-level advisory lock is only
 * meaningful across sessions. The read-only door is proved the same way: a
 * write through it must be refused by the server, not by a convention.
 */
import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";

import { createTestClock, deferred, settledWithin } from "@stll/test-kit";

import {
  enterCaseLawMaintenanceLane,
  holdCaseLawMaintenanceLane,
  openCaseLawReadOnlySession,
} from "@/api/lib/case-law/maintenance-lane";
import { executedRows } from "@/api/lib/db/executed-rows";
import { getPgErrorCode, PG_ERROR } from "@/api/lib/pg-error";
import { withGatedTestClients } from "@/api/tests/gated-test-database";

const databaseUrl = process.env["DATABASE_URL"];
const runPostgresTests = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

if (!databaseUrl || !runPostgresTests) {
  describe.skip("case-law maintenance lane (postgres)", () => {
    test("requires STELLA_RUN_POSTGRES_TESTS=true and DATABASE_URL", () => {
      expect(true).toBe(true);
    });
  });
} else {
  describe("case-law maintenance lane (postgres)", () => {
    test("a second pass waits until the first releases", async () => {
      // A release ends its session; the scope closes whichever did not get
      // that far, without waiting on a lock request that is still blocked.
      await withGatedTestClients(
        databaseUrl,
        async ({ openClient }) => {
          const first = await holdCaseLawMaintenanceLane({
            sql: openClient().sql,
          });
          const clock = createTestClock();
          const refused = deferred();
          const released = deferred();
          const second = holdCaseLawMaintenanceLane({
            sql: openClient().sql,
            now: clock.monotonic,
            // It pauses only once the held lane has refused it.
            sleep: async () => {
              refused.resolve();
              await released.promise;
            },
          });
          await settledWithin(refused.promise, {
            description: "the second pass to be refused the held lane",
          });
          await clock.advance(300);
          await first.release();
          released.resolve();
          const secondHold = await second;
          expect(secondHold.waitedMs).toBe(300);
          await secondHold.release();
        },
        { closeMode: "force" },
      );
    });

    test("the periodic door skips a held lane without starting work", async () => {
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const held = await holdCaseLawMaintenanceLane({
          sql: openClient().sql,
        });
        try {
          const skipped = await enterCaseLawMaintenanceLane({
            mode: "periodic",
            signal: AbortSignal.timeout(10_000),
            statementTimeout: 5000,
            lockTimeout: 5000,
            work: async () =>
              panic("Contended maintenance work must not start"),
          });
          expect(skipped.status).toBe("busy");
        } finally {
          await held.release();
        }
      });
    });

    test("the scoped door serializes root and ingestion work on one backend and releases after failure", async () => {
      const ran = await enterCaseLawMaintenanceLane({
        mode: "periodic",
        signal: AbortSignal.timeout(10_000),
        statementTimeout: 5000,
        lockTimeout: 5000,
        work: async ({ rootDb, ingestionDb }) =>
          await Promise.all([
            rootDb.transaction(async (tx) =>
              (
                await tx.execute<{ pid: number; role: string }>(
                  sql`SELECT pg_backend_pid() AS pid, current_user AS role, pg_sleep(0.01)`,
                )
              ).at(0),
            ),
            ingestionDb(async (tx) =>
              (
                await tx.execute<{ pid: number; role: string }>(
                  sql`SELECT pg_backend_pid() AS pid, current_user AS role`,
                )
              ).at(0),
            ),
            rootDb.transaction(async (tx) =>
              (
                await tx.execute<{ pid: number; role: string }>(
                  sql`SELECT pg_backend_pid() AS pid, current_user AS role`,
                )
              ).at(0),
            ),
          ]),
      });
      if (ran.status !== "ran") {
        panic(`Expected an uncontended maintenance lane: ${ran.status}`);
      }
      const roles = ran.value;
      expect(new Set(roles.map((row) => row?.pid)).size).toBe(1);
      expect(roles.at(0)?.role).not.toBe("stella_ingestion");
      expect(roles.at(1)?.role).toBe("stella_ingestion");
      expect(roles.at(2)?.role).toBe(roles.at(0)?.role);
      const failed = await Result.tryPromise(
        async () =>
          await enterCaseLawMaintenanceLane({
            mode: "bounded",
            laneWaitMs: 5000,
            workTimeoutMs: 10_000,
            signal: AbortSignal.timeout(10_000),
            statementTimeout: 5000,
            lockTimeout: 5000,
            work: async () => panic("Deliberate fixture work failure"),
          }),
      );
      expect(failed.isErr()).toBe(true);
      expect(
        await enterCaseLawMaintenanceLane({
          mode: "periodic",
          signal: AbortSignal.timeout(10_000),
          statementTimeout: 5000,
          lockTimeout: 5000,
          work: async () => "released",
        }),
      ).toEqual({ status: "ran", value: "released" });
    });

    test("the read-only door refuses a write with 25006", async () => {
      const { rootDb, ingestionDb } = await openCaseLawReadOnlySession({
        reads: "paged",
      });
      const codes: (string | undefined)[] = [];
      for (const run of [
        async () =>
          await rootDb.execute(
            sql`UPDATE case_law_sources SET last_sync_at = now() WHERE false`,
          ),
        async () =>
          await ingestionDb(
            async (tx) =>
              await tx.execute(
                sql`UPDATE case_law_sources SET last_sync_at = now() WHERE false`,
              ),
          ),
      ]) {
        await run()
          .then(() => codes.push(undefined))
          .catch((error: unknown) => codes.push(getPgErrorCode(error)));
      }
      expect(codes).toEqual([
        PG_ERROR.READ_ONLY_SQL_TRANSACTION,
        PG_ERROR.READ_ONLY_SQL_TRANSACTION,
      ]);
    });

    test("the way a script reads decides when its statement is cut off", async () => {
      const budget = {
        laneWaitMs: 5000,
        transactionTimeoutMs: 10 * 60_000,
        idleInTransactionTimeoutMs: 5000,
        lockTimeoutMs: 1000,
      };
      const limitMs = async (
        options: Parameters<typeof openCaseLawReadOnlySession>[0],
      ) => {
        const { rootDb, ingestionDb } =
          await openCaseLawReadOnlySession(options);
        const setting = sql`SELECT setting::int AS ms FROM pg_settings WHERE name = 'statement_timeout'`;
        const root = await rootDb.execute<{ ms: number }>(setting);
        const ingestion = executedRows(
          await ingestionDb(async (tx) => await tx.execute(setting)),
        );
        expect(ingestion).toEqual(root);
        return root.at(0)?.ms;
      };
      expect(await limitMs({ reads: "paged" })).toBe(60_000);
      expect(
        await limitMs({
          reads: { listedFor: "src/scripts/replay-case-law-source.ts" },
        }),
      ).toBe(60_000);
      expect(await limitMs({ reads: "interactive" })).toBe(30_000);
      expect(
        await limitMs({
          reads: { listedFor: "src/scripts/adapter-health.ts" },
        }),
      ).toBe(240_000);
      // A script's own limit tightens its kind's and never widens it.
      for (const [statementTimeoutMs, expected] of [
        [2000, 2000],
        [120_000, 30_000],
      ] as const) {
        expect(
          await limitMs({
            reads: "interactive",
            boundedRead: { ...budget, statementTimeoutMs },
          }),
        ).toBe(expected);
      }

      const { rootDb } = await openCaseLawReadOnlySession({
        reads: "interactive",
        boundedRead: { ...budget, statementTimeoutMs: 200 },
      });
      const cut = await Result.tryPromise({
        try: async () => await rootDb.execute(sql`SELECT pg_sleep(10)`),
        catch: (cause) => getPgErrorCode(cause),
      });
      expect(cut.isErr() ? cut.error : "finished").toBe(
        PG_ERROR.QUERY_CANCELED,
      );
    });
  });
}
