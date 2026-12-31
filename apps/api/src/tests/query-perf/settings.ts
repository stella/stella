import { panic } from "better-result";
import { type SQL, sql } from "drizzle-orm";
import * as v from "valibot";

import type { TransactionOf } from "@/api/db/scoped";
import { executedRows } from "@/api/lib/db/executed-rows";
import type { GatedTestDb } from "@/api/tests/gated-test-database";

import plannerSettings from "./planner-settings.json" with { type: "json" };

/** PostgreSQL's largest statistics target. */
const STATISTICS_TARGET_MAX = 10_000;

const parseStatisticsTarget = (value: string) => {
  const target = /^[1-9][0-9]*$/u.test(value) ? Number(value) : Number.NaN;
  return target <= STATISTICS_TARGET_MAX
    ? target
    : panic(
        `Query perf default_statistics_target must be an integer from 1 to ${String(STATISTICS_TARGET_MAX)}`,
      );
};

const statisticsTarget = parseStatisticsTarget(
  plannerSettings.default_statistics_target,
);
/**
 * Rows ANALYZE reads at the query-perf statistics target: 300 per unit of
 * target. A table of at most this many rows (and pages) is read whole, so its
 * statistics are a function of its rows; a larger one is sampled at random,
 * and a plan near a cost tie can flip between two runs of identical code.
 */
export const QUERY_PERF_FULL_SAMPLE_ROWS = 300 * statisticsTarget;

// Startup settings cover seed, VACUUM, policy DDL and database DDL outside
// transactions. Every ANALYZE a fixture runs uses the committed statistics
// target, so the seed's statistics are the same on every run. VACUUM marks a
// page all-visible only once the commit of its rows is flushed; without a
// synchronous commit, an index-only scan's heap reads depend on that timing.
export const QUERY_PERF_CONNECTION_SETTINGS = {
  statement_timeout: 30_000,
  lock_timeout: 3000,
  default_statistics_target: statisticsTarget,
  synchronous_commit: "on",
} as const;
/**
 * A template copy (`CREATE DATABASE ... TEMPLATE`) copies a whole database:
 * on a loaded runner a large seeded template takes longer than the generic
 * statement bound. Its session is bounded by what is left of the profile's
 * own budget instead, so the copy fails only once that budget is spent.
 */
export const queryPerfTemplateCopySettings = (remainingMs: number) => ({
  ...QUERY_PERF_CONNECTION_SETTINGS,
  statement_timeout: Math.max(1, Math.ceil(remainingMs)),
});

export const QUERY_PERF_DIAGNOSTIC_CONNECTION_SETTINGS = {
  statement_timeout: 2000,
  lock_timeout: 1000,
} as const;
export const QUERY_PERF_JIT = () => {
  switch (plannerSettings.jit) {
    case "on":
      return "on";
    case "off":
      return "off";
    default:
      return panic("Query perf jit must be on or off");
  }
};

/** Values a measurement sets in place of the file's, which its assertion then expects. */
export type PlannerOverrides = Partial<
  Record<keyof typeof plannerSettings, string>
>;

export const applyPlannerSettings = async (
  tx: TransactionOf<GatedTestDb>,
  overrides: PlannerOverrides = {},
) => {
  const values = { ...plannerSettings, ...overrides };
  // Literal names keep timeout mutations auditable; the total map prevents unapplied settings.
  const settings = {
    jit: sql`set_config('jit', ${values.jit}, true)`,
    work_mem: sql`set_config('work_mem', ${values.work_mem}, true)`,
    random_page_cost: sql`set_config('random_page_cost', ${values.random_page_cost}, true)`,
    seq_page_cost: sql`set_config('seq_page_cost', ${values.seq_page_cost}, true)`,
    effective_cache_size: sql`set_config('effective_cache_size', ${values.effective_cache_size}, true)`,
    effective_io_concurrency: sql`set_config('effective_io_concurrency', ${values.effective_io_concurrency}, true)`,
    default_statistics_target: sql`set_config('default_statistics_target', ${values.default_statistics_target}, true)`,
    max_parallel_workers_per_gather: sql`set_config('max_parallel_workers_per_gather', ${values.max_parallel_workers_per_gather}, true)`,
  } satisfies Record<keyof typeof plannerSettings, SQL>;
  await tx.execute(sql`SELECT ${sql.join(Object.values(settings), sql`, `)}`);
};

/** The measuring role: `stella` under row security, or the fixture's owner. */
type MeasuringRole = "stella" | "owner";

export const assertPlannerSettings = async (
  tx: TransactionOf<GatedTestDb>,
  role: MeasuringRole = "stella",
  overrides: PlannerOverrides = {},
) => {
  for (const [name, value] of Object.entries({
    ...plannerSettings,
    ...overrides,
  })) {
    // db-await-in-loop: bounded planner GUC file; verify every effective value as the measuring role.
    const row = v.parse(
      v.record(v.string(), v.string()),
      executedRows(await tx.execute(sql`SHOW ${sql.identifier(name)}`)).at(0),
    );
    if (row[name] !== value) {
      panic(
        `Query perf setting ${name}: expected ${value}, got ${String(row[name])}`,
      );
    }
  }
  if (role === "owner") {
    // Public corpus statements run as the scheduler's owner role; only the
    // server version is asserted.
    const { version } = v.parse(
      v.strictObject({ version: v.number() }),
      executedRows(
        await tx.execute(
          sql`SELECT current_setting('server_version_num')::integer AS version`,
        ),
      ).at(0),
    );
    if (version < 180_000 || version >= 190_000) {
      panic("Query perf requires PostgreSQL 18");
    }
    return;
  }
  const row = v.parse(
    v.strictObject({
      role: v.string(),
      row_security: v.string(),
      version: v.number(),
      role_enforces_rls: v.boolean(),
      tables_enforce_rls: v.boolean(),
    }),
    executedRows(
      await tx.execute(sql`SELECT current_user AS role, current_setting('row_security') AS row_security, current_setting('server_version_num')::integer AS version,
    (SELECT NOT rolbypassrls AND NOT rolsuper FROM pg_roles WHERE rolname = current_user) AS role_enforces_rls,
    (SELECT count(*) = 4 AND bool_and(relrowsecurity) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relname IN ('search_documents', 'entities', 'entity_versions', 'workspaces')) AS tables_enforce_rls`),
    ).at(0),
  );
  if (
    row.role !== "stella" ||
    row.row_security !== "on" ||
    row.version < 180_000 ||
    row.version >= 190_000 ||
    !row.role_enforces_rls ||
    !row.tables_enforce_rls
  ) {
    panic(
      "Query perf requires PostgreSQL 18 as stella with row security enabled",
    );
  }
};
