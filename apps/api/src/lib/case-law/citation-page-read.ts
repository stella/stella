// parser-output-unchanged: [case-law-citations] reads pages of stored citations for the reopen drains; extracted citations are unchanged.
/**
 * How a paging loop reads the citations under one value: the ones drawn to a
 * decision, or the ones printed under a key. Each such value has an index on
 * (value, id), and a page is a range of it, so a page's work follows its size
 * and a smaller page is always a cheaper one.
 */
import { sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";

import { caseLawCitations } from "@/api/db/schema";

/** Sorts before every citation id: a page from its first citation. */
export const BEFORE_FIRST_CITATION = "00000000-0000-0000-0000-000000000000";

type CitationPageOptions = {
  columns: SQL;
  /** The indexed expression the page stays inside, and its value. */
  axis: SQL;
  value: SQL;
  /** The last citation of the page before. */
  after: SQL;
  /**
   * The partial index's own predicate, when the axis does not imply it. A
   * condition the index does not hold belongs in `columns`: as a filter here
   * it would read on past the page for rows it rejects.
   */
  among?: SQL;
  size: number;
};

/**
 * One page, ordered by both index columns. An equality on the value would
 * leave `ORDER BY id` to the primary key too, and a walk of that reads every
 * later citation once the value's own rows run out. The id is qualified, so an
 * output column of the same name never replaces it in the order.
 *
 * Read it through {@link inCitationPageOrder}.
 */
export const citationPageSql = ({
  columns,
  axis,
  value,
  after,
  among = sql``,
  size,
}: CitationPageOptions): SQL => sql`
      SELECT ${columns}
        FROM ${caseLawCitations}
       WHERE (${axis}, ${caseLawCitations.id}) > (${value}, ${after})
         AND ${axis} <= ${value}
         ${among}
       ORDER BY ${axis}, ${caseLawCitations.id} LIMIT ${size}`;

/**
 * Read one citation page through its (key, id) index, whatever the statistics
 * say. An index on the key alone needs a sort, and a planner that expects few
 * rows takes it: it then reads every citation under the key for a page of any
 * size. With sorts off, the index in page order is the one plan left.
 */
export const inCitationPageOrder = async <T>(
  tx: { execute: (query: SQL) => PromiseLike<unknown> },
  read: () => Promise<T>,
): Promise<T> => {
  await tx.execute(sql`
    SELECT set_config('enable_sort', 'off', true),
           set_config('enable_incremental_sort', 'off', true)
  `);
  const page = await read();
  // A read that fails takes the settings with its transaction.
  await tx.execute(sql`
    SELECT set_config('enable_sort', (
             SELECT reset_val FROM pg_settings WHERE name = 'enable_sort'
           ), true),
           set_config('enable_incremental_sort', (
             SELECT reset_val FROM pg_settings WHERE name = 'enable_incremental_sort'
           ), true)
  `);
  return page;
};
