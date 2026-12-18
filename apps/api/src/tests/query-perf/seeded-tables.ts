import { panic } from "better-result";
import { sql } from "drizzle-orm";

import { executedRows } from "@/api/lib/db/executed-rows";
import { isRecord } from "@/api/lib/type-guards";
import type { GatedTestDb } from "@/api/tests/gated-test-database";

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

/**
 * Runs a seed, then freezes the physical state measurements read: autovacuum
 * off for every relation and its TOAST table (the fixture database starts so;
 * this covers relations the seed created) and a VACUUM (ANALYZE) of every
 * relation holding rows, so page counts depend on code and fixture, not vacuum
 * timing. An empty relation keeps no statistics, as in a fresh database:
 * analyzed as empty, the planner would scan it sequentially, which no
 * production-sized table would get.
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
        sql`VACUUM (ANALYZE) ${sql.identifier(relation.name)}`,
      );
    }
  }
  lap("autovacuum off and VACUUM (ANALYZE) of every seeded relation");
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
