import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import { and, eq, sql } from "drizzle-orm";
import path from "node:path";
import * as v from "valibot";

import { treeBaseRevision } from "@stll/scripts/src/tree-base-revision";

import { caseLawSources, publishedCaseLawDecisions } from "@/api/db/schema";
import { resetBrowseFacetsForTesting } from "@/api/handlers/case-law/decisions/facets";
import { resetLatestDecisionsForTesting } from "@/api/handlers/case-law/decisions/latest";
import { resetCaseLawSearchAnswersForTesting } from "@/api/handlers/case-law/decisions/search";
import { caseLawSearchStageInContext } from "@/api/handlers/case-law/decisions/search-telemetry";
import type { CaseLawPublicReadDb } from "@/api/lib/case-law-public-read-db";
import { resetPublicCaseLawConfigForTesting } from "@/api/lib/case-law/public-case-law-config";
import { redistributableCaseLawSource } from "@/api/lib/case-law/redistribution";
import { readBudgetPages } from "@/api/lib/db/read-budgets";
import { LIMITS } from "@/api/lib/limits";
import { previewCaseLawResultsArgs } from "@/api/mcp/stella-tools";
import type { GatedTestDb } from "@/api/tests/gated-test-database";
import { installRecordingLogger } from "@/api/tests/helpers/recording-telemetry";

import {
  parseReasonedLedger,
  runLedgerMembershipGuard,
} from "../../../../../scripts/ledger-membership.ts";
import { withQueryPerfFixture } from "./fixture";
import { QUERY_PERF_OWNER_DEADLINES } from "./owner-deadlines";
import { READ_BUDGET_PROFILES } from "./registry";
import { requestSurfaceIds } from "./request-surface-definition";
import {
  measuredRequests,
  previewCaseLawToolSurface,
  REQUEST_SURFACES,
} from "./request-surfaces";
import { measureRequestWork } from "./request-work";
import allowanceLedger from "./request-work-allowances.json";
import { installRequestWorkEngine } from "./request-work-engine";
import {
  type AllowanceCeiling,
  type JudgedRequest,
  requestWorkViolations,
} from "./request-work-judge";
import {
  growRejectedPopulations,
  rejectedPopulationSizes,
  REQUEST_WORK_HOME,
  REQUEST_WORK_VALUES,
  seedRequestWorkCorpus,
} from "./request-work-seed";
import { QUERY_PERF_CONNECTION_SETTINGS } from "./settings";

const enabled = process.env["STELLA_RUN_QUERY_PERF_TESTS"] === "true";
const REQUEST_WORK_TIMEOUT_MS = 600_000;
const repoRoot = path.resolve(import.meta.dir, "../../../../..");
const ALLOWANCE_LEDGER =
  "apps/api/src/tests/query-perf/request-work-allowances.json";
const PagesSchema = v.pipe(v.number(), v.integer(), v.minValue(0));
const CeilingSchema = v.strictObject({
  pagesAtN: PagesSchema,
  pagesAt2N: PagesSchema,
});

/** A case allowed to grow, with the pages it read when it was admitted. */
const AllowanceEntrySchema = v.strictObject({
  id: v.string(),
  reason: v.string(),
  ceiling: CeilingSchema,
});
parseReasonedLedger(JSON.stringify(allowanceLedger), ALLOWANCE_LEDGER);
const allowanceEntries = v.parse(
  v.array(AllowanceEntrySchema),
  allowanceLedger,
);
const allowances = new Map<string, AllowanceCeiling>(
  allowanceEntries.map(({ id, ceiling }) => [id, ceiling]),
);

const requestKey = ({
  surface,
  input,
  name,
}: {
  surface: string;
  input: string;
  name: string;
}) => `${surface} ${input} ${name}`;

const log = (record: Record<string, unknown>) => {
  console.info(JSON.stringify(record));
};

test("the measured surfaces are the ones the scaling censuses count as measured", () => {
  expect(REQUEST_SURFACES.map(({ id }): string => id).toSorted()).toEqual(
    requestSurfaceIds().toSorted(),
  );
});

test("every request budget belongs to exactly one measured surface", () => {
  expect(
    REQUEST_SURFACES.map(({ budgetId }): string => budgetId).toSorted(),
  ).toEqual(
    Object.entries(READ_BUDGET_PROFILES)
      .filter(([, profile]) => profile === "request")
      .map(([id]) => id)
      .toSorted(),
  );
});

