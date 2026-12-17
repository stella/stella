import { panic } from "better-result";
import { expect, test } from "bun:test";
import fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import {
  accessPathViolations,
  explainRoot,
  heapFetchRiskViolations,
  indexedAccessPaths,
  orderedIndexAccess,
  pageIndexWalkViolations,
  scanOccurrences,
  withoutAuthorizationSubplans,
} from "@/api/tests/query-plans/plan-walker";
import workspaceRlsPlan from "@/api/tests/query-plans/workspace-rls-plan.fixture.json" with { type: "json" };

test("equivalent index and bitmap plans preserve indexed access bounds", () => {
  assertProperty(
    "equivalent index and bitmap plans preserve indexed access bounds",
    fc.property(
      fc.string({ minLength: 1, maxLength: 20 }),
      fc.string({ minLength: 1, maxLength: 20 }),
      fc.integer({ min: 0, max: 100 }),
      fc.integer({ min: 0, max: 100 }),
      fc.boolean(),
      (indexName, column, loops, rows, bitmapAnd) => {
        const relation = "bounded_relation";
        const condition = `(${column} = 1)`;
        const direct = (nodeType: "Index Scan" | "Index Only Scan") => ({
          "Node Type": nodeType,
          "Relation Name": relation,
          "Index Name": indexName,
          "Index Cond": condition,
          "Actual Loops": loops,
          "Actual Rows": rows,
        });
        const bitmapIndex = {
          "Node Type": "Bitmap Index Scan",
          "Index Name": indexName,
          "Index Cond": condition,
        };
        const bitmap = {
          "Node Type": "Bitmap Heap Scan",
          "Relation Name": relation,
          "Recheck Cond": condition,
          "Actual Loops": loops,
          "Actual Rows": rows,
          Plans: bitmapAnd
            ? [{ "Node Type": "BitmapAnd", Plans: [bitmapIndex] }]
            : [bitmapIndex],
        };
        const projection = (root: Record<string, unknown>) =>
          indexedAccessPaths(root, relation).map(
            ({ branches, actualLoops, actualRows }) => ({
              branches,
              actualLoops,
              actualRows,
            }),
          );
        expect(projection(direct("Index Scan"))).toEqual(projection(bitmap));
        expect(projection(direct("Index Only Scan"))).toEqual(
          projection(bitmap),
        );
        expect(
          indexedAccessPaths(
            { "Node Type": "Seq Scan", "Relation Name": relation },
            relation,
          ),
        ).toEqual([]);
      },
    ),
  );
});

const isCoveragePlanProbe = (
  path: ReturnType<typeof indexedAccessPaths>[number],
): boolean =>
  path.combinator !== "or" &&
  path.branches.every(
    ({ indexName, indexCondition }) =>
      indexName === "coverage_idx" &&
      indexCondition?.includes("source_id") === true &&
      indexCondition.includes("court"),
  );

test("a bitmap-or cannot borrow another branch's coverage bounds", () => {
  const root = {
    "Node Type": "Bitmap Heap Scan",
    "Relation Name": "coverage",
    Plans: [
      {
        "Node Type": "BitmapOr",
        Plans: [
          {
            "Node Type": "Bitmap Index Scan",
            "Index Name": "coverage_idx",
            "Index Cond": "(source_id = 1 AND court = 'x')",
          },
          {
            "Node Type": "Bitmap Index Scan",
            "Index Name": "unrelated_idx",
            "Index Cond": null,
          },
        ],
      },
    ],
  };
  const path =
    indexedAccessPaths(root, "coverage").at(0) ??
    panic("Missing synthetic bitmap access path");

  expect(path.combinator).toBe("or");
  expect(isCoveragePlanProbe(path)).toBe(false);
});

test("a bitmap-and preserves its branch bounds and combinator", () => {
  const root = {
    "Node Type": "Bitmap Heap Scan",
    "Relation Name": "coverage",
    Plans: [
      {
        "Node Type": "BitmapAnd",
        Plans: [
          {
            "Node Type": "Bitmap Index Scan",
            "Index Name": "source_idx",
            "Index Cond": "(source_id = 1)",
          },
          {
            "Node Type": "Bitmap Index Scan",
            "Index Name": "court_idx",
            "Index Cond": "(court = 'x')",
          },
        ],
      },
    ],
  };

  expect(indexedAccessPaths(root, "coverage").at(0)).toMatchObject({
    combinator: "and",
    branches: [
      { indexName: "source_idx", indexCondition: "(source_id = 1)" },
      { indexName: "court_idx", indexCondition: "(court = 'x')" },
    ],
  });
});

