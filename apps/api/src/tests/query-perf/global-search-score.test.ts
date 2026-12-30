import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import * as v from "valibot";

import { compareCodeUnit } from "@stll/collation";

import { stella } from "@/api/db/rls";
import { createMembershipScopedDb, markRlsDatabase } from "@/api/db/scoped";
import { executedRows } from "@/api/lib/db/executed-rows";
import type { GatedTestDb } from "@/api/tests/gated-test-database";

import { withQueryPerfFixture } from "./fixture";
import {
  callGlobalSearch,
  globalSearchPageCursor,
} from "./global-search-calls";
import {
  globalSearchCallKey,
  globalSearchCallPairs,
  type GlobalSearchCallShape,
  globalSearchCases,
  possibleGlobalSearchPairs,
} from "./global-search-cases";
import {
  GLOBAL_SEARCH_FIXTURE,
  GLOBAL_SEARCH_STEPS,
  globalSearchAnswers,
  type GlobalSearchStep,
  isClosedGlobalSearchResult,
  seedGlobalSearchStep,
} from "./global-search-seed";
import { metricsFromPlan } from "./measurement";
import {
  isFailingRow,
  judgeScore,
  judgeScoreGrowth,
  samePage,
  scoreGrowthKey,
  type ScorePair,
  scoreTable,
} from "./score-judge";
import { assertUnusedCopy } from "./seeded-tables";
import { QUERY_PERF_CONNECTION_SETTINGS } from "./settings";
import { measureJobStatements } from "./statement-measurement";

const enabled = process.env["STELLA_RUN_QUERY_PERF_TESTS"] === "true";
/** Where the run writes the baseline it measured, when set. */
const outputDirectory = process.env["GLOBAL_SEARCH_SCORE_OUTPUT"];
/** The last step seeds 90,000 documents, more than a pull request waits for. */
const full = process.env["GLOBAL_SEARCH_SCORE_FULL"] === "true";
const STEPS = full
  ? GLOBAL_SEARCH_STEPS
  : GLOBAL_SEARCH_STEPS.filter((step) => step !== "documents");
const BASELINE_PATH = path.join(
  import.meta.dir,
  "global-search-score.baseline.json",
);
const TIMEOUT_MS = 600_000;
const FULL_TIMEOUT_MS = 2_400_000;
/** What a run may take beside its fixture's own deadline. */
const TEARDOWN_MS = 60_000;

const count = v.pipe(v.number(), v.integer(), v.minValue(0));
/** Shared pages, rows the scans read (kept or not) and statements of a call. */
const workSchema = v.strictObject({
  pages: count,
  rowsRead: count,
  statements: count,
});
const qualitySchema = v.strictObject({
  /** Planted answers the page does not hold. */
  missedAnswers: count,
  /** Results nobody in the office may open. */
  closedResults: count,
  unreachablePages: count,
});
const ownerSchema = v.pipe(v.string(), v.trim(), v.minLength(1));
const measurementSchema = v.strictObject({
  work: workSchema,
  quality: qualitySchema,
  page: v.array(v.string()),
});
type Measurement = v.InferOutput<typeof measurementSchema>;
/** Time stands beside the counts in the run's output and is never judged. */
type TimedMeasurement = Measurement & { executionMs: number };
const baselineSchema = v.strictObject({
  version: v.literal(1),
  /** Every case on the `base` office. */
  shapes: v.record(v.string(), measurementSchema),
  /** Growth over its limit, which may only shrink, with who brings it down. */
  growth: v.record(
    v.string(),
    v.union([
      v.strictObject({
        ratio: v.pipe(v.number(), v.minValue(0)),
        owner: ownerSchema,
      }),
      v.strictObject({ most: count, owner: ownerSchema }),
    ]),
  ),
});
const STAGES = {
  work: v.keyof(workSchema).options,
  quality: v.keyof(qualitySchema).options,
};

/**
 * How much of its smaller count a call may read after each step. What a
 * caller cannot see, and matters a query does not reach, may cost an index
 * level; ten times the documents may cost one per index.
 */
const GROWTH_LIMITS = {
  hidden: { pages: 1.1, rowsRead: 1.1, statements: 1 },
  matters: { pages: 1.1, rowsRead: 1.1, statements: 1 },
  documents: { pages: 1.25, rowsRead: 1.1, statements: 1 },
} as const satisfies Record<
  Exclude<GlobalSearchStep, "base">,
  Record<keyof Measurement["work"], number>
>;
/**
 * Below 64 pages or rows a call makes a handful of lookups, and their ratio
 * says nothing. Statements have no such floor: one more is one too many.
 */
const SMALLEST_COUNT = {
  pages: 64,
  rowsRead: 64,
  statements: 1,
} as const satisfies Record<keyof Measurement["work"], number>;

