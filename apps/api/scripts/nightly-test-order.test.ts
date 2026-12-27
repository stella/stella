import { describe, expect, test } from "bun:test";
import path from "node:path";

import type { JunitTestCase } from "@stll/scripts/src/junit-test-cases";

import { listApiTestPaths } from "./api-test-plan";
import {
  checkTestOrder,
  coverageLine,
  nightOf,
  NIGHTS_PER_ROUND,
  type OrderRun,
  repeatLine,
  testFilesOfNight,
} from "./nightly-test-order";

const FIRST_NIGHT = nightOf(new Date("2027-01-04T02:23:00.000Z"));
const roundFrom = (night: number) =>
  Array.from({ length: NIGHTS_PER_ROUND }, (_, index) => night + index);

describe("the files of a night", () => {
  const files = listApiTestPaths(path.resolve(import.meta.dir, ".."));

  test("any seven nights in a row run every API test file exactly once", () => {
    for (const start of roundFrom(FIRST_NIGHT)) {
      const selected = roundFrom(start).flatMap((night) =>
        testFilesOfNight(files, night),
      );
      expect(selected.toSorted()).toEqual(files.toSorted());
    }
  });

  test("a file keeps its night when other files come and go", () => {
    const some = files.filter((_, index) => index % 3 !== 0);
    for (const night of roundFrom(FIRST_NIGHT)) {
      expect(testFilesOfNight(some, night)).toEqual(
        testFilesOfNight(files, night).filter((file) => some.includes(file)),
      );
    }
  });
});

test("the night changes with the UTC day and not within it", () => {
  const night = nightOf(new Date("2027-01-04T00:00:00.000Z"));
  expect(nightOf(new Date("2027-01-04T23:59:59.999Z"))).toBe(night);
  expect(nightOf(new Date("2027-01-05T00:00:00.000Z"))).toBe(night + 1);
});

/** Batches that ran to their end. */
const batches: OrderRun["batches"] = [];

type Outcome = "passed" | "failed" | "skipped";

const testCase = (
  file: string,
  name: string,
  outcome: Outcome,
): JunitTestCase => ({
  file,
  fullName: `group ${name}`,
  name,
  scopes: ["group"],
  line: undefined,
  ms: undefined,
  skipped: outcome === "skipped",
  failure: outcome === "failed" ? "error" : undefined,
});

const check = async (
  files: readonly string[],
  runs: readonly OrderRun[],
  serviceFiles: readonly string[] = [],
) => {
  const calls: { files: readonly string[]; seed: number | undefined }[] = [];
  const checked = await checkTestOrder({
    files,
    serviceFiles: new Set(serviceFiles),
    seed: FIRST_NIGHT,
    runTests: async (options) => {
      const run = runs.at(calls.length);
      calls.push(options);
      return await Promise.resolve(run ?? { exitCode: 0, cases: [], batches });
    },
  });
  return { calls, checked };
};

const A = "src/a.test.ts";
const B = "src/b.test.ts";

