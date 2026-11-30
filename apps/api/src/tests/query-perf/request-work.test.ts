import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import path from "node:path";

import { treeBaseRevision } from "@stll/scripts/src/tree-base-revision";

import { resetCaseLawSearchAnswersForTesting } from "@/api/handlers/case-law/decisions/search";
import { resetPublicCaseLawConfigForTesting } from "@/api/lib/case-law/public-case-law-config";
import { readBudgetPages } from "@/api/lib/db/read-budgets";
import type { GatedTestDb } from "@/api/tests/gated-test-database";

import {
  parseReasonedLedger,
  runLedgerMembershipGuard,
} from "../../../../../scripts/ledger-membership.ts";
import { withQueryPerfFixture } from "./fixture";
import { QUERY_PERF_OWNER_DEADLINES } from "./owner-deadlines";
import { READ_BUDGET_PROFILES } from "./registry";
import { requestSurfaceIds } from "./request-surface-definition";
import { measuredRequests, REQUEST_SURFACES } from "./request-surfaces";
import { measureRequestWork } from "./request-work";
import allowanceLedger from "./request-work-allowances.json";
import { installRequestWorkEngine } from "./request-work-engine";
import {
  type JudgedRequest,
  requestWorkViolations,
} from "./request-work-judge";
import {
  growRejectedPopulations,
  rejectedPopulationSizes,
  seedRequestWorkCorpus,
} from "./request-work-seed";
import { QUERY_PERF_CONNECTION_SETTINGS } from "./settings";

const enabled = process.env["STELLA_RUN_QUERY_PERF_TESTS"] === "true";
const REQUEST_WORK_TIMEOUT_MS = 600_000;
const repoRoot = path.resolve(import.meta.dir, "../../../../..");
const ALLOWANCE_LEDGER =
  "apps/api/src/tests/query-perf/request-work-allowances.json";
const allowances = new Set(
  parseReasonedLedger(JSON.stringify(allowanceLedger), ALLOWANCE_LEDGER),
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

test("allowances name measured cases and only shrink", () => {
  const keys = new Set(measuredRequests().map(requestKey));
  expect([...allowances].filter((key) => !keys.has(key))).toEqual([]);
  expect(
    runLedgerMembershipGuard({
      ledgerRel: ALLOWANCE_LEDGER,
      repoRoot,
      parseLedger: parseReasonedLedger,
      label: "request-work-allowances",
      remediation: "bound the read instead of allowing it",
      args: ["--base", treeBaseRevision({ repoRoot })],
    }),
  ).toBe(0);
});

const statement = (sharedBlocks: number, text = "select 1") => ({
  text,
  sharedBlocks,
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
      allowances: new Set(),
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
      allowances: new Set(["gone"]),
    }),
  ).toEqual([
    "gone: allowed, but no measured request has this key",
    "a: 10 → 13 pages: select 1",
    "fan: issues 1 statements at N and 2 at 2N",
    "b: 30 pages at 2N, budget 20",
    "c: a value the corpus holds answered no decision",
    "d: a statement ran 8000 ms, over a quarter of its 30000 ms deadline",
    "max: 5 pages at length one, 8 at the maximum",
  ]);
  expect(
    requestWorkViolations({
      requests: [
        judged({ key: "grows", statementsAt2N: [statement(40)] }),
        judged({ key: "fixed" }),
      ],
      allowances: new Set(["grows", "fixed"]),
    }),
  ).toEqual([
    "fixed: reads the same pages at N and at 2N within budget; remove its allowance",
  ]);
});

type Measurement = Awaited<ReturnType<typeof measureAll>>[number];

const measureAll = async (database: GatedTestDb, processDatabase: string) => {
  const measured = [];
  for (const request of measuredRequests()) {
    // Each request starts with no answer or configuration this process kept,
    // so it pays for every read a first request pays for.
    resetCaseLawSearchAnswersForTesting();
    // db-await-in-loop: requests are measured one at a time; each owns its statements.
    const work = await measureRequestWork({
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
            return await measureAll(measuring, processDatabase);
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
                requests: judge(atN, at2N),
                allowances,
              }),
            ).toEqual([]);
          } finally {
            restoreEngine();
          }
        },
      });
    },
    REQUEST_WORK_TIMEOUT_MS + 60_000, // timeout: seeds two corpus sizes and measures 96 requests twice at each, inside the fixture's own deadline.
  );
});
