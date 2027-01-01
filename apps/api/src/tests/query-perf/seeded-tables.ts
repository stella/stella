import { panic } from "better-result";
import { getTableName, inArray, sql } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";

import { executedRows } from "@/api/lib/db/executed-rows";
import { isRecord } from "@/api/lib/type-guards";
import type { GatedTestDb } from "@/api/tests/gated-test-database";
import { vacuumWithIndexCleanup } from "@/api/tests/query-plans/visibility";

import { QUERY_PERF_FULL_SAMPLE_ROWS } from "./settings";

const RELATION_KIND = {
  TABLE: "r",
  MATERIALIZED_VIEW: "m",
} as const;

type Relation = {
  name: string;
  kind: (typeof RELATION_KIND)[keyof typeof RELATION_KIND];
  /** False for a materialized view created WITH NO DATA, which cannot be read. */
  populated: boolean;
  /** True when the relation has a TOAST table, which autovacuum visits on its own. */
  toasted: boolean;
};

const isRelation = (row: unknown): row is Relation =>
  isRecord(row) &&
  typeof row["name"] === "string" &&
  typeof row["populated"] === "boolean" &&
  typeof row["toasted"] === "boolean" &&
  (row["kind"] === RELATION_KIND.TABLE ||
    row["kind"] === RELATION_KIND.MATERIALIZED_VIEW);

/**
 * Every relation a measured statement can read. Write statistics would name
 * only the tables a seed touched, but they are flushed per connection and
 * asynchronously, so on a pool they can miss a table; listing all of them
 * keeps the maintained set a function of the schema alone.
 */
const publicRelations = async (database: GatedTestDb) => {
  const rows = executedRows(
    await database.execute(sql`SELECT c.relname AS name, c.relkind AS kind,
        c.relispopulated AS populated, c.reltoastrelid <> 0 AS toasted
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public'
        AND c.relkind IN (${RELATION_KIND.TABLE}, ${RELATION_KIND.MATERIALIZED_VIEW})
      ORDER BY c.relname`),
  );
  if (!rows.every(isRelation)) {
    return panic("Could not decode public relations");
  }
  return rows;
};

const hasRows = async (database: GatedTestDb, name: string) => {
  const row = executedRows(
    await database.execute(
      sql`SELECT EXISTS (SELECT 1 FROM ${sql.identifier(name)}) AS populated`,
    ),
  ).at(0);
  return isRecord(row) && row["populated"] === true;
};

const isUsedRelation = (row: unknown): row is { name: string; pages: number } =>
  isRecord(row) &&
  typeof row["name"] === "string" &&
  typeof row["pages"] === "number";

/**
 * Fails when the fixture database was copied from one that tests have used.
 * A copy takes the rows and the pages of deleted rows along, and both change
 * the plans and the counts a scorecard measures. Migrations alone leave every
 * table of an organization or a matter without a page, and its B-tree indexes
 * with their first page only. The indexes tell after a vacuum: it gives the
 * pages of deleted rows back, but never those of a B-tree. Run before the seed.
 */
export const assertUnusedCopy = async (database: GatedTestDb) => {
  const used = executedRows(
    await database.execute(sql`SELECT c.relname AS name,
        (pg_relation_size(c.oid) / current_setting('block_size')::bigint)::integer AS pages
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public'
        AND c.relkind = ${RELATION_KIND.TABLE}
        AND (pg_relation_size(c.oid) > 0 OR EXISTS (
          SELECT 1 FROM pg_index x
          JOIN pg_class i ON i.oid = x.indexrelid
          JOIN pg_am m ON m.oid = i.relam
          WHERE x.indrelid = c.oid AND m.amname = 'btree'
            AND pg_relation_size(i.oid) > current_setting('block_size')::bigint))
        AND EXISTS (SELECT 1 FROM pg_attribute a
          WHERE a.attrelid = c.oid AND NOT a.attisdropped
            AND a.attname IN ('organization_id', 'workspace_id'))
      ORDER BY c.relname`),
  );
  if (!used.every(isUsedRelation)) {
    return panic("Could not decode the tables of a copied database");
  }
  if (used.length > 0) {
    return panic(
      `The test database was used before this measurement: ${used
        .map(({ name, pages }) => `${name} (${String(pages)} pages)`)
        .join(
          ", ",
        )}. Make it anew with \`bash scripts/shared-test-postgres.sh drop --tree "$PWD"\`, then \`prepare --tree "$PWD"\`. If a new one is refused too, a migration writes to these tables: leave them out of this check`,
    );
  }
  return undefined;
};

