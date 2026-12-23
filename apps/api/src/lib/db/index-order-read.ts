import { Result } from "better-result";
import { sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";

import { abortTransaction } from "@/api/lib/db/transaction-abort";

/**
 * Run one read whose order an index already gives, whatever the statistics
 * say. A planner that expects few rows prefers to gather them through another
 * index and sort: it then reads every match for a page of any size. With
 * sorts off, the index in the read's order is the cheapest plan left.
 *
 * Give it only that read. The settings go back to the session's own before
 * this returns or throws, so nothing else in the transaction plans without
 * sorts.
 */
export const readInIndexOrder = async <T>(
  tx: { execute: (query: SQL) => PromiseLike<unknown> },
  read: () => Promise<T>,
): Promise<T> => {
  await tx.execute(sql`
    SELECT set_config('enable_sort', 'off', true),
           set_config('enable_incremental_sort', 'off', true)
  `);
  const outcome = await Result.tryPromise({
    try: read,
    catch: (error: unknown) => error,
  });
  const restored = await Result.tryPromise({
    try: async () =>
      await tx.execute(sql`
        SELECT set_config('enable_sort', (
                 SELECT reset_val FROM pg_settings WHERE name = 'enable_sort'
               ), true),
               set_config('enable_incremental_sort', (
                 SELECT reset_val FROM pg_settings WHERE name = 'enable_incremental_sort'
               ), true)
      `),
    catch: (error: unknown) => error,
  });
  if (Result.isError(outcome)) {
    // The read's own error is the one to report. When the database refused
    // the read it refuses the reset too, and rolling back to where the
    // caller goes on takes the settings along.
    return abortTransaction(outcome.error);
  }
  if (Result.isError(restored)) {
    return abortTransaction(restored.error);
  }
  return outcome.value;
};
