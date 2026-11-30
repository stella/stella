import { panic } from "better-result";
import { AsyncLocalStorage } from "node:async_hooks";

import type { RootDatabase, Transaction } from "@/api/db/types";
import { withAggregateTransaction } from "@/api/lib/db/aggregate-lock";

const adapterTransaction = new AsyncLocalStorage<Transaction>();

/**
 * The Drizzle transaction behind the Better Auth adapter transaction in
 * progress. Plugin callbacks that run inside it (SCIM reconciliation, database
 * hooks) write stella tables on this handle so their writes commit or roll
 * back with the plugin's own.
 */
export const requireAuthAdapterTransaction = (): Transaction =>
  adapterTransaction.getStore() ??
  panic("Expected to run inside a Better Auth adapter transaction");

/**
 * The database handle the Better Auth adapter is built on: every transaction
 * it opens is published to `requireAuthAdapterTransaction` for its duration.
 */
export const withPublishedAdapterTransactions = (
  database: RootDatabase,
): RootDatabase =>
  new Proxy(database, {
    get: (target, property): unknown => {
      if (property !== "transaction") {
        return Reflect.get(target, property);
      }
      const transaction = async <Value>(
        run: (tx: Transaction) => Promise<Value>,
      ): Promise<Value> =>
        await withAggregateTransaction(
          target,
          async (tx) =>
            await adapterTransaction.run(tx, async () => await run(tx)),
        );
      return transaction;
    },
  });
