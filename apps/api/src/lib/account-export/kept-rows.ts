import { panic } from "better-result";
import { asc, sql } from "drizzle-orm";
import type { SQL, SQLWrapper } from "drizzle-orm";

/**
 * Exports the rows a legal hold keeps of a table as rows of that table: one
 * file, one count, one field list and one order for both, so an archive reads
 * the same whether or not anything is kept.
 *
 * A reader unites both tables in one statement: a row that moves between them
 * meanwhile is then read once. Each side selects the ordinary table's columns
 * under its names, with `rowKey` next to them; the union is narrowed by
 * `afterKeptRowsCursor` and sorted by `keptRowsOrder`.
 */

/**
 * The second sort key: when the row was kept, with its own id for those of one
 * moment. An ordinary row comes after every kept one of its exported id. So a
 * row kept while an export reads is behind every one kept before it, and not
 * read again if it was read as an ordinary one.
 */
const ORDINARY_ROW_KEY = "ordinary";

const CURSOR_SEPARATOR = "/";

export const ordinaryRowKey = () =>
  sql<string>`${ORDINARY_ROW_KEY}::text COLLATE "C"`.as("row_key");

type KeptRow = { id: SQLWrapper; keptAt: SQLWrapper };

/** Digits only up to the id, so before `ORDINARY_ROW_KEY`. */
export const keptRowKey = ({ id, keptAt }: KeptRow) =>
  sql<string>`(to_char(${keptAt} AT TIME ZONE 'UTC', 'YYYYMMDDHH24MISSUS') || ' ' || ${id}::text) COLLATE "C"`.as(
    "row_key",
  );

type UnitedRows = {
  /** The id the archive shows. */
  id: SQLWrapper;
  rowKey: SQLWrapper;
};

export const keptRowsOrder = ({ id, rowKey }: UnitedRows) => [
  asc(id),
  asc(rowKey),
];

export const afterKeptRowsCursor = (
  { id, rowKey }: UnitedRows,
  cursor: string | null,
): SQL | undefined => {
  if (cursor === null) {
    return undefined;
  }
  const [lastId, lastRowKey] = cursor.split(CURSOR_SEPARATOR);
  if (lastId === undefined || lastRowKey === undefined) {
    return panic("A kept rows cursor names an exported id and a row key");
  }
  return sql`(${id}, ${rowKey}) > (${lastId}::uuid, ${lastRowKey}::text COLLATE "C")`;
};

/** The union's rows as an export page, each under its place in the order. */
export const projectWithKeptRows = <Row extends { id: string; rowKey: string }>(
  rows: readonly Row[],
  project: (row: Omit<Row, "rowKey">) => unknown,
): { id: string; value: unknown }[] =>
  rows.map(({ rowKey, ...row }) => ({
    id: `${row.id}${CURSOR_SEPARATOR}${rowKey}`,
    value: project(row),
  }));
