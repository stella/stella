import { panic } from "better-result";
import type { SQL } from "bun";

import { meterSqlClient } from "@/api/lib/db/meter-client";

const wrappedBegin = new WeakMap<SQL, unknown>();

/**
 * Meters every transaction on `client`: the raw results its queries return
 * count toward the request, task or job that opened it.
 *
 * Each transaction already runs in the caller's async context and its own
 * commit-effect scope: `createSqlClient` installs both (`scopeTransactions`).
 */
export const runTransactionsInCallerContext = (client: SQL): SQL => {
  if (wrappedBegin.get(client) === client.begin) {
    return client;
  }
  const begin = client.begin.bind(client);
  const meterTransaction =
    <T>(work: SQL.TransactionContextCallback<T>) =>
    async (transaction: Parameters<SQL.TransactionContextCallback<T>>[0]) =>
      await work(meterSqlClient(transaction));
  const meteredBegin = async <const T>(
    optionsOrCallback: string | SQL.TransactionContextCallback<T>,
    callback?: SQL.TransactionContextCallback<T>,
  ): Promise<SQL.ContextCallbackResult<T>> => {
    if (typeof optionsOrCallback !== "string") {
      return await begin(meterTransaction(optionsOrCallback));
    }
    if (callback === undefined) {
      return panic("begin(options) needs a transaction callback");
    }
    return await begin(optionsOrCallback, meterTransaction(callback));
  };
  Object.defineProperty(client, "begin", {
    configurable: true,
    value: meteredBegin,
  });
  wrappedBegin.set(client, meteredBegin);
  return meterSqlClient(client);
};