/** The step only a full run measures; its growth is recorded as `most`. */
const isFullRunGrowth = (key: string) => key.endsWith("@documents");

/** Null until the measured numbers are committed; no run passes without them. */
const readBaseline = () =>
  existsSync(BASELINE_PATH)
    ? v.parse(baselineSchema, JSON.parse(readFileSync(BASELINE_PATH, "utf-8")))
    : null;

test("the cases combine every pair of values a caller can, once each", () => {
  const cases = globalSearchCases();
  expect(new Set(cases.map(globalSearchCallKey)).size).toBe(cases.length);
  expect(new Set(cases.flatMap(globalSearchCallPairs))).toEqual(
    possibleGlobalSearchPairs(),
  );
});

test("the committed baseline holds every case, and nothing else", () => {
  const baseline =
    readBaseline() ??
    panic(
      "The matter search baseline is missing: commit the rows the query performance run prints",
    );
  const shapes = globalSearchCases().map(globalSearchCallKey);
  expect(new Set(Object.keys(baseline.shapes))).toEqual(new Set(shapes));
  const growthKeys = new Set(
    shapes.flatMap((shape) =>
      STAGES.work.flatMap((stage) =>
        Object.keys(GROWTH_LIMITS).map((dimension) =>
          scoreGrowthKey({ shape, dimension, stage }),
        ),
      ),
    ),
  );
  expect(
    Object.keys(baseline.growth).filter((key) => !growthKeys.has(key)),
  ).toEqual([]);
  expect(
    Object.entries(baseline.growth)
      .filter(([key, recorded]) => "most" in recorded !== isFullRunGrowth(key))
      .map(([key]) => key),
  ).toEqual([]);
});

type PlanCounts = {
  "Relation Name"?: unknown;
  "Actual Rows"?: unknown;
  "Actual Loops"?: unknown;
  "Rows Removed by Filter"?: unknown;
  "Rows Removed by Index Recheck"?: unknown;
  Plans?: readonly PlanCounts[] | undefined;
};

const numberOf = (value: unknown) => (typeof value === "number" ? value : 0);

/** Rows every scan of the plan read from its table, kept or thrown away. */
const scannedRows = (node: PlanCounts): number =>
  (node["Relation Name"] === undefined
    ? 0
    : (numberOf(node["Actual Rows"]) +
        numberOf(node["Rows Removed by Filter"]) +
        numberOf(node["Rows Removed by Index Recheck"])) *
      numberOf(node["Actual Loops"])) +
  (node.Plans ?? []).reduce((total, child) => total + scannedRows(child), 0);

const scopedDbOf = (database: GatedTestDb, { role }: GlobalSearchCallShape) =>
  createMembershipScopedDb(markRlsDatabase(database), {
    organizationId: GLOBAL_SEARCH_FIXTURE.organizationId,
    userId: GLOBAL_SEARCH_FIXTURE.userIds[role],
    serverValidatedWorkspaceIds: [],
  });

/** One case per statement text: a surface asked for one kind of result. */
const warmingCases = () => [
  ...new Map(
    globalSearchCases().map((shape) => [
      `${shape.surface}/${shape.result}`,
      shape,
    ]),
  ).values(),
];

/** A call measured as the tables' owner would skip the row policies' work. */
const expectRowPoliciesToBind = async (database: GatedTestDb) => {
  for (const shape of warmingCases()) {
    // db-await-in-loop: one connection; each read is one constant row.
    const rows = await scopedDbOf(
      database,
      shape,
    )(async (tx) => await tx.execute(sql`SELECT current_user AS role`));
    expect(executedRows(rows)).toEqual([{ role: stella.name }]);
  }
};

const measureCase = async (
  database: GatedTestDb,
  shape: GlobalSearchCallShape,
): Promise<TimedMeasurement> => {
  const cursor =
    shape.page === "first"
      ? undefined
      : await globalSearchPageCursor({
          shape,
          scopedDb: scopedDbOf(database, shape),
        });
  if (cursor === null) {
    return {
      work: { pages: 0, rowsRead: 0, statements: 0 },
      quality: { missedAnswers: 0, closedResults: 0, unreachablePages: 1 },
      page: [],
      executionMs: 0,
    };
  }
  const { value, statements } = await measureJobStatements({
    label: globalSearchCallKey(shape),
    database,
    // Pages and rows are the gate here; time is not resampled.
    overTimeAllowance: () => false,
    // Workers that build their own hash make the page count depend on timing.
    plannerOverrides: { max_parallel_workers_per_gather: "0" },
    run: async (measured) =>
      await callGlobalSearch({
        shape,
        scopedDb: scopedDbOf(measured, shape),
        cursor,
      }),
  });
  const { page } = value;
  return {
    work: {
      pages: statements.reduce(
        (total, { plan }) => total + metricsFromPlan(plan).sharedBlocks,
        0,
      ),
      rowsRead: Math.round(
        statements.reduce(
          (total, { plan }) => total + scannedRows(plan.Plan),
          0,
        ),
      ),
      statements: statements.length,
    },
    quality: {
      missedAnswers: globalSearchAnswers(shape).filter(
        (answer) => !page.includes(answer),
      ).length,
      closedResults: page.filter(isClosedGlobalSearchResult).length,
      unreachablePages: 0,
    },
    page,
    executionMs: Math.round(
      statements.reduce(
        (total, { plan }) => total + metricsFromPlan(plan).executionTimeMs,
        0,
      ),
    ),
  };
};

