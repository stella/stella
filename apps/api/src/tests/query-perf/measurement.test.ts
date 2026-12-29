import { panic } from "better-result";
import { expect, test } from "bun:test";

import { READ_BUDGETS, readBudgetPages } from "@/api/lib/db/read-budgets";
import { SCHEDULER_BACKFILL_IDS } from "@/api/lib/scheduler/backfill-config";

import { projectionStateRowsVisited } from "./legislation-candidate-plan";
import {
  budgetProblem,
  budgetViolations,
  calledFunctions,
  discardScaleViolations,
  type FunctionCatalog,
  indexSearchesOf,
  metricsFromPlan,
  placeCalledFunctions,
  readScaleViolations,
  scaleViolations,
  scheduledJobBudgetProblems,
  shapeViolations,
  sharedBlockSampleProblem,
  statementScaleViolations,
  summarize,
  sumMetrics,
  writeScaleViolations,
} from "./measurement";
import {
  analyzePlan,
  discardedRows,
  exceedsScaledTimeAllowance,
  heapFetches,
  planPath,
  relationRowsVisited,
  rowsRead,
  scaledTimeViolations,
  wholeTableReads,
} from "./plan-analyzer";
import type { PlanViolation } from "./plan-analyzer";
import { PLAN_EXCEPTIONS } from "./plan-exceptions";
import {
  confirmedExecutionTimes,
  median,
  QUERY_PERF_TIME_CONFIRMATION_SAMPLES,
} from "./sampling";
import {
  classifyMeasuredStatement,
  queuedExportReadWork,
  sampledStatementFindings,
} from "./scheduled-run";

const plan = (Plan: Record<string, unknown>, executionTime = 1) => ({
  Plan,
  "Execution Time": executionTime,
});

const insertPlan = (rows: number) => ({
  "Node Type": "ModifyTable",
  Operation: "Insert",
  "Actual Rows": 0,
  Plans: [
    {
      "Node Type": "Values Scan",
      "Parent Relationship": "Outer",
      "Actual Rows": rows,
      "Actual Loops": 1,
    },
  ],
});

test("visited relation rows include repeated and rejected work without counting catalog lookups", () => {
  const tree = {
    "Node Type": "Nested Loop",
    Plans: [
      {
        "Relation Name": "pg_class",
        "Actual Rows": 100,
        "Actual Loops": 4,
      },
      {
        "Relation Name": "organization_data_exports",
        "Actual Rows": 2,
        "Rows Removed by Filter": 3,
        "Rows Removed by Index Recheck": 1,
        "Actual Loops": 2,
      },
      {
        "Node Type": "Recursive Union",
        Plans: [
          {
            "Relation Name": "organization_data_exports",
            "Actual Rows": 1,
            "Actual Loops": 3,
          },
        ],
      },
      {
        "Relation Name": "corpus_index_projection_states",
        "Actual Rows": 4,
        "Rows Removed by Filter": 1,
        "Rows Removed by Index Recheck": 2,
        "Actual Loops": 3,
      },
    ],
  };
  expect(relationRowsVisited(tree, "organization_data_exports")).toBe(15);
  expect(projectionStateRowsVisited(tree)).toBe(21);
  // 2 loops of 3 + 1 and 3 loops of 1 + 2, whatever the relation.
  expect(discardedRows(tree)).toBe(17);
  expect(() => relationRowsVisited({ Plans: [null] }, "exports")).toThrow(
    "Plan children are malformed",
  );
  expect(() =>
    relationRowsVisited(
      {
        "Relation Name": "exports",
        "Actual Rows": "3",
        "Actual Loops": 1,
      },
      "exports",
    ),
  ).toThrow("Actual Rows is not a number");
});

test("queued export work derives its lookahead bound from the captured parameter", () => {
  const text = 'select "queued_export_keys"."id" from candidates limit $2';
  const scan = {
    "Relation Name": "organization_data_exports",
    "Actual Rows": 3,
    "Actual Loops": 1,
  };
  expect(queuedExportReadWork({ text, params: [99, 3], plan: scan })).toEqual({
    lookaheadLimit: 3,
    rowsVisited: 3,
  });
  expect(
    queuedExportReadWork({ text: "select 1", params: [], plan: {} }),
  ).toBeUndefined();
  for (const params of [[], [99, 0], [99, -1], [99, 1.5], [99, "3"]]) {
    expect(() => queuedExportReadWork({ text, params, plan: scan })).toThrow(
      "Queued export read has no positive bound parameter",
    );
  }
  expect(() =>
    queuedExportReadWork({
      text: 'select "queued_export_keys"."id" from candidates',
      params: [3],
      plan: scan,
    }),
  ).toThrow("Queued export read has no positive bound parameter");
  const broad = queuedExportReadWork({
    text,
    params: [99, 3],
    plan: { ...scan, "Actual Rows": 2000 },
  });
  expect(broad).toBeDefined();
  if (broad !== undefined) {
    expect(broad.rowsVisited).toBeGreaterThan(2 * broad.lookaheadLimit);
  }
});

