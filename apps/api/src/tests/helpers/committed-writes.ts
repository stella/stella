import { panic } from "better-result";

type StoredRow = Record<string, unknown>;

/**
 * Runs one statement. With `prelude`, both run in one transaction that is
 * always rolled back.
 */
export type DatabaseRead = (
  statement: string,
  prelude?: string,
) => Promise<readonly StoredRow[]>;

/** The rows each table held when the watch began, by table. */
type KeptCounts = ReadonlyMap<string, number>;

type KeptState = {
  /** What was committed then, as `pg_current_snapshot()` names it. */
  snapshot: string;
  /** Asked for once: counting may give the kept state up. */
  counts: () => Promise<KeptCounts>;
  release: () => Promise<void>;
};

export type WatchedDatabase = {
  /** Reads what is committed now. */
  read: DatabaseRead;
  /**
   * Keeps the committed state countable. A database with sessions to spare
   * holds a snapshot open and counts only when asked; one session counts now.
   */
  keep: (
    count: (read: DatabaseRead) => Promise<KeptCounts>,
  ) => Promise<KeptState>;
};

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

const textOf = (row: StoredRow, key: string) => {
  const value = row[key];
  return typeof value === "string"
    ? value
    : panic(`The database returned no ${key}`);
};

const countOf = (row: StoredRow, key: string) => Number(textOf(row, key));

type StoredTable = {
  name: string;
  /** Row security applies to the reader: the owner of a forced table. */
  filtered: boolean;
};

/** Every stored table that holds a page; the others hold no row. */
const filledTables = async (read: DatabaseRead): Promise<StoredTable[]> =>
  (
    await read(`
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

/** A session that holds a table for longer leaves the request unjudged. */
const LOCK_TIMEOUT = "1s";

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
  read: DatabaseRead,
  tables: readonly StoredTable[],
  select: (table: string) => string,
) =>
  tables.length === 0
    ? []
    : await read(
        tables.map(({ name }) => select(name)).join(" UNION ALL "),
        unfilteredRead(tables),
      );

const quoted = (value: string) => `'${value.replaceAll("'", "''")}'`;

const committedSince = (snapshot: string) =>
  `NOT pg_visible_in_snapshot(stored.xmin::text::xid8, ${quoted(snapshot)}::pg_snapshot)`;

/** The snapshots around what someone else committed while the watch ran. */
type Aside = { from: string; to: string };

/** A row version committed since `snapshot`, by nobody named in `asides`. */
const isWritten = (snapshot: string, asides: readonly Aside[]) =>
  [
    committedSince(snapshot),
    ...asides.map(
      ({ from, to }) =>
        `(NOT ${committedSince(from)} OR ${committedSince(to)})`,
    ),
  ].join(" AND ");

const rowCounts = async (read: DatabaseRead): Promise<KeptCounts> =>
  new Map(
    (
      await overTables(
        read,
        await filledTables(read),
        (table) =>
          `SELECT ${quoted(table)} AS name, count(*)::text AS rows FROM ${table}`,
      )
    ).map((row) => [textOf(row, "name"), countOf(row, "rows")]),
  );

export const committedSnapshot = async (read: DatabaseRead) =>
  textOf(
    (await read("SELECT pg_current_snapshot()::text AS snapshot")).at(0) ??
      panic("The database returned no snapshot"),
    "snapshot",
  );

/**
 * Watches the whole database for rows a committed transaction adds, changes or
 * removes. A row version names the transaction that wrote it, so nothing is
 * copied and a transaction that rolled back leaves nothing to find; the row
 * counts of the start show what was only deleted. A row lock is no change.
 *
 * Where others committed meanwhile (`aside`), rows that were only deleted
 * cannot be told from theirs and are left out.
 */
export const watchCommittedWrites = async (database: WatchedDatabase) => {
  const kept = await database.keep(rowCounts);
  const asides: Aside[] = [];
  const { read } = database;
  let counted: Promise<KeptCounts> | undefined;
  return {
    /** Runs what someone else commits meanwhile: no write of the watched work. */
    aside: async <T>(work: () => Promise<T>): Promise<T> => {
      const from = await committedSnapshot(read);
      try {
        return await work();
      } finally {
        asides.push({ from, to: await committedSnapshot(read) });
      }
    },
    release: kept.release,
    writes: async (): Promise<TableWrites[]> => {
      if ((await committedSnapshot(read)) === kept.snapshot) {
        return [];
      }
      const tables = await filledTables(read);
      const written = isWritten(kept.snapshot, asides);
      const stored = new Map(
        (
          await overTables(
            read,
            tables,
            (table) => `
              SELECT ${quoted(table)} AS name,
                count(*) FILTER (WHERE NOT (${committedSince(kept.snapshot)}))::text AS untouched,
                count(*) FILTER (WHERE ${written})::text AS written
              FROM ${table} stored`,
          )
        ).map((row) => [
          textOf(row, "name"),
          {
            untouched: countOf(row, "untouched"),
            written: countOf(row, "written"),
          },
        ]),
      );
      counted ??= kept.counts();
      const counts = await counted;
      // A table emptied since may hold no page any more.
      const changed = [...new Set([...counts.keys(), ...stored.keys()])]
        .map((table) => {
          const now = stored.get(table) ?? { untouched: 0, written: 0 };
          return {
            replaced:
              asides.length === 0
                ? (counts.get(table) ?? 0) - now.untouched
                : 0,
            table,
            written: now.written,
          };
        })
        .filter((table) => table.written !== 0 || table.replaced !== 0);
      const samples = await overTables(
        read,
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
