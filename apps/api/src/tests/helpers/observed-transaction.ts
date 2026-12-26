import type { Query, SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";

import type { Transaction } from "@/api/db/types";

/**
 * A transaction that runs `after` with each statement it has executed and the
 * number of rows it returned, in its savepoints too. A test holds the writer
 * there while a second session meets it.
 */
export const observedTransaction = (
  tx: Transaction,
  after: (statement: Query, rowCount: number) => Promise<void>,
): Transaction => {
  const dialect = new PgDialect();
  const observed = (inner: Transaction): Transaction =>
    new Proxy(inner, {
      get: (target, property) => {
        if (property === "execute") {
          return async (query: SQL) => {
            const rows = await target.execute(query);
            await after(dialect.sqlToQuery(query), rows.length);
            return rows;
          };
        }
        if (property === "transaction") {
          return async (run: (savepoint: Transaction) => Promise<unknown>) =>
            await target.transaction(
              async (savepoint) => await run(observed(savepoint)),
            );
        }
        const value: unknown = Reflect.get(target, property, target);
        if (typeof value !== "function") {
          return value;
        }
        return (...args: readonly unknown[]) => {
          const result: unknown = Reflect.apply(value, target, args);
          return result;
        };
      },
    });
  return observed(tx);
};
