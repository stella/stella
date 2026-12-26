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
  beforeStatement?: (
    statement: string,
    connection: () => TestDatabase,
  ) => Promise<void> | void;
  /** Called once the database answered a statement; a failed one is left out. */
  onStatement?: (statement: string) => void;
  /** `commit` and `rollback` follow the end the database reported. */
  onTransaction?: (bound: TransactionBound) => void;
};

type Schedule = (work: () => Promise<unknown>) => Promise<unknown>;

/**
 * `database` with every statement and transaction Drizzle sends to PGlite
 * seen, whichever handle a test builds on it: scoped, safe, root or snapshot.
 *
 * What is sent outside a transaction waits its turn here, as PGlite's only
 * connection makes it wait: it is seen when it runs, after an open transaction
 * ended, and never as a part of it.
 */
export const interceptClient = (
  database: TestDatabase,
  { beforeStatement, onStatement, onTransaction }: ClientHooks,
): TestDatabase => {
  let lastTurn: Promise<unknown> = Promise.resolve();
  const inTurn: Schedule = async (work) => {
    const turn = lastTurn.then(work);
    lastTurn = Promise.allSettled([turn]);
    return await turn;
  };
  const intercept = <TClient extends object>(
    client: TClient,
    schedule: Schedule,
  ): TClient =>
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
            return async (run: (tx: object) => Promise<unknown>) =>
              await schedule(async () => {
                onTransaction?.("begin");
                try {
                  const result = await call([
                    async (tx: object) =>
                      await run(intercept(tx, async (work) => await work())),
                  ]);
                  onTransaction?.("commit");
                  return result;
                } catch (error) {
                  onTransaction?.("rollback");
                  throw error;
                }
              });
          case "query":
            return async (statement: string, ...rest: unknown[]) =>
              await schedule(async () => {
                await beforeStatement?.(statement, () => databaseOn(target));
                const answer = await call([statement, ...rest]);
                onStatement?.(statement);
                return answer;
              });
          default:
            return (...args: unknown[]) => call(args);
        }
      },
    });
  return databaseOn(intercept(database.$client, inTurn));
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
