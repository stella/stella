import { expect, test } from "bun:test";
import * as fc from "fast-check";
import { readFileSync } from "node:fs";
import path from "node:path";

import { compareCodeUnit } from "@stll/collation";
import { assertProperty } from "@stll/property-testing";
import { sha256Hex } from "@stll/sha256/bun";

import {
  planApiTestBatchesFromSourceIndex,
  readApiTestSourceIndex,
} from "./api-test-plan";
import {
  batchPeakRss,
  composeTestBatches,
  EMBEDDED_POSTGRES_OVERLAP_ALLOWANCE_MB,
  embeddedPostgresOverlapPeakRss,
  measuredTestRssTable,
  MIN_TEST_RSS_CLASS_MEASUREMENTS,
  parseRssMeasurementArguments,
  readTestRssTable,
  SOLO_TEST_PATHS,
  SOLO_TEST_RSS_RATIO,
  splitMemoryBoundedBatches,
  staleTestRssTableAnnotation,
  TEST_BATCH_RSS_HEADROOM_RATIO,
  TEST_RSS_TABLE_MAX_AGE_DAYS,
  testRssArtifact,
  type TestRssTable,
  testRssTableMeasuredAt,
  unmeasuredTestPeakRss,
} from "./test-batch-plan";
import { partitionTestFiles } from "./test-file-shards";

// Only the db class has its own unmeasured estimate; these cases are ordinary.
const NO_DB_TESTS: ReadonlySet<string> = new Set();
const API_ROOT = path.resolve(import.meta.dir, "..");
const API_TEST_SOURCE_INDEX = await readApiTestSourceIndex(API_ROOT);
const API_TEST_PATHS = API_TEST_SOURCE_INDEX.testPaths;

const BUDGET_MB = 2560;
const ENVIRONMENT = {
  os: "linux",
  arch: "x64",
  bunVersion: "fixture",
  runnerImage: "fixture",
};
const SOURCE = { runId: "1", job: "measure-1" };
const MEASURED_AT = "2026-10-04T03:10:00.000Z";
const COMMIT = "a".repeat(40);
const RUNS = { "1": { commit: COMMIT, measuredAt: MEASURED_AT } };
const calibrated = (
  baselineMb: number,
  files: Readonly<Record<string, number>>,
): TestRssTable => ({
  environment: ENVIRONMENT,
  runs: RUNS,
  baselineMb,
  files: Object.fromEntries(
    Object.entries(files).map(([file, peakMb]) => [
      file,
      { peakMb, baselineMb, source: SOURCE },
    ]),
  ),
});

test("measured files at sixty percent of their class cap always run alone", () => {
  expect(
    splitMemoryBoundedBatches({
      batches: [["small", "threshold", "last"]],
      rssTable: calibrated(10, {
        small: 20,
        threshold: 10 + BUDGET_MB * SOLO_TEST_RSS_RATIO,
        last: 20,
      }),
      budgetMb: BUDGET_MB,
      dbTestPaths: NO_DB_TESTS,
    }),
  ).toEqual([["small"], ["threshold"], ["last"]]);
});
const measuredClass = (
  prefix: string,
  increments: readonly number[],
  baselineMb = 100,
) =>
  Object.fromEntries(
    increments.map((increment, index) => [
      `${prefix}-${index}`,
      baselineMb + increment,
    ]),
  );

