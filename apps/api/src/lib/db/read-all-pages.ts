import { panic } from "better-result";
import { sql } from "drizzle-orm";
import type { SQLWrapper } from "drizzle-orm";

import { isCompleteWithin } from "@/api/lib/db/complete-rows";
import type { CompleteRows } from "@/api/lib/db/complete-rows";
import { executedRows } from "@/api/lib/db/executed-rows";
import { readCursorPage } from "@/api/lib/db/read-bounded";
import { iterateCursorPages } from "@/api/lib/pagination";
import { isRecord } from "@/api/lib/type-guards";

type SnapshotTransaction = {
  execute: (query: SQLWrapper | string) => PromiseLike<unknown>;
};

type ReadAllPagesOptions<TKey extends { id: string }, TRow extends TKey> = {
  /** A transaction opened by `readInSnapshot`: every page reads one snapshot. */
  tx: SnapshotTransaction;
  /** Rows one statement fetches. */
  pageRows: number;
  /** The most rows the set can hold; more is an overflow, never a shorter set. */
  maxRows: number;
  /**
   * The rows after `last` in the read's order, or from its start when null.
   * The order ends in `id`, so equal leading keys still have one order.
   */
  pageAfter: (last: TKey | null) => {
    limit: (limit: number) => PromiseLike<TRow[]>;
  };
};

export type AllPagesResult<TRow> =
  | { type: "complete"; rows: CompleteRows<TRow> }
  | { type: "overflow"; cap: number };

/**
 * Reads a whole set in keyset pages. Pages of different snapshots can miss or
 * repeat a row that moved between them, so any other isolation is refused.
 */
export const readAllPages = async <
  TKey extends { id: string },
  TRow extends TKey,
>({
  tx,
  pageRows,
  maxRows,
  pageAfter,
}: ReadAllPagesOptions<TKey, TRow>): Promise<AllPagesResult<TRow>> => {
  const isolation = executedRows(
    await tx.execute(
      sql`SELECT current_setting('transaction_isolation') AS isolation`,
    ),
  ).at(0);
  if (!isRecord(isolation) || isolation["isolation"] !== "repeatable read") {
    return panic(
      "A complete read needs one snapshot; open it with readInSnapshot",
    );
  }

  let last: TRow | null = null;
  const pages = iterateCursorPages(async () => {
    const page = await readCursorPage(pageAfter(last), {
      limit: pageRows,
      cursorForItem: ({ id }) => id,
    });
    last = page.items.at(-1) ?? null;
    return page;
  });
  const rows: TRow[] = [];
  for await (const items of pages) {
    if (rows.length + items.length > maxRows) {
      return { type: "overflow", cap: maxRows };
    }
    for (const item of items) {
      rows.push(item);
    }
  }
  return isCompleteWithin(rows, maxRows)
    ? { type: "complete", rows }
    : { type: "overflow", cap: maxRows };
};
