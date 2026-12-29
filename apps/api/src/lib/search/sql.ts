import { type SQL, sql } from "drizzle-orm";

type PgArrayType = "text" | "uuid";

export const typedPgArray = (values: readonly unknown[], pgType: PgArrayType) =>
  sql`ARRAY[${sql.join(
    values.map((value) => sql`${value}`),
    sql`, `,
  )}]::${sql.raw(pgType)}[]`;

/**
 * An expression over the typed text alone, worked out once for the statement.
 * `unaccent` is only STABLE, so written bare PostgreSQL folds and parses the
 * text again for every row it compares; a subquery that names no row runs once.
 */
export const oncePerStatement = (expression: SQL): SQL =>
  sql`(SELECT ${expression})`;