test("every list is measured at length one and at its schema's maximum", () => {
  const lists = measuredRequests().flatMap(({ listLength, ...request }) =>
    listLength === undefined ? [] : [{ key: requestKey(request), listLength }],
  );
  expect(lists.length).toBeGreaterThan(0);
  for (const { key, listLength } of lists) {
    expect({ key, length: listLength.length }).toEqual({
      key,
      length:
        listLength.schemaMaximum ??
        panic(`${key}: the schema states no maximum`),
    });
  }
});

test("the largest panel exercises a full batch of distinct decisions per topic", () => {
  const input = v.parse(previewCaseLawResultsArgs, {
    groups: previewCaseLawToolSurface.dimensions.groups.max,
  });
  const ids = input.groups.flatMap((group) => group.decision_ids);
  expect(new Set(ids).size).toBe(
    LIMITS.caseLawSearchQueriesMax * LIMITS.caseLawDecisionBatchMax,
  );
});

const SURFACE_DEFINITION =
  "apps/api/src/tests/query-perf/request-surface-definition.ts";

/**
 * The surfaces a definition source measures. Fails closed: a source the
 * patterns no longer read would otherwise list no surface, and every
 * allowance would pass as one for a surface the change starts measuring.
 */
const measuredSurfaceIds = (source: string | undefined, origin: string) => {
  if (source === undefined) {
    return panic(
      `${SURFACE_DEFINITION} is missing at ${origin}: the surfaces it measured are unknown`,
    );
  }
  // One literal list of quoted ids per field: a second match (a comment
  // quoting the field), a spread or a bracket inside an id would read a
  // wrong but non-empty set.
  const listed = (field: string) => {
    const lists = [
      ...source.matchAll(new RegExp(`${field}:\\s*\\[([^\\]]*)\\]`, "gu")),
    ].map(([, list]) => list ?? "");
    const [list] = lists;
    if (list === undefined || lists.length > 1) {
      return panic(
        `${SURFACE_DEFINITION} at ${origin} has no single ${field} list this test can read`,
      );
    }
    return list.replaceAll(/"[^"\\]*"|[\s,]/gu, "") === ""
      ? [...list.matchAll(/"([^"]+)"/gu)].map(([, value]) => value ?? "")
      : panic(
          `${SURFACE_DEFINITION} at ${origin} lists ${field} as more than quoted ids`,
        );
  };
  const surfaces = [
    ...listed("routes"),
    ...listed("mcpTools").map((name) => `mcp:${name}`),
  ];
  return surfaces.length > 0
    ? new Set(surfaces)
    : panic(`${SURFACE_DEFINITION} at ${origin} lists no surface`);
};

/**
 * The surfaces a base commit measured, read from its definition: a surface
 * this change starts measuring may enter the ledger with its reasons, while
 * every surface the base measured keeps a ledger that only shrinks.
 */
const surfacesMeasuredAt = (commit: string): Set<string> => {
  const shown = Bun.spawnSync(
    ["git", "show", `${commit}:${SURFACE_DEFINITION}`],
    {
      cwd: repoRoot,
      stderr: "pipe",
    },
  );
  return measuredSurfaceIds(
    shown.success ? shown.stdout.toString() : undefined,
    commit,
  );
};

test("the base's measured surfaces are read or the gate fails closed", () => {
  expect(
    measuredSurfaceIds(
      'routes: ["GET /v1/case/decisions"],\n  mcpTools: ["search_case_law"],',
      "a base",
    ),
  ).toEqual(new Set(["GET /v1/case/decisions", "mcp:search_case_law"]));
  // A base without the definition file admits nothing as newly measured.
  expect(() => measuredSurfaceIds(undefined, "a base")).toThrow(
    "is missing at a base",
  );
  // A definition reshaped past the patterns admits nothing either.
  expect(() =>
    measuredSurfaceIds("routes: ROUTE_LIST,\n  mcpTools: TOOL_LIST,", "a base"),
  ).toThrow("has no single routes list");
  // A list it can read only in part admits nothing either.
  expect(() =>
    measuredSurfaceIds(
      'routes: [...BASE_ROUTES, "GET /x"],\n  mcpTools: ["search_case_law"],',
      "a base",
    ),
  ).toThrow("lists routes as more than quoted ids");
  expect(() =>
    measuredSurfaceIds(
      '/** routes: ["GET /old"] */\nroutes: ["GET /x"],\n  mcpTools: ["t"],',
      "a base",
    ),
  ).toThrow("has no single routes list");
  expect(() =>
    measuredSurfaceIds(
      'routes: ["GET /x[]", "GET /y"],\n  mcpTools: ["t"],',
      "a base",
    ),
  ).toThrow("lists routes as more than quoted ids");
  expect(() =>
    measuredSurfaceIds("routes: [],\n  mcpTools: [],", "a base"),
  ).toThrow("lists no surface");
});

