/**
 * The held-lock waiter count on a real server: a session counts only when it
 * waits on a lock the holder holds, never when it waits elsewhere.
 */
import { panic } from "better-result";
import { describe, expect, test } from "bun:test";

import { waitForExternalState } from "@stll/property-testing/external-state";

import { withGatedTestClients } from "@/api/tests/gated-test-database";
import { countHeldLockWaiters } from "@/api/tests/helpers/held-lock-waiters";

const databaseUrl = process.env["DATABASE_URL"];
const runPostgresTests = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

const HELD_LOCK =
  "SELECT pg_advisory_xact_lock(hashtextextended('held-lock-waiters:held', 0))";
const OTHER_LOCK =
  "SELECT pg_advisory_xact_lock(hashtextextended('held-lock-waiters:other', 0))";

if (!databaseUrl || !runPostgresTests) {
  describe.skip("held lock waiters (postgres)", () => {
    test("requires STELLA_RUN_POSTGRES_TESTS=true and DATABASE_URL", () => {
      expect(runPostgresTests && Boolean(databaseUrl)).toBe(false);
    });
  });
} else {
  describe("held lock waiters (postgres)", () => {
    test("a session waiting on another lock is not counted, one waiting on the held lock is", async () => {
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const holder = await openClient().sql.reserve();
        const otherHolder = await openClient().sql.reserve();
        const otherWaiter = openClient().sql;
        const waiter = openClient().sql;
        const onHolder = async (text: string) =>
          await holder.unsafe<unknown[]>(text);
        const otherWaiterPid =
          (
            await otherWaiter<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`
          ).at(0)?.pid ?? panic("Missing backend pid");
        let otherWait: Promise<unknown> | undefined;
        let wait: Promise<unknown> | undefined;
        await holder.unsafe("BEGIN");
        await otherHolder.unsafe("BEGIN");
        try {
          await holder.unsafe(HELD_LOCK);
          await otherHolder.unsafe(OTHER_LOCK);
          // A lock wait elsewhere on the server: the one a read of every
          // ungranted lock would take for the holder's.
          // A Bun query runs once awaited or executed; this one must run now.
          otherWait = otherWaiter.unsafe(OTHER_LOCK).execute();
          await waitForExternalState({
            description: "the other session waits on the other lock",
            read: async () =>
              (
                await holder.unsafe<{ blocked: boolean }[]>(
                  "SELECT cardinality(pg_blocking_pids($1::int)) > 0 AS blocked",
                  [otherWaiterPid],
                )
              ).at(0)?.blocked === true,
          });
          expect(await countHeldLockWaiters(onHolder)).toBe(0);
          expect(
            await countHeldLockWaiters(onHolder, { locktypes: ["advisory"] }),
          ).toBe(0);

          wait = waiter.unsafe(HELD_LOCK).execute();
          await waitForExternalState({
            description: "the waiter queues on the held lock",
            read: async () =>
              (await countHeldLockWaiters(onHolder, {
                locktypes: ["advisory"],
              })) > 0,
          });
          expect(await countHeldLockWaiters(onHolder)).toBe(1);
          // A filter that names other lock types leaves the advisory wait out.
          expect(
            await countHeldLockWaiters(onHolder, {
              locktypes: ["transactionid", "tuple"],
            }),
          ).toBe(0);
        } finally {
          await holder.unsafe("ROLLBACK");
          await otherHolder.unsafe("ROLLBACK");
          await Promise.all([otherWait, wait]);
          await holder.release();
          await otherHolder.release();
        }
      });
    });
  });
}
