import { drizzle } from "drizzle-orm/pglite";

import { markRlsDatabase } from "@/api/db/scoped";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { allRelations } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

type ActBeforeStatementOptions = {
  /** The first statement of a transaction this holds for is preceded by
   *  `act`. */
  matches: (statement: string) => boolean;
  /** Writes through the transaction's own connection. */
  act: (database: TestDatabase) => Promise<void>;
};

/**
 * `database`, with `act` run once inside a transaction just before the first
 * statement `matches` names. PGlite holds one connection, so another
 * session's commit cannot land between two statements of a transaction; a
 * write made there is what READ COMMITTED shows the next statement of one
 * that did.
 */
export const actBeforeStatement = (
  database: TestDatabase,
  { act, matches }: ActBeforeStatementOptions,
) => {
  let acted = false;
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
            return async (run: (tx: object) => Promise<unknown>) =>
              await call([async (tx: object) => await run(intercept(tx))]);
          case "query":
            return async (statement: string, ...rest: unknown[]) => {
              if (!acted && matches(statement)) {
                acted = true;
                await act(databaseOn(target));
              }
              return await call([statement, ...rest]);
            };
          default:
            return (...args: unknown[]) => call(args);
        }
      },
    });
  return {
    acted: () => acted,
    database: databaseOn(intercept(database.$client)),
  };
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