test("measured statements use one read/write classifier", () => {
  expect(
    classifyMeasuredStatement({
      statement: "SELECT 1",
      plan: { "Node Type": "Result" },
    }),
  ).toEqual({ kind: "read", writtenRows: 0 });
  expect(
    classifyMeasuredStatement({
      statement: "INSERT INTO fixture SELECT * FROM source",
      plan: insertPlan(7),
    }),
  ).toEqual({ kind: "write", writtenRows: 7 });
  expect(
    classifyMeasuredStatement({
      statement: "SELECT ensure_case_law_provision_extraction_state($1)",
      plan: { "Node Type": "Result" },
      nestedPlans: [insertPlan(50)],
    }),
  ).toEqual({ kind: "write", writtenRows: 50 });
  expect(
    classifyMeasuredStatement({
      statement: "SELECT lower($1)",
      plan: { "Node Type": "Result" },
    }),
  ).toEqual({ kind: "read", writtenRows: 0 });
});

test("scheduled write budgets fail closed and enforce both write limits", () => {
  const measured = (writtenRows: number, writePages: number) => ({
    readMetrics: { sharedBlocks: 1, executionTimeMs: 1 },
    writeMetrics: { sharedBlocks: writePages, executionTimeMs: 1 },
    writtenRows,
  });
  expect(
    scheduledJobBudgetProblems(
      "scheduled.caseLaw.reportFreshness",
      measured(1, 1),
    ),
  ).toContain(
    "scheduled.caseLaw.reportFreshness: measured writes but declares no write budget",
  );
  expect(
    scheduledJobBudgetProblems(
      "scheduled.requests.sweepReceipts",
      measured(0, 0),
    ),
  ).toEqual([]);
  expect(
    scheduledJobBudgetProblems(
      "scheduled.requests.sweepReceipts",
      measured(0, 20_001),
    ).join("\n"),
  ).toContain("20001 write pages per run");
  expect(
    scheduledJobBudgetProblems(
      "scheduled.requests.sweepReceipts",
      measured(1000, 20_000),
    ).join("\n"),
  ).toContain("20001 combined pages per run");
  expect(
    scheduledJobBudgetProblems(
      "scheduled.caseLaw.reportFreshness",
      measured(1, 0),
    ),
  ).toContain(
    "scheduled.caseLaw.reportFreshness: measured writes but declares no write budget",
  );
  expect(
    scheduledJobBudgetProblems(
      "scheduled.caseLaw.reportFreshness",
      measured(0, 1),
    ),
  ).toContain(
    "scheduled.caseLaw.reportFreshness: measured writes but declares no write budget",
  );
  expect(
    scheduledJobBudgetProblems(
      "scheduled.caseLaw.backfillProvisionState",
      measured(10, 301),
    ).join("\n"),
  ).toContain("30.1 write pages per row");
  expect(
    scheduledJobBudgetProblems(
      "scheduled.caseLaw.backfillProvisionState",
      measured(10_000, 300_001),
    ).join("\n"),
  ).toContain("300001 write pages per run");
});

test("write pages per written row hold across corpus sizes", () => {
  const run = (writtenRows: number, sharedBlocks: number) => ({
    writeMetrics: { sharedBlocks, executionTimeMs: 1 },
    writtenRows,
  });
  expect(writeScaleViolations({ size: run(0, 0), double: run(0, 0) })).toEqual(
    [],
  );
  expect(
    writeScaleViolations({ size: run(100, 1000), double: run(200, 2000) }),
  ).toEqual([]);
  expect(
    writeScaleViolations({ size: run(100, 1000), double: run(100, 1164) }),
  ).toEqual([]);
  expect(
    writeScaleViolations({ size: run(100, 1000), double: run(100, 1165) }).join(
      "\n",
    ),
  ).toContain("write pages per written row grow with the corpus");
  expect(
    writeScaleViolations({ size: run(0, 0), double: run(5, 50) }).join("\n"),
  ).toContain("writes appear at only one size");
});

