import type { ScopedDb } from "@/api/db/safe-db-types";
import type { Transaction } from "@/api/db/types";

/**
 * A `ScopedDb` over an autocommit test handle. Each call gets its own handle
 * over it, as each production call gets its own transaction, so what one
 * call records about its transaction (the locks it holds, its graph
 * admission) ends with that call instead of leaking into the next.
 */
export const autocommitScopedDb =
  (database: () => object): ScopedDb =>
  async (callback) =>
    // SAFETY: the test's database handle stands in for the transaction the
    // code under test expects; a handle per call keeps per-transaction state apart.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the autocommit handle is the test's transaction
    await callback(Object.create(database()) as Transaction);
