import { afterAll, beforeAll, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import type { createScriptBackfillRuntime } from "@/api/db/backfill-runtime";
import type { Transaction } from "@/api/db/types";
import {
  runIngestionDeletePage,
  runIngestionDeleteWalk,
} from "@/api/lib/scheduler/tasks/ingestion-delete-walk";
import {
  type SchedulerTaskContext,
  SchedulerTaskFailure,
} from "@/api/lib/scheduler/types";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { transactionScopedDb } from "@/api/tests/helpers/test-transaction";
import { createTestPglite } from "@/api/tests/pglite-test-db";

class DeleteCanceledError extends Error {
  override name = "DeleteCanceledError";
}

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof drizzle>;

beforeAll(async () => {
  client = await createTestPglite();
  db = drizzle({ client });
});

afterAll(async () => {
  await client.close();
});

/** The engine's own statement timeout error: SQLSTATE 57014 and its message. */
const timeOut = async (tx: Transaction) => {
  await tx.execute(sql`
    DO $$
    BEGIN
      RAISE EXCEPTION USING
        ERRCODE = '57014',
        MESSAGE = 'canceling statement due to statement timeout';
    END
    $$
  `);
};

const pageOptions = (
  work: Parameters<
    typeof runIngestionDeletePage<number, DeleteCanceledError>
  >[0]["work"],
) => ({
  ingestionDb: transactionScopedDb(db),
  signal: new AbortController().signal,
  laneWaitMs: 1000,
  work,
  canceled: () => new DeleteCanceledError("delete canceled"),
  isTimeout: (cause: unknown): cause is DeleteCanceledError =>
    cause instanceof DeleteCanceledError,
  failureMessage: "Test walk page failed",
});

test("a statement timeout on the delete comes back as the page's canceled error", async () => {
  const page = await runIngestionDeletePage(
    pageOptions(async (tx, deleting) => {
      await deleting(async () => {
        await timeOut(tx);
      });
      return 1;
    }),
  );
  expect(page.isErr() && page.error instanceof DeleteCanceledError).toBe(true);
});

test("a statement timeout on the audit insert after the delete fails the run", async () => {
  const runtime = asTestRaw<typeof createScriptBackfillRuntime>(() => ({
    step: async (
      work: (batch: {
        tx: unknown;
        size: number;
        cursor: string | null;
      }) => Promise<unknown>,
    ) => ({
      ...asTestRaw<object>(
        await work({ tx: undefined, size: 4, cursor: null }),
      ),
      sleepMs: 0,
    }),
    close: async () => {
      await Promise.resolve();
    },
  }));
  const stalls: string[] = [];
  const outcome = await runIngestionDeleteWalk<number>(
    asTestRaw<SchedulerTaskContext>({
      db: undefined,
      signal: new AbortController().signal,
      scheduleContinuation: () => undefined,
      dueAt: { claimedAtDate: () => new Date(0) },
    }),
    {
      createRuntime: runtime,
      name: "test-walk",
      tableName: "test_table",
      initialSize: 4,
      maxSize: 8,
      isStatementTimeout: (cause) => cause instanceof DeleteCanceledError,
      label: "Test walk",
      page: async () => {
        const page = await runIngestionDeletePage(
          pageOptions(async (tx, deleting) => {
            const deleted = await deleting(async () => {
              await tx.execute(sql`SELECT 1`);
              return 3;
            });
            // The audit insert times out after the delete went through.
            await timeOut(tx);
            return deleted;
          }),
        );
        return page.map((ran) =>
          ran.type === "deleted"
            ? { type: "stepped" as const, cursor: null, value: ran.value }
            : ran,
        );
      },
      stepped: () => true,
      stalled: (stall) => {
        stalls.push(stall);
      },
      held: () => undefined,
    },
  );
  expect(outcome.isErr()).toBe(true);
  const failure = outcome.isErr() ? outcome.error : undefined;
  expect(failure).toBeInstanceOf(SchedulerTaskFailure);
  expect(failure?.message).toBe("Test walk page failed");
  expect(failure?.cause).not.toBeInstanceOf(DeleteCanceledError);
  expect(stalls).toEqual([]);
});