test("ordered index access accepts index and index-only scans but never a bitmap path", () => {
  const scan = (nodeType: string) => ({
    "Node Type": "Limit",
    Plans: [
      {
        "Node Type": nodeType,
        "Relation Name": "decisions",
        "Index Name": "decisions_pkey",
        "Index Cond": "(id > $1)",
      },
    ],
  });
  expect(
    orderedIndexAccess(scan("Index Scan"), "decisions", "decisions_pkey"),
  ).toBe(true);
  expect(
    orderedIndexAccess(scan("Index Only Scan"), "decisions", "decisions_pkey"),
  ).toBe(true);
  const bounded = {
    "Node Type": "Limit",
    Plans: [
      {
        "Node Type": "Bitmap Heap Scan",
        "Relation Name": "decisions",
        "Recheck Cond": "(id > $1)",
        Plans: [
          {
            "Node Type": "Bitmap Index Scan",
            "Index Name": "decisions_pkey",
            "Index Cond": "(id > $1)",
          },
        ],
      },
    ],
  };
  expect(orderedIndexAccess(bounded, "decisions", "decisions_pkey")).toBe(
    false,
  );
  expect(orderedIndexAccess(scan("Index Scan"), "decisions", "other_idx")).toBe(
    false,
  );
});

test("an index-only filter returns only the covering scan of an index scanned twice", () => {
  const covering = {
    "Node Type": "Index Only Scan",
    "Relation Name": "links",
    "Index Name": "links_subtree_idx",
  };
  const heapReading = {
    "Node Type": "Index Scan",
    "Relation Name": "links",
    "Index Name": "links_subtree_idx",
  };
  const root = { "Node Type": "Append", Plans: [covering, heapReading] };

  expect(
    indexedAccessPaths(root, "links", { accessKind: "index-only" }).map(
      ({ node }) => node,
    ),
  ).toEqual([covering]);
  expect(indexedAccessPaths(root, "links").map(({ node }) => node)).toEqual([
    covering,
    heapReading,
  ]);
});

test("keeps repeated relation scans distinct by structural position", () => {
  const root = explainRoot([
    {
      "QUERY PLAN": [
        {
          Plan: {
            "Node Type": "Append",
            Plans: [
              {
                "Node Type": "Index Only Scan",
                "Relation Name": "case_law_decisions",
                Alias: "first",
                "Index Name": "case_law_decisions_ecli_idx",
                "Index Cond": "(ecli = 'x')",
                "Plan Rows": 1,
              },
              {
                "Node Type": "Index Scan",
                "Relation Name": "case_law_decisions",
                Alias: "second",
                "Index Name": "case_law_decisions_pkey",
                "Index Cond": "(id = 'x')",
                "Plan Rows": 1,
              },
            ],
          },
        },
      ],
    },
  ]);
  const scans = scanOccurrences(root);
  expect(scans.map(({ position, alias }) => [position, alias])).toEqual([
    ["root/0", "first"],
    ["root/1", "second"],
  ]);
  expect(scans.map(({ rows }) => rows)).toEqual([1, 1]);
  expect(scans.map(({ index }) => index)).toEqual([
    "case_law_decisions_ecli_idx",
    "case_law_decisions_pkey",
  ]);
  expect(
    accessPathViolations(
      scans,
      scans.map(({ position, relation, nodeType, index }) => ({
        position,
        relation,
        nodeType,
        index,
      })),
      "point",
      false,
    ),
  ).toEqual([]);
  expect(
    accessPathViolations(
      scans,
      [
        {
          occurrence: 0,
          relation: "case_law_decisions",
          nodeType: "Index Only Scan",
          index: "case_law_decisions_ecli_idx",
        },
        {
          occurrence: 1,
          relation: "case_law_decisions",
          nodeType: "Index Scan",
          index: "case_law_decisions_pkey",
        },
      ],
      "point",
      false,
    ),
  ).toEqual([]);
  expect(
    accessPathViolations(
      scans,
      [
        {
          position: "root/0",
          relation: "case_law_decisions",
          nodeType: "Index Scan",
          index: "other_idx",
        },
        {
          position: "root/1",
          relation: "case_law_decisions",
          nodeType: "Index Scan",
          index: "case_law_decisions_pkey",
        },
      ],
      "point",
      false,
    ),
  ).toContain(
    "root/0: expected Index Scan/other_idx, got Index Only Scan/case_law_decisions_ecli_idx on case_law_decisions",
  );
});