test("a writer called by a quoted or qualified name is a write, and an unknown volatile function is refused", () => {
  const quoted = `SELECT "ensure_case_law_provision_extraction_state"($1, 'seed')`;
  const qualified = `SELECT public.ensure_case_law_provision_extraction_state($1, 'seed')`;
  for (const statement of [quoted, qualified]) {
    expect(
      classifyMeasuredStatement({
        statement,
        plan: { "Node Type": "Result", "Actual Rows": 1 },
        observedWrittenRows: 3,
      }),
    ).toEqual({ kind: "write", writtenRows: 3 });
  }
  // A parenthesis in a literal or a comment names nothing.
  expect(
    calledFunctions("SELECT 'refresh(' || lower($1) -- writer(\n FROM t"),
  ).toEqual(["lower"]);
  expect(calledFunctions(`SELECT "Mixed""Case"(1)`)).toEqual(['Mixed"Case']);

  const catalog: FunctionCatalog = new Map([
    ["lower", { volatile: false }],
    ["nextval", { volatile: true }],
    ["refresh_counts", { volatile: true }],
    ["ensure_case_law_provision_extraction_state", { volatile: true }],
  ]);
  expect(() =>
    placeCalledFunctions(
      "SELECT nextval('fixture_seq'), lower($1), count(*) FROM fixture",
      catalog,
      "shared",
    ),
  ).not.toThrow();
  // Keywords, a column list and VALUES are no functions.
  expect(() =>
    placeCalledFunctions(
      "INSERT INTO fixture (id) VALUES (1) ON CONFLICT (id) DO NOTHING",
      catalog,
      "shared",
    ),
  ).not.toThrow();
  expect(() => placeCalledFunctions(quoted, catalog, "shared")).not.toThrow();
  // Transaction advisory locks change no row and end with the measuring
  // transaction: the coverage refresh and the projection fence take them
  // inside measured reads. So does the coverage refresh's pending-count read,
  // and a notification only a commit would send.
  const locks: FunctionCatalog = new Map([
    ["pg_try_advisory_xact_lock_shared", { volatile: true }],
    ["lock_corpus_projection_mutations_shared", { volatile: true }],
    ["pg_notify", { volatile: true }],
    ["read_case_law_provision_pending", { volatile: true }],
    ["pg_try_advisory_lock_shared", { volatile: true }],
    ["pg_advisory_unlock", { volatile: true }],
    ["pg_advisory_unlock_shared", { volatile: true }],
  ]);
  for (const statement of [
    "SELECT pg_try_advisory_xact_lock_shared($1, $2)",
    "SELECT public.lock_corpus_projection_mutations_shared()",
    "SELECT count(pg_notify($1, ''))",
    "SELECT availability FROM read_case_law_provision_pending($1, $2, $3)",
  ]) {
    expect(() =>
      placeCalledFunctions(statement, locks, "shared"),
    ).not.toThrow();
  }
  // A session lock outlives the sample that took it, so only a session ended
  // after the run may take or leave one: the maintenance lane's locks the
  // provision-state backfill takes.
  for (const [statement, functions] of [
    [
      "SELECT pg_try_advisory_lock_shared(hashtext($1), hashtext($2)) AS granted",
      "pg_try_advisory_lock_shared",
    ],
    [
      "SELECT pg_advisory_unlock_shared(hashtext($1), hashtext($2))",
      "pg_advisory_unlock_shared",
    ],
    [
      "SELECT pg_advisory_unlock($1, $2) AS released, (SELECT count(pg_notify($3, '')))",
      "pg_advisory_unlock",
    ],
  ] as const) {
    expect(() => placeCalledFunctions(statement, locks, "shared")).toThrow(
      `session advisory locks on a session that outlives the measurement: ${functions}`,
    );
    expect(() =>
      placeCalledFunctions(statement, locks, "dedicated"),
    ).not.toThrow();
  }
  for (const statement of [
    "SELECT refresh_counts($1)",
    `SELECT "refresh_counts"($1)`,
    "SELECT public.refresh_counts($1)",
  ]) {
    for (const session of ["shared", "dedicated"] as const) {
      expect(() => placeCalledFunctions(statement, catalog, session)).toThrow(
        "volatile functions the measurement cannot place: refresh_counts",
      );
    }
  }
});

test("a sequential scan on a large table fails while a declared small table passes", () => {
  expect(
    analyzePlan({
      document: plan({ "Node Type": "Seq Scan", "Relation Name": "entities" }),
      owner: "statement.owner",
      ownerDeadlineMs: 30_000,
      profileId: "small",
      statement: "select * from entities",
    }).map(({ kind }) => kind),
  ).toEqual(["large-scan"]);
  expect(
    analyzePlan({
      document: plan({
        "Node Type": "Seq Scan",
        "Relation Name": "legislation_sources",
      }),
      owner: "statement.owner",
      ownerDeadlineMs: 30_000,
      profileId: "small",
      statement: "select * from legislation_sources",
    }),
  ).toEqual([]);
});

test("only a verified zero-work coverage delta queue bypasses the large-scan guard", () => {
  const emptyQueue = {
    "Node Type": "Seq Scan",
    "Relation Name": "case_law_population_deltas",
    "Actual Rows": 0,
    "Rows Removed by Filter": 0,
    "Shared Hit Blocks": 0,
    "Shared Read Blocks": 0,
  };
  const analyze = (node: Record<string, unknown>, owner: string) =>
    analyzePlan({
      document: plan(node),
      owner,
      ownerDeadlineMs: 30_000,
      profileId: "corpus",
      statement: "select maintained coverage",
    }).map(({ kind }) => kind);
  expect(analyze(emptyQueue, SCHEDULER_BACKFILL_IDS.coverage)).toEqual([]);
  for (const field of [
    "Actual Rows",
    "Rows Removed by Filter",
    "Shared Hit Blocks",
    "Shared Read Blocks",
  ]) {
    expect(
      analyze({ ...emptyQueue, [field]: 1 }, SCHEDULER_BACKFILL_IDS.coverage),
    ).toEqual(["large-scan"]);
  }
  expect(analyze(emptyQueue, "statement.otherOwner")).toEqual(["large-scan"]);
  expect(
    analyze(
      { ...emptyQueue, "Relation Name": "unregistered_table" },
      SCHEDULER_BACKFILL_IDS.coverage,
    ),
  ).toEqual(["large-scan"]);
  expect(
    analyze(
      { ...emptyQueue, "Shared Hit Blocks": undefined },
      SCHEDULER_BACKFILL_IDS.coverage,
    ),
  ).toEqual(["large-scan"]);
});