type StepMeasurements = ReadonlyMap<string, TimedMeasurement>;

const measureStep = async (
  database: GatedTestDb,
  cases: readonly GlobalSearchCallShape[] = globalSearchCases(),
): Promise<StepMeasurements> => {
  const measured = new Map<string, TimedMeasurement>();
  for (const shape of cases) {
    // db-await-in-loop: cases run one at a time; each owns its statements.
    measured.set(
      globalSearchCallKey(shape),
      await measureCase(database, shape),
    );
  }
  return measured;
};

/** Every case at each step beside the step before it. */
const growthPairs = (steps: ReadonlyMap<GlobalSearchStep, StepMeasurements>) =>
  STEPS.flatMap((step, index) => {
    const before = STEPS[index - 1];
    if (step === "base" || before === undefined) {
      return [];
    }
    return [...(steps.get(step) ?? panic(`${step} was not measured`))].map(
      ([shape, { work }]): ScorePair<keyof Measurement["work"]> => ({
        shape,
        dimension: step,
        small:
          steps.get(before)?.get(shape)?.work ??
          panic(`${shape} was not measured on ${before}`),
        large: work,
        maxRatio: GROWTH_LIMITS[step],
      }),
    );
  });

/** What is over its limit and who brings it down, the most pages first. */
const overLimitTable = (
  pairs: ReturnType<typeof growthPairs>,
  growth: v.InferOutput<typeof baselineSchema>["growth"],
) =>
  [
    "| case | grows with | stage | small | large | recorded | owner |",
    "|---|---|---|---|---|---|---|",
    ...pairs
      .flatMap(({ shape, dimension, small, large }) =>
        STAGES.work.flatMap((stage) => {
          const known = growth[scoreGrowthKey({ shape, dimension, stage })];
          return known === undefined
            ? []
            : [
                {
                  shape,
                  dimension,
                  stage,
                  small: small[stage],
                  large: large[stage],
                  recorded:
                    "ratio" in known
                      ? `${String(known.ratio)} times`
                      : `at most ${String(known.most)}`,
                  owner: known.owner,
                },
              ];
        }),
      )
      .toSorted((left, right) => right.large - left.large)
      .map(
        ({ shape, dimension, stage, small, large, recorded, owner }) =>
          `| ${shape} | ${dimension} | ${stage} | ${String(small)} | ${String(large)} | ${recorded} | ${owner} |`,
      ),
  ].join("\n");

/**
 * The measured numbers as the baseline commits them, one row to a line. A
 * growth over its limit is printed without an owner, which the schema
 * refuses: whoever records it has to name one.
 */
const measuredBaseline = (
  measured: StepMeasurements,
  pairs: ReturnType<typeof growthPairs>,
) => {
  const overLimit = judgeScoreGrowth({
    pairs,
    stages: STAGES.work,
    overLimit: {},
    smallestCount: SMALLEST_COUNT,
  }).filter(isFailingRow);
  const entries = (rows: readonly (readonly [string, unknown])[]) =>
    rows
      .toSorted(([left], [right]) => compareCodeUnit(left, right))
      .map(([key, value]) => `${JSON.stringify(key)}: ${JSON.stringify(value)}`)
      .join(",\n");
  const shapes = entries(
    [...measured].map(([shape, { work, quality, page }]) => [
      shape,
      { work, quality, page },
    ]),
  );
  const largest = new Map(
    pairs.flatMap(({ shape, dimension, large }) =>
      STAGES.work.map((stage) => [
        scoreGrowthKey({ shape, dimension, stage }),
        large[stage],
      ]),
    ),
  );
  const growth = entries(
    overLimit.map(({ shape, stage, branch }) => {
      const key = `${shape}#${stage}`;
      return [
        key,
        isFullRunGrowth(key)
          ? { most: largest.get(key), owner: "" }
          : { ratio: branch, owner: "" },
      ];
    }),
  );
  return `{"version": 1, "shapes": {\n${shapes}\n}, "growth": {\n${growth}\n}}`;
};

