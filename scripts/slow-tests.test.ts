import { expect, test } from "bun:test";

import { rejectionOf } from "@stll/property-testing/rejection";

import {
  findSlowTests,
  loggedTests,
  measuredTests,
  MIN_MEASURED_RUNS,
  runnerLimitMs,
  slowTestSummary,
  testJobsOfRuns,
} from "./slow-tests";

const stamped = (lines: readonly string[]) =>
  lines.map((line) => `2026-01-02T03:04:05.1234567Z ${line}`).join("\n");

test("a log's tests keep the file of their own task", () => {
  const log = stamped([
    "@stll/a:test: ::group::src/a.test.ts:",
    "@stll/b:test: ::group::src/b.test.ts:",
    "@stll/a:test: \u001B[32m(pass)\u001B[0m group > first [812.50ms]",
    "@stll/b:test: (pass) second [700.00ms]",
    "@stll/b:test: (pass) quick [3.00ms]",
    "@stll/b:test: (fail) broken [900.00ms]",
    "##[group]scripts/c.test.ts:",
    "(pass) third [501.00ms]",
  ]);
  expect(loggedTests(log)).toEqual([
    { file: "src/a.test.ts", name: "group > first", ms: 812.5 },
    { file: "src/b.test.ts", name: "second", ms: 700 },
    { file: "src/b.test.ts", name: "quick", ms: 3 },
    { file: "scripts/c.test.ts", name: "third", ms: 501 },
  ]);
});

test("a replayed cached log is one measurement, and a repeat counts its faster time", () => {
  const at = (ms: number) => ({ file: "src/a.test.ts", name: "one", ms });
  expect(measuredTests([[at(900)], [at(900)], [at(950), at(800)]])).toEqual([
    { file: "src/a.test.ts", name: "one", runs: [900, 800] },
  ]);
});

const FILE = "packages/example/src/a.test.ts";
const SOURCE = `
test("plain", () => work());
test("own limit", () => work(), 60_000);
test.each(rows)("reads %s in $mode", () => work());
test(\`builds \${kind} again\`, () => work(), { timeout: 20_000 });
wrapped("hidden", () => work());
`;

const find = (name: string, runs: number[], files = [FILE]) =>
  findSlowTests({
    measured: [{ file: "src/a.test.ts", name, runs }],
    files,
    readSource: () => SOURCE,
  });

test.each([
  ["plain", 2600, 5000],
  ["group > plain", 2600, 5000],
  ["own limit", 31_000, 60_000],
  ["reads a file in strict", 2600, 5000],
  ["builds two again", 10_100, 20_000],
])("%s is held to the limit its source states", (name, ms, limitMs) => {
  const over = [ms, ms + 1, ms + 2];
  expect(find(name, over)).toEqual({
    slow: [{ file: FILE, name, limitMs, runs: over }],
    unread: [],
  });
  const within = [limitMs / 2, limitMs / 2 - 1, limitMs / 2 - 2];
  expect(find(name, within)).toEqual({ slow: [], unread: [] });
});

test("a usually fast test stays unnamed after several slow runs", () => {
  const times = [100, 110, 120, 130, 140, 3000, 3100, 3200];
  const runs = times.map((ms) =>
    loggedTests(
      stamped(["##[group]src/a.test.ts:", `(pass) plain [${ms.toFixed(2)}ms]`]),
    ),
  );
  expect(
    findSlowTests({
      measured: measuredTests(runs),
      files: [FILE],
      readSource: () => SOURCE,
    }),
  ).toEqual({ slow: [], unread: [] });
});

test("one slow machine names no test, and neither do too few runs", () => {
  expect(find("plain", [900, 1000, 4900]).slow).toEqual([]);
  expect(
    find(
      "plain",
      Array.from({ length: MIN_MEASURED_RUNS - 1 }, () => 4900),
    ).slow,
  ).toEqual([]);
});

test("a test whose limit or file is not certain is listed apart", () => {
  const runs = [2600, 2700, 2800];
  expect(find("hidden", runs).unread).toHaveLength(1);
  expect(
    find("plain", runs, [FILE, "packages/other/src/a.test.ts"]),
  ).toMatchObject({ slow: [], unread: [{ name: "plain" }] });
  expect(slowTestSummary(find("hidden", runs))).toContain("hidden (2.7 s)");
});

test("each runner's own limit applies to its files", () => {
  expect(
    [
      "apps/api/src/a.test.ts",
      "scripts/a.test.ts",
      ".oxlint-plugins/__tests__/a.test.ts",
      FILE,
    ].map(runnerLimitMs),
  ).toEqual([30_000, 35_000, 30_000, 5000]);
});

test("a title that holds the separator keeps its own limit", () => {
  const name = "date > (after, positive)";
  const runs = [15_100, 15_200, 15_300].map((ms) =>
    loggedTests(
      stamped([
        "##[group]src/a.test.ts:",
        `(pass) dates > ${name} [${ms.toFixed(2)}ms]`,
      ]),
    ),
  );
  const { slow, unread } = findSlowTests({
    measured: measuredTests(runs),
    files: [FILE],
    readSource: () => `test(${JSON.stringify(name)}, () => work(), 20_000);`,
  });
  expect(unread).toEqual([]);
  expect(slow.map(({ limitMs }) => limitMs)).toEqual([20_000]);
});

test("a run that skipped its suites does not take the place of a full one", async () => {
  const testJobs = async (run: string) =>
    await Promise.resolve(run.startsWith("skipped") ? [] : [{ run, id: 1 }]);
  const runs = ["skipped-1", "a", "skipped-2", "skipped-3", "b", "c", "d"];
  const jobs = await testJobsOfRuns(runs, 3, testJobs);
  expect(jobs.map(({ run }) => run)).toEqual(["a", "b", "c"]);
  const refused = await rejectionOf(
    testJobsOfRuns(["a", "skipped-1", "b"], 3, testJobs),
  );
  expect(String(refused)).toContain("Only 2 of the last 3 runs");
});