test("unmeasured estimates follow each execution class profile", () => {
  const dbIncrements = Array.from(
    { length: MIN_TEST_RSS_CLASS_MEASUREMENTS },
    () => 100,
  );
  dbIncrements[18] = 900;
  dbIncrements[19] = 1200;
  const dbMeasurements = measuredClass("db", dbIncrements);
  const unitMeasurements = measuredClass(
    "unit",
    Array.from({ length: MIN_TEST_RSS_CLASS_MEASUREMENTS }, () => 100),
  );
  const rssTable = calibrated(100, {
    ...dbMeasurements,
    ...unitMeasurements,
  });
  const dbTestPaths = new Set([
    ...Object.keys(dbMeasurements),
    "new-db-a",
    "new-db-b",
  ]);

  expect(
    unmeasuredTestPeakRss({
      file: "new-db-a",
      rssTable,
      dbTestPaths,
      budgetMb: BUDGET_MB,
    }),
  ).toBe(900);
  expect(
    splitMemoryBoundedBatches({
      batches: [
        ["new-db-a", "new-db-b"],
        ["unit-a", "unit-b", "unit-c"],
      ],
      rssTable,
      budgetMb: BUDGET_MB,
      dbTestPaths,
    }),
  ).toEqual([["new-db-a"], ["new-db-b"], ["unit-a", "unit-b", "unit-c"]]);
});
test("unmeasured estimates track percentile changes and sparse classes fall back", () => {
  const increments = Array.from(
    { length: MIN_TEST_RSS_CLASS_MEASUREMENTS },
    () => 100,
  );
  increments[18] = 600;
  increments[19] = 1000;
  const dbTestPaths = new Set([
    ...Object.keys(measuredClass("db", increments)),
    "new-db",
  ]);
  const estimate = (values: readonly number[]) =>
    unmeasuredTestPeakRss({
      file: "new-db",
      rssTable: calibrated(100, measuredClass("db", values)),
      dbTestPaths,
      budgetMb: BUDGET_MB,
    });

  expect(estimate(increments)).toBe(600);
  expect(estimate(increments.with(18, 800))).toBe(800);
  expect(estimate(increments.slice(1))).toBe(Math.ceil(BUDGET_MB * 0.7 * 0.4));
});
test("shared composition counts the preload baseline exactly once", () => {
  const rssTable = calibrated(1000, { a: 1110, b: 1110, c: 1110, d: 1110 });
  expect(
    batchPeakRss({
      files: ["a", "b"],
      rssTable,
      budgetMb: 2000,
      dbTestPaths: NO_DB_TESTS,
    }),
  ).toBe(1220);
  expect(
    splitMemoryBoundedBatches({
      batches: [["a", "b", "c", "d"]],
      rssTable,
      budgetMb: 2000,
      dbTestPaths: NO_DB_TESTS,
    }),
  ).toEqual([["a", "b", "c"], ["d"]]);
});
test("per-file increments retain their own shard baseline", () => {
  const rssTable = {
    baselineMb: 1000,
    environment: ENVIRONMENT,
    runs: RUNS,
    files: {
      a: { peakMb: 1100, baselineMb: 1000, source: SOURCE },
      b: { peakMb: 1100, baselineMb: 500, source: SOURCE },
    },
  } as const satisfies TestRssTable;
  expect(
    batchPeakRss({
      files: ["a", "b"],
      rssTable,
      budgetMb: 2560,
      dbTestPaths: NO_DB_TESTS,
    }),
  ).toBe(1700);
});
test("solo isolation uses the planned singleton peak, not the shard's raw peak", () => {
  // Raw peak 1100 MB is below the 60% threshold, but on the table baseline
  // the file needs 1000 + 700 = 1700 MB, which is above it.
  const rssTable = {
    baselineMb: 1000,
    environment: ENVIRONMENT,
    runs: RUNS,
    files: {
      a: { peakMb: 1100, baselineMb: 400, source: SOURCE },
      b: { peakMb: 1050, baselineMb: 1000, source: SOURCE },
    },
  } as const satisfies TestRssTable;
  expect(
    splitMemoryBoundedBatches({
      batches: [["a", "b"]],
      rssTable,
      budgetMb: BUDGET_MB,
      dbTestPaths: NO_DB_TESTS,
    }),
  ).toEqual([["a"], ["b"]]);
});
test("a noisy peak below its preload cannot reduce another file's estimate", () => {
  const rssTable = calibrated(1000, { a: 900, b: 1110 });
  expect(
    batchPeakRss({
      files: ["a", "b"],
      rssTable,
      budgetMb: 2000,
      dbTestPaths: NO_DB_TESTS,
    }),
  ).toBe(1110);
});
test("impossible plans fail before running and name their files and class cap", () => {
  expect(() =>
    splitMemoryBoundedBatches({
      batches: [["small", "too-big"]],
      rssTable: calibrated(10, { small: 20, "too-big": BUDGET_MB + 1 }),
      budgetMb: BUDGET_MB,
      dbTestPaths: NO_DB_TESTS,
    }),
  ).toThrow(
    "Cannot plan API test batch [small, too-big]: too-big requires 2561 MB, class budget 2560 MB",
  );
  expect(() =>
    splitMemoryBoundedBatches({
      batches: [["unknown"]],
      rssTable: calibrated(2000, {}),
      budgetMb: BUDGET_MB,
      dbTestPaths: NO_DB_TESTS,
    }),
  ).toThrow("unknown requires 2717 MB, class budget 2560 MB");
});
test("calibrated splitting preserves every file and never exceeds its composition model", async () => {
  await assertProperty(
    "calibrated splitting preserves every file and never exceeds its composition model",
    fc.property(
      fc.integer({ min: 500, max: 5000 }),
      fc.integer({ min: 1, max: 400 }),
      fc.array(
        fc.option(fc.integer({ min: 1, max: 5000 }), { nil: undefined }),
        { maxLength: 60 },
      ),
      fc.integer({ min: 1, max: 8 }),
      (budgetMb, baselineObservation, observations, shardCount) => {
        const baselineMb = Math.min(
          baselineObservation,
          Math.floor(budgetMb * 0.4),
        );
        const files = observations.map((_, index) => `file-${index}`);
        const dbTestPaths = new Set(
          files.filter((_, index) => index % 2 === 0),
        );
        const measurements: Record<string, number> = {};
        for (const [index, observation] of observations.entries()) {
          if (observation !== undefined) {
            measurements[`file-${index}`] = Math.max(
              baselineMb,
              (observation % budgetMb) + 1,
            );
          }
        }
        const rssTable = calibrated(baselineMb, measurements);
        const shards = partitionTestFiles({
          files,
          durations: {},
          count: shardCount,
        });
        const planned = shards.flatMap((shard) => {
          const original = composeTestBatches(shard, 8);
          const batches = splitMemoryBoundedBatches({
            batches: original,
            rssTable,
            budgetMb,
            dbTestPaths,
          });
          expect(batches.flat()).toEqual(shard);
          // Stable plans keep shard and batch neighbours from churning between runs.
          expect(
            splitMemoryBoundedBatches({
              batches: original,
              rssTable,
              budgetMb,
              dbTestPaths,
            }),
          ).toEqual(batches);
          for (const batch of batches) {
            expect(
              original.some((source) =>
                batch.every((file) => source.includes(file)),
              ),
            ).toBe(true);
            for (const file of batch) {
              const peak = measurements[file];
              if (peak !== undefined && peak >= budgetMb * 0.6) {
                expect(batch).toHaveLength(1);
              }
            }
            const estimate = batchPeakRss({
              files: batch,
              rssTable,
              budgetMb,
              dbTestPaths,
            });
            expect(estimate).toBeLessThanOrEqual(budgetMb);
            if (batch.length > 1) {
              expect(estimate).toBeLessThanOrEqual(budgetMb * 0.7);
            }
          }
          return batches;
        });
        expect(planned.flat().toSorted()).toEqual(files.toSorted());
        expect(new Set(planned.flat()).size).toBe(files.length);
      },
    ),
  );
});
test("invalid observations and budgets fail before composition", () => {
  for (const budgetMb of [0, -1, Infinity, Number.NaN]) {
    expect(() =>
      splitMemoryBoundedBatches({
        batches: [],
        rssTable: calibrated(10, {}),
        budgetMb,
        dbTestPaths: NO_DB_TESTS,
      }),
    ).toThrow("memory budget must be positive and finite");
  }
  for (const weight of [0, -1, Infinity, Number.NaN]) {
    expect(() =>
      splitMemoryBoundedBatches({
        batches: [["bad"]],
        rssTable: calibrated(10, { bad: weight }),
        budgetMb: BUDGET_MB,
        dbTestPaths: NO_DB_TESTS,
      }),
    ).toThrow("Invalid peak RSS for bad");
  }
  expect(() =>
    readTestRssTable({
      baselineMb: 100,
      environment: ENVIRONMENT,
      runs: RUNS,
      files: { bad: { peakMb: 100, baselineMb: 200, source: SOURCE } },
    }),
  ).toThrow("Table baseline is below the measured baseline for bad");
  for (const measuredAt of [undefined, "2026-10-04", "not a date"]) {
    expect(() =>
      readTestRssTable({
        baselineMb: 100,
        environment: ENVIRONMENT,
        runs: { "1": { commit: COMMIT, measuredAt } },
        files: {},
      }),
    ).toThrow("Invalid measurement time of run 1");
  }
  for (const commit of [undefined, "main", COMMIT.slice(1)]) {
    expect(() =>
      readTestRssTable({
        baselineMb: 100,
        environment: ENVIRONMENT,
        runs: { "1": { commit, measuredAt: MEASURED_AT } },
        files: {},
      }),
    ).toThrow("Invalid commit of run 1");
  }
  expect(() =>
    readTestRssTable({
      baselineMb: 100,
      environment: ENVIRONMENT,
      runs: {},
      files: { orphan: { peakMb: 100, baselineMb: 100, source: SOURCE } },
    }),
  ).toThrow("The table does not name run 1 behind orphan");
});
test("the RSS table rejects incomplete or unbound histories", () => {
  const hash = sha256Hex("same file").slice(0, 12);
  const read = (window: unknown) =>
    readTestRssTable({
      baselineMb: 100,
      environment: ENVIRONMENT,
      runs: RUNS,
      files: { bad: { peakMb: 100, baselineMb: 100, source: SOURCE, window } },
    });
  for (const entry of [
    1,
    `${hash}:120`,
    `${hash}:120/90:120/90:120/90`,
    `${hash}:120/-1`,
  ]) {
    expect(() => read(entry)).toThrow("Invalid RSS history for bad");
  }
  expect(() => read("invalid:120/90")).toThrow("Invalid RSS file hash");
  expect(() => read(`${hash}:150/101`)).toThrow(
    "Table baseline is below the measured baseline for bad",
  );
});

