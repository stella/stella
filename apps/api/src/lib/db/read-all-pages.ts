import { panic, Result } from "better-result";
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

type WalkAuditLogPagesOptions<TRow, TError> = {
  /** Rows one statement fetches. */
  pageRows: number;
  /** Where an earlier walk stopped, or null for the newest entry. */
  after: string | null;
  /** The entries after `cursor`, newest first and by `id` within an instant. */
  readRows: (
    cursor: string | null,
    limit: number,
  ) => Promise<Result<TRow[], TError>>;
  cursorForRow: (row: TRow) => string;
  /** Takes one page before the next is read. */
  onPage: (rows: readonly TRow[]) => Promise<Result<void, TError>>;
  /** Asked after each page; a refusal answers with where to go on. */
  mayContinue: () => boolean;
};

export type AuditLogWalk = {
  rowCount: number;
  /** Where the next walk goes on, or null once the oldest entry was read. */
  nextCursor: string | null;
};

/**
 * Hands on every audit entry, page by page, holding one page at a time.
 * Entries are only ever added, at the newest end, so pages of different
 * transactions neither miss nor repeat one that existed when the walk began.
 * That is what lets the caller write each page to storage between two reads;
 * a set whose rows can change needs `readAllPages`.
 */
export const walkAuditLogPages = async <TRow, TError>({
  pageRows,
  after,
  readRows,
  cursorForRow,
  onPage,
  mayContinue,
}: WalkAuditLogPagesOptions<TRow, TError>): Promise<
  Result<AuditLogWalk, TError>
> => {
  let cursor = after;
  let rowCount = 0;
  for (;;) {
    // db-await-in-loop: one bounded keyset page at a time keeps memory independent of the number of entries
    const read = await readRows(cursor, pageRows + 1);
    if (Result.isError(read)) {
      return Result.err(read.error);
    }
    const rows = read.value.slice(0, pageRows);
    const taken = await onPage(rows);
    if (Result.isError(taken)) {
      return Result.err(taken.error);
    }
    rowCount += rows.length;
    const last = rows.at(-1);
    if (last === undefined || read.value.length <= pageRows) {
      return Result.ok({ rowCount, nextCursor: null });
    }
    cursor = cursorForRow(last);
    if (!mayContinue()) {
      return Result.ok({ rowCount, nextCursor: cursor });
    }
  }
};