test("a health-signal scan of pg_database passes while another catalog still counts as large", () => {
  expect(
    analyzePlan({
      document: plan({
        "Node Type": "Seq Scan",
        "Relation Name": "pg_database",
      }),
      owner: "statement.owner",
      ownerDeadlineMs: 30_000,
      profileId: "small",
      statement: "select datname from pg_database",
    }),
  ).toEqual([]);
  expect(
    analyzePlan({
      document: plan({ "Node Type": "Seq Scan", "Relation Name": "pg_class" }),
      owner: "statement.owner",
      ownerDeadlineMs: 30_000,
      profileId: "small",
      statement: "select relname from pg_class",
    }).map(({ kind }) => kind),
  ).toEqual(["large-scan"]);
});

test("a lossy bitmap heap scan fails even without rows removed by recheck", () => {
  expect(
    analyzePlan({
      document: plan({
        "Node Type": "Bitmap Heap Scan",
        "Relation Name": "entities",
        "Lossy Heap Blocks": 1,
        "Rows Removed by Index Recheck": 0,
      }),
      owner: "statement.owner",
      ownerDeadlineMs: 30_000,
      profileId: "small",
      statement: "select * from entities",
    }).map(({ kind }) => kind),
  ).toEqual(["large-scan"]);
});

test("an unbounded nested-loop outer side fails while a limit-bound side passes", () => {
  const analyzeOuter = (outer: Record<string, unknown>) =>
    analyzePlan({
      document: plan({
        "Node Type": "Nested Loop",
        Plans: [
          outer,
          { "Node Type": "Index Scan", "Relation Name": "entities" },
        ],
      }),
      owner: "statement.owner",
      ownerDeadlineMs: 30_000,
      profileId: "small",
      statement: "select joined rows",
    }).map(({ kind }) => kind);
  expect(analyzeOuter({ "Node Type": "Result", "Actual Rows": 1001 })).toEqual([
    "unbounded-nested-loop",
  ]);
  expect(
    analyzeOuter({
      "Node Type": "Limit",
      "Actual Rows": 1001,
      Plans: [{ "Node Type": "Result" }],
    }),
  ).toEqual([]);
  expect(
    analyzeOuter({
      "Node Type": "Append",
      "Actual Rows": 1001,
      Plans: [
        { "Node Type": "Limit", Plans: [{ "Node Type": "Result" }] },
        { "Node Type": "Result" },
      ],
    }),
  ).toEqual(["unbounded-nested-loop"]);
  expect(
    analyzeOuter({
      "Node Type": "Hash Join",
      "Actual Rows": 1001,
      Plans: [
        {
          "Node Type": "Index Scan",
          "Index Cond": "(id > 1)",
        },
        { "Node Type": "Hash" },
      ],
    }),
  ).toEqual(["unbounded-nested-loop"]);
});

test("an external sort fails the spill rule", () => {
  expect(
    analyzePlan({
      document: plan({ "Node Type": "Sort", "Sort Method": "external merge" }),
      owner: "statement.owner",
      ownerDeadlineMs: 30_000,
      profileId: "small",
      statement: "select ordered rows",
    }).map(({ kind }) => kind),
  ).toEqual(["spill"]);
});

test("a hashed aggregate that uses multiple batches or disk fails the spill rule", () => {
  for (const spill of [{ "HashAgg Batches": 2 }, { "Disk Usage": 1 }]) {
    expect(
      analyzePlan({
        document: plan({
          "Node Type": "Aggregate",
          Strategy: "Hashed",
          ...spill,
        }),
        owner: "statement.owner",
        ownerDeadlineMs: 30_000,
        profileId: "small",
        statement: "select grouped rows",
      }).map(({ kind }) => kind),
    ).toEqual(["spill"]);
  }
});

test("every execution plan contributes findings, including an earlier execution", () => {
  const result = summarize(
    [
      { sharedBlocks: 1, executionTimeMs: 1 },
      { sharedBlocks: 1, executionTimeMs: 1 },
    ],
    [
      plan({ "Node Type": "Seq Scan", "Relation Name": "entities" }),
      plan({ "Node Type": "Index Scan", "Relation Name": "entities" }),
    ],
    "statement.owner",
    30_000,
    "select * from entities",
    "growth",
  );
  expect(result.planViolations.map(({ kind }) => kind)).toEqual(["large-scan"]);
});