test("measurement mode composes fresh children without consulting normal estimates", async () => {
  const testPaths = [
    "scripts/resource-usage.test.ts",
    "scripts/test-lanes.test.ts",
  ];
  const groups = planApiTestBatchesFromSourceIndex({
    propertyOnly: false,
    sourceIndex: API_TEST_SOURCE_INDEX,
    testPaths,
    executionMode: "measure-rss",
  });
  expect(
    groups
      .flatMap(({ testBatches }) => testBatches)
      .toSorted((left, right) =>
        compareCodeUnit(left.join("\0"), right.join("\0")),
      ),
  ).toEqual(testPaths.toSorted().map((file) => [file]));
});
test("every measured file names a current API test file", () => {
  // The refresh drops deleted files, but a change that deletes or renames a
  // test between refreshes must drop its row itself.
  const current = new Set(API_TEST_PATHS);
  const stale = Object.keys(measuredTestRssTable().files).filter(
    (file) => !current.has(file),
  );
  expect(stale).toEqual([]);
});

test("a partial or property-only plan classifies every measured file like a full plan", () => {
  const measured = Object.keys(measuredTestRssTable().files);
  const dbClass = (testPaths: readonly string[], propertyOnly: boolean) => {
    const [group] = planApiTestBatchesFromSourceIndex({
      propertyOnly,
      sourceIndex: API_TEST_SOURCE_INDEX,
      testPaths,
    });
    const dbTestPaths = group?.dbTestPaths ?? new Set<string>();
    return measured.filter((file) => dbTestPaths.has(file)).toSorted();
  };
  const full = dbClass(API_TEST_PATHS, false);
  expect(full.length).toBeGreaterThan(0);
  expect(dbClass(["scripts/resource-usage.test.ts"], false)).toEqual(full);
  expect(dbClass(["scripts/resource-usage.test.ts"], true)).toEqual(full);
  expect(dbClass(API_TEST_PATHS, true)).toEqual(full);
});
test("full-size refresh tests reclaim their process before another DB suite", async () => {
  const refresh = "src/lib/lists/sanctions/refresh-event-loop.db.test.ts";
  const monitoring = "src/lib/lists/sanctions/monitoring-drain.db.test.ts";
  const groups = planApiTestBatchesFromSourceIndex({
    propertyOnly: false,
    sourceIndex: API_TEST_SOURCE_INDEX,
    testPaths: [monitoring, refresh],
  });
  const batches = groups.flatMap(({ testBatches }) => testBatches);
  expect(batches.flat().toSorted()).toEqual([monitoring, refresh].toSorted());
  expect(batches.find((batch) => batch.includes(refresh))).toEqual([refresh]);
  expect(batches.find((batch) => batch.includes(monitoring))).toEqual([
    monitoring,
  ]);
});