const autovacuumOff = ({ name, kind, toasted }: Relation) => {
  const options = toasted
    ? sql`(autovacuum_enabled = false, toast.autovacuum_enabled = false)`
    : sql`(autovacuum_enabled = false)`;
  return kind === RELATION_KIND.TABLE
    ? sql`ALTER TABLE ${sql.identifier(name)} SET ${options}`
    : sql`ALTER MATERIALIZED VIEW ${sql.identifier(name)} SET ${options}`;
};

/**
 * Turns autovacuum off for every relation and its TOAST table, so page counts
 * never depend on when a background worker last vacuumed or analyzed one.
 * Autovacuum is a server setting, so each relation opts out on its own. Run
 * on a fixture database as it is created; a seed that creates relations runs
 * it again (see `withSeededTableMaintenance`).
 */
export const disableAutovacuum = async (database: GatedTestDb) => {
  for (const relation of await publicRelations(database)) {
    // db-await-in-loop: ALTER TABLE takes one relation per statement.
    await database.execute(autovacuumOff(relation));
  }
};

/**
 * Logs how long each step of a seed took, from the previous step's end, so
 * seeding time is cut where it is spent rather than budgeted around.
 */
export const seedStepClock = (seed: string) => {
  let last = performance.now();
  return (step: string) => {
    const now = performance.now();
    process.stdout.write(
      `${JSON.stringify({
        event: "query_perf_seed_step",
        seed,
        step,
        durationMs: Math.round(now - last),
      })}\n`,
    );
    last = now;
  };
};

/** How long a fixture waits for open transactions, and how often it looks. */
const SETTLE_LIMIT_MS = 30_000;
const SETTLE_PAUSE_MS = 250;

const isUnsettledRelation = (row: unknown): row is { name: string } =>
  isRecord(row) && typeof row["name"] === "string";

/**
 * Relations whose last VACUUM left a page not all-visible: the named ones, or
 * every one with rows. A named one counts without rows too, since rows just
 * deleted stay on its pages while another session may still read them.
 */
const unsettledRelations = async (
  database: GatedTestDb,
  names?: readonly string[],
) => {
  const rows = executedRows(
    await database.execute(sql`SELECT c.relname AS name
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public'
        AND c.relkind IN (${RELATION_KIND.TABLE}, ${RELATION_KIND.MATERIALIZED_VIEW})
        AND ${names === undefined ? sql`c.reltuples > 0` : inArray(sql`c.relname`, [...names])}
        AND c.relallvisible < c.relpages
      ORDER BY c.relname`),
  );
  if (!rows.every(isUnsettledRelation)) {
    return panic("Could not decode unsettled relations");
  }
  return rows.map(({ name }) => name);
};

/**
 * What can hold VACUUM back from a table of this database: the session with
 * the oldest transaction or snapshot, and the oldest prepared transaction and
 * replication slot. Sessions of other databases hold back shared tables only;
 * one without a database, such as a WAL sender, holds back every table.
 */
const oldestHolders = async (database: GatedTestDb) =>
  JSON.stringify(
    executedRows(
      await database.execute(sql`(SELECT 'session' AS kind,
            concat_ws(' ', pid, datname, backend_type, state, application_name) AS holder,
            backend_xid::text AS xid, backend_xmin::text AS xmin
          FROM pg_stat_activity
          WHERE (backend_xid IS NOT NULL OR backend_xmin IS NOT NULL)
            AND pid <> pg_backend_pid()
            AND (datname = current_database() OR datname IS NULL)
          ORDER BY greatest(age(backend_xid), age(backend_xmin)) DESC
          LIMIT 1)
        UNION ALL
        (SELECT 'prepared transaction', gid, transaction::text, NULL
          FROM pg_prepared_xacts WHERE database = current_database()
          ORDER BY age(transaction) DESC LIMIT 1)
        UNION ALL
        (SELECT 'replication slot', slot_name::text, NULL, xmin::text
          FROM pg_replication_slots WHERE xmin IS NOT NULL
          ORDER BY age(xmin) DESC LIMIT 1)`),
    ),
  );

/**
 * Vacuums until every page is all-visible. VACUUM marks a page only when no
 * open transaction could still miss its rows, and another session may hold
 * one just then; the planner prices an index-only scan by the marked pages.
 */
const settleVisibility = async (
  database: GatedTestDb,
  names?: readonly string[],
) => {
  const startedAt = performance.now();
  let unsettled = await unsettledRelations(database, names);
  while (unsettled.length > 0) {
    // db-await-in-loop: read while the relations are unsettled, so a holder still shows.
    const holder = await oldestHolders(database);
    process.stdout.write(
      `${JSON.stringify({ event: "query_perf_unsettled", relations: unsettled, holder })}\n`,
    );
    if (performance.now() - startedAt > SETTLE_LIMIT_MS) {
      panic(
        `Pages stay not all-visible after VACUUM in ${unsettled.join(", ")}; may be held back by: ${holder}`,
      );
    }
    // db-await-in-loop: waits for the open transaction, then vacuums again.
    await Bun.sleep(SETTLE_PAUSE_MS);
    for (const name of unsettled) {
      // db-await-in-loop: PostgreSQL requires one relation per VACUUM statement.
      await database.execute(vacuumWithIndexCleanup(name, { analyze: false }));
    }
    // db-await-in-loop: the relations the next attempt still has to vacuum.
    unsettled = await unsettledRelations(database, names);
  }
};

