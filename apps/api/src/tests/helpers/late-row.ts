import { spyOn } from "bun:test";
import { getTableName } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";

import type { Transaction } from "@/api/db/types";

type LandBeforeDeleteOptions = {
  /** Writes the row another connection commits meanwhile. */
  land: () => Promise<unknown>;
  /** What deletes from `table`. */
  run: () => Promise<unknown>;
  table: PgTable;
  tx: Transaction;
};

/**
 * Runs `run` with `land` completed after every read ahead of its delete from
 * `table` and right before that delete: where a write another connection
 * commits is first seen by the delete at READ COMMITTED.
 */
export const landBeforeDelete = async ({
  land,
  run,
  table,
  tx,
}: LandBeforeDeleteOptions): Promise<void> => {
  const deleteFrom = tx.delete.bind(tx);
  let landed = false;
  const deletes = spyOn(tx, "delete").mockImplementation((from) => {
    const query = deleteFrom(from);
    if (getTableName(from) === getTableName(table)) {
      const execute = query.execute.bind(query);
      query.execute = async (...args) => {
        if (!landed) {
          landed = true;
          await land();
        }
        return await execute(...args);
      };
    }
    return query;
  });
  try {
    await run();
  } finally {
    deletes.mockRestore();
  }
};