/**
 * The surfaces a change starts measuring, whose allowances may enter the
 * ledger with their reasons. A change that also stops measuring a surface
 * admits none: a renamed surface would read as one dropped and one new.
 */
const newlyMeasuredSurfaces = (
  measured: ReadonlySet<string>,
  current: readonly string[],
) =>
  [...measured].some((id) => !current.includes(id))
    ? []
    : current.filter((id) => !measured.has(id));

test("only a change that drops no measured surface admits new surfaces' allowances", () => {
  const base = new Set(["GET /a", "GET /b"]);
  expect(newlyMeasuredSurfaces(base, ["GET /a", "GET /b", "GET /c"])).toEqual([
    "GET /c",
  ]);
  // A rename of GET /b to GET /c is not a new surface.
  expect(newlyMeasuredSurfaces(base, ["GET /a", "GET /c"])).toEqual([]);
});

/**
 * Ceiling raises admitted by name, each from exactly the base ceiling it was
 * granted against to exactly its new one, so a ceiling lowered later cannot
 * climb back.
 */
const ADMITTED_CEILING_RAISES = new Map<
  string,
  { from: AllowanceCeiling; to: AllowanceCeiling }
>();

const sameCeiling = (left: AllowanceCeiling, right: AllowanceCeiling) =>
  left.pagesAtN === right.pagesAtN && left.pagesAt2N === right.pagesAt2N;

test("allowances name measured cases and only shrink", () => {
  const keys = new Set(measuredRequests().map(requestKey));
  expect([...allowances.keys()].filter((key) => !keys.has(key))).toEqual([]);
  expect(
    runLedgerMembershipGuard({
      ledgerRel: ALLOWANCE_LEDGER,
      repoRoot,
      parseLedger: parseReasonedLedger,
      normalizeBaseEntries: ({ entries, baseCommit, current }) => {
        const added = newlyMeasuredSurfaces(
          surfacesMeasuredAt(baseCommit),
          requestSurfaceIds(),
        );
        return [
          ...entries,
          ...current.filter((entry) =>
            added.some((surface) => entry.startsWith(`${surface} `)),
          ),
        ];
      },
      label: "request-work-allowances",
      remediation: "bound the read instead of allowing it",
      args: ["--base", treeBaseRevision({ repoRoot })],
    }),
  ).toBe(0);
  // A ceiling only comes down: no allowed case may read more than the base let it.
  const base = Bun.spawnSync(
    ["git", "show", `${treeBaseRevision({ repoRoot })}:${ALLOWANCE_LEDGER}`],
    { cwd: repoRoot, stderr: "pipe" },
  );
  const baseCeilings = new Map(
    base.success
      ? v
          .parse(
            v.array(
              v.looseObject({
                id: v.string(),
                ceiling: v.optional(CeilingSchema),
              }),
            ),
            JSON.parse(base.stdout.toString()),
          )
          .flatMap(({ id, ceiling }) =>
            ceiling === undefined ? [] : [[id, ceiling] as const],
          )
      : [],
  );
  expect(
    [...allowances].filter(([id, ceiling]) => {
      const was = baseCeilings.get(id);
      const admitted = ADMITTED_CEILING_RAISES.get(id);
      return (
        was !== undefined &&
        (ceiling.pagesAtN > was.pagesAtN ||
          ceiling.pagesAt2N > was.pagesAt2N) &&
        !(
          admitted !== undefined &&
          sameCeiling(was, admitted.from) &&
          sameCeiling(ceiling, admitted.to)
        )
      );
    }),
  ).toEqual([]);
  // An admitted raise leaves with its entry.
  expect(
    [...ADMITTED_CEILING_RAISES.keys()].filter((id) => !allowances.has(id)),
  ).toEqual([]);
});

const statement = (
  sharedBlocks: number,
  text = "select 1",
  work: Partial<JudgedRequest["statementsAtN"][number]> = {},
) => ({
  text,
  sharedBlocks,
  indexSearches: 1,
  rowsRead: 1,
  heapFetches: 0,
  ...work,
});