const coveringScan = (extra: Record<string, unknown> = {}) => ({
  "Node Type": "Index Only Scan",
  "Relation Name": "case_law_decisions",
  "Index Name": "case_law_decisions_sitemap_shard_published_idx",
  ...extra,
});

test("recognizes a LIMIT directly above a covering scan", () => {
  const scans = scanOccurrences({
    "Node Type": "Limit",
    "Plan Rows": 50,
    Plans: [coveringScan()],
  });
  expect(scans[0]?.limitAbove).toBe(true);
  expect(scans[0]?.limitRows).toBe(50);
  expect(heapFetchRiskViolations(scans, "page")).toEqual([]);
});

test("a LIMIT does not bound scans beneath a blocking node", () => {
  for (const blocking of [
    "Aggregate",
    "Sort",
    "Incremental Sort",
    "Hash",
    "Materialize",
    "WindowAgg",
    "Unique",
    "SetOp",
    "ProjectSet",
  ]) {
    const scans = scanOccurrences({
      "Node Type": "Limit",
      "Plan Rows": 5,
      Plans: [{ "Node Type": blocking, Plans: [coveringScan()] }],
    });
    expect([blocking, scans[0]?.limitAbove]).toEqual([blocking, false]);
    expect(heapFetchRiskViolations(scans, "aggregate")).toEqual([
      "root/0/0: heap-fetch risk on case_law_decisions: declare one mitigation",
    ]);
  }
});

test("a LIMIT reaches a covering scan through streaming nodes only", () => {
  const scans = scanOccurrences({
    "Node Type": "Limit",
    "Plan Rows": 5,
    Plans: [
      {
        "Node Type": "Append",
        Plans: [
          { "Node Type": "Result", Plans: [coveringScan()] },
          { "Node Type": "Subquery Scan", Plans: [coveringScan()] },
          {
            "Node Type": "Subquery Scan",
            Filter: "(rank = 1)",
            Plans: [coveringScan()],
          },
          coveringScan({ Filter: "(language = 'cs')" }),
          {
            "Node Type": "Aggregate",
            Plans: [
              {
                "Node Type": "Limit",
                "Plan Rows": 3,
                Plans: [coveringScan()],
              },
            ],
          },
        ],
      },
    ],
  });
  expect(
    scans.map(({ limitAbove, limitRows }) => [limitAbove, limitRows]),
  ).toEqual([
    [true, 5],
    [true, 5],
    [false, null],
    [false, null],
    [true, 3],
  ]);
});

test("a LIMIT bounds only the preserved outer side of a join", () => {
  const join = (joinType: string, extra: Record<string, unknown> = {}) =>
    scanOccurrences({
      "Node Type": "Limit",
      "Plan Rows": 5,
      Plans: [
        {
          "Node Type": "Nested Loop",
          "Join Type": joinType,
          ...extra,
          Plans: [
            coveringScan({ "Parent Relationship": "Outer" }),
            coveringScan({ "Parent Relationship": "Inner" }),
            coveringScan({
              "Parent Relationship": "SubPlan",
              "Subplan Name": "SubPlan 1",
            }),
          ],
        },
      ],
    }).map(({ limitAbove }) => limitAbove);
  expect(join("Left")).toEqual([true, false, false]);
  expect(join("Inner")).toEqual([false, false, false]);
  expect(join("Semi")).toEqual([false, false, false]);
  expect(join("Left", { Filter: "(b.id IS NULL)" })).toEqual([
    false,
    false,
    false,
  ]);
});

const WALK_PAGE_INDEX = "case_law_decisions_pkey";
const WALK_PAGE = 500;
const OWED_FILTER = "((listing_only IS NULL) OR (published IS NULL))";
/** A window statement with its `$1` bound to the walk's page. */
const WINDOW_STATEMENT = `SELECT id FROM public.case_law_decisions ORDER BY id LIMIT ${WALK_PAGE}`;

