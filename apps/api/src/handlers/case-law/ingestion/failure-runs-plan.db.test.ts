import { expect, test } from "bun:test";

import { INGESTION_PAUSE_REASON } from "@stll/legal-atlas/ingestion-cycle";

import { createSafeId } from "@/api/lib/branded-types";
import { createTestPglite } from "@/api/tests/pglite-test-db";
import { relationRowsVisited } from "@/api/tests/query-perf/plan-analyzer";
import {
  explainRoot,
  indexedAccessPaths,
} from "@/api/tests/query-plans/plan-walker";

test("failure runs visit the same event rows as paused history grows", async () => {
  const tableName = "case_law_ingestion_events";
  const attemptIndex = "case_law_ingestion_events_source_attempt_idx";
  const sourceId = createSafeId<"caseLawSource">();
  const client = await createTestPglite();
  try {
    await client.query(
      `INSERT INTO case_law_sources (id, adapter_key, name)
       VALUES ($1, 'failure-runs-plan', 'Failure runs plan')`,
      [sourceId],
    );
    await client.query(
      `INSERT INTO case_law_ingestion_events
         (id, source_id, status, duration_ms, started_at, finished_at, error_message)
       SELECT gen_random_uuid(), $1, status, 1, happened_at, happened_at, message
       FROM (VALUES
         ('completed', TIMESTAMPTZ '2025-01-01 00:00:00+00', NULL),
         ('failed', TIMESTAMPTZ '2025-01-02 00:00:00+00', 'Publisher unavailable'),
         ('failed', TIMESTAMPTZ '2025-01-02 00:00:01+00', 'Publisher unavailable'),
         ('failed', TIMESTAMPTZ '2025-01-02 00:00:02+00', 'Publisher unavailable')
       ) AS history(status, happened_at, message)`,
      [sourceId],
    );

    // In this isolated database, let EXPLAIN inline the same deployed SQL
    // body so it can show each lateral scan instead of a Function Scan.
    await client.exec(
      "ALTER FUNCTION public.case_law_source_failure_runs(uuid[]) RESET search_path",
    );
    const addPauses = async (perInterval: number) => {
      await client.query(
        `INSERT INTO case_law_ingestion_events
           (id, source_id, status, pause_reason, duration_ms, started_at, finished_at)
         SELECT gen_random_uuid(), $1, 'paused', $3, 1,
           interval_start + n * interval '1 second',
           interval_start + n * interval '1 second'
         FROM (VALUES
           (TIMESTAMPTZ '2025-01-01 01:00:00+00'),
           (TIMESTAMPTZ '2025-01-03 00:00:00+00')
         ) AS pause_periods(interval_start)
         CROSS JOIN generate_series(1, $2::integer) AS pauses(n)`,
        [sourceId, perInterval, INGESTION_PAUSE_REASON.LOAD_GOVERNOR_YIELD],
      );
      await client.exec("ANALYZE case_law_ingestion_events");
    };
    const plan = async () =>
      await client.transaction(async (tx) => {
        await tx.exec("SET LOCAL enable_seqscan = off");
        await tx.exec("SET LOCAL enable_bitmapscan = off");
        return explainRoot(
          await tx.query(
            `EXPLAIN (ANALYZE, TIMING OFF, FORMAT JSON)
             SELECT * FROM public.case_law_source_failure_runs(ARRAY[$1::uuid])`,
            [sourceId],
          ),
        );
      });
    const rowsVisited = async () =>
      relationRowsVisited(await plan(), tableName);

    await addPauses(32);
    const small = await rowsVisited();
    await addPauses(288);
    const largePlan = await plan();
    expect(
      indexedAccessPaths(largePlan, tableName).filter(({ branches }) =>
        branches.some(({ indexName }) => indexName === attemptIndex),
      ),
    ).toHaveLength(4);
    expect(small).toBeGreaterThan(0);
    expect(small).toBeLessThan(20);
    expect(relationRowsVisited(largePlan, tableName)).toBe(small);

    // The full-history index can still return the right result, but it
    // must walk the paused rows before its limit can stop it.
    await client.exec(`DROP INDEX public.${attemptIndex}`);
    expect(await rowsVisited()).toBeGreaterThan(320);
  } finally {
    await client.close();
  }
});