test("a plan exception recorded for one profile does not hide another profile", () => {
  expect(
    analyzePlan({
      document: plan({
        "Node Type": "Seq Scan",
        "Relation Name": "search_documents",
      }),
      owner: "statement.documents.searchHits",
      ownerDeadlineMs: 30_000,
      profileId: "growth",
      statement: "select * from search_documents",
    }).map(({ kind }) => kind),
  ).toEqual(["large-scan"]);
});

const scaledTime = (executionTimesMs: readonly number[]) =>
  scaledTimeViolations({
    document: plan({ "Node Type": "Result" }, executionTimesMs.at(-1)),
    executionTimesMs,
    owner: "statement.owner",
    ownerDeadlineMs: 5000,
    profileId: "small",
    statement: "select 1",
  }).map(({ message }) => message);

test("scaled execution time is checked against the owner's deadline", () => {
  // 5000 ms deadline: one statement may use 1250 ms, so 12.5 ms on the fixture.
  expect(exceedsScaledTimeAllowance(12.5, 5000)).toBe(false);
  expect(exceedsScaledTimeAllowance(12.6, 5000)).toBe(true);
  expect(exceedsScaledTimeAllowance(1e9, undefined)).toBe(false);
  expect(scaledTime([20, 21, 19])).toEqual([
    "statement.owner: scaled execution time 2000 ms (median of 3 samples) exceeds 1250 ms; statement: select 1; node: Result",
  ]);
  expect(scaledTime([12.5])).toEqual([]);
});

test("one slow sample among fast ones is runner jitter, not a scaled-time finding", () => {
  expect(scaledTime([929, 4, 5])).toEqual([]);
  expect(scaledTime([4, 929, 5, 6, 3])).toEqual([]);
  // Two slow samples out of three are the statement, not the runner.
  expect(scaledTime([929, 4, 930])).toHaveLength(1);
});

test("the plan analysis itself no longer times a single execution", () => {
  expect(
    analyzePlan({
      document: plan({ "Node Type": "Result" }, 929),
      owner: "statement.owner",
      ownerDeadlineMs: 5000,
      profileId: "small",
      statement: "select 1",
    }),
  ).toEqual([]);
});

test("a sample within the allowance needs no confirmation", async () => {
  let resampled = 0;
  expect(
    await confirmedExecutionTimes({
      first: 12,
      overAllowance: (ms) => exceedsScaledTimeAllowance(ms, 5000),
      resample: async () => {
        resampled += 1;
        return await Promise.resolve(1);
      },
    }),
  ).toEqual([12]);
  expect(resampled).toBe(0);
});

test("a sample over the allowance is confirmed, and only the final sample is the last", async () => {
  const lastFlags: boolean[] = [];
  const confirmations = [4, 5];
  const times = await confirmedExecutionTimes({
    first: 929,
    overAllowance: (ms) => exceedsScaledTimeAllowance(ms, 5000),
    resample: async (last) => {
      lastFlags.push(last);
      return await Promise.resolve(
        confirmations.shift() ?? panic("unexpected sample"),
      );
    },
  });
  expect(times).toEqual([929, 4, 5]);
  expect(times).toHaveLength(QUERY_PERF_TIME_CONFIRMATION_SAMPLES);
  expect(lastFlags).toEqual([false, true]);
  expect(scaledTime(times)).toEqual([]);
});

test("a confirmed scheduled statement keeps every sample's shape findings and reports the median time", () => {
  const buffers = { "Shared Hit Blocks": 7, "Shared Read Blocks": 0 };
  const spilled = plan(
    { "Node Type": "Sort", "Sort Method": "external merge", ...buffers },
    929,
  );
  const sorted = (time: number) =>
    plan({ "Node Type": "Sort", "Sort Method": "quicksort", ...buffers }, time);
  const last = sorted(5);
  const result = sampledStatementFindings({
    plan: last,
    plans: [spilled, sorted(4), last],
    executionTimesMs: [929, 4, 5],
    owner: "statement.owner",
    ownerDeadlineMs: 5000,
    statement: "select sorted rows",
  });
  expect(result.metrics).toEqual({ sharedBlocks: 7, executionTimeMs: 5 });
  expect(result.planViolations.map(({ kind }) => kind)).toEqual(["spill"]);
  // Measured in place, the first sample is the statement's plan; its outlier
  // time still does not reach the run's metrics.
  const inPlace = sampledStatementFindings({
    plan: spilled,
    plans: [spilled, sorted(4), last],
    executionTimesMs: [929, 4, 5],
    owner: "statement.owner",
    ownerDeadlineMs: 5000,
    statement: "select sorted rows",
  });
  expect(inPlace.metrics).toEqual({ sharedBlocks: 7, executionTimeMs: 5 });
});

