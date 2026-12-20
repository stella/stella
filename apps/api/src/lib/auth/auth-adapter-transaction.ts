import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { panic } from "better-result";

import { authenticationDatabaseUrl } from "@/api/db-url";
import { databaseRelations } from "@/api/db/database-relations";
import { rootDb } from "@/api/db/root";
import { sharedPoolConnectionSettings } from "@/api/db/shared-pool-connection-settings";
import { createDatabase, createSqlClient } from "@/api/db/sql-client";
import type { RootDatabase, Transaction } from "@/api/db/types";
import { envBase } from "@/api/env-base";
import { contextStore } from "@/api/lib/async-context/context-stores";
import { AUTH_DATABASE_ADAPTER_OPTIONS } from "@/api/lib/auth-adapter-options";
import { withAggregateTransaction } from "@/api/lib/db/aggregate-lock";
import { assertDatabaseLoginPosture } from "@/api/lib/db/assert-database-login-posture";

const adapterTransaction = contextStore<Transaction>(
  "auth.adapter-transaction",
);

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

const authenticationDb =
  envBase.AUTH_DATABASE_PASSWORD === undefined
    ? undefined
    : createDatabase({
        client: createSqlClient({
          url: authenticationDatabaseUrl(
            envBase.DATABASE_URL,
            envBase.AUTH_DATABASE_PASSWORD,
          ),
          max: 2,
          maxLifetime: envBase.DATABASE_POOL_MAX_LIFETIME_S,
          idleTimeout: envBase.DATABASE_POOL_IDLE_TIMEOUT_S,
          ...sharedPoolConnectionSettings("auth"),
        }),
        relations: databaseRelations,
      });

/** SSO can create an account and open its session in the same transaction. */
export const authenticationReader = (): Pick<Transaction, "select"> =>
  adapterTransaction.getStore() ?? authenticationDb ?? rootDb;

export const assertAuthenticationLogin = async () => {
  if (envBase.AUTH_DATABASE_LOGIN !== undefined) {
    await assertDatabaseLoginPosture(
      authenticationDb ?? panic("Expected configured authentication database"),
      envBase.AUTH_DATABASE_LOGIN,
    );
  }
};

export const createAuthenticationAdapter = (defaultDatabase: RootDatabase) =>
  drizzleAdapter(
    withPublishedAdapterTransactions(authenticationDb ?? defaultDatabase),
    AUTH_DATABASE_ADAPTER_OPTIONS,
  );