/** An unconditioned scan of the walk's page index, as EXPLAIN prints it. */
const pageIndexScan = (extra: Record<string, unknown> = {}) => ({
  "Node Type": "Index Scan",
  "Relation Name": "case_law_decisions",
  Alias: "case_law_decisions",
  "Index Name": WALK_PAGE_INDEX,
  "Scan Direction": "Forward",
  ...extra,
});

/** Another relation's keyed read, beside the walk's own. */
const sourceScan = (extra: Record<string, unknown> = {}) => ({
  "Node Type": "Index Scan",
  "Relation Name": "case_law_sources",
  "Index Name": "case_law_sources_pkey",
  "Index Cond": "(id = $3)",
  ...extra,
});

const windowOf = (
  child: Record<string, unknown>,
  rows: number | null = WALK_PAGE,
) => ({
  "Node Type": "Limit",
  ...(rows === null ? {} : { "Plan Rows": rows }),
  Plans: [child],
});

const walkViolations = (
  plan: Record<string, unknown>,
  {
    partialPredicate = null,
    statement = WINDOW_STATEMENT,
  }: { partialPredicate?: string | null; statement?: string } = {},
) =>
  pageIndexWalkViolations({
    read: "walk",
    tableName: "case_law_decisions",
    pageIndex: WALK_PAGE_INDEX,
    partialPredicate,
    pageSize: WALK_PAGE,
    statement,
    scans: scanOccurrences(plan),
  });

const WALKS_WHOLE = `walk walks ${WALK_PAGE_INDEX} with no index condition`;

test("a page walk's first window reads a bounded prefix of its index", () => {
  // `SELECT id, (owed) AS pending FROM … ORDER BY id LIMIT $1`: the Limit
  // stops the unfiltered scan after one window.
  expect(walkViolations(windowOf(pageIndexScan()))).toEqual([]);
  // A later window seeks past its bound.
  expect(walkViolations(pageIndexScan({ "Index Cond": "(id > $2)" }))).toEqual(
    [],
  );
});

test("a Limit reaches a page walk's scan through streaming nodes", () => {
  for (const streaming of [
    { "Node Type": "Subquery Scan" },
    { "Node Type": "Result" },
    { "Node Type": "Append" },
    { "Node Type": "Merge Append" },
  ]) {
    expect([
      streaming,
      walkViolations(
        windowOf({
          ...streaming,
          Plans: [pageIndexScan({ "Parent Relationship": "Member" })],
        }),
      ),
    ]).toEqual([streaming, []]);
  }
  // A left join keeps every outer row, so its outer side streams.
  expect(
    walkViolations(
      windowOf({
        "Node Type": "Nested Loop",
        "Join Type": "Left",
        Plans: [
          pageIndexScan({ "Parent Relationship": "Outer" }),
          sourceScan({ "Parent Relationship": "Inner" }),
        ],
      }),
    ),
  ).toEqual([]);
});

test("a page walk that reads past the rows its Limit counts walks the whole index", () => {
  // No Limit at all.
  expect(walkViolations(pageIndexScan())).toEqual([WALKS_WHOLE]);
  // A filtered scan reads on until it finds the rows the Limit counts.
  expect(
    walkViolations(windowOf(pageIndexScan({ Filter: OWED_FILTER }))),
  ).toEqual([`${WALKS_WHOLE} and filter ${OWED_FILTER}`]);
  // So does a filter on a streaming node above it.
  expect(
    walkViolations(
      windowOf({
        "Node Type": "Subquery Scan",
        Filter: "(pending)",
        Plans: [pageIndexScan()],
      }),
    ),
  ).toEqual([WALKS_WHOLE]);
  // A Gather Merge streams, but the Sort beneath it does not.
  expect(
    walkViolations(
      windowOf({
        "Node Type": "Gather Merge",
        Plans: [{ "Node Type": "Sort", Plans: [pageIndexScan()] }],
      }),
    ),
  ).toEqual([WALKS_WHOLE]);
  // The inner side of a join reruns per outer row, behind a Hash.
  expect(
    walkViolations(
      windowOf({
        "Node Type": "Hash Join",
        "Join Type": "Left",
        Plans: [
          pageIndexScan({
            "Parent Relationship": "Outer",
            "Index Cond": "(id > $2)",
          }),
          {
            "Node Type": "Hash",
            "Parent Relationship": "Inner",
            Plans: [pageIndexScan()],
          },
        ],
      }),
    ),
  ).toEqual([WALKS_WHOLE]);
});

