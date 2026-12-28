import { panic } from "better-result";
import { spyOn } from "bun:test";
import type { SQL } from "drizzle-orm";
import { PgAsyncTransaction } from "drizzle-orm/pg-core";

import { rootDb } from "@/api/db/root";
import { executedRows } from "@/api/lib/db/executed-rows";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import type { TestDatabase } from "@/api/tests/security/test-utils";

let ownerConnection: { mockRestore: () => void }[] = [];

const OWNER_CALLS = [
  "delete",
  "execute",
  "insert",
  "select",
  "selectDistinct",
  "transaction",
  "update",
] as const;

type TableReads = Record<
  string,
  Record<"findFirst" | "findMany", (...args: unknown[]) => unknown>
>;

/**
 * Work after a commit runs on the owner connection, detached from its write.
 * Aim that connection at the test database, or, with `null`, have it refuse
 * every call so that work ends at once.
 */
export const connectOwner = (database: typeof rootDb | null) => {
  disconnectOwner();
  ownerConnection = OWNER_CALLS.map((call) =>
    spyOn(rootDb, call).mockImplementation(
      asTestRaw((...args: unknown[]): unknown => {
        if (database === null) {
          return panic("The owner connection is down");
        }
        const answer: unknown = Reflect.apply(database[call], database, args);
        return answer;
      }),
    ),
  );
  if (database === null) {
    return;
  }
  // Reads through the query builder go past the calls above.
  const reads = asTestRaw<TableReads>(rootDb.query);
  const answers = asTestRaw<TableReads>(database.query);
  for (const table of Object.keys(reads)) {
    const from = reads[table];
    const to = answers[table];
    if (from === undefined || to === undefined) {
      panic(`${table} is missing from a database`);
    }
    for (const read of ["findFirst", "findMany"] as const) {
      ownerConnection.push(
        spyOn(from, read).mockImplementation((...args) =>
          Reflect.apply(to[read], to, args),
        ),
      );
    }
  }
};

/** The test database, answering `execute` with its rows as production does. */
export const ownerDatabaseOf = (database: TestDatabase): typeof rootDb =>
  asTestRaw(
    new Proxy(database, {
      get: (target, property): unknown => {
        if (property !== "transaction") {
          const value: unknown = Reflect.get(target, property, target);
          return typeof value === "function" ? value.bind(target) : value;
        }
        return async (run: (tx: object) => Promise<unknown>) =>
          await target.transaction(
            async (tx) =>
              await run(
                Object.assign(tx, {
                  execute: async (query: SQL) =>
                    executedRows(
                      await PgAsyncTransaction.prototype.execute.call(
                        tx,
                        query,
                      ),
                    ),
                }),
              ),
          );
      },
    }),
  );

export const disconnectOwner = () => {
  for (const call of ownerConnection.splice(0)) {
    call.mockRestore();
  }
};
