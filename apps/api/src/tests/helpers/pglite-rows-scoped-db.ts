import type { SQL } from "drizzle-orm";

import type { rootDb, Transaction } from "@/api/db/root";
import type { SafeDb, ScopedDb } from "@/api/db/safe-db";
import { readInSnapshot, withSnapshotRunner } from "@/api/db/scoped";
import type { SnapshotSafeDb } from "@/api/db/scoped";
import { executedRows } from "@/api/lib/db/executed-rows";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  type DriverTransaction,
  testTransaction,
} from "@/api/tests/helpers/test-transaction";

type ExecuteOnlyTransaction = DriverTransaction & {
  execute: (query: SQL) => PromiseLike<unknown>;
};

type PgliteScopedDb = <T>(
  fn: (tx: ExecuteOnlyTransaction) => Promise<T>,
) => Promise<T>;
type PgliteNestedTransaction = (
  run: (nested: ExecuteOnlyTransaction) => Promise<unknown>,
) => Promise<unknown>;

type PgliteDatabase = Pick<ExecuteOnlyTransaction, "execute"> & {
  transaction: PgliteNestedTransaction;
};

const isPgliteNestedTransaction = (
  value: unknown,
): value is PgliteNestedTransaction => typeof value === "function";

/**
 * A PGlite transaction handle whose `execute` answers rows, as the server
 * driver does, instead of PGlite's `{ rows }` wrapper. Other transaction
 * methods pass through unchanged, and nested transactions use the same adapter.
 */
export const executeRowsTransaction = (
  tx: ExecuteOnlyTransaction,
): Transaction =>
  testTransaction(
    new Proxy(tx, {
      get: (target, property) => {
        if (property === "execute") {
          return async (query: SQL) =>
            executedRows(await target.execute(query));
        }
        const value: unknown = Reflect.get(target, property, target);
        if (property === "transaction" && isPgliteNestedTransaction(value)) {
          return async (run: (nested: Transaction) => Promise<unknown>) => {
            const result: unknown = await Reflect.apply(value, target, [
              async (nested: ExecuteOnlyTransaction) =>
                await run(executeRowsTransaction(nested)),
            ]);
            return result;
          };
        }
        if (typeof value !== "function") {
          return value;
        }
        return (...args: readonly unknown[]) => {
          const result: unknown = Reflect.apply(value, target, args);
          return result;
        };
      },
    }),
  );

export const executeRowsScopedDb =
  (scopedDb: PgliteScopedDb): ScopedDb =>
  async <T>(fn: (tx: Transaction) => Promise<T>): Promise<T> =>
    await scopedDb(async (tx) => await fn(executeRowsTransaction(tx)));

/** SafeDb counterpart of executeRowsScopedDb, snapshot reads included. */
export const executeRowsSafeDb = (safeDb: unknown): SnapshotSafeDb => {
  const pgliteSafeDb =
    asTestRaw<SnapshotSafeDb<ExecuteOnlyTransaction>>(safeDb);
  const run: SafeDb = async (fn) =>
    await pgliteSafeDb(async (tx) => await fn(executeRowsTransaction(tx)));
  const runInSnapshot: SafeDb = async (fn) =>
    await readInSnapshot(
      pgliteSafeDb,
      async (tx) => await fn(executeRowsTransaction(tx)),
    );
  return withSnapshotRunner(run, runInSnapshot);
};

/** Adapt `execute` and transaction callbacks; the rest of the database's query
 *  API passes through. */
export const executeRowsDatabase = (database: PgliteDatabase): typeof rootDb =>
  asTestRaw<typeof rootDb>(
    new Proxy(database, {
      get: (target, property) => {
        if (property === "execute") {
          return async (query: SQL) =>
            executedRows(await target.execute(query));
        }
        const value: unknown = Reflect.get(target, property, target);
        if (property === "transaction" && isPgliteNestedTransaction(value)) {
          return async (
            run: (tx: Transaction) => Promise<unknown>,
            config: unknown,
          ): Promise<unknown> =>
            await Reflect.apply(value, target, [
              async (tx: ExecuteOnlyTransaction) =>
                await run(executeRowsTransaction(tx)),
              config,
            ]);
        }
        return typeof value === "function"
          ? (...args: readonly unknown[]): unknown =>
              Reflect.apply(value, target, args)
          : value;
      },
    }),
  );
