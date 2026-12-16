import { panic } from "better-result";
import type { SQL } from "bun";
import type { BunSQLDatabase } from "drizzle-orm/bun-sql/postgres";
import type { PgRemoteDatabase } from "drizzle-orm/pg-proxy";

import type { Transaction } from "@/api/db/root";
import { createScopedDb } from "@/api/db/scoped";
import { toSafeId } from "@/api/lib/branded-types";
import {
  driverScopedDb,
  savepointDouble,
  scriptedProxyTransaction,
  testTransaction,
  transactionDouble,
} from "@/api/tests/helpers/test-transaction";
import type {
  TestDatabase,
  TestDatabaseTransaction,
} from "@/api/tests/security/test-utils";

// One generic shape throughout, so only the handle's type tells them apart.
type ScopeOn<THandle> = <TResult>(
  run: (handle: THandle) => Promise<TResult>,
) => Promise<TResult>;

type Handles = {
  bunDatabase: BunSQLDatabase & { $client: SQL };
  bunTransaction: Transaction;
  database: TestDatabase;
  onBareDatabase: ScopeOn<TestDatabase>;
  onDriverTransaction: ScopeOn<TestDatabaseTransaction>;
  onUnknownHandle: ScopeOn<unknown>;
  proxyDatabase: PgRemoteDatabase;
  transaction: TestDatabaseTransaction;
};

const scriptedSavepoints = {
  rollback: (): never => panic("This compile-time check never runs"),
  transaction: async (run: (savepoint: Transaction) => Promise<unknown>) =>
    await run(transactionDouble({})),
};

const organizationId = toSafeId<"organization">("organization");

// Compile-only: this function is never invoked.
export const transactionHelperMistakes = ({
  bunDatabase,
  bunTransaction,
  database,
  onBareDatabase,
  onDriverTransaction,
  onUnknownHandle,
  proxyDatabase,
  transaction,
}: Handles) => [
  testTransaction(transaction),
  testTransaction(bunTransaction),
  // @ts-expect-error A literal with `rollback` is not a driver's transaction.
  testTransaction({ rollback: scriptedSavepoints.rollback }),
  // @ts-expect-error Nor is a double that scripts savepoints.
  testTransaction(scriptedSavepoints),
  // @ts-expect-error Nor is a double that answers calls.
  testTransaction({ execute: async () => await Promise.resolve([]) }),
  // @ts-expect-error A PGlite database opens transactions; it is not one.
  testTransaction(database),
  // @ts-expect-error A server database opens transactions; it is not one.
  testTransaction(bunDatabase),
  // @ts-expect-error A proxy database is scripted, not opened by a driver.
  testTransaction(proxyDatabase),

  transactionDouble({ execute: async () => await Promise.resolve([]) }),
  // @ts-expect-error A database is not a double.
  transactionDouble(database),
  // @ts-expect-error A driver's transaction is not a double.
  transactionDouble(transaction),
  // @ts-expect-error A double with savepoints says so by its helper.
  transactionDouble(scriptedSavepoints),

  savepointDouble(scriptedSavepoints),
  // @ts-expect-error A database is not a double.
  savepointDouble(database),
  // @ts-expect-error A driver's transaction is not a double.
  savepointDouble(transaction),
  // @ts-expect-error Savepoints need `transaction`.
  savepointDouble({ rollback: scriptedSavepoints.rollback }),

  scriptedProxyTransaction(proxyDatabase),
  // @ts-expect-error A PGlite database has a server's semantics.
  scriptedProxyTransaction(database),
  // @ts-expect-error A server database has a server's semantics.
  scriptedProxyTransaction(bunDatabase),
  // @ts-expect-error A driver's transaction has a server's semantics.
  scriptedProxyTransaction(transaction),

  driverScopedDb(createScopedDb(database, [], organizationId, null)),
  // @ts-expect-error A database is not a scope on one.
  driverScopedDb(database),
  driverScopedDb(onDriverTransaction),
  // @ts-expect-error A callback never gets the bare database.
  driverScopedDb(onBareDatabase),
  // @ts-expect-error A callback never gets a handle of unknown type.
  driverScopedDb(onUnknownHandle),
];
