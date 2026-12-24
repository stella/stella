import { panic } from "better-result";

/**
 * Reads one database. With `prelude`, both run in one transaction that is
 * always rolled back.
 */
export type DatabaseObserver = (
  statement: string,
  prelude?: string,
) => Promise<readonly Record<string, unknown>[]>;

/** What transactions committed to one table since the watch began. */
export type TableWrites = {
  table: string;
  /** Row versions the watch did not find: inserted or updated rows. */
  written: number;
  /** Rows the watch found that are gone or were replaced. */
  replaced: number;
  /** The first written rows, for the failure's message. */
  rows: readonly unknown[];
};

const SAMPLE_ROWS = 3;

const textOf = (row: Record<string, unknown>, key: string) => {
  const value = row[key];
  return typeof value === "string"
    ? value
    : panic(`The observer returned no ${key}`);
};

const countOf = (row: Record<string, unknown>, key: string) =>
  Number(textOf(row, key));

type StoredTable = {
  name: string;
  /** Row security applies to the observer: the owner of a forced table. */
  filtered: boolean;
};

/** Every stored table that holds a page; the others hold no row. */
const filledTables = async (
  observe: DatabaseObserver,
): Promise<StoredTable[]> =>
  (
    await observe(`
      SELECT format('%I.%I', namespaces.nspname, tables.relname) AS name,
        row_security_active(tables.oid)::text AS filtered
      FROM pg_class tables
      JOIN pg_namespace namespaces ON namespaces.oid = tables.relnamespace
      WHERE tables.relkind = 'r'
        AND tables.relpersistence <> 't'
        AND namespaces.nspname NOT IN ('pg_catalog', 'information_schema')
        AND pg_relation_size(tables.oid) > 0
      ORDER BY 1
    `)
  ).map((row) => ({
    filtered: textOf(row, "filtered") === "true",
    name: textOf(row, "name"),
  }));

/** A rival that holds a table for longer fails the watch by name. */
const LOCK_TIMEOUT = "5s";

/**
 * Lets the owner read the rows its own policies hide, for one transaction that
 * is rolled back.
 */
const unfilteredRead = (tables: readonly StoredTable[]) => {
  const filtered = tables.filter((table) => table.filtered);
  return filtered.length === 0
    ? undefined
    : [
        `SET LOCAL lock_timeout = '${LOCK_TIMEOUT}'`,
        ...filtered.map(
          ({ name }) => `ALTER TABLE ${name} NO FORCE ROW LEVEL SECURITY`,
        ),
      ].join("; ");
};

/** One statement over many tables, so a watch costs a fixed number of trips. */
const overTables = async (
  observe: DatabaseObserver,
  tables: readonly StoredTable[],
  select: (table: string) => string,
) =>
  tables.length === 0
    ? []
    : await observe(
        tables.map(({ name }) => select(name)).join(" UNION ALL "),
        unfilteredRead(tables),
      );

const quoted = (value: string) => `'${value.replaceAll("'", "''")}'`;

const committedSince = (snapshot: string) =>
  `NOT pg_visible_in_snapshot(stored.xmin::text::xid8, ${quoted(snapshot)}::pg_snapshot)`;

/** What others committed between two snapshots while the watch ran. */
type Aside = {
  from: string;
  to: string;
  /** How many rows it added to a table, or removed. */
  rows: ReadonlyMap<string, number>;
};

/** A row version committed since `snapshot`, by nobody named in `asides`. */
const isWritten = (snapshot: string, asides: readonly Aside[]) =>
  [
    committedSince(snapshot),
    ...asides.map(
      ({ from, to }) =>
        `(NOT ${committedSince(from)} OR ${committedSince(to)})`,
    ),
  ].join(" AND ");

const rowCounts = async (observe: DatabaseObserver) =>
  new Map(
    (
      await overTables(
        observe,
        await filledTables(observe),
        (table) =>
          `SELECT ${quoted(table)} AS name, count(*)::text AS rows FROM ${table}`,
      )
    ).map((row) => [textOf(row, "name"), countOf(row, "rows")]),
  );

const snapshotNow = async (observe: DatabaseObserver) =>
  textOf(
    (await observe("SELECT pg_current_snapshot()::text AS snapshot")).at(0) ??
      panic("The observer returned no snapshot"),
    "snapshot",
  );

const nextTransactionOf = (snapshot: string) => snapshot.split(":").at(1);

/**
 * Watches the whole database for rows a committed transaction adds, changes or
 * removes. A row version names the transaction that wrote it, so nothing is
 * copied and a transaction that rolled back leaves nothing to find; the row
 * counts taken at the start show what was only deleted. A row lock is no
 * change.
 */
export const watchCommittedWrites = async (observe: DatabaseObserver) => {
  // Counted before the snapshot: a transaction that commits between the two
  // is part of neither and shows as a change.
  const counts = await rowCounts(observe);
  const snapshot = await snapshotNow(observe);
  const asides: Aside[] = [];
  return {
    /** Runs what someone else commits meanwhile: no write of the watched work. */
    aside: async <T>(work: () => Promise<T>): Promise<T> => {
      const before = await rowCounts(observe);
      const from = await snapshotNow(observe);
      try {
        return await work();
      } finally {
        const to = await snapshotNow(observe);
        const after = await rowCounts(observe);
        asides.push({
          from,
          rows: new Map(
            [...new Set([...before.keys(), ...after.keys()])].map((table) => [
              table,
              (after.get(table) ?? 0) - (before.get(table) ?? 0),
            ]),
          ),
          to,
        });
      }
    },
    writes: async (): Promise<TableWrites[]> => {
      const now = await snapshotNow(observe);
      if (nextTransactionOf(now) === nextTransactionOf(snapshot)) {
        return [];
      }
      const tables = await filledTables(observe);
      const written = isWritten(snapshot, asides);
      const found = (table: string) =>
        asides.reduce(
          (rows, aside) => rows + (aside.rows.get(table) ?? 0),
          counts.get(table) ?? 0,
        );
      const stored = new Map(
        (
          await overTables(
            observe,
            tables,
            (table) => `
              SELECT ${quoted(table)} AS name, count(*)::text AS rows,
                count(*) FILTER (WHERE ${written})::text AS written
              FROM ${table} stored`,
          )
        ).map((row) => [
          textOf(row, "name"),
          { rows: countOf(row, "rows"), written: countOf(row, "written") },
        ]),
      );
      // A table emptied since may hold no page any more.
      const changed = [...new Set([...counts.keys(), ...stored.keys()])]
        .map((table) => {
          const { rows, written: added } = stored.get(table) ?? {
            rows: 0,
            written: 0,
          };
          return {
            replaced: found(table) - (rows - added),
            table,
            written: added,
          };
        })
        .filter((table) => table.written !== 0 || table.replaced !== 0);
      const samples = await overTables(
        observe,
        tables.filter(({ name }) =>
          changed.some((change) => change.table === name),
        ),
        (table) => `(
          SELECT ${quoted(table)} AS name, to_jsonb(stored) AS stored
          FROM ${table} stored WHERE ${written} LIMIT ${String(SAMPLE_ROWS)}
        )`,
      );
      return changed.map((change) => ({
        ...change,
        rows: samples
          .filter((row) => textOf(row, "name") === change.table)
          .map((row) => row["stored"]),
      }));
    },
  };
};
