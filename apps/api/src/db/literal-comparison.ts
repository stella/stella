import { panic } from "better-result";
import { type Column, type SQL, sql } from "drizzle-orm";

/** The closed vocabularies are lowercase words joined by `_` or `-`; nothing else is inlined. */
const VOCABULARY_LITERAL = /^[a-z][a-z_-]*$/u;

export const sqlLiteralValues = (values: readonly string[]) =>
  sql.join(
    values.map((value) =>
      VOCABULARY_LITERAL.test(value)
        ? sql.raw(`'${value}'`)
        : panic(`Not a vocabulary literal: ${JSON.stringify(value)}`),
    ),
    sql.raw(","),
  );

/** A lifecycle column, typed by the vocabulary it stores. */
type LifecycleColumn<Value extends string> = Column & {
  readonly _: { readonly data: Value };
};

/** A column's closed vocabulary; a free-text column has none. */
type LifecycleValue<Value extends string> = string extends Value
  ? never
  : NoInfer<Value>;

/*
 * Comparisons of lifecycle columns that key partial indexes, with the
 * compared values written into the statement as literals. A generic plan can
 * match such an index only when the query's own predicate names the same
 * constants; a bound value stays a parameter there, and the read falls back
 * to an index that holds every row. The `partial-index-literal` lint lists
 * the columns and routes every comparison of them here. The values are typed
 * by each column's closed vocabulary, and `sqlLiteralValues` refuses any text
 * that is not a plain vocabulary word.
 */

export const lifecycleIs = <Value extends string>(
  column: LifecycleColumn<Value>,
  value: LifecycleValue<Value>,
): SQL => sql`${column} = ${sqlLiteralValues([value])}`;

export const lifecycleIsNot = <Value extends string>(
  column: LifecycleColumn<Value>,
  value: LifecycleValue<Value>,
): SQL => sql`${column} <> ${sqlLiteralValues([value])}`;

export const lifecycleIn = <Value extends string>(
  column: LifecycleColumn<Value>,
  values: readonly LifecycleValue<Value>[],
): SQL =>
  values.length === 0
    ? sql`false`
    : sql`${column} IN (${sqlLiteralValues(values)})`;

export const lifecycleNotIn = <Value extends string>(
  column: LifecycleColumn<Value>,
  values: readonly LifecycleValue<Value>[],
): SQL =>
  values.length === 0
    ? sql`true`
    : sql`${column} NOT IN (${sqlLiteralValues(values)})`;

/** A counter a partial index is keyed on, compared with a literal count. */
export const lifecycleCountIs = (
  column: Column & { readonly _: { readonly data: number } },
  count: number,
): SQL =>
  Number.isSafeInteger(count) && count >= 0
    ? sql`${column} = ${sql.raw(String(count))}`
    : panic(`Not a lifecycle count: ${String(count)}`);