const scoreGrowingOffice = async () => {
  const databaseUrl =
    process.env["DATABASE_URL"] ??
    panic("DATABASE_URL required for the matter search scorecard");
  await withQueryPerfFixture({
    databaseUrl,
    profileId: "global_search",
    timeoutMs: full ? FULL_TIMEOUT_MS : TIMEOUT_MS, // timeout: the fixture deadline of the size this run measures
    run: async (database, deadline, openClient) => {
      const { db: measuring } = openClient({
        max: 1,
        connection: QUERY_PERF_CONNECTION_SETTINGS,
      });
      await deadline.run(
        "unused copy",
        async () => await assertUnusedCopy(database),
      );
      const steps = new Map<GlobalSearchStep, StepMeasurements>();
      for (const step of STEPS) {
        // db-await-in-loop: every step grows the office of the one before.
        await deadline.run(
          `seed ${step}`,
          async () => await seedGlobalSearchStep(database, step),
        );
        // Seeding empties the connection's catalog cache; these calls
        // fill it, or the first cases would be charged for it.
        await deadline.run(`warm ${step}`, async () => {
          await expectRowPoliciesToBind(measuring);
          await measureStep(measuring, warmingCases());
        });
        steps.set(
          step,
          await deadline.run(
            `score ${step}`,
            async () => await measureStep(measuring),
          ),
        );
      }
      const measured =
        steps.get("base") ?? panic("The base office was not measured");
      const pairs = growthPairs(steps);
      const measuredRows = measuredBaseline(measured, pairs);
      if (outputDirectory !== undefined) {
        mkdirSync(outputDirectory, { recursive: true });
        writeFileSync(
          path.join(outputDirectory, "global-search-score.baseline.json"),
          `${measuredRows}\n`,
        );
        writeFileSync(
          path.join(outputDirectory, "global-search-score.steps.json"),
          `${JSON.stringify(
            Object.fromEntries(
              [...steps].map(([step, cases]) => [
                step,
                Object.fromEntries(cases),
              ]),
            ),
          )}\n`,
        );
      }
      const baseline = readBaseline();
      if (baseline === null) {
        console.info(
          `Measured matter search baseline:\n${measuredRows}\nEnd of the measured baseline.`,
        );
      }
      const hidden = steps.get("hidden") ?? panic("No hidden step");
      // What nobody may open changes no answer: no hit, count or order.
      const changedByHidden = [...measured].flatMap(([shape, { page }]) =>
        samePage(page, hidden.get(shape)?.page ?? []) ? [] : [shape],
      );
      const closedResults = [...steps.values()].flatMap((cases) =>
        [...cases].flatMap(([shape, { quality }]) =>
          quality.closedResults === 0 ? [] : [shape],
        ),
      );
      const missed = [...steps].flatMap(([step, cases]) =>
        [...cases].flatMap(([shape, { quality }]) =>
          quality.missedAnswers === 0 && quality.unreachablePages === 0
            ? []
            : [`${step}:${shape}`],
        ),
      );
      expect({ changedByHidden, closedResults, missed }).toEqual({
        changedByHidden: [],
        closedResults: [],
        missed: [],
      });
      if (baseline === null) {
        panic(
          "The matter search baseline is missing: commit the measured rows printed above",
        );
      }
      // Without the last step its recorded growth has nothing to judge.
      const overLimit = Object.fromEntries(
        Object.entries(baseline.growth).filter(
          ([key]) => full || !isFullRunGrowth(key),
        ),
      );
      const rows = [
        ...judgeScore({ measured, baseline, stages: STAGES }),
        ...judgeScoreGrowth({
          pairs,
          stages: STAGES.work,
          overLimit,
          smallestCount: SMALLEST_COUNT,
        }),
      ];
      console.info(scoreTable(rows));
      console.info(overLimitTable(pairs, overLimit));
      expect(rows.filter(isFailingRow)).toEqual([]);
    },
  });
};

const RULE = "no call costs more, and none grows with what it does not show";

describe.skipIf(!enabled)("matter search scorecard on PostgreSQL", () => {
  test.skipIf(full)(
    RULE,
    scoreGrowingOffice,
    TIMEOUT_MS + TEARDOWN_MS, // timeout: seeds three offices and measures every case on each inside the fixture's own deadline.
  );
});

describe.skipIf(!full)("matter search scorecard at full size", () => {
  test(
    RULE,
    scoreGrowingOffice,
    FULL_TIMEOUT_MS + TEARDOWN_MS, // timeout: seeds four offices, the last with 90,000 more documents, inside the fixture's own deadline.
  );
});
