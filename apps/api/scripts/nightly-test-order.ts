#!/usr/bin/env bun
import { TaggedError } from "better-result";
import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import * as v from "valibot";

import { printError } from "@stll/errors";
import {
  type JunitTestCase,
  parseJunitTestCases,
} from "@stll/scripts/src/junit-test-cases";
import { sha256Hex } from "@stll/sha256/bun";

import type { FlakeReportFile } from "../../../scripts/flaky-test-evidence";
import { encodePlanFileList } from "../../../scripts/plan-output-codec";
import packageJson from "../package.json" with { type: "json" };
import { listApiTestPaths } from "./api-test-plan";
import {
  type BatchOutcome,
  batchOutcomesArgument,
  batchOutcomesSchema,
  incompleteBatch,
} from "./batch-outcomes";
import { discoverGatedTestFiles } from "./gated-test-files";
import { API_TEST_FILES_ENCODED_ENV } from "./test-file-shards";
import { API_TEST_LANES_ENV } from "./test-lanes";

class NightlyTestOrderError extends TaggedError("NightlyTestOrderError")<{
  message: string;
}> {}

/** Each file has its turn once in this many nights. */
export const NIGHTS_PER_ROUND = 7;
const DAY_MS = 24 * 60 * 60 * 1000;
// With one lane the runner stops at the first failed batch.
const LANES = "2";

/** The number of the UTC day: which files run tonight, and their seed. */
export const nightOf = (now: Date): number =>
  Math.floor(now.getTime() / DAY_MS);

/** Only its own name decides a file's turn, so a new file moves no other. */
const turnOf = (file: string): number =>
  Number.parseInt(sha256Hex(file).slice(0, 12), 16) % NIGHTS_PER_ROUND;

export const testFilesOfNight = (
  files: readonly string[],
  night: number,
): string[] =>
  files.filter((file) => turnOf(file) === night % NIGHTS_PER_ROUND);

export type OrderRun = {
  readonly exitCode: number;
  readonly cases: readonly JunitTestCase[];
  /** Undefined when the runner stopped before it could say. */
  readonly batches: readonly BatchOutcome[] | undefined;
};

type RunTests = (options: {
  readonly files: readonly string[];
  /** Undefined runs the tests in the order they are written. */
  readonly seed: number | undefined;
}) => Promise<OrderRun>;

type FileResult = {
  readonly file: string;
  /** The runs that reported the file. */
  readonly runs: number;
  /** In how many of them each test failed. */
  readonly failedTests: Readonly<Record<string, number>>;
};

const failedFiles = ({ cases }: OrderRun): string[] => [
  ...new Set(
    cases.flatMap(({ failure, file }) => (failure === undefined ? [] : [file])),
  ),
];

/** The name the flaky-test history and the quarantine know a test by. */
const historyName = ({ name, scopes }: JunitTestCase): string =>
  [...scopes, name].join(" > ");

const resultOf = (file: string, runs: readonly OrderRun[]): FileResult => {
  const reported = runs
    .map(({ cases }) => cases.filter((testCase) => testCase.file === file))
    .filter((cases) => cases.length > 0);
  const failures = new Map<string, number>();
  for (const cases of reported) {
    const names = new Set(
      cases
        .filter(({ failure }) => failure !== undefined)
        .map((testCase) => historyName(testCase)),
    );
    for (const name of names) {
      failures.set(name, (failures.get(name) ?? 0) + 1);
    }
  }
  return {
    file,
    runs: reported.length,
    failedTests: Object.fromEntries(failures),
  };
};

/**
 * What keeps a run from judging its files. A complete run has a result for
 * every file, and failed tests alone explain its exit code. Every file reports
 * a test: one whose service is missing reports a skipped one.
 */
const incompleteReasons = (
  files: readonly string[],
  { batches, cases, exitCode }: OrderRun,
): string[] => {
  if (batches === undefined) {
    return [`exit ${exitCode}, no batch outcomes`];
  }
  const reported = new Set(cases.map(({ file }) => file));
  const missing = files.filter((file) => !reported.has(file));
  const reasons = [
    ...(missing.length === 0 ? [] : [`no result for ${missing.join(", ")}`]),
    ...batches.flatMap(({ files: batch, incomplete }) =>
      incomplete === null ? [] : [`${incomplete}: ${batch.join(", ")}`],
    ),
  ];
  if (reasons.length > 0) {
    return reasons;
  }
  const unexplained = incompleteBatch({
    exitCode,
    hasFailedTest: cases.some(({ failure }) => failure !== undefined),
    isOverMemory: false,
    failedCheck: undefined,
  });
  return unexplained === null ? [] : [unexplained];
};

type CheckTestOrderOptions = {
  readonly files: readonly string[];
  /** The files with tests that need a service this run may not have. */
  readonly serviceFiles: ReadonlySet<string>;
  readonly seed: number;
  readonly runTests: RunTests;
};

/**
 * Runs the files in random order, and those with a failed test once more in
 * the usual order: a test that fails in only one of the two depends on order
 * or chance, one that fails in both is broken.
 */
