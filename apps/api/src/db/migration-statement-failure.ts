import { DrizzleQueryError } from "drizzle-orm/errors";

import {
  isPgError,
  PG_ERROR,
  type PgCancellation,
  pgCancellation,
} from "../lib/pg-error";

/** The statements of one migration file, as the runner sent them. */
export type SentMigration = { name: string; sql: readonly string[] };

/** A statement's place in its migration file, counted from one. */
type StatementPlace = { migration: string; position: number; of: number };

export type SchemaStepFailure = {
  /**
   * Where the failed statement stands. Statements repeat word for word across
   * migrations: `places` counts every pending match, `first` and `last` bound
   * them. Null when no migration statement failed, such as a lost connection.
   */
  statement: {
    places: number;
    first: StatementPlace;
    last: StatementPlace;
  } | null;
  /** What made PostgreSQL stop the statement; null when it was not stopped. */
  stoppedBy: PgCancellation | "lock_timeout" | null;
};

const failedQuery = (error: unknown): string | null => {
  let node = error;
  while (node instanceof Error) {
    if (node instanceof DrizzleQueryError) {
      return node.query;
    }
    node = node.cause;
  }
  return null;
};

const failedStatement = (
  error: unknown,
  pending: readonly SentMigration[],
): SchemaStepFailure["statement"] => {
  const query = failedQuery(error);
  const places = pending.flatMap(({ name, sql }) =>
    sql.flatMap((statement, index) =>
      statement === query
        ? [{ migration: name, position: index + 1, of: sql.length }]
        : [],
    ),
  );
  const first = places.at(0);
  const last = places.at(-1);
  return first === undefined || last === undefined
    ? null
    : { places: places.length, first, last };
};

/** Never carries SQL, server text or values: they may hold data. */
export const describeSchemaStepFailure = (
  error: unknown,
  pending: readonly SentMigration[],
): SchemaStepFailure => ({
  statement: failedStatement(error, pending),
  stoppedBy: isPgError(error, PG_ERROR.LOCK_NOT_AVAILABLE)
    ? "lock_timeout"
    : (pgCancellation(error) ?? null),
});