test("measurement arguments preserve provenance without entering test filters", () => {
  const options = parseRssMeasurementArguments([
    "--measure-rss",
    "out.json",
    "--measure-rss-image",
    "ubuntu:1",
    "--measure-rss-source",
    '{"runId":"42","job":"measure-2"}',
    "--measure-rss-commit",
    COMMIT,
    "scripts/one.test.ts",
  ]);
  expect(options.mode).toBe("measure-rss");
  if (options.mode === "measure-rss") {
    expect(options.outputPath).toBe("out.json");
    expect(options.environment.runnerImage).toBe("ubuntu:1");
    expect(options.source).toEqual({ runId: "42", job: "measure-2" });
    expect(options.commit).toBe(COMMIT);
    expect(options.arguments).toEqual(["scripts/one.test.ts"]);
  }
  expect(parseRssMeasurementArguments(["file"])).toEqual({
    mode: "batched",
    arguments: ["file"],
  });
  for (const args of [
    ["--measure-rss"],
    ["--measure-rss", "--bail"],
    ["--measure-rss", "out", "--property"],
    ["--measure-rss", "out", "--measure-rss", "other"],
  ]) {
    expect(() => parseRssMeasurementArguments(args)).toThrow(
      "Usage: --measure-rss",
    );
  }
});
test("repeatedly high singleton measurements stay isolated while the window fills", () => {
  for (const file of [
    "src/lib/legal-search/corpus-index-group-enrollment-store.db.test.ts",
    "src/handlers/case-law/ingestion/decision-identifier-reconciliation.db.test.ts",
    "src/lib/legal-search/corpus-index-projection-legacy-retire.db.test.ts",
  ]) {
    expect(SOLO_TEST_PATHS.has(file)).toBe(true);
  }
});
test("receipts preserve singleton peaks and baseline metadata", () => {
  const receipt = JSON.parse(
    testRssArtifact({
      environment: ENVIRONMENT,
      source: SOURCE,
      commit: COMMIT,
      measuredAt: MEASURED_AT,
      baselineMb: 100,
      measurements: [
        {
          file: "scripts/test-memory-batches.test.ts",
          peakMb: 700,
          exitCode: 0,
        },
      ],
      shard: { index: 2, count: 4 },
      plannedFiles: ["scripts/test-memory-batches.test.ts"],
    }),
  );
  expect(receipt).toEqual({
    version: 4,
    environment: ENVIRONMENT,
    source: SOURCE,
    commit: COMMIT,
    measuredAt: MEASURED_AT,
    shard: { index: 2, count: 4 },
    plannedFiles: ["scripts/test-memory-batches.test.ts"],
    baselineMb: 100,
    measurements: [
      {
        file: "scripts/test-memory-batches.test.ts",
        peakMb: 700,
        exitCode: 0,
        hash: sha256Hex(readFileSync(import.meta.path)).slice(0, 12),
      },
    ],
  });
});
test("the table is as old as the run behind its oldest rows", () => {
  const newer = { commit: COMMIT, measuredAt: "2026-10-05T03:10:00.000Z" };
  expect(testRssTableMeasuredAt({ runs: { "2": newer, ...RUNS } })).toBe(
    MEASURED_AT,
  );
  expect(testRssTableMeasuredAt({ runs: { "2": newer } })).toBe(
    newer.measuredAt,
  );
});
test("the memory profile warns only once it is more than the maximum age old", () => {
  const DAY_MS = 86_400_000;
  const measured = Date.parse(MEASURED_AT);
  const at = (offsetMs: number) => new Date(measured + offsetMs);
  const limitMs = TEST_RSS_TABLE_MAX_AGE_DAYS * DAY_MS;
  for (const offsetMs of [-DAY_MS, 0, DAY_MS, limitMs, limitMs + DAY_MS - 1]) {
    expect(staleTestRssTableAnnotation(MEASURED_AT, at(offsetMs))).toBe(
      undefined,
    );
  }
  expect(staleTestRssTableAnnotation(MEASURED_AT, at(limitMs + DAY_MS))).toBe(
    "::warning title=API test memory profile is stale::" +
      "apps/api/scripts/test-peak-rss.json was measured 15 days ago " +
      `(${MEASURED_AT}), more than 14; merge the open refresh pull request ` +
      "or rerun the API test memory workflow (docs/test-memory.md)",
  );
});
test("every production batch fits its cap, and every shared batch its measured headroom", async () => {
  const files = API_TEST_PATHS;
  const groups = planApiTestBatchesFromSourceIndex({
    propertyOnly: false,
    sourceIndex: API_TEST_SOURCE_INDEX,
    testPaths: files,
  });
  const table = measuredTestRssTable();
  const planned = groups.flatMap(({ testBatches, maxPeakRssMb, dbTestPaths }) =>
    testBatches.map((batch) => ({
      batch,
      budgetMb: maxPeakRssMb,
      dbTestPaths,
    })),
  );
  expect(planned.flatMap(({ batch }) => batch).toSorted()).toEqual([...files]);
  for (const { batch, budgetMb, dbTestPaths } of planned) {
    const estimate = batchPeakRss({
      files: batch,
      rssTable: table,
      budgetMb,
      dbTestPaths,
    });
    expect({ batch, estimate }).toEqual({
      batch,
      estimate: Math.min(
        estimate,
        batch.length > 1 ? budgetMb * TEST_BATCH_RSS_HEADROOM_RATIO : budgetMb,
      ),
    });
    const overlap = embeddedPostgresOverlapPeakRss({
      files: batch,
      rssTable: table,
      budgetMb,
      dbTestPaths,
    });
    expect({ batch, overlap }).toEqual({
      batch,
      overlap: Math.min(overlap, budgetMb),
    });
  }
}, 20_000);