// A blocking node reads its whole input before the Limit above it sees a
// row; LockRows passes over rows it cannot lock, so it reads past the Limit.
for (const blocking of [
  { "Node Type": "Sort" },
  { "Node Type": "Incremental Sort" },
  { "Node Type": "Aggregate", Strategy: "Hashed" },
  { "Node Type": "Aggregate", Strategy: "Plain" },
  { "Node Type": "Hash" },
  { "Node Type": "Materialize" },
  { "Node Type": "Unique" },
  { "Node Type": "WindowAgg" },
  { "Node Type": "LockRows" },
]) {
  test(`a page walk under a Limit above ${blocking["Node Type"]}${"Strategy" in blocking ? ` (${blocking.Strategy})` : ""} walks the whole index`, () => {
    expect(
      walkViolations(windowOf({ ...blocking, Plans: [pageIndexScan()] })),
    ).toEqual([WALKS_WHOLE]);
  });
}

test("a Limit the executor may run again bounds one run, not the walk", () => {
  // The inner side of a left nested loop, below a Limit of its own.
  expect(
    walkViolations(
      windowOf({
        "Node Type": "Nested Loop",
        "Join Type": "Left",
        Plans: [
          sourceScan({ "Parent Relationship": "Outer" }),
          windowOf(pageIndexScan(), 1),
        ].map((plan, at) =>
          at === 1 ? { ...plan, "Parent Relationship": "Inner" } : plan,
        ),
      }),
    ),
  ).toEqual([WALKS_WHOLE]);
  // A SubPlan runs per outer row; an InitPlan is refused alike.
  for (const relationship of ["SubPlan", "InitPlan"]) {
    expect([
      relationship,
      walkViolations({
        "Node Type": "Result",
        Plans: [
          {
            ...windowOf(pageIndexScan(), 1),
            "Parent Relationship": relationship,
          },
        ],
      }),
    ]).toEqual([relationship, [WALKS_WHOLE]]);
  }
});

test("a page walk's Limit holds at most one page", () => {
  // The plan shows a Limit above the page.
  expect(walkViolations(windowOf(pageIndexScan(), 100_000))).toEqual([
    WALKS_WHOLE,
  ]);
  // A Limit with no row estimate bounds nothing it can show.
  expect(walkViolations(windowOf(pageIndexScan(), null))).toEqual([
    WALKS_WHOLE,
  ]);
  // The statement states a LIMIT the estimate hides: few rows expected.
  const huge = WINDOW_STATEMENT.replace(`LIMIT ${WALK_PAGE}`, "LIMIT 100000");
  expect(
    walkViolations(windowOf(pageIndexScan(), 300), { statement: huge }),
  ).toEqual([`walk reads LIMIT 100000, above its page of ${WALK_PAGE}`]);
  // An argument that is not a literal is refused as it reads.
  for (const [argument, read] of [
    ["ALL", "ALL"],
    ["$1", "$1"],
    ["(SELECT 1)", "(SELECT"],
  ] as const) {
    const statement = WINDOW_STATEMENT.replace(
      `LIMIT ${WALK_PAGE}`,
      () => `LIMIT ${argument}`,
    );
    expect(walkViolations(windowOf(pageIndexScan()), { statement })).toEqual([
      `walk reads LIMIT ${read}, above its page of ${WALK_PAGE}`,
    ]);
  }
  // A LIMIT read with no space before its argument is read all the same.
  const unspaced = WINDOW_STATEMENT.replace(
    `LIMIT ${WALK_PAGE}`,
    () => "LIMIT(100000)",
  );
  expect(
    walkViolations(windowOf(pageIndexScan(), 300), { statement: unspaced }),
  ).toEqual([`walk reads LIMIT (100000, above its page of ${WALK_PAGE}`]);
});

test("a page walk never skips rows it reads past", () => {
  // EXPLAIN's Limit rows leave out the rows an OFFSET skips.
  expect(
    walkViolations(windowOf(pageIndexScan()), {
      statement: `${WINDOW_STATEMENT} OFFSET 100000`,
    }),
  ).toEqual([
    "walk skips rows with OFFSET, which a page walk never reads past",
  ]);
  expect(
    walkViolations(windowOf(pageIndexScan()), {
      statement:
        "SELECT id FROM public.case_law_decisions ORDER BY id FETCH FIRST 500 ROWS ONLY",
    }),
  ).toEqual(["walk limits with FETCH; state the page with LIMIT"]);
});

