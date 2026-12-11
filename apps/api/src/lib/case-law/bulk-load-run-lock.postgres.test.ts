import { panic, Result } from "better-result";
import type { SQL } from "bun";
import { describe, expect, test } from "bun:test";

import { waitForExternalState } from "@stll/property-testing/external-state";
import { rejectionOf } from "@stll/property-testing/rejection";

import { withGatedTestClients } from "../../tests/gated-test-database";
import { holdCaseLawBulkLoadRun } from "../db/aggregate-lock";
import {
  assertCaseLawBulkLoadRunHeld,
  CASE_LAW_BULK_LOAD_RUNNING,
} from "./bulk-load-run-lock";

const runPostgresTests = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

const asConnection = (session: SQL) => ({
  query: async (query: string, params: readonly string[] = []) =>
    await session.unsafe<unknown[]>(query, [...params]),
});

const running = async (session: SQL) =>
  (
    await session.unsafe<{ running: boolean }[]>(
      CASE_LAW_BULK_LOAD_RUNNING.sql,
      [...CASE_LAW_BULK_LOAD_RUNNING.params],
    )
  ).at(0)?.running ?? panic("Missing running row");

describe.skipIf(!runPostgresTests)("bulk load run mark (PostgreSQL)", () => {
  test("a held mark shows a running load to every other session, and two loads share it", async () => {
    const url = process.env["DATABASE_URL"] ?? panic("DATABASE_URL required");
    await withGatedTestClients(url, async ({ openClient }) => {
      const observer = openClient().sql;
      const first = await openClient().sql.reserve();
      const second = await openClient().sql.reserve();
      try {
        expect(await running(observer)).toBe(false);
        await holdCaseLawBulkLoadRun(asConnection(first));
        expect(await running(observer)).toBe(true);
        // A second load takes the shared mark at once, beside the first.
        await holdCaseLawBulkLoadRun(asConnection(second));
        await assertCaseLawBulkLoadRunHeld(asConnection(first));
        await assertCaseLawBulkLoadRunHeld(asConnection(second));
        await first`SELECT pg_advisory_unlock_all()`;
        expect(await running(observer)).toBe(true);
        await second`SELECT pg_advisory_unlock_all()`;
        expect(await running(observer)).toBe(false);
      } finally {
        await first`SELECT pg_advisory_unlock_all()`;
        await second`SELECT pg_advisory_unlock_all()`;
        await first.release();
        await second.release();
      }
    });
  });

  test("a load whose mark session ended is stopped before it writes again", async () => {
    const url = process.env["DATABASE_URL"] ?? panic("DATABASE_URL required");
    await withGatedTestClients(url, async ({ openClient }) => {
      const observer = openClient().sql;
      const mark = await openClient().sql.reserve();
      try {
        await holdCaseLawBulkLoadRun(asConnection(mark));
        const pid =
          (await mark<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`).at(0)
            ?.pid ?? panic("Missing mark PID");
        await observer`SELECT pg_terminate_backend(${pid})`;
        await waitForExternalState({
          description: "the terminated session's mark is gone",
          read: async () => ((await running(observer)) ? undefined : true),
        });
        // A dead session cannot answer; a live one without the mark refuses.
        const dead = await Result.tryPromise(
          async () => await assertCaseLawBulkLoadRunHeld(asConnection(mark)),
        );
        expect(dead.isErr()).toBe(true);
        // Another load's mark is not this load's.
        const other = await openClient().sql.reserve();
        const unmarked = await openClient().sql.reserve();
        try {
          await holdCaseLawBulkLoadRun(asConnection(other));
          expect(
            String(
              await rejectionOf(
                assertCaseLawBulkLoadRunHeld(asConnection(unmarked)),
              ),
            ),
          ).toContain("The bulk load lost its run mark");
        } finally {
          await other`SELECT pg_advisory_unlock_all()`;
          await other.release();
          await unmarked.release();
        }
      } finally {
        await mark.release();
      }
    });
  });
});
