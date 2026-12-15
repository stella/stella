import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import { type SQL, sql } from "drizzle-orm";
import * as v from "valibot";

import { rejectionOf } from "@stll/property-testing/rejection";

import type { TransactionOf } from "@/api/db/scoped";
import { executedRows } from "@/api/lib/db/executed-rows";
import {
  type GatedTestDb,
  openGatedTestDatabase,
} from "@/api/tests/gated-test-database";
import { indexedAccessPaths } from "@/api/tests/query-plans/plan-walker";
import { vacuumUntilAllVisible } from "@/api/tests/query-plans/visibility";

import {
  explainOwnerStatementWork,
  metricsFromPlan,
  writeScaleViolations,
} from "./measurement";
import { settleMeasuredTables } from "./replay-state";
import { withQueryPerfRollback } from "./rollback";
import { measureWork } from "./work-meter";

const enabled = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

const ROWS = 1000;

const PARALLEL_ROWS = 20_000;

const PlanNode = v.record(v.string(), v.unknown());
type PlanNodeOutput = v.InferOutput<typeof PlanNode>;

const PlanChildren = v.optional(v.array(PlanNode), []);

const nodeTypes = (node: PlanNodeOutput): unknown[] => [
  node["Node Type"],
  ...v.parse(PlanChildren, node["Plans"]).flatMap(nodeTypes),
];

const planOf = async (
  tx: Pick<TransactionOf<GatedTestDb>, "execute">,
  explain: SQL,
): Promise<PlanNodeOutput> => {
  const [explained] = v.parse(
    v.tuple([v.object({ "QUERY PLAN": v.array(v.unknown()) })]),
    executedRows(await tx.execute(explain)),
  );
  return v.parse(
    v.tuple([v.object({ Plan: PlanNode })]),
    explained["QUERY PLAN"],
  )[0].Plan;
};

const WorkersLaunched = v.optional(v.number(), 0);

/** Parallel workers every Gather of an analysed plan launched. */
const workersLaunched = (node: PlanNodeOutput): number =>
  v.parse(WorkersLaunched, node["Workers Launched"]) +
  v
    .parse(PlanChildren, node["Plans"])
    .reduce((total, child) => total + workersLaunched(child), 0);

/** Parallel plans cost nothing extra, so any allowed worker is used. */
const favourParallelPlans = async (
  tx: Pick<TransactionOf<GatedTestDb>, "execute">,
) => {
  await tx.execute(sql`SET LOCAL parallel_setup_cost = 0`);
  await tx.execute(sql`SET LOCAL parallel_tuple_cost = 0`);
  await tx.execute(sql`SET LOCAL min_parallel_table_scan_size = 0`);
};