test("a partial page index holding only the owed rows may be read without a condition", () => {
  expect(
    walkViolations(pageIndexScan(), { partialPredicate: OWED_FILTER }),
  ).toEqual([]);
  // A locking read rechecks the index predicate as its filter.
  expect(
    walkViolations(
      pageIndexScan({
        Filter:
          "((case_law_decisions.listing_only IS NULL) OR (case_law_decisions.published IS NULL))",
      }),
      { partialPredicate: OWED_FILTER },
    ),
  ).toEqual([]);
  // Any other filter passes rows over.
  expect(
    walkViolations(pageIndexScan({ Filter: "(source_id = $3)" }), {
      partialPredicate: OWED_FILTER,
    }),
  ).toEqual([`${WALKS_WHOLE} and filter (source_id = $3)`]);
});

test("a page walk read off its page index fails whatever bounds it", () => {
  expect(
    walkViolations(
      windowOf({
        "Node Type": "Seq Scan",
        "Relation Name": "case_law_decisions",
      }),
    ),
  ).toEqual([
    `walk reads case_law_decisions by Seq Scan on no index, not ${WALK_PAGE_INDEX}`,
  ]);
  expect(walkViolations({ "Node Type": "Result" })).toEqual([
    "walk reads no case_law_decisions",
  ]);
});

test("a batched mitigation needs the observed LIMIT within its page size", () => {
  const limited = (rows: number) =>
    scanOccurrences({
      "Node Type": "Limit",
      "Plan Rows": rows,
      Plans: [coveringScan()],
    });
  const mitigation = { type: "batched", pageSize: 100 } as const;
  expect(heapFetchRiskViolations(limited(100), "page", mitigation)).toEqual([]);
  expect(
    heapFetchRiskViolations(
      scanOccurrences(coveringScan()),
      "page",
      mitigation,
    ),
  ).toEqual([
    "root: batched mitigation but no observed LIMIT bounds case_law_decisions",
  ]);
  expect(heapFetchRiskViolations(limited(101), "page", mitigation)).toEqual([
    "root/0: LIMIT of 101 rows exceeds the batched page size 100 on case_law_decisions",
  ]);
  expect(
    heapFetchRiskViolations(
      scanOccurrences({
        "Node Type": "Limit",
        "Plan Rows": 10,
        Plans: [{ "Node Type": "Aggregate", Plans: [coveringScan()] }],
      }),
      "page",
      mitigation,
    ),
  ).toEqual([
    "root/0/0: batched mitigation but no observed LIMIT bounds case_law_decisions",
  ]);
});