/**
 * Clears the rows a fixture just deleted from its tables, waiting for any
 * session that may still read them: left behind, they and their index entries
 * add pages to the next measured run.
 */
export const vacuumDeletedRows = async (
  database: GatedTestDb,
  tables: readonly PgTable[],
) => {
  const names = tables.map(getTableName);
  for (const name of names) {
    // db-await-in-loop: PostgreSQL requires one relation per VACUUM statement.
    await database.execute(vacuumWithIndexCleanup(name, { analyze: false }));
  }
  await settleVisibility(database, names);
};

/**
 * Runs a seed, then freezes the physical state measurements read: autovacuum
 * off for every relation and its TOAST table (the fixture database starts so;
 * this covers relations the seed created) and a VACUUM (ANALYZE) of every
 * relation holding rows, repeated until every page is all-visible, so page
 * counts depend on code and fixture, not vacuum timing. An empty relation
 * keeps no statistics, as in a fresh database: analyzed as empty, the planner
 * would scan it sequentially, which no production-sized table would get.
 */
export const withSeededTableMaintenance = async <T>(
  database: GatedTestDb,
  seed: () => Promise<T>,
) => {
  const value = await seed();
  const lap = seedStepClock("table maintenance");
  for (const relation of await publicRelations(database)) {
    // db-await-in-loop: PostgreSQL requires one relation per VACUUM statement.
    await database.execute(autovacuumOff(relation));
    if (relation.populated && (await hasRows(database, relation.name))) {
      await database.execute(
        vacuumWithIndexCleanup(relation.name, { analyze: true }),
      );
    }
  }
  lap("autovacuum off and VACUUM (ANALYZE) of every seeded relation");
  await settleVisibility(database);
  lap("every page all-visible");
  return value;
};

/** Heap tuples an 8 kB page can hold (`MaxHeapTuplesPerPage`). */
const HEAP_TUPLES_PER_PAGE_MAX = 291;

const isSampledRelation = (
  row: unknown,
): row is { name: string; pages: number } =>
  isRecord(row) &&
  typeof row["name"] === "string" &&
  typeof row["pages"] === "number";

/**
 * Fails the profile when a relation is too large for ANALYZE to read whole
 * at the committed statistics target: its statistics would come from a
 * random sample. Only a relation with more pages than the target's rows can
 * fill is counted, so the check reads a few large tables at most.
 */
export const assertWholeTableStatistics = async (database: GatedTestDb) => {
  const candidates = executedRows(
    await database.execute(sql`SELECT c.relname AS name,
        (pg_relation_size(c.oid) / current_setting('block_size')::bigint)::integer AS pages
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public'
        AND c.relkind IN (${RELATION_KIND.TABLE}, ${RELATION_KIND.MATERIALIZED_VIEW})
        AND c.relispopulated
        AND pg_relation_size(c.oid) / current_setting('block_size')::bigint
          > ${Math.floor(QUERY_PERF_FULL_SAMPLE_ROWS / HEAP_TUPLES_PER_PAGE_MAX)}
      ORDER BY c.relname`),
  );
  if (!candidates.every(isSampledRelation)) {
    panic("Could not decode relation sizes");
  }
  const sampled: string[] = [];
  for (const { name, pages } of candidates) {
    // db-await-in-loop: one count per relation large enough to need it.
    const row = executedRows(
      await database.execute(
        sql`SELECT count(*)::bigint::text AS rows FROM ${sql.identifier(name)}`,
      ),
    ).at(0);
    const counted = isRecord(row) ? row["rows"] : undefined;
    const rows =
      typeof counted === "string" && /^[0-9]+$/u.test(counted)
        ? Number(counted)
        : Number.NaN;
    if (!Number.isSafeInteger(rows)) {
      panic(`Could not count the rows of ${name}`);
    }
    if (
      rows > QUERY_PERF_FULL_SAMPLE_ROWS ||
      pages > QUERY_PERF_FULL_SAMPLE_ROWS
    ) {
      sampled.push(`${name} (${String(rows)} rows, ${String(pages)} pages)`);
    }
  }
  if (sampled.length > 0) {
    panic(
      `Query perf statistics would be sampled for ${sampled.join(", ")}: ANALYZE reads ${String(QUERY_PERF_FULL_SAMPLE_ROWS)} rows whole; raise default_statistics_target in planner-settings.json`,
    );
  }
};
