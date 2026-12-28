#!/usr/bin/env bun
// Names the tests on main whose usual time is more than their share of their
// own time limit. Such a test has no room for a slower runner,
// and times out in a merge group whose change never touched it. The flake gate
// holds changed tests to the same share; this covers the rest.
//
// CI logs already hold the name and time of each passed test, so nothing is
// run again.
//
//   bun scripts/slow-tests.ts [--runs <count>] [--summary <file>]
//   bun scripts/slow-tests.ts --logs <directory> [--summary <file>]
//
// Exits 1 when it names a test.

import { panic } from "better-result";
import { appendFileSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { parseArgs, stripVTControlCharacters } from "node:util";
import * as v from "valibot";

import { mapWithConcurrency } from "@stll/concurrency";
import { trackedPaths } from "@stll/scripts/src/git-tracked-paths";

import { API_TEST_TIMEOUT_MS } from "../apps/api/src/tests/test-timeouts";
import { REPOSITORY_ROOT } from "./flaky-test-quarantine";
import { SCRIPT_TEST_TIMEOUT_MS } from "./script-test-timeout";
import {
  BUN_TEST_TIMEOUT_MS,
  LIMIT_SHARE,
  limitByName,
} from "./test-time-limits";

/** A test counts only when at least this many separate runs measured it. */
export const MIN_MEASURED_RUNS = 3;
const DEFAULT_RUNS = 8;
const CONCURRENT_REQUESTS = 8;
/** Runs without test jobs are passed over, so list more than are needed. */
const LISTED_RUNS = 100;
/** No limit in use makes a faster test worth reading its source for. */
const MIN_REPORTED_MS = 500;
const TEST_JOB = /^(?:ci-tests|ci-checks|postgres-service-suites)\b/u;

export type LoggedTest = { file: string; name: string; ms: number };

const TIMESTAMP = /^\uFEFF?\d{4}-\d\d-\d\dT[\d:.]+Z /u;
const TASK = /^((?:@[\w-]+\/)?[\w.-]+:test[\w:.-]*): /u;
const FILE = /^(?:##\[group\]|::group::)?(\S+\.test\.tsx?):$/u;
const PASSED = /^\(pass\) (.*) \[([\d.]+)ms\]$/u;

/**
 * The passed tests of a job log, fast ones too: they say what is usual. Turbo starts
 * each line of a package with its task, so tasks that ran side by side keep
 * their own current file.
 */
export const loggedTests = (log: string): LoggedTest[] => {
  const files = new Map<string, string>();
  const tests: LoggedTest[] = [];
  for (const raw of log.split("\n")) {
    const line = stripVTControlCharacters(raw.replace(TIMESTAMP, "")).trimEnd();
    const task = TASK.exec(line)?.[1] ?? "";
    const text = task === "" ? line : line.slice(task.length + 2);
    const file = FILE.exec(text)?.[1];
    if (file !== undefined) {
      files.set(task, file);
      continue;
    }
    const [, name, ms] = PASSED.exec(text) ?? [];
    const current = files.get(task);
    if (name !== undefined && current !== undefined) {
      tests.push({ file: current, name, ms: Number(ms) });
    }
  }
  return tests;
};

export type MeasuredTest = { file: string; name: string; runs: number[] };

/**
 * The time of each test per run. A cached task repeats the log of the run that
 * filled the cache to the hundredth of a millisecond, so equal times are one
 * measurement. A run may hold a test twice; its faster time counts.
 */
export const measuredTests = (
  runs: readonly (readonly LoggedTest[])[],
): MeasuredTest[] => {
  const tests = new Map<string, MeasuredTest>();
  for (const run of runs) {
    const fastest = new Map<string, LoggedTest>();
    for (const test of run) {
      const key = `${test.file}\0${test.name}`;
      if (test.ms < (fastest.get(key)?.ms ?? Infinity)) {
        fastest.set(key, test);
      }
    }
    for (const [key, { file, name, ms }] of fastest) {
      const known = tests.get(key) ?? { file, name, runs: [] };
      if (!known.runs.includes(ms)) {
        known.runs.push(ms);
      }
      tests.set(key, known);
    }
  }
  return [...tests.values()];
};

/** The middle run: one slow or fast machine does not move it. */
const usualMs = (runs: readonly number[]): number =>
  runs.toSorted((a, b) => a - b).at(Math.floor((runs.length - 1) / 2)) ??
  panic("A measured test has a run");

/** The limit the CI runner of a file sets for a test that names none. */
export const runnerLimitMs = (file: string): number => {
  if (file.startsWith("apps/api/")) {
    return API_TEST_TIMEOUT_MS;
  }
  if (file.startsWith("scripts/")) {
    return SCRIPT_TEST_TIMEOUT_MS;
  }
  return file.startsWith(".oxlint-plugins/") ? 30_000 : BUN_TEST_TIMEOUT_MS;
};

export type SlowTest = {
  file: string;
  name: string;
  limitMs: number;
  runs: number[];
};

type FindSlowTestsOptions = {
  measured: readonly MeasuredTest[];
  /** Every test file of the repository. */
  files: readonly string[];
  readSource: (file: string) => string;
};

/**
 * Splits the measured tests into those usually over their share, and those over
 * their runner's share whose own limit the source does not state in a form this
 * reads. A log names a file relative to its package, so the file that declares
 * the test decides between packages that hold the same path.
 */
export const findSlowTests = ({
  measured,
  files,
  readSource,
}: FindSlowTestsOptions): { slow: SlowTest[]; unread: MeasuredTest[] } => {
  const byBasename = Map.groupBy(files, (file) => path.posix.basename(file));
  const slow: SlowTest[] = [];
  const unread: MeasuredTest[] = [];
  for (const test of measured) {
    if (test.runs.length < MIN_MEASURED_RUNS) {
      continue;
    }
    const usual = usualMs(test.runs);
    if (usual < MIN_REPORTED_MS) {
      continue;
    }
    const logged = test.file.replace(/^(?:\.{1,2}\/)+/u, "");
    // A title may hold the separator too, so the longest declared ending counts.
    const parts = test.name.split(" > ");
    const names = parts.map((_, index) => parts.slice(index).join(" > "));
    const candidates = (
      byBasename.get(path.posix.basename(logged)) ?? []
    ).filter((file) => file === logged || file.endsWith(`/${logged}`));
    const declared = candidates.flatMap((file) => {
      const runnerMs = runnerLimitMs(file);
      const source = readSource(file);
      for (const name of names) {
        const limitMs = limitByName({ file, source, name, runnerMs });
        if (limitMs !== undefined) {
          return [{ file, limitMs }];
        }
      }
      return [];
    });
    const [only, ...others] = declared;
    if (only !== undefined && others.length === 0) {
      if (usual > only.limitMs * LIMIT_SHARE) {
        slow.push({ ...only, name: test.name, runs: test.runs });
      }
    } else if (
      candidates.some((file) => usual > runnerLimitMs(file) * LIMIT_SHARE)
    ) {
      unread.push(test);
    }
  }
  const share = ({ limitMs, runs }: SlowTest) => usualMs(runs) / limitMs;
  return { slow: slow.toSorted((a, b) => share(b) - share(a)), unread };
};

const seconds = (ms: number) => (ms / 1000).toFixed(1);

export const slowTestSummary = ({
  slow,
  unread,
}: ReturnType<typeof findSlowTests>): string => {
  const rows = slow.map(({ file, name, limitMs, runs }) => {
    const sorted = runs.toSorted((a, b) => a - b);
    const times = `${seconds(sorted.at(0) ?? 0)}–${seconds(sorted.at(-1) ?? 0)}`;
    return `| \`${file}\` | ${name.replaceAll("|", "\\|")} | ${times} | ${seconds(limitMs)} | ${runs.length} |`;
  });
  return [
    "## Tests close to their time limit",
    "",
    slow.length === 0
      ? `No test usually takes more than ${LIMIT_SHARE * 100}% of its limit.`
      : [
          `These tests usually take more than ${LIMIT_SHARE * 100}% of their limit. Make them do less work, or split them.`,
          "",
          "| File | Test | Time, s | Limit, s | Runs |",
          "| --- | --- | --- | --- | --- |",
          ...rows,
        ].join("\n"),
    "",
    ...(unread.length === 0
      ? []
      : [
          `The source does not state the limit of ${unread.length} more in a form this reads:`,
          "",
          ...unread.map(
            ({ file, name, runs }) =>
              `- \`${file}\`: ${name} (${seconds(usualMs(runs))} s)`,
          ),
          "",
        ]),
  ].join("\n");
};

const gh = async (...args: string[]): Promise<string> => {
  const run = Bun.spawn(
    ["bash", path.join(REPOSITORY_ROOT, "scripts/gh-retry.sh"), ...args],
    { stdout: "pipe", stderr: "inherit" },
  );
  const [output, exitCode] = await Promise.all([
    new Response(run.stdout).text(),
    run.exited,
  ]);
  return exitCode === 0
    ? output
    : panic(`gh ${args.slice(0, 2).join(" ")} exited with ${exitCode}`);
};

const jobsSchema = v.array(v.object({ id: v.number(), name: v.string() }));
type TestJob = { run: string; id: number };

/**
 * The test jobs of the first runs that have any: a scheduled run skips its
 * suites when main has not changed since the last one.
 */
export const testJobsOfRuns = async (
  runs: readonly string[],
  count: number,
  testJobs: (run: string) => Promise<TestJob[]>,
): Promise<TestJob[]> => {
  let found: TestJob[][] = [];
  for (
    let from = 0;
    from < runs.length && found.length < count;
    from += count
  ) {
    const batch = await mapWithConcurrency({
      items: runs.slice(from, from + count),
      limit: CONCURRENT_REQUESTS,
      operation: testJobs,
    });
    found = found.concat(batch.filter((jobs) => jobs.length > 0));
  }
  return found.length < MIN_MEASURED_RUNS
    ? panic(
        `Only ${found.length} of the last ${runs.length} runs on main ran tests; ${MIN_MEASURED_RUNS} are needed`,
      )
    : found.slice(0, count).flat();
};

/** The tests of the newest green full runs on main, one list per run. */
const downloadRuns = async (count: number): Promise<LoggedTest[][]> => {
  const repository =
    process.env["GITHUB_REPOSITORY"] ?? panic("GITHUB_REPOSITORY is not set");
  const listed = await gh(
    "api",
    `repos/${repository}/actions/workflows/main-heavy.yml/runs?status=success&event=schedule&per_page=${LISTED_RUNS}`,
    "--jq",
    ".workflow_runs[].id",
  );
  const jobs = await testJobsOfRuns(
    listed.split("\n").filter((id) => id !== ""),
    count,
    async (run) => {
      const pages = await gh(
        "api",
        "--paginate",
        `repos/${repository}/actions/runs/${run}/jobs?per_page=100`,
        "--jq",
        '[.jobs[] | select(.conclusion == "success") | {id, name}] | tojson',
      );
      return pages
        .split("\n")
        .filter((page) => page !== "")
        .flatMap((page) => v.parse(jobsSchema, JSON.parse(page)))
        .filter(({ name }) =>
          // A called workflow's jobs are named "caller / job".
          TEST_JOB.test(name.split(" / ").at(-1) ?? name),
        )
        .map(({ id }) => ({ run, id }));
    },
  );
  const logs = await mapWithConcurrency({
    items: jobs,
    limit: CONCURRENT_REQUESTS,
    operation: async ({ run, id }) => ({
      run,
      tests: loggedTests(
        await gh(
          "api",
          "--allow-escape-sequences",
          `repos/${repository}/actions/jobs/${id}/logs`,
        ),
      ),
    }),
  });
  return [...Map.groupBy(logs, ({ run }) => run).values()].map((run) =>
    run.flatMap(({ tests }) => tests),
  );
};

const main = async () => {
  const { values } = parseArgs({
    options: {
      logs: { type: "string" },
      runs: { type: "string", default: String(DEFAULT_RUNS) },
      summary: { type: "string" },
    },
  });
  const count = Number(values.runs);
  if (!Number.isInteger(count) || count < MIN_MEASURED_RUNS) {
    panic(`--runs must be a whole number from ${MIN_MEASURED_RUNS}`);
  }
  const { logs } = values;
  const runs =
    logs === undefined
      ? await downloadRuns(count)
      : readdirSync(logs).map((file) =>
          loggedTests(readFileSync(path.join(logs, file), "utf-8")),
        );
  if (runs.flat().length === 0) {
    panic("The logs name no test: their format has changed");
  }
  const result = findSlowTests({
    measured: measuredTests(runs),
    files: trackedPaths(REPOSITORY_ROOT).filter((file) =>
      /\.test\.tsx?$/u.test(file),
    ),
    readSource: (file) =>
      readFileSync(path.join(REPOSITORY_ROOT, file), "utf-8"),
  });
  const summary = slowTestSummary(result);
  console.log(summary);
  if (values.summary !== undefined) {
    appendFileSync(values.summary, summary);
  }
  process.exitCode = result.slow.length === 0 ? 0 : 1;
};

if (import.meta.main) {
  await main();
}
