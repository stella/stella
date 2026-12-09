import { panic } from "better-result";
import type { SQL } from "bun";
import { AsyncLocalStorage } from "node:async_hooks";

import { meterSqlClient } from "@/api/lib/db/meter-client";
import { openTransactionCommitEffects } from "@/api/lib/idempotency/commit-effects";

const wrappedBegin = new WeakMap<SQL, unknown>();

/**
 * Runs every transaction callback on `client` in the async context of the
 * code that opened the transaction, and meters the raw results returned by its queries.
 *
 * Bun's pool calls a `begin` callback when a connection becomes free, in
 * whatever async context that happens: a new connection's context (no
 * request) or that of the request that released a busy one. Everything the
 * callback does then reads another request's stores: its query count, its
 * request id, its log context. Under concurrent requests a request's
 * `x-db-queries` count gains or loses the statements of the transactions it
 * waited on. Capturing the caller's context when `begin` is called and
 * restoring it around the callback keeps each statement with the request that
 * issued it. Savepoints run inside the callback, so they follow.
 *
 * Each transaction also opens its commit-effect scope here, so an effect
 * requested anywhere inside it, in whatever module the transaction handle
 * reached, waits for the COMMIT, and a rollback drops it.
 */
export const runTransactionsInCallerContext = (client: SQL): SQL => {
  if (wrappedBegin.get(client) === client.begin) {
    return client;
  }
  const begin = client.begin.bind(client);
  const beginInCallerContext = async <const T>(
    optionsOrCallback: string | SQL.TransactionContextCallback<T>,
    callback?: SQL.TransactionContextCallback<T>,
  ): Promise<SQL.ContextCallbackResult<T>> => {
    const runInCaller = AsyncLocalStorage.snapshot();
    const effects = openTransactionCommitEffects({ independent: true });
    const runTransaction =
      (work: SQL.TransactionContextCallback<T>) =>
      async (transaction: Parameters<SQL.TransactionContextCallback<T>>[0]) =>
        await runInCaller(
          async () =>
            await effects.run(
              async () => await work(meterSqlClient(transaction)),
            ),
        );
    let committed = false;
    try {
      if (typeof optionsOrCallback !== "string") {
        const result = await begin(runTransaction(optionsOrCallback));
        committed = true;
        return result;
      }
      if (callback === undefined) {
        panic("begin(options) needs a transaction callback");
      }
      const result = await begin(optionsOrCallback, runTransaction(callback));
      committed = true;
      return result;
    } finally {
      effects.settle(committed);
    }
  };
  Object.defineProperty(client, "begin", {
    configurable: true,
    value: beginInCallerContext,
  });
  wrappedBegin.set(client, beginInCallerContext);
  return meterSqlClient(client);
};
