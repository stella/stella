import { panic } from "better-result";
import { sql } from "drizzle-orm";

import { isRecord } from "@/api/lib/type-guards";
import type { TestDatabase } from "@/api/tests/security/test-utils";

type Row = Record<string, unknown>;

type RowChange =
  | { type: "inserted"; row: Row }
  | { type: "deleted"; row: Row }
  /** `key` names the row; `from` and `to` hold only the columns that differ. */
  | { type: "updated"; key: Row; from: Row; to: Row };

/** Every changed row by table, as the database names tables and columns. */
type ChangedRows = Record<string, RowChange[]>;

type StoredRow = {
  table: string;
  /** The primary key; null in a table without one. */
  key: string | null;
  row: string;
};

type Snapshot = Map<string, Map<string, StoredRow>>;

type ChangedRowsOptions<T> = {
  act: () => Promise<T>;
  /**
   * IDs of what the write must leave alone: another matter, another
   * organization, another person. A row holding one of them is a neighbor's.
   */
  neighbors?: readonly string[];
};

const storedRowsQuery = `
  SELECT string_agg(format(
    'SELECT %L AS "table", %s AS key, to_jsonb(stored)::text AS row FROM %I.%I AS stored',
    CASE nspname WHEN 'public' THEN relname ELSE nspname || '.' || relname END,
    coalesce((
      SELECT format('jsonb_build_object(%s)::text',
        string_agg(format('%L, stored.%I', attname, attname), ', ' ORDER BY attnum))
      FROM pg_index JOIN pg_attribute ON attrelid = indrelid AND attnum = ANY (indkey)
      WHERE indrelid = pg_class.oid AND indisprimary
    ), 'NULL::text'),
    nspname, relname
  ), ' UNION ALL ') AS query
  FROM pg_class JOIN pg_namespace ON pg_namespace.oid = relnamespace
  WHERE relkind = 'r'
    AND nspname NOT IN ('pg_catalog', 'information_schema', 'seeded_rows')`;

const takeSnapshot = async (db: TestDatabase): Promise<Snapshot> => {
  const { rows: queries } = await db.execute<{ query: string | null }>(
    sql.raw(storedRowsQuery),
  );
  const query = queries.at(0)?.query ?? panic("The database holds no tables");
  const { rows } = await db.execute<StoredRow>(sql.raw(query));
  const snapshot: Snapshot = new Map();
  for (const stored of rows) {
    const table = snapshot.get(stored.table) ?? new Map<string, StoredRow>();
    snapshot.set(stored.table, table);
    // Equal rows of a table without a primary key are told apart by count.
    let identity = stored.key ?? stored.row;
    while (table.has(identity)) {
      identity += "+";
    }
    table.set(identity, stored);
  }
  return snapshot;
};

const byIdentity = (table: Map<string, StoredRow>) =>
  [...table].toSorted(([a], [b]) => (a < b ? -1 : 1));

const parse = (json: string): Row => {
  const row: unknown = JSON.parse(json);
  return isRecord(row) ? row : panic(`A stored row is no object: ${json}`);
};

const updateOf = (key: string, before: Row, after: Row): RowChange => {
  const differing = Object.keys(after).filter(
    (column) => !Bun.deepEquals(before[column], after[column]),
  );
  const only = (row: Row) =>
    Object.fromEntries(differing.map((column) => [column, row[column]]));
  if (differing.length === 0) {
    panic(`Row ${key} changed in a number too precise to compare`);
  }
  return {
    type: "updated",
    key: parse(key),
    from: only(before),
    to: only(after),
  };
};

/**
 * Runs `act` and answers every row that is different after it, in every table,
 * ordered by key. A change undone before the end does not show. Assert `changes`
 * with one `toEqual`: a row the write should not have touched then fails the
 * test, and `{}` states that a refusal left nothing behind.
 *
 * That only means something if a write that reaches too far has something to
 * reach. So an update or deletion fails here unless a neighbor holds a row in
 * the same table, and so does any change to a neighbor's row. Which neighbor a
 * missing condition would reach is for the test to know.
 */
export const changedRows = async <T>(
  db: TestDatabase,
  { act, neighbors = [] }: ChangedRowsOptions<T>,
): Promise<{ changes: ChangedRows; result: T }> => {
  const isNeighbors = ({ row }: StoredRow) => {
    const values = Object.values(parse(row));
    return neighbors.some((id) => values.includes(id));
  };
  const before = await takeSnapshot(db);
  const result = await act();
  const after = await takeSnapshot(db);

  const changes: ChangedRows = {};
  for (const table of [
    ...new Set([...before.keys(), ...after.keys()]),
  ].toSorted()) {
    const old = before.get(table) ?? new Map<string, StoredRow>();
    const now = after.get(table) ?? new Map<string, StoredRow>();
    const changed: RowChange[] = [];
    const touched: StoredRow[] = [];
    for (const [identity, stored] of byIdentity(old)) {
      const kept = now.get(identity);
      if (kept?.row === stored.row) {
        continue;
      }
      touched.push(stored);
      if (kept === undefined || stored.key === null) {
        changed.push({ type: "deleted", row: parse(stored.row) });
      } else {
        touched.push(kept);
        changed.push(updateOf(stored.key, parse(stored.row), parse(kept.row)));
      }
    }
    const reachedStoredRows = touched.length > 0;
    for (const [identity, stored] of byIdentity(now)) {
      if (!old.has(identity)) {
        touched.push(stored);
        changed.push({ type: "inserted", row: parse(stored.row) });
      }
    }
    if (changed.length === 0) {
      continue;
    }
    const reached = touched.find(isNeighbors);
    if (reached !== undefined) {
      panic(`The write changed a neighbor's row in ${table}: ${reached.row}`);
    }
    if (reachedStoredRows && ![...old.values()].some(isNeighbors)) {
      panic(
        `The write changed stored rows in ${table}, where no neighbor holds one: seed it and pass its ID in \`neighbors\``,
      );
    }
    changes[table] = changed;
  }
  return { changes, result };
};