const judged = (overrides: Partial<JudgedRequest>): JudgedRequest => ({
  key: "surface input hit",
  lengthOneKey: "surface input one",
  name: "hit",
  scales: undefined,
  outcome: { type: "answered", results: 1 },
  pagesAtN: 10,
  pagesAt2N: 10,
  statementsAtN: [statement(10)],
  statementsAt2N: [statement(10)],
  budgetPages: 20,
  slowestStatementMs: 1,
  ownerDeadlineMs: 30_000,
  ...overrides,
});

test("the gate refuses every way a request's reads can grow", () => {
  expect(
    requestWorkViolations({
      requests: [
        judged({}),
        // A statement may gain an index level's pages as the corpus doubles.
        judged({ key: "level", statementsAt2N: [statement(12)] }),
        // Statements of one text may run in any order.
        judged({
          key: "concurrent",
          statementsAtN: [statement(3, "q"), statement(40, "q")],
          statementsAt2N: [statement(40, "q"), statement(3, "q")],
        }),
      ],
      allowances: new Map(),
    }),
  ).toEqual([]);
  expect(
    requestWorkViolations({
      requests: [
        judged({ key: "a", statementsAt2N: [statement(13)] }),
        judged({
          key: "fan",
          statementsAt2N: [statement(10), statement(10)],
        }),
        // The same count of statements, but not the same statements.
        judged({ key: "swap", statementsAt2N: [statement(10, "other")] }),
        judged({ key: "b", pagesAtN: 30, pagesAt2N: 30 }),
        judged({ key: "c", outcome: { type: "refused", status: 400 } }),
        judged({ key: "d", slowestStatementMs: 8000 }),
        judged({ key: "one", name: "one", pagesAtN: 5, pagesAt2N: 5 }),
        judged({ key: "max", name: "max", lengthOneKey: "one", pagesAtN: 8 }),
        judged({
          key: "scaled",
          name: "max",
          lengthOneKey: "one",
          scales: { reason: "declared" },
        }),
      ],
      allowances: new Map([["gone", { pagesAtN: 1, pagesAt2N: 1 }]]),
    }),
  ).toEqual([
    "gone: allowed, but no measured request has this key",
    "a: 10 → 13 pages: select 1",
    "fan: issues 1 statements at N and 2 at 2N",
    "swap: runs a statement a different number of times: select 1",
    "swap: runs a statement a different number of times: other",
    "b: 30 pages at 2N, budget 20",
    "c: a value the corpus holds answered no decision",
    "d: a statement ran 8000 ms, over a quarter of its 30000 ms deadline",
    "max: 5 pages at length one, 8 at the maximum",
  ]);
  const ceiling = { pagesAtN: 10, pagesAt2N: 40 };
  expect(
    requestWorkViolations({
      requests: [
        judged({
          key: "grows",
          statementsAt2N: [statement(40)],
          pagesAt2N: 40,
        }),
        judged({ key: "fixed" }),
        // An allowed case may not read more than its ceiling...
        judged({
          key: "worse",
          statementsAt2N: [statement(60)],
          pagesAt2N: 60,
        }),
        // ...nor change its statements.
        judged({
          key: "fanned",
          statementsAt2N: [statement(40), statement(1)],
          pagesAt2N: 41,
        }),
      ],
      allowances: new Map([
        ["grows", ceiling],
        ["fixed", ceiling],
        ["worse", ceiling],
        ["fanned", ceiling],
      ]),
    }),
  ).toEqual([
    "fixed: reads the same pages at N and at 2N within budget; remove its allowance",
    "worse: 10 → 60 pages, above its allowance's 10 → 40",
    "fanned: issues 1 statements at N and 2 at 2N",
  ]);
});