test("a pinned heap-fetch exception covers only its scan until it expires", () => {
  const aggregatePlan = (index: string) =>
    scanOccurrences({
      "Node Type": "Limit",
      "Plan Rows": 5,
      Plans: [
        {
          "Node Type": "Aggregate",
          Plans: [
            {
              "Node Type": "Append",
              Plans: [
                coveringScan({ "Index Name": index }),
                coveringScan({ "Index Name": "case_law_decisions_other_idx" }),
              ],
            },
          ],
        },
      ],
    });
  const exception = {
    scan: {
      position: "root/0/0/0",
      relation: "case_law_decisions",
      nodeType: "Index Only Scan",
      index: "case_law_decisions_sitemap_shard_published_idx",
    },
    reason: "per-row lookup under an aggregate",
    rework: "bound the query",
    expiresOn: "2026-10-13",
  };
  const onDay = (day: string) => new Date(`${day}T12:00:00Z`);
  const onlyPinned = aggregatePlan(
    "case_law_decisions_sitemap_shard_published_idx",
  );
  const pinnedScan = onlyPinned.filter(
    ({ position }) => position === "root/0/0/0",
  );

  // Matching: the pinned scan is covered on and before the expiry day.
  expect(
    heapFetchRiskViolations(
      pinnedScan,
      "aggregate",
      undefined,
      [exception],
      onDay("2026-10-13"),
    ),
  ).toEqual([]);
  // Never covers another scan of the same plan.
  expect(
    heapFetchRiskViolations(
      onlyPinned,
      "aggregate",
      undefined,
      [exception],
      onDay("2026-09-29"),
    ),
  ).toEqual([
    "root/0/0/1: heap-fetch risk on case_law_decisions: declare one mitigation",
  ]);
  // Expired: fails after the expiry day and names the rework.
  expect(
    heapFetchRiskViolations(
      pinnedScan,
      "aggregate",
      undefined,
      [exception],
      onDay("2026-10-14"),
    ),
  ).toEqual([
    "heap-fetch exception for root/0/0/0 on case_law_decisions expired on 2026-10-13: bound the query",
  ]);
  // Stale: the plan changed, so the exception must be removed.
  const stale =
    "heap-fetch exception for root/0/0/0 on case_law_decisions is stale: the plan has no such risky Index Only Scan/case_law_decisions_sitemap_shard_published_idx; remove it";
  expect(
    heapFetchRiskViolations(
      aggregatePlan("case_law_decisions_changed_idx").filter(
        ({ position }) => position === "root/0/0/0",
      ),
      "aggregate",
      undefined,
      [exception],
      onDay("2026-09-29"),
    ),
  ).toEqual([
    stale,
    "root/0/0/0: heap-fetch risk on case_law_decisions: declare one mitigation",
  ]);
  expect(
    heapFetchRiskViolations(
      scanOccurrences({
        "Node Type": "Limit",
        "Plan Rows": 5,
        Plans: [{ "Node Type": "Append", Plans: [coveringScan()] }],
      }),
      "aggregate",
      undefined,
      [{ ...exception, scan: { ...exception.scan, position: "root/0/0" } }],
      onDay("2026-09-29"),
    ),
  ).toEqual([stale.replace("root/0/0/0", "root/0/0")]);
  // Declared twice, or without a rework or a real date.
  expect(
    heapFetchRiskViolations(
      pinnedScan,
      "aggregate",
      undefined,
      [exception, exception, { ...exception, rework: " " }],
      onDay("2026-09-29"),
    ),
  ).toEqual([
    "heap-fetch exception for root/0/0/0 on case_law_decisions is declared twice",
    "heap-fetch exception for root/0/0/0 on case_law_decisions needs a reason, a rework and an expiry date",
  ]);
});

test("flags an unbounded covering scan but leaves an Index Scan alone", () => {
  const scans = scanOccurrences({
    "Node Type": "Append",
    Plans: [
      {
        "Node Type": "Index Only Scan",
        "Relation Name": "case_law_decisions",
        "Index Name": "case_law_decisions_sitemap_shard_published_idx",
      },
      {
        "Node Type": "Index Scan",
        "Relation Name": "case_law_decisions",
        "Index Name": "case_law_decisions_pkey",
      },
    ],
  });
  expect(scans.map(({ limitAbove }) => limitAbove)).toEqual([false, false]);
  expect(heapFetchRiskViolations(scans, "aggregate")).toEqual([
    "root/0: heap-fetch risk on case_law_decisions: declare one mitigation",
  ]);
  expect(heapFetchRiskViolations(scans, "point")).toEqual([]);
  expect(
    heapFetchRiskViolations(scans, "aggregate", {
      type: "heapFetchBudget",
      rows: 100,
      reason: "bounded source",
    }),
  ).toEqual([]);
  expect(
    heapFetchRiskViolations(
      [
        ...scans,
        ...scanOccurrences({
          "Node Type": "Seq Scan",
          "Relation Name": "statute_sitemap_shards",
        }),
      ],
      "aggregate",
      { type: "snapshot", relation: "statute_sitemap_shards" },
    ),
  ).toEqual(["root/0: snapshot mitigation does not cover case_law_decisions"]);
});

test("uses bitmap child index conditions for the heap scan", () => {
  const scans = scanOccurrences({
    "Node Type": "Bitmap Heap Scan",
    "Relation Name": "case_law_decisions",
    Filter: "(flag OR (hashed SubPlan 1))",
    Plans: [
      {
        "Node Type": "Bitmap Index Scan",
        "Index Name": "case_law_decisions_ecli_idx",
        "Index Cond": "(ecli = 'x')",
      },
      {
        "Node Type": "Hash",
        "Parent Relationship": "SubPlan",
        Plans: [
          {
            "Node Type": "Bitmap Index Scan",
            "Index Name": "unrelated_subplan_idx",
          },
        ],
      },
      {
        "Node Type": "Result",
        "Parent Relationship": "InitPlan",
        Plans: [
          {
            "Node Type": "Bitmap Index Scan",
            "Index Name": "unrelated_initplan_idx",
          },
        ],
      },
    ],
  });
  expect(scans[0]?.index).toBe("case_law_decisions_ecli_idx");
  expect(scans[0]?.indexCond).toBe("(ecli = 'x')");
  expect(
    accessPathViolations(
      scans,
      [
        {
          position: "root",
          relation: "case_law_decisions",
          nodeType: "Bitmap Heap Scan",
          index: "case_law_decisions_ecli_idx",
        },
      ],
      "point",
      false,
    ),
  ).toContain("root: OR with a subplan");
});

