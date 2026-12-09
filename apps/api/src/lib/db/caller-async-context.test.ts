import { panic } from "better-result";
import type { SQL } from "bun";
import { describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";

import { rejectionOf } from "@stll/property-testing/rejection";

import { createDatabase } from "@/api/db/sql-client";
import { detached } from "@/api/lib/analytics/capture";
import {
  instrumentSqlTransactionCounts,
  queryCountLogger,
  runWithQueryCounter,
} from "@/api/lib/db-query-counter";
import { runTransactionsInCallerContext } from "@/api/lib/db/caller-async-context";
import { scopeTransactions } from "@/api/lib/db/transaction-scopes";
import {
  afterCommit,
  withDeferredCommitEffects,
} from "@/api/lib/idempotency/commit-effects";
import { withGatedTestClients } from "@/api/tests/gated-test-database";

// The native begin boundary is faked; no connection is opened. Drizzle still
// owns transaction construction and invokes the native savepoint boundary.
const withTransactionClient = async (run: (client: SQL) => Promise<void>) =>
  await withGatedTestClients(
    "postgres://test:test@localhost:1/test",
    async ({ openClient }) => {
      const { sql: client } = openClient();
      Object.defineProperty(client, "begin", {
        configurable: true,
        value: async <const T>(
          optionsOrCallback: string | SQL.ContextCallback<T, SQL>,
          callback?: SQL.ContextCallback<T, SQL>,
        ) => {
          const transaction =
            typeof optionsOrCallback === "string"
              ? callback
              : optionsOrCallback;
          if (transaction === undefined) {
            panic("missing fake transaction callback");
          }
          return await transaction(client);
        },
      });
      Object.defineProperty(client, "unsafe", {
        value: async () =>
          Object.assign(Promise.resolve([]), { values: async () => [] }),
      });
      Object.defineProperty(client, "savepoint", {
        value: async <const T>(callback: SQL.ContextCallback<T, SQL>) =>
          await callback(client),
      });
      // The doubles replaced the scoped boundary, so scope them as
      // createSqlClient scopes the native one.
      const wrapped = runTransactionsInCallerContext(scopeTransactions(client));
      expect(runTransactionsInCallerContext(wrapped)).toBe(wrapped);
      await run(instrumentSqlTransactionCounts(wrapped));
    },
  );

describe("native transaction statement accounting", () => {
  for (const options of [undefined, "read only"]) {
    test(`counts transaction controls with options ${String(options)}`, async () => {
      await withTransactionClient(async (client) => {
        await runWithQueryCounter(async (counter) => {
          const query = async () => {
            queryCountLogger.logQuery("SELECT 1", []);
            return "result";
          };
          const result =
            options === undefined
              ? await client.begin(query)
              : await client.begin(options, query);
          expect(result).toBe("result");
          expect(counter.count).toBe(1);
          expect(counter.transactions).toBe(2);
          expect(counter.count + counter.transactions).toBe(3);
        });
      });
    });
  }

  test("counts rollback and propagates the original rejection", async () => {
    await withTransactionClient(async (client) => {
      await runWithQueryCounter(async (counter) => {
        expect(
          await rejectionOf(
            client.begin(async () => {
              queryCountLogger.logQuery("SELECT 1", []);
              panic("transaction rejected");
            }),
          ),
        ).toMatchObject({ message: "transaction rejected" });
        expect(counter.count).toBe(1);
        expect(counter.transactions).toBe(2);
        expect(counter.count + counter.transactions).toBe(3);
      });
    });
  });

  test("counts one native transaction around nested Drizzle savepoints", async () => {
    await withTransactionClient(async (client) => {
      const db = createDatabase({ client, logger: queryCountLogger });
      await runWithQueryCounter(async (counter) => {
        await db.transaction(async (tx) => {
          await tx.execute(sql`SELECT 1`);
          await tx.transaction(async (savepoint) => {
            await savepoint.execute(sql`SELECT 2`);
          });
        });
        expect(counter.count).toBe(2);
        expect(counter.transactions).toBe(2);
        expect(counter.count + counter.transactions).toBe(4);
      });
    });
  });
});

describe("transaction commit effects", () => {
  test("an effect requested through a handed-on transaction waits for its commit", async () => {
    await withTransactionClient(async (client) => {
      const db = createDatabase({ client });
      const ran: string[] = [];
      // A helper elsewhere that receives only the open transaction.
      const writeAndAnnounce = async (tx: Pick<typeof db, "execute">) => {
        await tx.execute(sql`SELECT 1`);
        afterCommit(() => {
          ran.push("announce");
        });
      };
      await db.transaction(async (tx) => {
        await writeAndAnnounce(tx);
        await tx.transaction(async (savepoint) => {
          await writeAndAnnounce(savepoint);
        });
        expect(ran).toEqual([]);
      });
      expect(ran).toEqual(["announce", "announce"]);
    });
  });

  test("a rolled-back transaction drops its effects", async () => {
    await withTransactionClient(async (client) => {
      const ran: string[] = [];
      expect(
        await rejectionOf(
          client.begin(async () => {
            afterCommit(() => {
              ran.push("announce");
            });
            panic("transaction rejected");
          }),
        ),
      ).toMatchObject({ message: "transaction rejected" });
      expect(ran).toEqual([]);
    });
  });

  test("a transaction inside a request receipt hands its effects to the receipt", async () => {
    await withTransactionClient(async (client) => {
      const ran: string[] = [];
      await withDeferredCommitEffects(
        async () => {
          await client.begin(async () => {
            afterCommit(() => {
              ran.push("announce");
            });
          });
          expect(ran).toEqual([]);
        },
        () => true,
      );
      expect(ran).toEqual(["announce"]);
    });
  });

  test("detached work requested in a transaction starts once it ends", async () => {
    await withTransactionClient(async (client) => {
      const started: string[] = [];
      await client.begin(async () => {
        detached(() => {
          started.push("work");
        }, "test.detached-in-transaction");
        await Promise.resolve();
        expect(started).toEqual([]);
      });
      expect(started).toEqual(["work"]);
      await rejectionOf(
        client.begin(async () => {
          detached(() => {
            started.push("after rollback");
          }, "test.detached-in-rolled-back-transaction");
          panic("transaction rejected");
        }),
      );
      expect(started).toEqual(["work", "after rollback"]);
    });
  });
});
