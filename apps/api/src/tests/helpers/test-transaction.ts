import type { PgRemoteDatabase } from "drizzle-orm/pg-proxy";

import type { Transaction } from "@/api/db/root";
import type { ScopedDb } from "@/api/db/safe-db";
import type { IngestionScopedDb } from "@/api/db/safe-db-types";
import type {
  AnyDrizzle,
  CreateIngestionDbOptions,
  TransactionOf,
} from "@/api/db/scoped";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

/**
 * A transaction a test driver opened. A database handle is not one: only a
 * transaction can roll back, so a database passed here does not typecheck.
 */
export type DriverTransaction = { rollback: () => never };

/** A driver transaction that also runs SQL, as role-scoped helpers need. */
export type DriverSqlTransaction = DriverTransaction &
  TransactionOf<AnyDrizzle>;

/**
 * A test driver's open transaction, typed as production's. Only the driver's
 * result types differ; the handle is the real transaction, so `SAVEPOINT`,
 * `SET LOCAL` and a rollback on error behave as they do in production.
 */
export const testTransaction = <TTransaction extends DriverTransaction>(
  tx: TTransaction,
): Transaction => asTestRaw<Transaction>(tx);

/**
 * A scripted double typed as a transaction: an object that answers only the
 * calls the code under test makes. A database or a transaction is not one
 * (both open transactions; a transaction rolls back), so neither typechecks
 * here; code that needs SQL semantics runs on `transactionScopedDb`.
 */
export const transactionDouble = <
  TDouble extends object & { transaction?: never; rollback?: never },
>(
  double: TDouble,
): Transaction => asTestRaw<Transaction>(double);

/**
 * A proxy database whose script answers every statement, typed as a
 * transaction. No server stands behind it, so there is no transaction to
 * leave and nothing to roll back; the double covers query building and row
 * mapping only. A database with a client, or a transaction, does not typecheck
 * here: those run on `transactionScopedDb`.
 */
export const scriptedProxyTransaction = (
  database: PgRemoteDatabase & { $client?: never; rollback?: never },
): Transaction => asTestRaw<Transaction>(database);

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
): IngestionScopedDb => asTestRaw<IngestionScopedDb>(script);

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