describe.skipIf(!enabled)("work meter (postgres)", () => {
  // One session, so the temporary tables outlive each statement.
  const { db } = openGatedTestDatabase(
    process.env["DATABASE_URL"] ?? panic("PostgreSQL URL required"),
    { max: 1 },
  );

  test("counts a sequential scan run inside a plpgsql function", async () => {
    await db.execute(
      sql`CREATE TEMP TABLE work_meter_rows (id integer PRIMARY KEY, label text NOT NULL)`,
    );
    await db.execute(
      sql`INSERT INTO work_meter_rows SELECT n, 'row ' || n FROM generate_series(1, ${ROWS}) n`,
    );
    await db.execute(sql`CREATE FUNCTION pg_temp.work_meter_labelled(wanted text)
      RETURNS bigint LANGUAGE plpgsql AS $$
      DECLARE found bigint;
      BEGIN
        SELECT count(*) INTO found FROM work_meter_rows WHERE label = wanted;
        RETURN found;
      END $$`);
    const measured = await measureWork(db, async (tx) => {
      await tx.execute(sql`SET LOCAL enable_indexscan = off`);
      await tx.execute(sql`SET LOCAL enable_bitmapscan = off`);
      return executedRows(
        await tx.execute(
          sql`SELECT pg_temp.work_meter_labelled('row 7')::int AS found`,
        ),
      );
    });
    // Seen from the client, the statement is one Function Scan; the meter
    // sees the whole table the function read.
    expect(measured.value).toEqual([{ found: 1 }]);
    expect(measured.relations).toEqual([
      {
        kind: "table",
        relation: expect.stringMatching(/\.work_meter_rows$/u),
        table: expect.stringMatching(/\.work_meter_rows$/u),
        seqTupRead: ROWS,
        idxTupFetch: 0,
        inserted: 0,
        updated: 0,
        hotUpdated: 0,
        deleted: 0,
        touched: ROWS,
      },
    ]);
    expect(measured.touched).toBe(ROWS);
  });

  test("counts an index-only scan by the index entries it read", async () => {
    await db.execute(
      sql`CREATE TEMP TABLE work_meter_keys (id integer PRIMARY KEY)`,
    );
    await db.execute(
      sql`INSERT INTO work_meter_keys SELECT n FROM generate_series(1, ${ROWS}) n`,
    );
    // All visible: the scan answers from the index and fetches no tuple.
    await vacuumUntilAllVisible({ db, table: "work_meter_keys" });
    const measured = await measureWork(db, async (tx) => {
      await tx.execute(sql`SET LOCAL enable_seqscan = off`);
      await tx.execute(sql`SET LOCAL enable_bitmapscan = off`);
      return await planOf(
        tx,
        sql`EXPLAIN (ANALYZE, FORMAT JSON) SELECT id FROM work_meter_keys WHERE id BETWEEN 101 AND 300`,
      );
    });
    const [scan, ...others] = indexedAccessPaths(
      measured.value,
      "work_meter_keys",
    );
    expect(others).toEqual([]);
    expect(scan?.accessKind).toBe("index-only");
    expect(scan?.actualRows).toBe(200);
    expect(scan?.node["Heap Fetches"]).toBe(0);
    // The table's own counters stay at zero; only the index entries show it.
    expect(measured.relations).toEqual([
      {
        kind: "index",
        relation: expect.stringMatching(/\.work_meter_keys_pkey$/u),
        // The index is attributed to its table, so a budget names the table.
        table: expect.stringMatching(/\.work_meter_keys$/u),
        entriesRead: 200,
        touched: 200,
      },
    ]);
    expect(measured.touched).toBe(200);
  });

  /** A table the planner reads in parallel once workers are allowed. */
  const withParallelTable = async (measure: (scan: SQL) => Promise<void>) => {
    // A regular table: temporary ones are never read in parallel.
    await db.execute(sql`DROP TABLE IF EXISTS work_meter_parallel`);
    await db.execute(
      sql`CREATE TABLE work_meter_parallel (id integer NOT NULL, label text NOT NULL)`,
    );
    try {
      await db.execute(
        sql`INSERT INTO work_meter_parallel SELECT n, 'row ' || n FROM generate_series(1, ${PARALLEL_ROWS}) n`,
      );
      await vacuumUntilAllVisible({ db, table: "work_meter_parallel" });
      const scan = sql`SELECT count(*)::int AS found FROM work_meter_parallel WHERE label <> ''`;
      const parallelPlan = await withQueryPerfRollback(db, async (tx) => {
        await tx.execute(sql`SET LOCAL max_parallel_workers_per_gather = 2`);
        await favourParallelPlans(tx);
        return await planOf(tx, sql`EXPLAIN (FORMAT JSON) ${scan}`);
      });
      expect(nodeTypes(parallelPlan)).toContain("Gather");
      await measure(scan);
    } finally {
      await db.execute(sql`DROP TABLE work_meter_parallel`);
    }
  };

  test("counts a scan the planner would split across workers in full", async () => {
    await withParallelTable(async (scan) => {
      const measured = await measureWork(db, async (tx) => {
        await favourParallelPlans(tx);
        return await planOf(tx, sql`EXPLAIN (ANALYZE, FORMAT JSON) ${scan}`);
      });
      expect(nodeTypes(measured.value)).not.toContain("Gather");
      expect(measured.relations).toEqual([
        {
          kind: "table",
          relation: expect.stringMatching(/\.work_meter_parallel$/u),
          table: expect.stringMatching(/\.work_meter_parallel$/u),
          seqTupRead: PARALLEL_ROWS,
          idxTupFetch: 0,
          inserted: 0,
          updated: 0,
          hotUpdated: 0,
          deleted: 0,
          touched: PARALLEL_ROWS,
        },
      ]);
    });
  });

  test("refuses a run that turns workers on for one scan and off again", async () => {
    await withParallelTable(async (scan) => {
      const launched: number[] = [];
      const outcome = await measureWork(db, async (tx) => {
        await tx.execute(sql`SET LOCAL max_parallel_workers_per_gather = 2`);
        await favourParallelPlans(tx);
        launched.push(
          workersLaunched(
            await planOf(tx, sql`EXPLAIN (ANALYZE, FORMAT JSON) ${scan}`),
          ),
        );
        await tx.execute(sql`SET LOCAL max_parallel_workers_per_gather = 0`);
      })
        .then(({ touched }) => ({ refused: null, touched }))
        .catch((error: unknown) => ({
          refused: error instanceof Error ? error.message : String(error),
          touched: null,
        }));
      // The scan has to have run in workers, or the refusal is not tested.
      expect(launched).toHaveLength(1);
      expect(launched[0]).toBeGreaterThan(0);
      // A worker read rows this transaction cannot count, so the run is refused.
      expect(outcome).toEqual({
        refused: expect.stringMatching(
          /^Another backend read relations of the measured run while it ran: [^ ]*\.work_meter_parallel \(\d+\)\./u,
        ),
        touched: null,
      });
    });
  });

  test("refuses a run that leaves parallel workers turned on", async () => {
    expect(
      await rejectionOf(
        measureWork(db, async (tx) => {
          await tx.execute(sql`SET LOCAL max_parallel_workers_per_gather = 2`);
        }),
      ),
    ).toMatchObject({
      message: expect.stringMatching(
        /max_parallel_workers_per_gather at 0, not 2/u,
      ),
    });
  });

  test("counts writes and rolls every one of them back", async () => {
    await db.execute(
      sql`CREATE TEMP TABLE work_meter_writes (id integer PRIMARY KEY, label text NOT NULL)`,
    );
    await db.execute(
      sql`INSERT INTO work_meter_writes SELECT n, 'kept' FROM generate_series(1, 10) n`,
    );
    const measured = await measureWork(db, async (tx) => {
      await tx.execute(sql`SET LOCAL enable_indexscan = off`);
      await tx.execute(sql`SET LOCAL enable_bitmapscan = off`);
      await tx.execute(
        sql`INSERT INTO work_meter_writes SELECT n, 'new' FROM generate_series(11, 15) n`,
      );
      await tx.execute(
        sql`UPDATE work_meter_writes SET label = 'changed' WHERE id <= 3`,
      );
      await tx.execute(sql`DELETE FROM work_meter_writes WHERE id >= 14`);
    });
    // Each statement scans the table as it stands: 15 rows for the update
    // and, after it, 15 live rows again for the delete. The update changes
    // no indexed column, so its new versions stay heap-only.
    expect(measured.relations).toEqual([
      {
        kind: "table",
        relation: expect.stringMatching(/\.work_meter_writes$/u),
        table: expect.stringMatching(/\.work_meter_writes$/u),
        seqTupRead: 30,
        idxTupFetch: 0,
        inserted: 5,
        updated: 3,
        hotUpdated: 3,
        deleted: 2,
        touched: 40,
      },
    ]);
    expect(
      executedRows(
        await db.execute(
          sql`SELECT count(*)::int AS kept FROM work_meter_writes WHERE label = 'kept'`,
        ),
      ),
    ).toEqual([{ kept: 10 }]);
  });

  test("counts a write's rows the same whatever dead entries its index holds, and its growth with the table", async () => {
    // A column beyond the key, so a lookup reads the row, not the index alone:
    // an index-only scan fetches no row, and the count is of rows.
    await db.execute(
      sql`CREATE TEMP TABLE work_meter_source (id integer PRIMARY KEY, label text NOT NULL)`,
    );
    await db.execute(
      sql`CREATE TEMP TABLE work_meter_targets (id integer PRIMARY KEY, label text NOT NULL)`,
    );
    // The same 50 keys every time, as the backfill's cursor restarts.
    const insert = (planted: boolean) =>
      planted
        ? sql`INSERT INTO work_meter_targets SELECT id, label FROM work_meter_source
            WHERE id BETWEEN 1 AND 50
              AND (SELECT count(label) FROM work_meter_source) > 0
            ON CONFLICT (id) DO NOTHING`
        : sql`INSERT INTO work_meter_targets SELECT id, label FROM work_meter_source
            WHERE id BETWEEN 1 AND 50 ON CONFLICT (id) DO NOTHING`;
    /** One measured run of the insert, rolled back, as the replay takes it. */
    const measure = async (planted = false) =>
      await withQueryPerfRollback(db, async (tx) => {
        await tx.execute(sql`SET LOCAL enable_seqscan = off`);
        await tx.execute(sql`SET LOCAL max_parallel_workers_per_gather = 0`);
        const { rowsTouched } = await explainOwnerStatementWork(
          tx,
          insert(planted),
          "INSERT INTO work_meter_targets SELECT",
        );
        return { rowsTouched };
      });
    const grow = async (rows: number) => {
      await db.execute(
        sql`INSERT INTO work_meter_source SELECT n, 'row ' || n FROM generate_series(1, ${rows}) n ON CONFLICT DO NOTHING`,
      );
      await db.execute(sql`VACUUM (ANALYZE) work_meter_source`);
    };

    await grow(1000);
    await db.execute(sql`VACUUM work_meter_targets`);
    const clean = await measure();
    // Rolled-back copies of the same keys leave dead entries behind, as a
    // measurement's capture and resamples do; the next run checks them all.
    for (const _round of [1, 2, 3]) {
      // db-await-in-loop: each copy rolls back before the next is written.
      await measure();
    }
    const debris = await measure();
    // 50 source rows fetched and 50 rows inserted, each time.
    expect(clean.rowsTouched).toBe(100);
    expect(debris.rowsTouched).toBe(clean.rowsTouched);
    const planted = await measure(true);

    await grow(2000);
    await db.execute(sql`VACUUM work_meter_targets`);
    const double = await measure();
    const plantedDouble = await measure(true);
    // Temporary tables count no shared pages, so only the rows decide here.
    const runOf = (rowsTouched: number) => ({
      writeMetrics: { sharedBlocks: 0, executionTimeMs: 1 },
      writeRowsTouched: rowsTouched,
      writtenRows: 50,
    });
    expect(
      writeScaleViolations({
        size: runOf(clean.rowsTouched),
        double: runOf(double.rowsTouched),
      }),
    ).toEqual([]);
    // Counting the whole table in every write is work over the table.
    expect(planted.rowsTouched).toBeGreaterThanOrEqual(1100);
    expect(
      writeScaleViolations({
        size: runOf(planted.rowsTouched),
        double: runOf(plantedDouble.rowsTouched),
      }).join("\n"),
    ).toContain("rows touched per written row grow with the corpus");
  });

  test("an index-only count of the table inside a write fails the page check, which rows cannot see", async () => {
    // Shared tables: temporary tables count local buffers, not pages.
    await db.execute(
      sql`DROP TABLE IF EXISTS work_meter_settle_written, work_meter_settle_corpus`,
    );
    await db.execute(
      sql`CREATE TABLE work_meter_settle_corpus (id integer PRIMARY KEY, label text NOT NULL)`,
    );
    await db.execute(
      sql`CREATE TABLE work_meter_settle_written (id integer PRIMARY KEY, label text NOT NULL)`,
    );
    try {
      const write = (planted: boolean) =>
        planted
          ? sql`INSERT INTO work_meter_settle_written
              SELECT id, label FROM work_meter_settle_corpus
              WHERE id BETWEEN 1 AND 50
                AND (SELECT count(*) FROM work_meter_settle_corpus) > 0
              ON CONFLICT (id) DO NOTHING`
          : sql`INSERT INTO work_meter_settle_written
              SELECT id, label FROM work_meter_settle_corpus
              WHERE id BETWEEN 1 AND 50 ON CONFLICT (id) DO NOTHING`;
      const measure = async (planted = false) =>
        await withQueryPerfRollback(db, async (tx) => {
          await tx.execute(sql`SET LOCAL enable_seqscan = off`);
          await tx.execute(sql`SET LOCAL enable_bitmapscan = off`);
          await tx.execute(sql`SET LOCAL max_parallel_workers_per_gather = 0`);
          const { plan, rowsTouched } = await explainOwnerStatementWork(
            tx,
            write(planted),
            "INSERT INTO work_meter_settle_written SELECT",
          );
          return {
            writeMetrics: metricsFromPlan(plan),
            writeRowsTouched: rowsTouched,
            writtenRows: 50,
          };
        });
      // Every page all-visible, so the count reads the index alone.
      const grow = async (rows: number) => {
        await db.execute(
          sql`INSERT INTO work_meter_settle_corpus SELECT n, 'row ' || n FROM generate_series(1, ${rows}) n ON CONFLICT DO NOTHING`,
        );
        await db.execute(sql`VACUUM (ANALYZE) work_meter_settle_corpus`);
        await db.execute(sql`VACUUM work_meter_settle_written`);
      };

      await grow(50_000);
      const size = await measure();
      const planted = await measure(true);
      await grow(100_000);
      const double = await measure();
      const plantedDouble = await measure(true);

      expect(writeScaleViolations({ size, double })).toEqual([]);
      // The count fetched no row: 50 read and 50 inserted, planted or not.
      expect(planted.writeRowsTouched).toBe(size.writeRowsTouched);
      expect(plantedDouble.writeRowsTouched).toBe(double.writeRowsTouched);
      const violations = writeScaleViolations({
        size: planted,
        double: plantedDouble,
      });
      expect(violations.join("\n")).toContain(
        "write pages per written row grow with the corpus",
      );
      expect(violations.join("\n")).not.toContain("rows touched");
    } finally {
      await db.execute(
        sql`DROP TABLE work_meter_settle_written, work_meter_settle_corpus`,
      );
    }
  });

  test("settles tables only in a query-perf fixture database", async () => {
    const refusal = await settleMeasuredTables(db, []).then(
      () => "settled",
      (error: unknown) => (error instanceof Error ? error.message : "refused"),
    );
    expect(refusal).toContain("it runs only in a query-perf fixture database");
  });

  test("tells heap-only updates from updates that write index entries", async () => {
    await db.execute(
      sql`CREATE TEMP TABLE work_meter_versions (id integer PRIMARY KEY, label text NOT NULL, tag text NOT NULL)`,
    );
    await db.execute(
      sql`CREATE INDEX work_meter_versions_tag_idx ON work_meter_versions (tag)`,
    );
    await db.execute(
      sql`INSERT INTO work_meter_versions SELECT n, 'kept', 'tag ' || n FROM generate_series(1, 10) n`,
    );
    const measured = await measureWork(db, async (tx) => {
      await tx.execute(sql`SET LOCAL enable_indexscan = off`);
      await tx.execute(sql`SET LOCAL enable_bitmapscan = off`);
      // Only an unindexed column changes: each new version stays on its
      // page and no index takes an entry for it.
      await tx.execute(
        sql`UPDATE work_meter_versions SET label = 'changed' WHERE id <= 2`,
      );
      // An indexed column changes: each new version takes an entry in both
      // indexes.
      await tx.execute(
        sql`UPDATE work_meter_versions SET tag = 'moved ' || id WHERE id > 7`,
      );
    });
    // Two statements, each scanning the ten live rows.
    expect(measured.relations).toEqual([
      {
        kind: "table",
        relation: expect.stringMatching(/\.work_meter_versions$/u),
        table: expect.stringMatching(/\.work_meter_versions$/u),
        seqTupRead: 20,
        idxTupFetch: 0,
        inserted: 0,
        updated: 5,
        hotUpdated: 2,
        deleted: 0,
        touched: 25,
      },
    ]);
  });
});