test("rejects residual subplans without an index condition", () => {
  const scans = scanOccurrences({
    "Node Type": "Seq Scan",
    "Relation Name": "case_law_decisions",
    Filter: "(ecli = 'x' OR (hashed SubPlan 1))",
  });
  const violations = accessPathViolations(
    scans,
    [
      {
        position: "root",
        relation: "case_law_decisions",
        nodeType: "Seq Scan",
        index: null,
      },
    ],
    "point",
    false,
  );
  expect(violations).toContain("root: Seq Scan on case_law_decisions");
  expect(violations).toContain("root: OR with a subplan");
  expect(violations).toContain(
    "root: residual subplan without index condition",
  );
});

test("a point read needs an index condition, not only the right index", () => {
  const index = "case_law_decisions_absorbed_into_idx";
  const violationsOf = (
    node: Record<string, unknown>,
    scanClass: "point" | "page",
  ) => {
    const scans = scanOccurrences({
      "Relation Name": "case_law_decisions",
      ...node,
    });
    return accessPathViolations(
      scans,
      scans.map(({ position, relation, nodeType }) => ({
        position,
        relation,
        nodeType,
        index,
      })),
      scanClass,
      false,
    );
  };
  const holder = "((metadata ->> 'decisionId'::text) = 'x'::text)";
  const walk = {
    "Node Type": "Index Scan",
    "Index Name": index,
    Filter: holder,
  };
  const bitmap = (inner: Record<string, unknown>) => ({
    "Node Type": "Bitmap Heap Scan",
    Plans: [
      { "Node Type": "Bitmap Index Scan", "Index Name": index, ...inner },
    ],
  });
  const violation = `root: point read walks ${index} with no index condition`;
  expect(violationsOf(walk, "point")).toEqual([violation]);
  expect(violationsOf(bitmap({}), "point")).toEqual([violation]);
  expect(
    violationsOf(
      { "Node Type": "Index Scan", "Index Name": index, "Index Cond": holder },
      "point",
    ),
  ).toEqual([]);
  expect(violationsOf(bitmap({ "Index Cond": holder }), "point")).toEqual([]);
  // A page walks an index in order by design; its own rules bound it.
  expect(violationsOf(walk, "page")).toEqual([]);
});

test("does not merge separate OR and subplan predicates", () => {
  const scans = scanOccurrences({
    "Node Type": "Index Scan",
    "Relation Name": "case_law_decisions",
    Alias: "case_law_decisions",
    "Index Name": "case_law_decisions_country_date_published_idx",
    "Index Cond": "(country = 'CZE')",
    Filter: "(((language = 'cs') OR (language = 'en')) AND (hashed SubPlan 1))",
  });
  expect(
    accessPathViolations(
      scans,
      [
        {
          alias: "case_law_decisions",
          relation: "case_law_decisions",
          nodeType: "Index Scan",
          index: "case_law_decisions_country_date_published_idx",
        },
      ],
      "page",
      false,
    ),
  ).toEqual([]);
});

test("excludes only the real workspace authorization subplan", () => {
  const scan = scanOccurrences(workspaceRlsPlan).at(0);
  if (scan === undefined) {
    panic("Workspace RLS fixture has no scan");
  }
  const authorization = scan.subplans.find(({ relations }) =>
    relations.includes("aw"),
  );
  if (authorization?.name === undefined || authorization.name === null) {
    panic("Workspace RLS fixture has no authorization subplan");
  }
  expect(scan.relation).toBe("entities");
  expect(scan.filter).toContain(authorization.name);
  expect(withoutAuthorizationSubplans(scan)).not.toContain(authorization.name);
  const otherName = `${authorization.name}0`;
  const otherSubplan = {
    ...scan,
    filter: `${scan.filter ?? ""} AND (hashed ${otherName})`,
  };
  expect(withoutAuthorizationSubplans(otherSubplan)).toContain(otherName);
});