test("a statement that does the same work may gain a page per index descent, up to four", () => {
  const work = { indexSearches: 3, rowsRead: 3, heapFetches: 0 };
  const grown = (
    key: string,
    at2N: number,
    { from = work, to = from }: { from?: typeof work; to?: typeof work } = {},
  ) =>
    judged({
      key,
      statementsAtN: [statement(9, key, from)],
      statementsAt2N: [statement(at2N, key, to)],
    });
  const probes = { ...work, indexSearches: 100 };
  expect(
    requestWorkViolations({
      requests: [
        grown("deeper", 12),
        grown("over", 13),
        // Many descents do not buy many pages.
        grown("probes", 13, { from: probes }),
        grown("many probes", 14, { from: probes }),
        // Any more work leaves only the fixed slack.
        grown("one row more", 12, { to: { ...work, rowsRead: 4 } }),
        grown("one row more, fixed slack", 11, {
          to: { ...work, rowsRead: 4 },
        }),
        grown("one search more", 12, { to: { ...work, indexSearches: 4 } }),
        grown("heap fetches", 12, { to: { ...work, heapFetches: 1 } }),
        // Less work is another plan, which gets no index level either.
        grown("one row less", 12, { to: { ...work, rowsRead: 2 } }),
        grown("one search less", 12, { from: probes, to: work }),
        // Runs of one text may swap places as they gain a level, each held
        // to its own descents...
        judged({
          key: "swapped",
          statementsAtN: [
            statement(10, "q", probes),
            statement(13, "q", work),
            statement(3, "q"),
          ],
          statementsAt2N: [
            statement(3, "q"),
            statement(13, "q", work),
            statement(14, "q", probes),
          ],
        }),
        judged({
          key: "own descents",
          statementsAtN: [statement(10, "q", probes), statement(20, "q", work)],
          statementsAt2N: [
            statement(14, "q", probes),
            statement(24, "q", work),
          ],
        }),
        // ...so one cannot grow past the cap by overtaking the next...
        judged({
          key: "ladder",
          statementsAtN: [
            statement(10, "q", { ...work, indexSearches: 4 }),
            statement(14, "q", probes),
          ],
          statementsAt2N: [
            statement(18, "q", { ...work, indexSearches: 4 }),
            statement(14, "q", probes),
          ],
        }),
        // ...nor be taken for its larger neighbour.
        judged({
          key: "taken",
          statementsAtN: [
            statement(10, "q", { rowsRead: 1 }),
            statement(12, "q", { indexSearches: 4, rowsRead: 10 }),
          ],
          statementsAt2N: [
            statement(16, "q", { indexSearches: 4, rowsRead: 10 }),
            statement(12, "q", { indexSearches: 4, rowsRead: 10 }),
          ],
        }),
        // A bounded statement does not cover for a growing one beside it.
        judged({
          key: "beside",
          statementsAtN: [statement(9, "bounded", work), statement(9, "walk")],
          statementsAt2N: [
            statement(12, "bounded", work),
            statement(12, "walk", { rowsRead: 9 }),
          ],
        }),
      ],
      allowances: new Map(),
    }),
  ).toEqual([
    "over: 9 → 13 pages: over",
    "many probes: 9 → 14 pages: many probes",
    "one row more: 9 → 12 pages: one row more",
    "one search more: 9 → 12 pages: one search more",
    "heap fetches: 9 → 12 pages: heap fetches",
    "one row less: 9 → 12 pages: one row less",
    "one search less: 9 → 12 pages: one search less",
    "own descents: 20 → 24 pages: q",
    "ladder: 10 → 18 pages: q",
    "taken: 12 → 16 pages: q",
    "beside: 9 → 12 pages: walk",
  ]);
});

/**
 * A planted walk, kept in every run: the shape of the court probe the
 * population counts replaced, a `LIMIT 1` over the published decisions for
 * a court the requested country holds only in rows of a withheld source.
 * The judge must refuse it at 2N and name its statement, or the gate is
 * blind to the class it exists for.
 */
const plantedWalk = async (caseLawDb: CaseLawPublicReadDb) =>
  await caseLawDb(
    async (tx) =>
      await tx
        .select({ id: publishedCaseLawDecisions.id })
        .from(publishedCaseLawDecisions)
        .innerJoin(
          caseLawSources,
          eq(caseLawSources.id, publishedCaseLawDecisions.sourceId),
        )
        .where(
          and(
            eq(publishedCaseLawDecisions.country, REQUEST_WORK_HOME),
            eq(
              publishedCaseLawDecisions.court,
              REQUEST_WORK_VALUES.court.elsewhere,
            ),
            redistributableCaseLawSource,
          ),
        )
        .limit(1),
  );

const PLANTED_WALK = "planted walk";

type Measurement = Awaited<ReturnType<typeof measureAll>>[number];

