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
      return await Promise.resolve(run ?? { exitCode: 0, cases: [] });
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
        },
        {
          exitCode: 1,
          cases: [
            testCase(A, "by order", "passed"),
            testCase(A, "broken", "failed"),
            testCase(A, "fine", "passed"),
          ],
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
    const { checked } = await check([A, B], [{ exitCode: 0, cases }], [A]);
    expect(checked).toMatchObject({ incomplete: [], uncoveredFiles: [A] });
  });

  test("a missing result is incomplete at every exit code, also for a file that needs a service", async () => {
    const passed = testCase(A, "one", "passed");
    for (const exitCode of [0, 1]) {
      const noReport = await check([A, B], [{ exitCode, cases: [] }]);
      expect(noReport.checked.incomplete).toEqual([
        `exit ${exitCode}, no result for ${A}, ${B}`,
      ]);
      const oneMissing = await check(
        [A, B],
        [{ exitCode, cases: [passed] }],
        [B],
      );
      expect(oneMissing.checked).toMatchObject({
        incomplete: [`exit ${exitCode}, no result for ${B}`],
        uncoveredFiles: [],
      });
    }
  });

  test("a run that stops without a result for a file, or without a failed test, is incomplete", async () => {
    const passed = testCase(A, "one", "passed");
    const failed = testCase(A, "one", "failed");
    const missing = await check([A, B], [{ exitCode: 1, cases: [passed] }]);
    expect(missing.checked.incomplete).toEqual([`exit 1, no result for ${B}`]);
    const unnamed = await check([A], [{ exitCode: 87, cases: [passed] }]);
    expect(unnamed.checked.incomplete).toEqual([
      "exit 87 without a failed test",
    ]);
    // The second run says nothing, so the first failure stands.
    const lost = await check(
      [A],
      [
        { exitCode: 1, cases: [failed] },
        { exitCode: 1, cases: [] },
      ],
    );
    expect(lost.checked).toMatchObject({
      changing: [],
      failing: [`${A} > group > one`],
      incomplete: [`exit 1, no result for ${A}`],
    });
  });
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
