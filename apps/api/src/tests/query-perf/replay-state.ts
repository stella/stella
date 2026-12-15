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
 * Read them in the capture transaction, with recording stopped, before it
 * rolls back. The settle step adds every table whose cumulative statistics
 * moved, which also covers writes these counters can omit.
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
 * Ask this connection to flush its pending table statistics as soon as its
 * transaction ends. A capture runs it, with recording stopped, before it
 * rolls back, so the settle step that follows reads its writes.
 */
export const flushStatisticsAtTransactionEnd = async (tx: Executor) => {
  await tx.execute(sql`SELECT pg_catalog.pg_stat_force_next_flush()`);
};

// The statistics views and functions: no job reads them, the measurement does.
const MEASUREMENT_STATISTICS_QUERY = /\bpg_stat_/iu;

/**
 * Refuse a capture that recorded one of the measurement's own statistics
 * queries: replayed, it would be measured as the job's work.
 */
export const assertCapturedJobStatements = (
  label: string,
  captured: readonly { text: string }[],
) => {
  const own = captured.filter(({ text }) =>
    MEASUREMENT_STATISTICS_QUERY.test(text),
  );
  if (own.length > 0) {
    panic(
      `${label}: the capture recorded ${String(own.length)} statistics queries of the measurement; stop recording before reading them`,
    );
  }
};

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

const fixtureDatabase = v.tuple([
  v.object({ name: v.string(), oid: v.string() }),
]);

const tableStatistics = v.array(
  v.object({
    relid: v.string(),
    schema: v.string(),
    name: v.string(),
    writes: v.string(),
    dead: v.number(),
  }),
);

/** The index a table is rewritten in the order of, when it has one. */
const orderingIndex = v.union([
  v.tuple([]),
  v.tuple([v.object({ name: v.string() })]),
]);

/**
 * Each fixture database's write count per table as its last settle left it.
 * Databases are keyed by name and oid, tables by oid: one created again under
 * the same name starts from nothing, however many writes its predecessor had.
 */
const ledgers = new Map<string, Map<string, string>>();

const tableKey = ({ schema, name }: TouchedTable) => `${schema}.${name}`;

/**
 * The cumulative statistics of every user table, after this connection
 * flushed its own. The fixture runs on one connection, and a capture on its
 * own connection flushes before it ends (`flushStatisticsAtTransactionEnd`).
 */
const readTableStatistics = async (database: Executor) => {
  // The flush runs when the connection goes idle after this statement.
  await database.execute(sql`SELECT pg_catalog.pg_stat_force_next_flush()`);
  return v.parse(
    tableStatistics,
    executedRows(
      await database.execute(sql`SELECT statistics.relid::text AS relid,
          statistics.schemaname AS schema,
          statistics.relname AS name,
          (statistics.n_tup_ins + statistics.n_tup_upd + statistics.n_tup_del)::text AS writes,
          statistics.n_dead_tup::int AS dead
        FROM pg_catalog.pg_stat_user_tables statistics
        WHERE statistics.schemaname !~ '^pg_temp'
        ORDER BY statistics.schemaname, statistics.relname`),
    ),
  );
};

/** What one settle rewrote and how long it took. */
export type SettledLayout = { tables: TouchedTable[]; ms: number };

/**
 * Give the next measurement a physical layout that only the live rows
 * decide. Write and read pages depend on the dead entries earlier runs left,
 * rolled back or committed in place, and on the index splits and appended
 * pages seeds and runs caused, which a plain VACUUM keeps.
 *
 * Every table whose layout could have changed since the last settle is
 * rewritten, its indexes rebuilt from the live rows: the tables `changed`
 * names (a transaction's own counters), every table whose cumulative write
 * count moved, and every table holding dead tuples, which also catches a
 * write inside a rolled-back savepoint or a speculative insert. A rewrite
 * keeps the rows' physical order, which in-place updates change, so a table
 * is rewritten in the order of its primary key, or of its first full btree
 * index (`CLUSTER`); one with neither is only scanned whole, in any order,
 * and gets `VACUUM (FULL)`. A plain VACUUM then clears the dead count the
 * rewrite leaves in the statistics, so the next settle sees only new writes, and a catalog VACUUM
 * clears the dead catalog entries the rewrite and the planning after it
 * read. Each size and each job therefore starts from the same layout, in
 * whatever order the jobs run.
 *
 * Runs only in a query-perf fixture database, which the measurement creates
 * and drops, and production modules cannot import this one
 * (`restricted-import/no-test-support-import`).
 */
export const settleMeasuredLayout = async (
  database: Executor,
  changed: readonly TouchedTable[] = [],
): Promise<SettledLayout> => {
  const [fixture] = v.parse(
    fixtureDatabase,
    executedRows(
      await database.execute(sql`SELECT current_database() AS name,
          oid::text AS oid
        FROM pg_catalog.pg_database WHERE datname = current_database()`),
    ),
  );
  if (!fixture.name.startsWith(QUERY_PERF_DATABASE_PREFIX)) {
    return panic(
      "Settling measured tables rewrites them; it runs only in a query-perf fixture database",
    );
  }
  const started = performance.now();
  const ledgerKey = `${fixture.name}:${fixture.oid}`;
  const ledger = ledgers.get(ledgerKey) ?? new Map<string, string>();
  const statistics = await readTableStatistics(database);
  const present = new Set(statistics.map(tableKey));
  const tables = new Map<string, TouchedTable>();
  for (const table of changed) {
    if (present.has(tableKey(table))) {
      tables.set(tableKey(table), { schema: table.schema, name: table.name });
    }
  }
  for (const row of statistics) {
    const moved = (ledger.get(row.relid) ?? "0") !== row.writes;
    if (moved || row.dead > 0) {
      tables.set(tableKey(row), { schema: row.schema, name: row.name });
    }
  }
  const settled = [...tables.values()];
  for (const table of settled) {
    const relation = sql`${sql.identifier(table.schema)}.${sql.identifier(table.name)}`;
    // db-await-in-loop: each table's own ordering index, read before its rewrite.
    const [order] = v.parse(
      orderingIndex,
      executedRows(
        await database.execute(sql`SELECT index_class.relname AS name
          FROM pg_catalog.pg_index i
          JOIN pg_catalog.pg_class index_class ON index_class.oid = i.indexrelid
          JOIN pg_catalog.pg_am access ON access.oid = index_class.relam
          WHERE i.indrelid = format('%I.%I', ${table.schema}::text, ${table.name}::text)::regclass
            AND access.amname = 'btree' AND i.indisvalid AND i.indpred IS NULL
          ORDER BY i.indisprimary DESC, i.indexrelid
          LIMIT 1`),
      ),
    );
    // db-await-in-loop: one rewrite at a time; each takes the table's exclusive lock.
    await database.execute(
      order === undefined
        ? sql`VACUUM (FULL) ${relation}`
        : sql`CLUSTER ${relation} USING ${sql.identifier(order.name)}`,
    );
    // db-await-in-loop: the rewrite leaves the dead count in the statistics; this clears it.
    await database.execute(sql`VACUUM ${relation}`);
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
  ledgers.set(
    ledgerKey,
    new Map(
      (await readTableStatistics(database)).map(
        (row) => [row.relid, row.writes] as const,
      ),
    ),
  );
  return { tables: settled, ms: performance.now() - started };
};

/** Two settles' results as one. */
export const combineSettled = (...settles: readonly SettledLayout[]) => ({
  settledTables: new Set(settles.flatMap(({ tables }) => tables.map(tableKey)))
    .size,
  settleMs: settles.reduce((total, { ms }) => total + ms, 0),
});
