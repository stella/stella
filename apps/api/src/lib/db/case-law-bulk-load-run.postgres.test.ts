import { panic, Result } from "better-result";
import type { SQL } from "bun";
import { describe, expect, test } from "bun:test";

import { waitForExternalState } from "@stll/property-testing/external-state";
import { rejectionOf } from "@stll/property-testing/rejection";

import type { OnlineMigrationConnection } from "../../db/online-migration-connection";
import { withGatedTestClients } from "../../tests/gated-test-database";
import {
  releaseCaseLawBulkLoadFence,
  tryFenceCaseLawBulkLoads,
  tryHoldCaseLawBulkLoadRun,
} from "./aggregate-lock";
import { assertCaseLawBulkLoadRunHeld } from "./case-law-bulk-load-run";

const runPostgresTests = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

const asConnection = (
  session: SQL,
): Pick<OnlineMigrationConnection, "query"> => ({
  query: async (query, params = []) => [
    ...(await session.unsafe<unknown[]>(query, [...params])),
  ],
});

const unlockAll = async (session: SQL) => {
  await session`SELECT pg_advisory_unlock_all()`;
};

describe.skipIf(!runPostgresTests)("bulk load run mark (PostgreSQL)", () => {
  test("loads share the mark, a fence excludes them, and each side waits for neither", async () => {
    const url = process.env["DATABASE_URL"] ?? panic("DATABASE_URL required");
    await withGatedTestClients(url, async ({ openClient }) => {
      const first = await openClient().sql.reserve();
      const second = await openClient().sql.reserve();
      const rebuild = await openClient().sql.reserve();
      try {
        expect(await tryHoldCaseLawBulkLoadRun(asConnection(first))).toBe(true);
        expect(await tryHoldCaseLawBulkLoadRun(asConnection(second))).toBe(
          true,
        );
        await assertCaseLawBulkLoadRunHeld(asConnection(first));
        await assertCaseLawBulkLoadRunHeld(asConnection(second));
        // A rebuild never starts beside a load, whichever load it is.
        expect(await tryFenceCaseLawBulkLoads(asConnection(rebuild))).toBe(
          false,
        );
        await unlockAll(first);
        expect(await tryFenceCaseLawBulkLoads(asConnection(rebuild))).toBe(
          false,
        );
        await unlockAll(second);
        expect(await tryFenceCaseLawBulkLoads(asConnection(rebuild))).toBe(
          true,
        );
        // A load never starts beside a rebuild.
        expect(await tryHoldCaseLawBulkLoadRun(asConnection(first))).toBe(
          false,
        );
        await releaseCaseLawBulkLoadFence(asConnection(rebuild));
        expect(await tryHoldCaseLawBulkLoadRun(asConnection(first))).toBe(true);
        // Releasing a fence the session does not hold is a defect, not a no-op.
        expect(
          String(
            await rejectionOf(
              releaseCaseLawBulkLoadFence(asConnection(rebuild)),
            ),
          ),
        ).toContain("The bulk load fence was not held at release");
      } finally {
        await unlockAll(first);
        await unlockAll(second);
        await unlockAll(rebuild);
        await first.release();
        await second.release();
        await rebuild.release();
      }
    });
  });

  test("a load whose mark session ended is stopped before it writes again", async () => {
    const url = process.env["DATABASE_URL"] ?? panic("DATABASE_URL required");
    await withGatedTestClients(url, async ({ openClient }) => {
      const observer = openClient().sql;
      const mark = await openClient().sql.reserve();
      try {
        expect(await tryHoldCaseLawBulkLoadRun(asConnection(mark))).toBe(true);
        const pid =
          (await mark<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`).at(0)
            ?.pid ?? panic("Missing mark PID");
        await observer`SELECT pg_terminate_backend(${pid})`;
        const fence = await observer.reserve();
        try {
          await waitForExternalState({
            description: "the terminated session's mark is gone",
            read: async () =>
              (await tryFenceCaseLawBulkLoads(asConnection(fence))) ||
              undefined,
          });
          await releaseCaseLawBulkLoadFence(asConnection(fence));
        } finally {
          await fence.release();
        }
        // A dead session cannot answer; a live one without the mark refuses,
        // even while another load holds its own.
        const dead = await Result.tryPromise(
          async () => await assertCaseLawBulkLoadRunHeld(asConnection(mark)),
        );
        expect(dead.isErr()).toBe(true);
        const other = await openClient().sql.reserve();
        const unmarked = await openClient().sql.reserve();
        try {
          expect(await tryHoldCaseLawBulkLoadRun(asConnection(other))).toBe(
            true,
          );
          expect(
            String(
              await rejectionOf(
                assertCaseLawBulkLoadRunHeld(asConnection(unmarked)),
              ),
            ),
          ).toContain("The bulk load lost its run mark");
          // A rebuild's exclusive fence on a session is not a load's mark.
          await unlockAll(other);
          expect(await tryFenceCaseLawBulkLoads(asConnection(unmarked))).toBe(
            true,
          );
          expect(
            String(
              await rejectionOf(
                assertCaseLawBulkLoadRunHeld(asConnection(unmarked)),
              ),
            ),
          ).toContain("The bulk load lost its run mark");
        } finally {
          await unlockAll(other);
          await unlockAll(unmarked);
          await other.release();
          await unmarked.release();
        }
      } finally {
        await mark.release();
      }
    });
  });
});
