import { panic } from "better-result";
import { type SQL, sql } from "drizzle-orm";

import { waitForExternalState } from "@stll/property-testing/external-state";

import type { GatedTestDb } from "@/api/tests/gated-test-database";

export type GatedTestTransaction = Parameters<
  Parameters<GatedTestDb["transaction"]>[0]
>[0];

/** A transaction that does its work, then stays open until it is released. */
export const holdOpen = () => {
  const pid = Promise.withResolvers<number>();
  const worked = Promise.withResolvers<undefined>();
  const release = Promise.withResolvers<undefined>();
  return {
    within: async <T>(
      tx: Pick<GatedTestTransaction, "execute">,
      work: () => Promise<T>,
    ): Promise<T> => {
      const [row] = await tx.execute<{ pid: number }>(
        sql`SELECT pg_backend_pid() AS pid`,
      );
      pid.resolve(row?.pid ?? panic("No backend pid"));
      const value = await work();
      worked.resolve(undefined);
      await release.promise;
      return value;
    },
    /** The open transaction, by the promise that ends with it. */
    opened: (done: Promise<unknown>) => ({
      done,
      pid: pid.promise,
      /** Rejects with the work, so a failed one never leaves a test waiting. */
      worked: Promise.race([worked.promise, done.then(() => undefined)]),
      finish: async () => {
        release.resolve(undefined);
        await Promise.allSettled([done]);
      },
    }),
  };
};

/** Does `work` in a transaction that stays open until it is released. */
export const openWork = (
  db: GatedTestDb,
  work: (tx: GatedTestTransaction) => Promise<unknown>,
) => {
  const { opened, within } = holdOpen();
  return opened(
    db.transaction(async (tx) => await within(tx, async () => await work(tx))),
  );
};

/** Every transaction a test holds open, released together when it ends. */
export const openWorks = () => {
  const opened: ReturnType<typeof openWork>[] = [];
  return {
    open: (...work: Parameters<typeof openWork>) => {
      const held = openWork(...work);
      opened.push(held);
      return held;
    },
    /** Releases all of them before it waits for any: one may hold another. */
    finish: async () => {
      await Promise.all(opened.map(async ({ finish }) => await finish()));
    },
  };
};

/** Lock state or a settled promise decides, never elapsed time. */
export const waitUntilWaitingOrSettled = async (
  db: GatedTestDb,
  { waits, settles }: { waits: SQL; settles: Promise<unknown> },
) => {
  await waitForExternalState({
    description: "a transaction waits for the other, or is over",
    intervalMs: 10,
    timeoutMs: 10_000,
    read: async () => {
      const [row] = await db.execute<{ waiting: boolean }>(
        sql`SELECT ${waits} AS waiting`,
      );
      return Bun.peek.status(settles) !== "pending" || row?.waiting === true;
    },
  });
};

/** Whether any session waits for the one with this pid. */
export const someoneWaitsFor = (pid: number): SQL =>
  sql`EXISTS (SELECT 1 FROM pg_stat_activity WHERE ${pid} = ANY(pg_blocking_pids(pid)))`;

/** Whether the session with this pid waits for another. */
export const isWaiting = (pid: number): SQL =>
  sql`cardinality(pg_blocking_pids(${pid})) > 0`;