test("the cold warmup plan shapes findings but is not a timing sample", () => {
  const result = summarize(
    [
      { sharedBlocks: 1, executionTimeMs: 4 },
      { sharedBlocks: 1, executionTimeMs: 5 },
      { sharedBlocks: 1, executionTimeMs: 6 },
    ],
    [
      plan({ "Node Type": "Result" }, 929),
      plan({ "Node Type": "Result" }, 4),
      plan({ "Node Type": "Result" }, 5),
      plan({ "Node Type": "Result" }, 6),
    ],
    "statement.owner",
    5000,
    "select 1",
    "small",
  );
  expect(result.planViolations).toEqual([]);
  const slow = summarize(
    [
      { sharedBlocks: 1, executionTimeMs: 20 },
      { sharedBlocks: 1, executionTimeMs: 4 },
      { sharedBlocks: 1, executionTimeMs: 21 },
    ],
    [
      plan({ "Node Type": "Result" }, 20),
      plan({ "Node Type": "Result" }, 4),
      plan({ "Node Type": "Result" }, 21),
    ],
    "statement.owner",
    5000,
    "select 1",
    "small",
  );
  expect(slow.planViolations.map(({ kind }) => kind)).toEqual(["scaled-time"]);
});

test("two runs share a path whatever the runner's clock says, and not when a plan differs", () => {
  const run = (...kinds: PlanViolation["kind"][]) =>
    planPath([
      {
        statement: "select 1",
        planViolations: kinds.map((kind) => ({ kind })),
      },
    ]);
  expect(run("spill", "scaled-time")).toEqual(run("spill"));
  expect(run("scaled-time")).toEqual(run());
  expect(run("large-scan")).not.toEqual(run());
  expect(run("spill")).not.toEqual(run("large-scan"));
});

test("an owner without a statement deadline yields a typed finding", () => {
  expect(
    analyzePlan({
      document: plan({ "Node Type": "Result" }),
      owner: "statement.withoutDeadline",
      ownerDeadlineMs: undefined,
      profileId: "small",
      statement: "select 1",
    }).map(({ kind }) => kind),
  ).toEqual(["deadline-missing"]);
});

test("the owner-named plan exception ledger only contains reviewed existing debt", () => {
  expect(
    PLAN_EXCEPTIONS.map(
      ({ kind, owner, profileId, ...entry }) =>
        `${profileId}:${owner}:${kind}:${"relation" in entry ? entry.relation : "owner"}`,
    ).toSorted(),
  ).toEqual([
    "corpus:caseLaw.reportFreshness.fiveMinute:deadline-missing:owner",
    "growth:statement.documents.searchHits:deadline-missing:owner",
    "growth:statement.documents.searchHits:large-scan:member",
    "growth:statement.documents.searchHits:large-scan:workspace_members",
    "growth:statement.documents.searchHits:large-scan:workspaces",
    "small:statement.documents.searchHits:deadline-missing:owner",
    "small:statement.documents.searchHits:large-scan:entities",
    "small:statement.documents.searchHits:large-scan:entity_versions",
    "small:statement.documents.searchHits:large-scan:member",
    "small:statement.documents.searchHits:large-scan:search_documents",
    "small:statement.documents.searchHits:large-scan:workspace_members",
    "small:statement.documents.searchHits:large-scan:workspaces",
  ]);
  expect(PLAN_EXCEPTIONS.every(({ reason }) => reason.length > 0)).toBe(true);
});

test("an absolute budget accepts its own page count and rejects one page more", () => {
  for (const budget of Object.values(READ_BUDGETS)) {
    const pages =
      budget.surface === "scheduled-job" ? budget.reads.pages : budget.pages;
    expect(
      budgetViolations({ sharedBlocks: pages, executionTimeMs: 1 }, pages),
    ).toEqual([]);
    expect(
      budgetViolations({ sharedBlocks: pages + 1, executionTimeMs: 1 }, pages),
    ).toEqual([
      {
        kind: "shared-buffer-budget",
        message: `shared buffer budget exceeded: measured ${pages + 1} > budget ${pages}`,
      },
    ]);
  }
});

test("scan shape rules allow small-table scans and reject correlated policies at either scale", () => {
  const scan = { "Node Type": "Seq Scan", "Relation Name": "search_documents" };
  expect(shapeViolations({ Plan: scan }, "small")).toEqual([]);
  expect(shapeViolations({ Plan: scan }, "growth")).toEqual([
    "Seq Scan on search_documents",
  ]);
  const correlated = {
    ...scan,
    Filter: "(SubPlan 1)",
    Plans: [
      {
        "Node Type": "Index Scan",
        "Relation Name": "entities",
        "Parent Relationship": "SubPlan",
        "Subplan Name": "SubPlan 1",
      },
    ],
  };
  for (const profileId of ["small", "growth"] as const) {
    expect(shapeViolations({ Plan: correlated }, profileId)).toContain(
      "per-row policy subplan on search_documents",
    );
  }
});