const measureAll = async (database: GatedTestDb, processDatabase: string) => {
  const measured = [];
  for (const request of measuredRequests()) {
    // Each request starts with no answer or configuration this process kept,
    // so it pays for every read a first request pays for. Its connection
    // starts with no saved plans either: a PL/pgSQL routine's statements
    // switch to a generic plan after five runs, so their pages would depend
    // on how often the connection ran them since the last invalidation.
    resetCaseLawSearchAnswersForTesting();
    resetBrowseFacetsForTesting();
    resetLatestDecisionsForTesting();
    // db-await-in-loop: one reset per measured request, on its own connection.
    await database.execute(sql`DISCARD PLANS`);
    // db-await-in-loop: requests are measured one at a time; each owns its statements.
    const work = await measureRequestWork({
      label: requestKey(request),
      database,
      processDatabase,
      run: async (caseLawDb) => {
        resetPublicCaseLawConfigForTesting(caseLawDb);
        return await request.run(caseLawDb);
      },
    });
    measured.push({ request, key: requestKey(request), work });
  }
  resetPublicCaseLawConfigForTesting();
  return measured;
};

const judge = (
  atN: readonly Measurement[],
  at2N: readonly Measurement[],
): JudgedRequest[] => {
  const doubled = new Map(
    at2N.map((measurement) => [measurement.key, measurement]),
  );
  return atN.map(({ request, key, work }) => {
    const twice = doubled.get(key) ?? panic(`No 2N measurement for ${key}`);
    log({
      event: "request_work_measurement",
      key,
      outcome: work.value,
      pagesAtN: work.sharedBlocks,
      pagesAt2N: twice.work.sharedBlocks,
      statementsAtN: work.statements,
      statementsAt2N: twice.work.statements,
    });
    return {
      key,
      lengthOneKey: requestKey({ ...request, name: "one" }),
      name: request.name,
      scales: request.scales,
      outcome: work.value,
      pagesAtN: work.sharedBlocks,
      pagesAt2N: twice.work.sharedBlocks,
      statementsAtN: work.statements,
      statementsAt2N: twice.work.statements,
      budgetPages: readBudgetPages(request.budgetId),
      slowestStatementMs: Math.max(
        0,
        ...[...work.statements, ...twice.work.statements].map(
          ({ executionTimeMs }) => executionTimeMs,
        ),
      ),
      ownerDeadlineMs: QUERY_PERF_OWNER_DEADLINES[request.budgetId],
    };
  });
};

const SEARCH_PHRASING_RECORDS: ReadonlySet<string> = new Set([
  "case_law.search.completed",
  "case_law.search.incomplete",
]);