describe("the two orders", () => {
  test("a passing night runs once, with its seed, and reports nothing", async () => {
    const { calls, checked } = await check(
      [A, B],
      [
        {
          exitCode: 0,
          cases: [testCase(A, "one", "passed"), testCase(B, "two", "skipped")],
          batches,
        },
      ],
    );
    expect(calls).toEqual([{ files: [A, B], seed: FIRST_NIGHT }]);
    expect(checked).toEqual({
      results: [],
      changing: [],
      failing: [],
      incomplete: [],
      uncoveredFiles: [],
    });
  });

  test("only the files with a failure run again, and each test is judged by both runs", async () => {
    const { calls, checked } = await check(
      [A, B],
      [
        {
          exitCode: 1,
          cases: [
            testCase(A, "by order", "failed"),
            testCase(A, "broken", "failed"),
            testCase(A, "fine", "passed"),
            testCase(B, "two", "passed"),
          ],
          batches,
        },
        {
          exitCode: 1,
          cases: [
            testCase(A, "by order", "passed"),
            testCase(A, "broken", "failed"),
            testCase(A, "fine", "passed"),
          ],
          batches,
        },
      ],
    );
    expect(calls.map(({ files, seed }) => ({ files, seed }))).toEqual([
      { files: [A, B], seed: FIRST_NIGHT },
      { files: [A], seed: undefined },
    ]);
    expect(checked).toMatchObject({
      results: [
        {
          file: A,
          runs: 2,
          failedTests: { "group > by order": 1, "group > broken": 2 },
        },
      ],
      changing: [`${A} > group > by order`],
      failing: [`${A} > group > broken`],
      incomplete: [],
    });
  });

  test("a file is uncovered when a service it needs is missing, not when it skips a test on its own", async () => {
    const cases = [
      testCase(A, "one", "skipped"),
      testCase(B, "two", "skipped"),
    ];
    const { checked } = await check(
      [A, B],
      [{ exitCode: 0, cases, batches }],
      [A],
    );
    expect(checked).toMatchObject({ incomplete: [], uncoveredFiles: [A] });
  });

  test("a missing result is incomplete at every exit code, also for a file that needs a service", async () => {
    for (const exitCode of [0, 1]) {
      const noReport = await check([A, B], [{ exitCode, cases: [], batches }]);
      expect(noReport.checked.incomplete).toEqual([`no result for ${A}, ${B}`]);
      const cases = [testCase(A, "one", "passed")];
      const oneMissing = await check(
        [A, B],
        [{ exitCode, cases, batches }],
        [B],
      );
      expect(oneMissing.checked).toMatchObject({
        incomplete: [`no result for ${B}`],
        uncoveredFiles: [],
      });
    }
  });

  test("a failed test does not hide a batch that something else ended, in either order", async () => {
    const usual = {
      exitCode: 0,
      cases: [testCase(A, "one", "passed")],
      batches: [{ files: [A], incomplete: null }],
    };
    const failed = { files: [A], incomplete: null };
    for (const incomplete of ["over its memory budget", "exit 124"]) {
      const ended = { files: [B], incomplete };
      for (const both of [
        [failed, ended],
        [ended, failed],
      ]) {
        const { checked } = await check(
          [A, B],
          [
            {
              exitCode: 1,
              cases: [
                testCase(A, "one", "failed"),
                testCase(B, "two", "passed"),
              ],
              batches: both,
            },
            usual,
          ],
        );
        expect(checked).toMatchObject({
          changing: [`${A} > group > one`],
          failing: [],
          incomplete: [`${incomplete}: ${B}`],
        });
      }
    }
  });

  test("an exit code that no failed test explains is incomplete", async () => {
    const cases = [testCase(A, "one", "passed")];
    const unnamed = await check([A], [{ exitCode: 1, cases, batches }]);
    expect(unnamed.checked.incomplete).toEqual([
      "exit 1 without a failed test",
    ]);
    const silent = await check(
      [A],
      [{ exitCode: 0, cases, batches: undefined }],
    );
    expect(silent.checked.incomplete).toEqual(["exit 0, no batch outcomes"]);
  });

  test("a failure stands when the second run has no result", async () => {
    const { checked } = await check(
      [A],
      [
        { exitCode: 1, cases: [testCase(A, "one", "failed")], batches },
        { exitCode: 1, cases: [], batches },
      ],
    );
    expect(checked).toMatchObject({
      changing: [],
      failing: [`${A} > group > one`],
      incomplete: [`no result for ${A}`],
    });
  });
});

test("an incomplete night names its seed and the day that repeats it", () => {
  expect(repeatLine(FIRST_NIGHT)).toBe(
    `To repeat this night (seed ${FIRST_NIGHT}), start the workflow with the scope \`order\` on the same UTC day, 2027-01-04.`,
  );
});

test("the summary names the seed, the part and what the job cannot cover", () => {
  expect(
    coverageLine({
      night: FIRST_NIGHT,
      selected: 260,
      total: 1840,
      withoutPostgres: 12,
      withoutOtherService: 3,
    }),
  ).toBe(
    `Random order, seed ${FIRST_NIGHT}: 260 of 1840 API test files (part ${(FIRST_NIGHT % NIGHTS_PER_ROUND) + 1} of 7). ` +
      "NOT covered: tests that need PostgreSQL (in 12 files) or another service (in 3 files).",
  );
});
