import { panic } from "better-result";
import { is, TransactionRollbackError } from "drizzle-orm";
import type { AnyRelations } from "drizzle-orm";
import { PgAsyncTransaction } from "drizzle-orm/pg-core";
import type { PgQueryResultHKT } from "drizzle-orm/pg-core";
import type { PgRemoteDatabase } from "drizzle-orm/pg-proxy";

import type { Transaction } from "@/api/db/root";
import type { ScopedDb } from "@/api/db/safe-db";
import type { IngestionScopedDb } from "@/api/db/safe-db-types";
import type {
  CreateIngestionDbOptions,
  RlsDatabase,
  RlsDatabaseMarker,
} from "@/api/db/scoped";

type TestHandle = Transaction | ScopedDb | RlsDatabase<Transaction>;

/**
 * The one place a test value is asserted into a transaction handle. The helpers
 * below own what each kind of value must be before it gets here.
 */
// oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- the explicit target type is the test cast API
function asHandle<T extends TestHandle>(raw: unknown): T;
function asHandle(raw: unknown): unknown {
  return raw;
}

/**
 * A transaction a test driver opened: Drizzle's own class, whose protected
 * member no object literal can declare. Neither a database nor a scripted
 * double is one, whatever methods it has.
 */
export type DriverTransaction = PgAsyncTransaction<
  PgQueryResultHKT,
  AnyRelations
>;

/**
 * A test driver's open transaction, typed as production's. Only the driver's
 * result types differ; the handle is the real transaction, so `SAVEPOINT`,
 * `SET LOCAL` and a rollback on error behave as they do in production. The class
 * is checked when it runs too, since a cast gets past the type.
 */
export const testTransaction = (tx: DriverTransaction): Transaction =>
  is(tx, PgAsyncTransaction)
    ? asHandle<Transaction>(tx)
    : panic("A test transaction must be one a driver opened.");

/** The calls a script answers, under whatever names the code under test uses. */
type ScriptedMembers = Record<string, unknown>;

/**
 * A scripted double typed as a transaction: an object that answers only the
 * calls the code under test makes. A database or a transaction is not one
 * (both open transactions; a transaction rolls back), so neither typechecks
 * here; code that needs SQL semantics runs on `transactionScopedDb`.
 */
export const transactionDouble = (
  double: ScriptedMembers & { transaction?: never; rollback?: never },
): Transaction => asHandle<Transaction>(double);

/**
 * A scripted double that nests work in savepoints: `transaction` runs its
 * callback on the script's own savepoint, and `rollback` aborts it by
 * throwing. No SQL runs, so it covers code that only needs the two to exist;
 * a transaction a driver opened goes through `testTransaction`.
 */
export const savepointDouble = (
  double: ScriptedMembers & {
    transaction: (
      run: (savepoint: Transaction) => Promise<unknown>,
    ) => Promise<unknown>;
    rollback: () => never;
    nestedIndex?: never;
  },
): Transaction => asHandle<Transaction>(double);

/**
 * A proxy database whose script answers every statement, typed as a
 * transaction. No server stands behind it, so there is no transaction to
 * leave and nothing to roll back; the double covers query building and row
 * mapping only. A database with a client, or a transaction, does not typecheck
 * here: those run on `transactionScopedDb`.
 */
export const scriptedProxyTransaction = (
  database: PgRemoteDatabase & { $client?: never; rollback?: never },
): Transaction => asHandle<Transaction>(database);

/**
 * A proxy database whose script answers every statement, typed as a
 * transaction that nests savepoints: each savepoint is its own handle on the
 * same script, as a driver's are, and `rollback` aborts by throwing. Like a
 * driver's transaction, every handle answers `"rollback" in`, which is how the
 * aggregate lock owner tells a transaction from a database.
 */
export const scriptedProxySavepoints = (
  database: PgRemoteDatabase & { $client?: never; rollback?: never },
): Transaction => {
  const savepoint = (): Transaction =>
    asHandle<Transaction>(
      new Proxy(database, {
        has: (target, property) =>
          property === "rollback" || Reflect.has(target, property),
        get: (target, property, receiver) => {
          if (property === "rollback") {
            return () => {
              throw new TransactionRollbackError();
            };
          }
          if (property === "transaction") {
            return async (run: (handle: Transaction) => Promise<unknown>) =>
              await run(savepoint());
          }
          return Reflect.get(target, property, receiver) as unknown;
        },
      }),
    );
  return savepoint();
};

/**
 * A scripted scoped database: a unit double that answers each scope with
 * the script's canned result in place of running the callback. The script
 * receives the callback as `never`, so it cannot call it and hand it a
 * handle; code that needs the callback run opens a real transaction with
 * `transactionScopedDb`. It is typed as `IngestionScopedDb`, which a
 * `ScopedDb` parameter also accepts.
 */
export const scopedDbDouble = (
  script: (work: never, options?: CreateIngestionDbOptions) => Promise<unknown>,
): IngestionScopedDb => asHandle<IngestionScopedDb>(script);

/**
 * A scoped database that production's own factory built on a test driver, typed
 * as production's. Only the driver's result types differ: every callback still
 * runs in the scoped transaction the factory opens. A function that hands its
 * callback a bare database, or an untyped handle, does not typecheck here.
 */
export const driverScopedDb = (
  scopedDb: <TResult>(
    run: (tx: DriverTransaction) => Promise<TResult>,
  ) => Promise<TResult>,
): ScopedDb => asHandle<ScopedDb>(scopedDb);

/**
 * The `ScopedDb` production hands its writers: every callback runs in a real
 * transaction on `database`, committed when it returns and rolled back when it
 * throws. Tests never stand the bare database in for one: outside a
 * transaction a savepoint is refused and a failed write keeps its partial
 * state, which production cannot do.
 */
export const transactionScopedDb =
  (database: {
    transaction: <TResult>(
      run: (tx: DriverTransaction) => Promise<TResult>,
    ) => Promise<TResult>;
  }): ScopedDb =>
  async (callback) =>
    await database.transaction(
      async (tx) => await callback(testTransaction(tx)),
    );

/** A row-security database on a test driver: each of its transactions is one. */
export type DriverRlsDatabase = RlsDatabaseMarker & {
  transaction: <TResult>(
    run: (tx: DriverTransaction) => Promise<TResult>,
  ) => Promise<TResult>;
};

/**
 * The test database typed as production's row-security database, for the
 * handle factories that take one (`createRootRunActor`, `createScopedDb`).
 * Every transaction they open switches to the application role. The database
 * runs the same schema, roles and policies; only its driver's transaction type
 * differs from production's.
 */
export const applicationRoleDatabase = (
  database: DriverRlsDatabase,
): RlsDatabase<Transaction> => asHandle<RlsDatabase<Transaction>>(database);

/**
 * The same database, with `between` run once before its `nth` transaction
 * opens: what another writer commits between two steps of the code under test.
 */
export const interruptedScopedDb = (
  scopedDb: ScopedDb,
  { nth, between }: { nth: number; between: () => Promise<void> },
): ScopedDb => {
  let opened = 0;
  return async (callback) => {
    opened += 1;
    if (opened === nth) {
      await between();
    }
    return await scopedDb(callback);
  };
};