test("shared buffers count the root once, including cache misses", () => {
  expect(
    metricsFromPlan({
      Plan: {
        "Shared Hit Blocks": 20,
        "Shared Read Blocks": 3,
        Plans: [{ "Shared Hit Blocks": 20 }],
      },
      "Execution Time": 2,
    }),
  ).toEqual({ sharedBlocks: 23, executionTimeMs: 2 });
});

test("buffer budgets reject extra work even when execution time improves", () => {
  expect(
    budgetViolations({ sharedBlocks: 1601, executionTimeMs: 0.1 }, 1600).map(
      ({ kind }) => kind,
    ),
  ).toEqual(["shared-buffer-budget"]);
});

test("execution time is only a hang guard", () => {
  for (const executionTimeMs of [15.2, 500, 10_000]) {
    expect(
      budgetViolations({ sharedBlocks: 100, executionTimeMs }, 100),
    ).toEqual([]);
  }
  expect(
    budgetViolations({ sharedBlocks: 100, executionTimeMs: 10_000.5 }, 100),
  ).toEqual([
    {
      kind: "execution-time-hang-guard",
      message: "execution time hang guard exceeded: 10000.5 ms > 10000 ms",
    },
  ]);
});

test("a run that reads the same pages at twice the corpus passes; one that grows does not", () => {
  expect(
    scaleViolations({
      size: 10_150,
      double: 10_190,
      indexSearches: "uncounted",
    }),
  ).toEqual([]);
  expect(
    scaleViolations({ size: 20, double: 84, indexSearches: "uncounted" }),
  ).toEqual([]);
  expect(
    scaleViolations({ size: 5000, double: 9800, indexSearches: "uncounted" }),
  ).toEqual([
    "reads grow with the corpus: 5000 pages at one size, 9800 at twice the size (at most 5564)",
  ]);
});

test("a b-tree level may cost one page per index search, unless the searches grow", () => {
  const searches = 1024;
  const stable = { size: searches, double: searches };
  const level = { size: 1815, double: 1815 + searches };
  expect(scaleViolations({ ...level, indexSearches: stable })).toEqual([]);
  expect(
    scaleViolations({ ...level, indexSearches: "uncounted" }),
  ).toHaveLength(1);
  expect(
    scaleViolations({ size: 1815, double: 2 * 1815, indexSearches: stable }),
  ).toHaveLength(1);
  // One page per search, twice the searches: work over the corpus.
  expect(
    scaleViolations({
      size: searches,
      double: 2 * searches,
      indexSearches: { size: searches, double: 2 * searches },
    }),
  ).toHaveLength(1);
});

test("two measured runs are compared with the searches each one made", () => {
  const run = (sharedBlocks: number, readIndexSearches: number) => ({
    readMetrics: { sharedBlocks, executionTimeMs: 1 },
    readIndexSearches,
  });
  expect(
    readScaleViolations({ size: run(244, 60), double: run(333, 60) }),
  ).toEqual([]);
  expect(
    readScaleViolations({ size: run(244, 60), double: run(333, 61) }),
  ).toHaveLength(1);
});

test("index searches count every descent of a plan and refuse a missing count", () => {
  const scan = (counts: Record<string, unknown>) => ({
    "Node Type": "Index Scan",
    "Actual Loops": 4,
    ...counts,
  });
  expect(
    indexSearchesOf({
      "Node Type": "Nested Loop",
      Plans: [
        scan({ "Index Searches": 1 }),
        {
          "Node Type": "Bitmap Heap Scan",
          Plans: [
            scan({ "Node Type": "Bitmap Index Scan", "Index Searches": 128 }),
          ],
        },
        scan({ "Actual Loops": 0 }),
      ],
    }),
  ).toBe(129);
  expect(() => indexSearchesOf(scan({}))).toThrow("Index Searches");
});

test("rows read count every scan and join rejection over their loops, named relation or not", () => {
  const tree = {
    "Node Type": "Nested Loop",
    "Actual Rows": 1000,
    "Rows Removed by Join Filter": 5,
    "Rows Removed by Filter": 7,
    "Actual Loops": 2,
    Plans: [
      {
        "Node Type": "Bitmap Heap Scan",
        "Actual Rows": 1,
        "Rows Removed by Index Recheck": 2,
        "Actual Loops": 3,
        Plans: [
          {
            "Node Type": "Bitmap Index Scan",
            "Actual Rows": 40,
            "Actual Loops": 3,
          },
          {
            "Node Type": "Index Only Scan",
            "Actual Loops": 1,
            "Heap Fetches": 9,
          },
        ],
      },
      {
        "Node Type": "Index Only Scan",
        "Actual Rows": 3,
        "Rows Removed by Filter": 4,
        "Actual Loops": 10,
        "Heap Fetches": 6,
      },
    ],
  };
  expect(rowsRead(tree)).toBe(24 + 9 + 120 + 70);
  expect(heapFetches(tree)).toBe(15);
});

