import type { PGlite } from "@electric-sql/pglite";
import type { SQL } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import { databaseRelations } from "@/api/db/database-relations";
import { createSearchProjectionRepairDeps } from "@/api/lib/search/projection-repair-queue";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

export const pgliteSearchRepairDeps = (client: PGlite) => {
  // The rebuilds read through the relational API, so the handle carries the
  // production relations over the same client. `execute` yields a result
  // object on PGlite and a row array on the production driver; that is the
  // one difference the transaction shim adapts, at every savepoint level.
  // Contact and matter rebuilds read their sources inside the organization
  // transaction the owner scope opens, so the shim carries reads too.
  const relational = drizzle({ client, relations: databaseRelations });
  type RelationalTransaction = Parameters<
    Parameters<typeof relational.transaction>[0]
  >[0];
  const shim = (tx: RelationalTransaction): unknown => ({
    execute: async (query: SQL) => (await tx.execute(query)).rows,
    insert: tx.insert.bind(tx),
    query: tx.query,
    select: tx.select.bind(tx),
    rollback: tx.rollback.bind(tx),
    transaction: async (run: (savepoint: unknown) => Promise<unknown>) =>
      await tx.transaction(async (savepoint) => await run(shim(savepoint))),
  });
  const handed = asTestRaw<
    Parameters<typeof createSearchProjectionRepairDeps>[0]
  >({
    delete: relational.delete.bind(relational),
    query: relational.query,
    select: relational.select.bind(relational),
    update: relational.update.bind(relational),
    transaction: async (run: (tx: unknown) => Promise<unknown>) =>
      await relational.transaction(async (tx) => await run(shim(tx))),
  });
  return createSearchProjectionRepairDeps(handed);
};
