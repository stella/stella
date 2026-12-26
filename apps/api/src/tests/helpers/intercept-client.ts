import { getTableName } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/pglite";

import { markRlsDatabase } from "@/api/db/scoped";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { allRelations } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

export type TransactionBound = "begin" | "commit" | "rollback";

type ClientHooks = {
  /**
   * Awaited before each statement is sent; a rejection fails the statement.
   * `connection` opens a database on the same, possibly open, transaction.
   */
  beforeStatement: (
    statement: string,
    connection: () => TestDatabase,
  ) => Promise<void> | void;
  /** `commit` and `rollback` follow the end the database reported. */
  onTransaction?: (bound: TransactionBound) => void;
};

/**
 * `database` with every statement and transaction seen on its way to PGlite,
 * whichever handle a test builds on it: scoped, safe, root or snapshot.
 */
export const interceptClient = (
  database: TestDatabase,
  { beforeStatement, onTransaction }: ClientHooks,
): TestDatabase => {
  const intercept = <TClient extends object>(client: TClient): TClient =>
    new Proxy(client, {
      get: (target, property): unknown => {
        const member: unknown = Reflect.get(target, property, target);
        if (typeof member !== "function") {
          return member;
        }
        const call = (args: readonly unknown[]): unknown =>
          Reflect.apply(member, target, args);
        switch (property) {
          case "transaction":
            return async (run: (tx: object) => Promise<unknown>) => {
              onTransaction?.("begin");
              try {
                const result = await call([
                  async (tx: object) => await run(intercept(tx)),
                ]);
                onTransaction?.("commit");
                return result;
              } catch (error) {
                onTransaction?.("rollback");
                throw error;
              }
            };
          case "query":
            return async (statement: string, ...rest: unknown[]) => {
              await beforeStatement(statement, () => databaseOn(target));
              return await call([statement, ...rest]);
            };
          default:
            return (...args: unknown[]) => call(args);
        }
      },
    });
  return databaseOn(intercept(database.$client));
};

const databaseOn = (client: object): TestDatabase =>
  asTestRaw<TestDatabase>(
    markRlsDatabase(
      drizzle({
        client: asTestRaw<TestDatabase["$client"]>(client),
        relations: allRelations,
      }),
    ),
  );

/** Matches a statement that deletes from `table`. */
export const deletesFrom = (table: PgTable) => (statement: string) =>
  statement.includes(`delete from "${getTableName(table)}"`);

/** Matches a statement that inserts into `table`. */
export const insertsInto = (table: PgTable) => (statement: string) =>
  statement.includes(`insert into "${getTableName(table)}"`);