test("a run issues no more statements at the larger corpus than at one size", () => {
  expect(statementScaleViolations({ size: 34, double: 34 })).toEqual([]);
  expect(statementScaleViolations({ size: 9, double: 8 })).toEqual([]);
  expect(statementScaleViolations({ size: 5008, double: 5009 })).toEqual([
    "statements grow with the corpus: 5008 per run at one size, 5009 at the larger size",
  ]);
});

test("a whole read of a small table discards nothing, and of a larger one all it rejects", () => {
  const scan = (pages: number) => ({
    "Node Type": "Seq Scan",
    "Rows Removed by Filter": 100,
    "Actual Loops": 2,
    "Shared Hit Blocks": pages,
    "Shared Read Blocks": 1,
  });
  // Buffers are summed over the loops: 16 pages in two loops are 8 a read.
  expect(discardedRows(scan(15))).toBe(0);
  expect(discardedRows(scan(16))).toBe(200);
  expect(discardedRows({ ...scan(1), "Node Type": "Bitmap Heap Scan" })).toBe(
    200,
  );
});

test("a whole read counts by the table's own pages, wherever it is in the plan", () => {
  const scan = (relation: string, pages: number, plans: unknown[] = []) => ({
    "Node Type": "Seq Scan",
    "Relation Name": relation,
    "Actual Loops": 2,
    "Shared Hit Blocks": pages,
    Plans: plans,
  });
  const lookup = {
    "Node Type": "Index Scan",
    "Relation Name": "looked_up",
    "Actual Loops": 1,
    "Shared Hit Blocks": 40,
  };
  expect(wholeTableReads(scan("small", 56, [lookup]))).toEqual([]);
  expect(
    wholeTableReads(scan("small", 73, [lookup, scan("large", 17)])),
  ).toEqual(["large"]);
});

test("a join discards the rows its filter rejects, over all its loops", () => {
  expect(
    discardedRows({
      "Node Type": "Nested Loop",
      "Rows Removed by Join Filter": 100,
      "Actual Loops": 2,
    }),
  ).toBe(200);
});

test("a run discards no more rows at the larger history than the tolerance allows", () => {
  expect(discardScaleViolations({ size: 0, double: 0 })).toEqual([]);
  expect(discardScaleViolations({ size: 1640, double: 1868 })).toEqual([]);
  expect(discardScaleViolations({ size: 1640, double: 10_640 })).toEqual([
    "discarded rows grow with the corpus: 1640 at one size, 10640 at the larger size (at most 1868)",
  ]);
});

test("median supports odd and even samples and rejects malformed measurements", () => {
  expect(median([8, 1, 3, 2, 4])).toBe(3);
  expect(median([8, 1, 3, 2])).toBe(2.5);
  expect(() => median([])).toThrow("nonnegative finite samples");
  expect(() => metricsFromPlan({ Plan: {}, "Execution Time": 1 })).toThrow(
    "lacks finite execution time",
  );
});

test("shared-block sample failures name the owner and every sample", () => {
  const samples = [
    { sharedBlocks: 142, executionTimeMs: 1 },
    { sharedBlocks: 158, executionTimeMs: 2 },
    { sharedBlocks: 159, executionTimeMs: 3 },
    { sharedBlocks: 173, executionTimeMs: 4 },
  ];
  expect(
    sharedBlockSampleProblem("scheduled.caseLaw.refreshCoverage", samples),
  ).toBe(
    "scheduled.caseLaw.refreshCoverage produced non-deterministic shared-block samples: 142, 158, 159, 173",
  );
  expect(
    sharedBlockSampleProblem(
      "stable",
      samples.map((sample) => ({ ...sample, sharedBlocks: 142 })),
    ),
  ).toBeUndefined();
});

test("scheduled runs retain execution time and reject a slow statement within the page budget", () => {
  const id = "scheduled.caseLaw.reportFreshness";
  for (const statements of [
    [{ sharedBlocks: 1, executionTimeMs: 10_001 }],
    [
      { sharedBlocks: 1, executionTimeMs: 5000 },
      { sharedBlocks: 2, executionTimeMs: 5001 },
    ],
  ]) {
    const metrics = sumMetrics(statements);
    expect(metrics.sharedBlocks).toBeLessThan(readBudgetPages(id));
    expect(metrics.executionTimeMs).toBe(10_001);
    expect(budgetProblem(id, metrics)).toContain(
      "execution time hang guard exceeded",
    );
    expect(
      scheduledJobBudgetProblems(id, {
        readMetrics: { sharedBlocks: 1, executionTimeMs: 5000 },
        writeMetrics: { sharedBlocks: 1, executionTimeMs: 5001 },
        writtenRows: 1,
      }).join("\n"),
    ).toContain("execution time hang guard exceeded");
  }
  expect(
    budgetProblem(
      id,
      sumMetrics([{ sharedBlocks: 1, executionTimeMs: 10_000 }]),
    ),
  ).toBeUndefined();
});