describe.skipIf(!enabled)("request work on PostgreSQL", () => {
  test(
    "public read surfaces stay in budget and read the same pages at N and 2N",
    async () => {
      const databaseUrl =
        process.env["DATABASE_URL"] ??
        panic("DATABASE_URL required for query perf");
      const processDatabase = decodeURIComponent(
        new URL(databaseUrl).pathname.slice(1),
      );
      await withQueryPerfFixture({
        databaseUrl,
        profileId: "request",
        timeoutMs: REQUEST_WORK_TIMEOUT_MS,
        run: async (db, deadline, openClient) => {
          // One connection, warmed by a discarded pass at each size: a
          // statement on a backend whose catalog cache is cold reads the
          // catalog pages its row-security checks need, which would charge
          // a request for the connection it happened to get.
          const { db: measuring } = openClient({
            max: 1,
            connection: QUERY_PERF_CONNECTION_SETTINGS,
          });
          const measureWarm = async () => {
            await measureAll(measuring, processDatabase);
            return {
              requests: await measureAll(measuring, processDatabase),
              planted: await measureRequestWork({
                label: PLANTED_WALK,
                database: measuring,
                processDatabase,
                run: plantedWalk,
              }),
            };
          };
          await deadline.run(
            "seed",
            async () => await seedRequestWorkCorpus(db),
          );
          const restoreEngine = installRequestWorkEngine();
          try {
            const atN = await deadline.run("measure N", measureWarm);
            const sizesAtN = await rejectedPopulationSizes(db);
            await deadline.run(
              "grow",
              async () => await growRejectedPopulations(db, 2),
            );
            const sizesAt2N = await rejectedPopulationSizes(db);
            const at2N = await deadline.run("measure 2N", measureWarm);
            log({ event: "request_work_populations", sizesAtN, sizesAt2N });
            // Every rejected population doubled, so a read that walks one
            // of them reads more at 2N.
            expect(Object.values(sizesAtN).every((rows) => rows > 0)).toBe(
              true,
            );
            expect(Object.entries(sizesAt2N)).toEqual(
              Object.entries(sizesAtN).map(([population, rows]) => [
                population,
                2 * rows,
              ]),
            );
            expect(
              requestWorkViolations({
                requests: judge(atN.requests, at2N.requests),
                allowances,
              }),
            ).toEqual([]);
            log({
              event: "request_work_planted_walk",
              pagesAtN: atN.planted.sharedBlocks,
              pagesAt2N: at2N.planted.sharedBlocks,
            });
            const planted = requestWorkViolations({
              requests: [
                {
                  key: PLANTED_WALK,
                  lengthOneKey: PLANTED_WALK,
                  name: "elsewhere",
                  scales: undefined,
                  outcome: { type: "answered", results: 0 },
                  pagesAtN: atN.planted.sharedBlocks,
                  pagesAt2N: at2N.planted.sharedBlocks,
                  statementsAtN: atN.planted.statements,
                  statementsAt2N: at2N.planted.statements,
                  budgetPages: Number.POSITIVE_INFINITY,
                  slowestStatementMs: 0,
                  ownerDeadlineMs:
                    QUERY_PERF_OWNER_DEADLINES[
                      "request.caseLaw.searchDecisions"
                    ],
                },
              ],
              allowances: new Map(),
            });
            expect(
              planted.some(
                (violation) =>
                  violation.startsWith(`${PLANTED_WALK}: `) &&
                  violation.includes("case_law_published_decisions"),
              ),
              JSON.stringify(planted),
            ).toBe(true);
          } finally {
            restoreEngine();
          }
        },
      });
    },
    REQUEST_WORK_TIMEOUT_MS + 60_000, // timeout: seeds two corpus sizes and measures every request twice at each, inside the fixture's own deadline.
  );

  test(
    "every stage a search waits on is timed",
    async () => {
      const databaseUrl =
        process.env["DATABASE_URL"] ??
        panic("DATABASE_URL required for query perf");
      const processDatabase = decodeURIComponent(
        new URL(databaseUrl).pathname.slice(1),
      );
      await withQueryPerfFixture({
        databaseUrl,
        profileId: "request",
        timeoutMs: REQUEST_WORK_TIMEOUT_MS,
        run: async (db, deadline, openClient) => {
          const { db: measuring } = openClient({
            max: 1,
            connection: QUERY_PERF_CONNECTION_SETTINGS,
          });
          await deadline.run(
            "seed",
            async () => await seedRequestWorkCorpus(db),
          );
          // Each read and engine call a search makes outside a stage, by the
          // request that made it.
          const unstaged: string[] = [];
          let measuringKey = "";
          const noteUnstaged = (operation: string) => () => {
            if (caseLawSearchStageInContext() === "unstaged") {
              unstaged.push(`${measuringKey}: ${operation}`);
            }
          };
          const restoreEngine = installRequestWorkEngine({
            onCall: noteUnstaged("engine call"),
          });
          const recording = installRecordingLogger();
          try {
            await deadline.run("measure", async () => {
              for (const request of measuredRequests()) {
                measuringKey = requestKey(request);
                resetCaseLawSearchAnswersForTesting();
                // db-await-in-loop: requests run one at a time, so each read is the request's own.
                await measureRequestWork({
                  label: measuringKey,
                  database: measuring,
                  processDatabase,
                  onRead: noteUnstaged("read"),
                  run: async (caseLawDb) => {
                    resetPublicCaseLawConfigForTesting(caseLawDb);
                    return await request.run(caseLawDb);
                  },
                });
              }
              resetPublicCaseLawConfigForTesting();
            });
          } finally {
            recording.restore();
            restoreEngine();
          }
          const phrasings = recording.records.filter(({ message }) =>
            SEARCH_PHRASING_RECORDS.has(message),
          );
          // Reported, never gated: wall time is the runner's, not the code's.
          log({
            event: "search_time_account",
            phrasings: phrasings.length,
            unattributedMs: phrasings.map(({ attributes }) =>
              Number(attributes?.["unattributedMs"]),
            ),
          });
          expect(phrasings.length).toBeGreaterThan(0);
          expect(unstaged).toEqual([]);
        },
      });
    },
    REQUEST_WORK_TIMEOUT_MS + 60_000, // timeout: seeds one corpus size and runs every measured request once.
  );
});
