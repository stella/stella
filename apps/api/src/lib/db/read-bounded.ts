import { panic } from "better-result";

import { boundedAll } from "@/api/lib/db/bounded-all";
import { createCursorPage } from "@/api/lib/pagination";

/** A builder still open for its limit, or a read that takes it, as `findMany` does. */
type BoundedReadQuery<TRow> =
  | { limit: (limit: number) => PromiseLike<TRow[]> }
  | ((limit: number) => PromiseLike<TRow[]>);

const readUpTo = async <TRow>(
  query: BoundedReadQuery<TRow>,
  limit: number,
): Promise<TRow[]> =>
  typeof query === "function" ? await query(limit) : await query.limit(limit);

export type BoundedReadResult<TRow> =
  { type: "complete"; rows: TRow[] } | { type: "overflow"; cap: number };

/** The limit a bounded read sends: its cap and one overflow probe. */
export const boundedReadLimit = (cap: number) => {
  if (!Number.isSafeInteger(cap) || cap < 0 || cap >= Number.MAX_SAFE_INTEGER) {
    panic(
      "Bounded read cap must be a nonnegative safe integer with room for an overflow probe",
      { cap },
    );
  }
  return cap + 1;
};

/** Reads one extra row to distinguish a complete export from a truncated one. */
export const readBounded = async <TRow>(
  query: BoundedReadQuery<TRow>,
  cap: number,
): Promise<BoundedReadResult<TRow>> => {
  const rows = await readUpTo(query, boundedReadLimit(cap));
  if (rows.length > cap) {
    return { type: "overflow", cap };
  }

  return { type: "complete", rows };
};

/** `partial` holds the leading `cap` rows, in the order they were read; more exist. */
export type CappedReadResult<TRow> =
  | { type: "complete"; rows: TRow[] }
  | { type: "partial"; shown: TRow[]; cap: number };

/**
 * Reads up to `cap` rows plus one sentinel row, for a summary that shows the
 * leading rows and says that more exist rather than refusing the whole read.
 */
export const readCapped = async <TRow>(
  query: BoundedReadQuery<TRow>,
  cap: number,
): Promise<CappedReadResult<TRow>> => {
  const rows = await readUpTo(query, boundedReadLimit(cap));
  return rows.length > cap
    ? { type: "partial", shown: rows.slice(0, cap), cap }
    : { type: "complete", rows };
};

/** The rows a capped read shows, whether or not more exist. */
export const leadingRows = <TRow>(read: CappedReadResult<TRow>): TRow[] =>
  read.type === "complete" ? read.rows : read.shown;

/**
 * The first `count` rows, where the rest does not matter: the next batch of a
 * queue, the best candidates, a sample whose total is counted apart. Nothing
 * here says whether more exist, so the result never stands for the whole set.
 */
export const readLeading = async <TRow>(
  query: BoundedReadQuery<TRow>,
  count: number,
): Promise<TRow[]> => {
  if (!Number.isSafeInteger(count) || count < 0) {
    panic("A leading read requires a nonnegative safe integer count", {
      count,
    });
  }
  return await readUpTo(query, count);
};

type GroupedReadQuery<TLimited> = { limit: (limit: number) => TLimited };
type GroupedReadOptions<TLimited, TRow> = {
  cap: number;
  readRows: (limited: TLimited) => PromiseLike<TRow[]>;
  groupKeyOf: (row: TRow) => PropertyKey;
};

/** A lateral query probes each group's sentinel before any complete rows escape. */
export const readBoundedByGroup = async <TLimited, TRow>(
  query: GroupedReadQuery<TLimited>,
  { cap, readRows, groupKeyOf }: GroupedReadOptions<TLimited, TRow>,
): Promise<BoundedReadResult<TRow>> => {
  const limited = query.limit(boundedReadLimit(cap));
  const rows = await readRows(limited);
  const counts = new Map<PropertyKey, number>();
  for (const row of rows) {
    const key = groupKeyOf(row);
    const count = (counts.get(key) ?? 0) + 1;
    if (count > cap) {
      return { type: "overflow", cap };
    }
    counts.set(key, count);
  }
  return { type: "complete", rows };
};

/**
 * `partial` holds each group's first `cap` rows, in the order they were read,
 * and names the groups that held more.
 */
export type CappedGroupReadResult<TRow> =
  | { type: "complete"; rows: TRow[] }
  | {
      type: "partial";
      shown: TRow[];
      overflowed: ReadonlySet<PropertyKey>;
      cap: number;
    };

/**
 * A lateral query keeps each group's first `cap` rows and names the groups it
 * cut, for a summary that shows a truncated group's leading rows and says so
 * rather than refusing the whole read.
 */
export const readCappedByGroup = async <TLimited, TRow>(
  query: GroupedReadQuery<TLimited>,
  { cap, readRows, groupKeyOf }: GroupedReadOptions<TLimited, TRow>,
): Promise<CappedGroupReadResult<TRow>> => {
  const limited = query.limit(boundedReadLimit(cap));
  const read = await readRows(limited);
  const counts = new Map<PropertyKey, number>();
  const overflowed = new Set<PropertyKey>();
  const rows: TRow[] = [];
  for (const row of read) {
    const key = groupKeyOf(row);
    const count = (counts.get(key) ?? 0) + 1;
    counts.set(key, count);
    if (count > cap) {
      overflowed.add(key);
    } else {
      rows.push(row);
    }
  }
  return overflowed.size > 0
    ? { type: "partial", shown: rows, overflowed, cap }
    : { type: "complete", rows };
};

type CursorReadOptions<TRow> = {
  limit: number;
  cursorForItem: (row: TRow) => string;
};

/** A sentinel preserves continuation when a worker fills its current page. */
export const readCursorPage = async <TRow>(
  query: BoundedReadQuery<TRow>,
  { limit, cursorForItem }: CursorReadOptions<TRow>,
) => {
  if (
    !Number.isSafeInteger(limit) ||
    limit <= 0 ||
    limit >= Number.MAX_SAFE_INTEGER
  ) {
    panic(
      "Cursor reads require a positive safe limit with room for a sentinel",
      { limit },
    );
  }
  return createCursorPage({
    rows: await readUpTo(query, limit + 1),
    limit,
    cursorForItem,
  });
};

export const BOUNDED_READ_EXPORTS = {
  boundedAll,
  readBounded,
  readBoundedByGroup,
  readCapped,
  readCappedByGroup,
  readCursorPage,
  readLeading,
} as const;
