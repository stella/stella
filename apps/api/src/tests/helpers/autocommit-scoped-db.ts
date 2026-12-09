import type { Transaction } from "@/api/db/root";
import type { ScopedDb } from "@/api/db/safe-db";

/**
 * An autocommit test handle standing in for one transaction. Each call gives
 * a new handle over it, as each production call gets its own transaction, so
 * what one call records about its transaction (the locks it holds, its graph
 * admission) ends with that call instead of leaking into the next.
 */
export const autocommitTransaction = <Database extends object>(
  database: Database,
): Transaction =>
  // SAFETY: the test's database handle stands in for the transaction the
  // code under test expects; a handle per call keeps per-transaction state apart.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the autocommit handle is the test's transaction
  Object.create(database) as Transaction;

/**
 * A `ScopedDb` over an autocommit test handle, a new transaction handle per
 * call. Takes a getter, since tests open their handle in `beforeAll`.
 */
export const autocommitScopedDb =
  <Database extends object>(database: () => Database): ScopedDb =>
  async (callback) =>
    await callback(autocommitTransaction(database()));