test("embedded-Postgres files share a process only while their solo peaks and the overlap allowance fit the cap", () => {
  const sitemap = "src/sitemap.db.test.ts";
  const draft = "src/draft.integration.test.ts";
  const analysis = "src/analysis.db.test.ts";
  const logic = "src/logic.test.ts";
  // Solo peaks of the pair that peaked at 2571 MB together on a hosted runner.
  const table = calibrated(233, {
    [sitemap]: 1248,
    [analysis]: 233,
    [draft]: 773,
    [logic]: 300,
  });
  const embedded = new Set([sitemap, draft, analysis]);
  // The increment estimate alone (1788 MB) fits the composition budget.
  expect(
    batchPeakRss({
      files: [sitemap, analysis, draft],
      rssTable: table,
      budgetMb: BUDGET_MB,
      dbTestPaths: embedded,
    }),
  ).toBeLessThanOrEqual(BUDGET_MB * TEST_BATCH_RSS_HEADROOM_RATIO);
  // 1248 + 233 + 773 + the allowance passes the cap; 1248 + 233 does not.
  expect(
    splitMemoryBoundedBatches({
      batches: [[sitemap, analysis, draft]],
      rssTable: table,
      budgetMb: BUDGET_MB,
      dbTestPaths: embedded,
    }),
  ).toEqual([[sitemap, analysis], [draft]]);
  expect(
    embeddedPostgresOverlapPeakRss({
      files: [sitemap, analysis, draft],
      rssTable: table,
      budgetMb: BUDGET_MB,
      dbTestPaths: embedded,
    }),
  ).toBe(1248 + 233 + 773 + EMBEDDED_POSTGRES_OVERLAP_ALLOWANCE_MB);
  // A file without an embedded database keeps its increment-only weight.
  expect(
    splitMemoryBoundedBatches({
      batches: [[sitemap, logic]],
      rssTable: table,
      budgetMb: BUDGET_MB,
      dbTestPaths: embedded,
    }),
  ).toEqual([[sitemap, logic]]);
  expect(
    embeddedPostgresOverlapPeakRss({
      files: [sitemap, logic],
      rssTable: table,
      budgetMb: BUDGET_MB,
      dbTestPaths: embedded,
    }),
  ).toBe(0);
});
