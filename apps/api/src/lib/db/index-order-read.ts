import { Result } from "better-result";
import { asc, desc, sql } from "drizzle-orm";
import type { SQL, SQLWrapper } from "drizzle-orm";

import { abortTransaction } from "@/api/lib/db/transaction-abort";

/**
 * A column an index begins with, and the one value of it a read stays under;
 * `null` for the rows without a value. A value carries its type: an array
 * element takes none from the column.
 */
export type IndexLead = { column: SQLWrapper; value: SQL | null };

const underIndexLead = ({ column, value }: IndexLead): SQL =>
  value === null
    ? sql`${column} IS NULL`
    : sql`${column} = ANY(ARRAY[${value}])`;

const INDEX_DIRECTIONS = { ascending: asc, descending: desc } as const;

type IndexWalkOptions = {
  leads: readonly [IndexLead, ...IndexLead[]];
  /** The index's columns after the leads. */
  order: readonly [SQLWrapper, ...SQLWrapper[]];
  direction: keyof typeof INDEX_DIRECTIONS;
};

/**
 * The condition and the order of a read that follows one index: under the
 * value of each column the index begins with, in the order of the rest. Only
 * an index with all these columns in this place gives the order.
 *
 * Neither `column = value` nor `column IN (value)`, which is the same: an
 * equality makes the column a constant, a constant drops out of the order,
 * and every index that ends in the rest of it then serves the read, also one
 * that holds far more than this value's rows. Statistics that do not know the
 * value yet cannot tell the two apart. The planner takes an array for several
 * values, and `IS NULL` for no constant, so the column stays in the order;
 * the scan still starts at the value and at a cursor after it.
 *
 * A partial index does not decide it either: where most rows meet its
 * condition it costs as much as the index of all of them.
 *
 * Under row-level security the comparison must also be one the policy lets an
 * index evaluate. A plain column's is; one of `coalesce` or of a `jsonb`
 * operator is not, and the scan would walk the other values first.
 */
export const indexWalk = ({ leads, order, direction }: IndexWalkOptions) => ({
  condition: sql.join(leads.map(underIndexLead), sql` AND `),
  orderBy: sql.join(
    [...leads.map(({ column }) => column), ...order].map((column) =>
      INDEX_DIRECTIONS[direction](column),
    ),
    sql`, `,
  ),
});

/**
 * Run one read whose order an index already gives, whatever the statistics
 * say. A planner that expects few rows prefers to gather them through another
 * index and sort: it then reads every match for a page of any size. With
 * sorts off, the index in the read's order is the cheapest plan left. Which
 * index that is, the read says itself: see `indexWalk`.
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