export const checkTestOrder = async ({
  files,
  serviceFiles,
  seed,
  runTests,
}: CheckTestOrderOptions) => {
  const shuffled = await runTests({ files, seed });
  const runs = [shuffled];
  let incomplete = incompleteReasons(files, shuffled);
  const suspects = failedFiles(shuffled);
  if (suspects.length > 0) {
    const usual = await runTests({ files: suspects, seed: undefined });
    runs.push(usual);
    incomplete = [...incomplete, ...incompleteReasons(suspects, usual)];
  }
  const skipped = new Set(
    shuffled.cases.flatMap(({ file, skipped: isSkipped }) =>
      isSkipped ? [file] : [],
    ),
  );
  const results = suspects.map((file) => resultOf(file, runs));
  const failures = results.flatMap(({ file, runs: total, failedTests }) =>
    Object.entries(failedTests).map(([name, count]) => ({
      test: `${file} > ${name}`,
      always: count === total,
    })),
  );
  return {
    results,
    changing: failures.filter(({ always }) => !always).map(({ test }) => test),
    failing: failures.filter(({ always }) => always).map(({ test }) => test),
    incomplete,
    uncoveredFiles: files.filter(
      (file) => skipped.has(file) && serviceFiles.has(file),
    ),
  };
};

type CoverageLineOptions = {
  readonly night: number;
  readonly selected: number;
  readonly total: number;
  /** Files with tests that did not run for want of a service. */
  readonly withoutPostgres: number;
  readonly withoutOtherService: number;
};

export const coverageLine = ({
  night,
  selected,
  total,
  withoutPostgres,
  withoutOtherService,
}: CoverageLineOptions): string =>
  `Random order, seed ${night}: ${selected} of ${total} API test files (part ${(night % NIGHTS_PER_ROUND) + 1} of ${NIGHTS_PER_ROUND}). ` +
  `NOT covered: tests that need PostgreSQL (in ${withoutPostgres} files) or another service (in ${withoutOtherService} files).`;

/** How to run a night again: its files and seed follow from the UTC day. */
export const repeatLine = (night: number): string =>
  `To repeat this night (seed ${night}), start the workflow with the scope \`order\` on the same UTC day, ${new Date(night * DAY_MS).toISOString().slice(0, 10)}.`;

const apiRoot = path.resolve(import.meta.dir, "..");

const runApiTests: RunTests = async ({ files, seed }) => {
  const directory = mkdtempSync(path.join(tmpdir(), "nightly-test-order-"));
  const report = path.join(directory, "junit.xml");
  const outcomes = path.join(directory, "batches.json");
  try {
    // The runner stops itself at its own deadline.
    const child = Bun.spawn(
      [
        process.execPath,
        "run",
        "test",
        ...(seed === undefined ? [] : ["--randomize", `--seed=${seed}`]),
        "--reporter=junit",
        `--reporter-outfile=${report}`,
        batchOutcomesArgument(outcomes),
      ],
      {
        cwd: apiRoot,
        env: {
          ...process.env,
          [API_TEST_FILES_ENCODED_ENV]: encodePlanFileList(files),
          [API_TEST_LANES_ENV]: LANES,
        },
        stdin: "ignore",
        stdout: "inherit",
        stderr: "inherit",
      },
    );
    const exitCode = await child.exited;
    return {
      exitCode,
      cases: existsSync(report)
        ? parseJunitTestCases(readFileSync(report, "utf-8"))
        : [],
      batches: existsSync(outcomes)
        ? v.parse(
            batchOutcomesSchema,
            JSON.parse(readFileSync(outcomes, "utf-8")),
          )
        : undefined,
    };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
};

const gatedFiles = async () => {
  const { "test:postgres": postgres, ...others } =
    packageJson.ciGateTestRunners;
  const [needPostgres = [], ...needOther] = await Promise.all(
    [postgres, ...Object.values(others)].map(
      async ({ gate, testFileGlob }) =>
        await discoverGatedTestFiles({ apiRoot, gate, testFileGlob }),
    ),
  );
  return {
    postgres: new Set(needPostgres),
    all: new Set([...needPostgres, ...needOther.flat()]),
  };
};

const list = (title: string, items: readonly string[]): string[] =>
  items.length === 0 ? [] : [title, ...items.map((item) => `- ${item}`)];

if (import.meta.main) {
  try {
    const [reportPath, ...extra] = Bun.argv.slice(2);
    if (!reportPath || extra.length > 0) {
      throw new NightlyTestOrderError({
        message: "Usage: nightly-test-order.ts <report-json>",
      });
    }
    const night = nightOf(new Date());
    const all = listApiTestPaths(apiRoot);
    const files = testFilesOfNight(all, night);
    console.log(`Random order, seed ${night}: ${files.length} files`);
    const gated = await gatedFiles();
    const { results, changing, failing, incomplete, uncoveredFiles } =
      await checkTestOrder({
        files,
        serviceFiles: gated.all,
        seed: night,
        runTests: runApiTests,
      });
    writeFileSync(
      reportPath,
      JSON.stringify({
        results: results.map((result) => ({
          ...result,
          file: `apps/api/${result.file}`,
        })),
      } satisfies FlakeReportFile),
    );
    const withoutPostgres = uncoveredFiles.filter((file) =>
      gated.postgres.has(file),
    ).length;
    const summary = [
      coverageLine({
        night,
        selected: files.length,
        total: all.length,
        withoutPostgres,
        withoutOtherService: uncoveredFiles.length - withoutPostgres,
      }),
      ...list("Failed in only one of the two orders:", changing),
      ...list("Failed in both orders:", failing),
      ...list("Incomplete runs:", incomplete),
      ...(incomplete.length === 0 ? [] : [repeatLine(night)]),
    ].join("\n");
    console.log(summary);
    const summaryPath = process.env["GITHUB_STEP_SUMMARY"];
    if (summaryPath) {
      appendFileSync(summaryPath, `${summary}\n`);
    }
    if (changing.length > 0) {
      console.log(
        `::warning title=API test order::${changing.length} tests failed in only one of the two orders; seed ${night}.`,
      );
    }
    if (failing.length > 0 || incomplete.length > 0) {
      process.exitCode = 1;
    }
  } catch (error) {
    printError("Could not run the API tests in random order", error);
    process.exitCode = 1;
  }
}
