import { panic } from "better-result";
import { sql } from "drizzle-orm";
import * as v from "valibot";

import type {
  CaseLawPublicReadDb,
  CaseLawPublicReadTransaction,
} from "@/api/lib/case-law-public-read-db";
import { executedRows } from "@/api/lib/db/executed-rows";
import {
  configureReadTransaction,
  SHARED_PUBLIC_LAW_READ_GUARDS,
} from "@/api/lib/public-law-read-db";
import type { GatedTestDb } from "@/api/tests/gated-test-database";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { scanOccurrences } from "@/api/tests/query-plans/plan-walker";

import { indexSearchesOf, metricsFromPlan } from "./measurement";
import { heapFetches, rowsRead } from "./plan-analyzer";
import { measureJobStatements } from "./statement-measurement";

/**
 * A public reader over the measured fixture: each read opens its own
 * transaction as the public-law reader role under the public read guards,
 * as `publicLawReadDb` does in production.
 */
export const measuredCaseLawDb = (
  database: GatedTestDb,
  onRead: () => void = () => undefined,
) =>
  asTestRaw<CaseLawPublicReadDb>(
    async <T>(
      read: (tx: CaseLawPublicReadTransaction) => Promise<T>,
      options?: Parameters<CaseLawPublicReadDb>[1],
    ): Promise<T> => {
      onRead();
      const isolation = options?.isolation ?? "read-committed";
      // The measurement sets its planner options before this callback runs, and
      // Postgres refuses to change the level after a query, so BEGIN names it.
      return await database.transaction(
        async (tx) => {
          await configureReadTransaction(
            tx,
            isolation,
            SHARED_PUBLIC_LAW_READ_GUARDS,
          );
          return await read(asTestRaw<CaseLawPublicReadTransaction>(tx));
        },
        {
          isolationLevel:
            isolation === "repeatable-read"
              ? "repeatable read"
              : "read committed",
        },
      );
    },
  );

type RequestWorkStatement = {
  text: string;
  sharedBlocks: number;
  executionTimeMs: number;
  /** Index descents, as PostgreSQL counts them (`indexSearchesOf`). */
  indexSearches: number;
  rowsRead: number;
  heapFetches: number;
  /** Each relation the statement scanned and how, to attribute its pages. */
  scans: readonly string[];
};

type RequestWork<T> = {
  value: T;
  /** Shared hit plus read blocks over every statement the request issued. */
  sharedBlocks: number;
  statements: readonly RequestWorkStatement[];
};

type MeasureRequestWorkOptions<T> = {
  /** The measured request, named in a refusal. */
  label: string;
  database: GatedTestDb;
  /**
   * The database the process's own pools connect to. The measured fixture
   * is a clone of it, so a read that went around the measured reader lands
   * there instead.
   */
  processDatabase: string;
  run: (caseLawDb: CaseLawPublicReadDb) => Promise<T>;
  /** Called as each read opens, in the context of the code that opened it. */
  onRead?: () => void;
};

/**
 * Sessions on the process's configured database, as `pg_stat_activity`
 * describes them, so a refusal names where each came from.
 */
const processSessions = async (database: GatedTestDb, name: string) =>
  v.parse(
    v.array(
      v.object({
        application: v.string(),
        state: v.nullable(v.string()),
        query: v.nullable(v.string()),
      }),
    ),
    executedRows(
      await database.execute(
        sql`SELECT application_name AS application, state, left(query, 160) AS query
          FROM pg_stat_activity
          WHERE datname = ${name} AND backend_type = 'client backend'`,
      ),
    ),
  );

/**
 * One request of a public read surface, every statement it issues explained
 * with `EXPLAIN (ANALYZE, BUFFERS)` right before it runs. Shared hit plus
 * read blocks do not depend on what the cache holds, so the sum is the
 * request's read work at this corpus, whatever ran before it.
 *
 * The measurement stands for the whole request only if every read went
 * through the measured reader. The process's own pools (the global public
 * reader, the root and row-security pools) connect to the configured
 * database, never to the fixture, and keep their sessions open; a session
 * there after the request is a read the measurement did not see.
 *
 * Every statement is planned serially. The gate bounds how a request's page
 * reads grow from N to 2N under serial plans; production may run the same
 * statement with parallel workers, so it does not bound production's page
 * count. Two sources of a reading that moves on identical code are closed:
 * - parallel workers, here: a participant that gets outer rows builds its
 *   own copy of an unshared hash, so the count depends on how many arrive in
 *   time;
 * - a plan that flips with a random ANALYZE sample: every fixture table is
 *   analyzed whole (`QUERY_PERF_FULL_SAMPLE_ROWS`).
 */
export const measureRequestWork = async <T>({
  label,
  database,
  processDatabase,
  run,
  onRead = () => undefined,
}: MeasureRequestWorkOptions<T>): Promise<RequestWork<T>> => {
  const measured = await measureJobStatements({
    label,
    database,
    // Pages are the gate here; time is not resampled.
    overTimeAllowance: () => false,
    // The calendar walk read 4522, 4545 or 4568 pages on identical code as
    // one, two or three participants built the hash.
    plannerOverrides: { max_parallel_workers_per_gather: "0" },
    run: async (measuredDatabase) =>
      await run(measuredCaseLawDb(measuredDatabase, onRead)),
  });
  const escaped = await processSessions(database, processDatabase);
  if (escaped.length > 0) {
    return panic(
      `${label}: the request opened ${String(escaped.length)} sessions on ${processDatabase} beside the measured reader; route every read of the surface through the injected reader: ${JSON.stringify(escaped)}`,
    );
  }
  const statements = measured.statements.map(({ query, plan }) => ({
    text: query.text,
    ...metricsFromPlan(plan),
    indexSearches: indexSearchesOf(plan.Plan),
    rowsRead: rowsRead(plan.Plan),
    heapFetches: heapFetches(plan.Plan),
    scans: scanOccurrences(plan.Plan).map(
      ({ relation, nodeType, index, indexCond, filter, rows }) =>
        [
          `${nodeType} ${relation}`,
          index === null ? "" : ` via ${index}`,
          indexCond === null ? "" : ` on ${indexCond}`,
          filter === null ? "" : ` filter ${filter}`,
          ` rows=${String(rows)}`,
        ].join(""),
    ),
  }));
  return {
    value: measured.value,
    sharedBlocks: statements.reduce(
      (total, { sharedBlocks }) => total + sharedBlocks,
      0,
    ),
    statements,
  };
};
