import { panic } from "better-result";
import { sql } from "drizzle-orm";
import * as v from "valibot";

import type { TransactionOf } from "@/api/db/scoped";
import { executedRows } from "@/api/lib/db/executed-rows";
import type { GatedTestDb } from "@/api/tests/gated-test-database";

import { QUERY_PERF_DATABASE_PREFIX } from "./profiles";

type Executor = Pick<TransactionOf<GatedTestDb>, "execute">;

const touchedTable = v.object({ schema: v.string(), name: v.string() });

/** A user table a measured run changed. */
export type TouchedTable = v.InferOutput<typeof touchedTable>;

/**
 * The user tables the transaction has changed so far, from its own counters.
 * Read them in the capture transaction before it rolls back. The replay runs
 * the captured statements, so it changes these tables and no others.
 */
export const transactionChangedTables = async (
  tx: Executor,
): Promise<TouchedTable[]> =>
  v.parse(
    v.array(touchedTable),
    executedRows(
      await tx.execute(sql`SELECT counters.schemaname AS schema,
          counters.relname AS name
        FROM pg_catalog.pg_stat_xact_user_tables counters
        WHERE counters.schemaname !~ '^pg_temp'
          AND counters.n_tup_ins + counters.n_tup_upd + counters.n_tup_del > 0
        ORDER BY counters.schemaname, counters.relname`),
    ),
  );

/**
 * The catalogs a statement reads when it is planned again after a table it
 * reads is rewritten. Their dead entries come from earlier DDL and rewrites.
 */
const REPLANNED_CATALOGS = [
  "pg_class",
  "pg_attribute",
  "pg_index",
  "pg_statistic",
  "pg_type",
  "pg_depend",
  "pg_constraint",
  "pg_inherits",
  "pg_trigger",
  "pg_rewrite",
  "pg_policy",
] as const;

const currentDatabase = v.tuple([v.object({ name: v.string() })]);

/**
 * Give a replay a physical state that only the live rows decide. Write and
 * read pages depend on the dead entries rolled-back runs leave in the tables
 * they change and on the index splits those caused, which a plain VACUUM
 * keeps. `VACUUM (FULL)` rewrites each table the capture changed and rebuilds
 * its indexes from the live rows; the catalog VACUUM then clears the dead
 * catalog entries the rewrite and the planning after it read.
 *
 * A measured run settles its changed tables before its replay, for the
 * capture's dead copies, and after it, for the replay's own, so it leaves
 * none behind: a table a run only reads carries none either, and is never
 * rewritten.
 *
 * Runs only in a query-perf fixture database, which the measurement creates
 * and drops, and production modules cannot import this one
 * (`restricted-import/no-test-support-import`). Returns how long it took.
 */
export const settleMeasuredTables = async (
  database: Executor,
  tables: readonly TouchedTable[],
): Promise<number> => {
  const [{ name }] = v.parse(
    currentDatabase,
    executedRows(
      await database.execute(sql`SELECT current_database() AS name`),
    ),
  );
  if (!name.startsWith(QUERY_PERF_DATABASE_PREFIX)) {
    return panic(
      "Settling measured tables rewrites them; it runs only in a query-perf fixture database",
    );
  }
  const started = performance.now();
  for (const table of tables) {
    // db-await-in-loop: one rewrite at a time; each takes the table's exclusive lock.
    await database.execute(
      sql`VACUUM (FULL) ${sql.identifier(table.schema)}.${sql.identifier(table.name)}`,
    );
  }
  await database.execute(
    sql`VACUUM ${sql.join(
      REPLANNED_CATALOGS.map(
        (catalog) =>
          sql`${sql.identifier("pg_catalog")}.${sql.identifier(catalog)}`,
      ),
      sql`, `,
    )}`,
  );
  return performance.now() - started;
};
