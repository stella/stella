import { sql } from "drizzle-orm";
import type { GetColumnData, SQL } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";

type IncomingColumns = Readonly<Record<string, AnyPgColumn>>;

type IncomingRow<TColumns extends IncomingColumns> = {
  readonly [TKey in keyof TColumns]: GetColumnData<TColumns[TKey]>;
};

/**
 * A 64-bit integer keeps every digit as text; a JSON number would not. Half
 * of a surrogate pair, which jsonb refuses, becomes the replacement character
 * a plain text parameter sends for it.
 */
const storable = (_key: string, value: unknown): unknown => {
  if (typeof value === "bigint") {
    return value.toString();
  }
  return typeof value === "string" ? value.toWellFormed() : value;
};

/** Values one statement reads as a relation, sent as a single parameter. */
export const jsonbParameter = (values: readonly unknown[]): SQL =>
  sql`${JSON.stringify(values, storable)}::text::jsonb`;

/**
 * Rows of values as a relation one statement reads them from, so that an
 * `UPDATE … FROM` writes a chunk of rows that each carry their own values.
 *
 * `columns` names each value and the table column whose type it is read as:
 * a value too long for its column fails the statement, as a plain write of
 * it would. All rows travel as one parameter, so the statement's text does
 * not depend on how many there are.
 */
export const incomingRows = <TColumns extends IncomingColumns>({
  alias,
  columns,
  rows,
}: {
  alias: string;
  columns: TColumns;
  rows: readonly IncomingRow<TColumns>[];
}): {
  /** For the statement's `FROM`. */
  relation: SQL;
  column: (key: Extract<keyof TColumns, string>) => SQL;
} => ({
  relation: sql`jsonb_to_recordset(${jsonbParameter(rows)}) AS ${sql.identifier(alias)}(${sql.join(
    Object.entries(columns).map(
      ([key, column]) =>
        sql`${sql.identifier(key)} ${sql.raw(column.getSQLType())}`,
    ),
    sql`, `,
  )})`,
  column: (key) => sql`${sql.identifier(alias)}.${sql.identifier(key)}`,
});
