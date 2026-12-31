import { panic, Result, TaggedError } from "better-result";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import path from "node:path";
import * as v from "valibot";

import { pushEach } from "@stll/collections";
import { repoRelativePath } from "@stll/portable-path";
import {
  gitRenameArguments,
  parseGitChangedLines,
  parseGitRenames,
} from "@stll/scripts/src/git-renames";
import { trackedPaths } from "@stll/scripts/src/git-tracked-paths";
import {
  type JunitTestCase,
  parseJunitTestCases,
} from "@stll/scripts/src/junit-test-cases";
import {
  type ApiBatchPeak,
  OVER_MEMORY_EXIT_CODE,
  readApiBatchPeak,
} from "@stll/scripts/src/test-batch-output-markers";

import apiManifest from "../apps/api/package.json" with { type: "json" };
import { API_TEST_FILES_ENCODED_ENV } from "../apps/api/scripts/test-file-shards";
import { selectTestPaths } from "../apps/api/scripts/test-path-filters";
import { API_TEST_TIMEOUT_MS } from "../apps/api/src/tests/test-timeouts";
import {
  allApiTests,
  analyzeModule,
  selectApiTestImpact,
} from "./api-test-impact";
import {
  changedHelperFiles,
  testsReachedByHelpers,
} from "./changed-test-helpers";
import { testFailures } from "./ci-failure-digest";
import { parseBunTestScript } from "./flake-gate-command";
import { createFailureRecorder, NO_ERROR_BLOCK } from "./flake-gate-failures";
import {
  cleanupCapability,
  type FlakeCleanup,
  type FlakeProcessOutcome,
  runFlakeProcess,
  startCpuLoad,
} from "./flake-gate-process";
import {
  createRustTestListing,
  rustExactCommand,
  rustListCommand,
  type RustTarget,
  selectRustTargets,
} from "./flake-gate-rust";
import {
  FLAKE_REPORT_EVIDENCE,
  type FlakeReportFile,
} from "./flaky-test-evidence";
import { guardEnforcesFile } from "./guard-rollouts";
import {
  encodePlanFileList,
  encodePostgresTestSelection,
} from "./plan-output-codec";
import { SCRIPT_TEST_TIMEOUT_MS } from "./script-test-timeout";
import {
  BUN_TEST_TIMEOUT_MS,
  LIMIT_SHARE,
  passedTestTimes,
  slowChangedTests,
  type SlowTest,
  type TestTime,
} from "./test-time-limits";

export const REPEATS = 5;
export const MAX_REPEATED_TEST_FILES = 10;
export const BUDGET_MS = 5 * 60 * 1000;
/**
 * A repeat that the budget ends is a hang, and fails, once it has run this many
 * times its file's first run. Ended sooner it says nothing about the test: it
 * is inconclusive.
 */
const HANG_FACTOR = 3;
/** Every core also runs a busy process then, so a trial takes about twice as long. */
const HANG_FACTOR_UNDER_LOAD = 2 * HANG_FACTOR;
/** Digits only: an epoch-millisecond instant handed over by the CI job. */
const EPOCH_MS = /^\d{1,16}$/u;
/**
 * How long after the test job's clock the repeats may still run. The job's
 * runner step records the clock (`CI_T0`) after setup; 21 minutes from it
 * stays inside the job's 25-minute timeout with room for the uploads that
 * follow the repeats.
 */
export const JOB_REPEAT_WINDOW_MS = 21 * 60 * 1000;
/**
 * The gate's budget: its own cap, or less when the job that runs it must end
 * sooner. `clock` is the epoch millisecond the test job's clock started
 * (`CI_T0`); without one the cap applies unchanged.
 */
export const gateBudgetMs = (
  clock: string | undefined,
  nowEpochMs: number,
): number => {
  if (clock === undefined || clock === "") {
    return BUDGET_MS;
  }
  if (!EPOCH_MS.test(clock)) {
    panic(`CI_T0 is not an epoch millisecond: ${clock}`);
  }
  const deadline = Number(clock) + JOB_REPEAT_WINDOW_MS;
  return Math.min(BUDGET_MS, Math.max(0, deadline - nowEpochMs));
};
const root = path.resolve(import.meta.dir, "..");
const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$/u;
const LINT_FIXTURE_DIRECTORY = ".oxlint-plugins/__fixtures__/";
const manifestSchema = v.object({
  scripts: v.optional(v.record(v.string(), v.string()), {}),
});

class FlakeGateError extends TaggedError("FlakeGateError")<{
  message: string;
}> {}

type TrialTarget = {
  file: string;
  /** The changed helper that brought in a file the change does not touch. */
  reachedBy?: string | undefined;
  cwd: string;
  env: Record<string, string>;
};
export type Target =
  | (TrialTarget & {
      runner: "bun" | "api" | "postgres" | "web";
      command: string[];
    })
  | (TrialTarget & RustTarget & { runner: "rust" });
export type Skipped = { file: string; reason: string };
type SelectOptions = {
  root: string;
  changed: readonly string[];
  hasDb: boolean;
  apiImpact?: typeof selectApiTestImpact;
};

const packageTestIgnores = (flags: readonly string[], file: string) => {
  const ignored = flags.flatMap((flag, index) => {
    if (flag === "--path-ignore-patterns") {
      const pattern = flags.at(index + 1);
      return pattern === undefined ? [] : [pattern];
    }
    return flag.startsWith("--path-ignore-patterns=")
      ? [flag.slice("--path-ignore-patterns=".length)]
      : [];
  });
  return ignored.some((pattern) => new Bun.Glob(pattern).match(file));
};

const isExcludedByPackageTestScript = (
  flags: readonly string[],
  filters: readonly string[],
  packageRelative: string,
): boolean => {
  if (
    filters.length > 0 &&
    !filters.some(
      (filter) =>
        packageRelative === filter || packageRelative.startsWith(`${filter}/`),
    )
  ) {
    return true;
  }
  return packageTestIgnores(flags, packageRelative);
};

export const selectTargets = ({
  root: repo,
  changed,
  hasDb,
  apiImpact = selectApiTestImpact,
}: SelectOptions) => {
  const skipped: Skipped[] = [];
  const targets: Target[] = [];
  let candidates = changed.filter((file) => TEST_FILE.test(file));
  // The gate repeats changed tests only; API impact must never widen it to unchanged suites.
  if (candidates.some((file) => file.startsWith("apps/api/"))) {
    const impact = apiImpact({ root: repo, changed });
    const selected =
      impact.mode === "selected"
        ? selectTestPaths(
            impact.files,
            candidates
              .filter((file) => file.startsWith("apps/api/"))
              .map((file) => file.slice("apps/api/".length)),
          )
        : null;
    candidates = candidates.filter(
      (file) =>
        !file.startsWith("apps/api/") ||
        impact.mode !== "selected" ||
        selected?.has(file.slice("apps/api/".length)),
    );
  }
  for (const file of [...new Set(candidates)].toSorted()) {
    const absolute = path.join(repo, file);
    if (!existsSync(absolute)) {
      skipped.push({ file, reason: "deleted" });
      continue;
    }
    // A lint fixture takes a test file's name so test-file rules reach it;
    // scripts/lint-oxlint-fixtures.sh lints it and nothing ever runs it.
    if (file.startsWith(LINT_FIXTURE_DIRECTORY)) {
      skipped.push({ file, reason: "lint fixture: linted, never run" });
      continue;
    }
    const source = readFileSync(absolute, "utf-8");
    if (
      analyzeModule(file, source).imports.some(({ path: specifier }) =>
        ["@playwright/test", "playwright/test"].includes(specifier),
      ) ||
      (/(?:^|\/)e2e\//u.test(file) && file.includes(".spec."))
    ) {
      skipped.push({ file, reason: "Playwright: not gated in v1" });
      continue;
    }
    // API tests can use embedded PGlite even with a .postgres.test.ts name.
    // The API manifest identifies the suites that need an external service.
    const apiTest = file.startsWith("apps/api/");
    if (
      !hasDb &&
      !apiTest &&
      /\.(?:db|postgres)\.(?:test|spec)\./u.test(file)
    ) {
      skipped.push({ file, reason: "not gated (needs DB)" });
      continue;
    }
    let cwd = path.dirname(absolute);
    while (cwd !== repo && !existsSync(path.join(cwd, "package.json"))) {
      cwd = path.dirname(cwd);
    }
    const manifest = v.parse(
      manifestSchema,
      JSON.parse(readFileSync(path.join(cwd, "package.json"), "utf-8")),
    );
    const script = manifest.scripts["test:bun"] ? "test:bun" : "test";
    let env: Record<string, string> = {};
    if (apiTest) {
      const relative = file.slice("apps/api/".length);
      const gated = Object.entries(apiManifest.ciGateTestRunners).filter(
        ([, config]) => source.includes(config.gate),
      );
      const gate = gated.at(0);
      if (gated.length > 1 || (gate && gate[0] !== "test:postgres")) {
        skipped.push({ file, reason: "needs a dedicated service runner" });
        continue;
      }
      if (!hasDb && gate) {
        skipped.push({ file, reason: "not gated (needs DB)" });
        continue;
      }
      let runner: "api" | "postgres" = "api";
      let runnerScript = "scripts/run-tests.ts";
      if (gate) {
        runner = "postgres";
        runnerScript = gate[1].runner;
        env = {
          [gate[1].gate]: gate[1].gateValue,
          CI_POSTGRES_TEST_SELECTION_ENCODED: encodePostgresTestSelection({
            mode: "selected",
            files: [relative],
          }),
          CI_POSTGRES_TEST_SHARD: "",
        };
      } else {
        env = {
          [API_TEST_FILES_ENCODED_ENV]: encodePlanFileList([relative]),
          API_TEST_SHARD: "",
        };
      }
      // CI generates prerequisites once; the API entry retains its own preloads,
      // batching, service setup, and exact selection instead of parsing shell scripts.
      targets.push({
        file,
        cwd,
        command: [process.execPath, runnerScript, `./${relative}`],
        env,
        runner,
      });
      continue;
    }
    if (cwd === path.join(repo, "apps/web")) {
      targets.push({
        file,
        cwd,
        command: [
          process.execPath,
          "scripts/run-tests.ts",
          `./${repoRelativePath(cwd, absolute)}`,
        ],
        env,
        runner: "web",
      });
      continue;
    }
    const parsed =
      cwd === repo
        ? {
            type: "supported" as const,
            flags: ["--timeout", String(SCRIPT_TEST_TIMEOUT_MS)],
            filters: [],
          }
        : parseBunTestScript(manifest.scripts[script] ?? "");
    if (parsed.type === "unsupported") {
      skipped.push({
        file,
        reason: `not gated (unsupported test script: ${parsed.reason})`,
      });
      continue;
    }
    const packageRelative = repoRelativePath(cwd, absolute);
    if (
      isExcludedByPackageTestScript(
        parsed.flags,
        parsed.filters,
        packageRelative,
      )
    ) {
      skipped.push({
        file,
        reason: "not gated (excluded by package test script)",
      });
      continue;
    }
    targets.push({
      file,
      cwd,
      command: [
        process.execPath,
        "test",
        ...parsed.flags,
        `./${repoRelativePath(cwd, absolute)}`,
      ],
      env,
      runner: "bun",
    });
  }
  const rust = selectRustTargets(repo, changed);
  for (const target of rust.targets) {
    targets.push({
      file: target.file,
      cwd: target.cwd,
      crate: target.crate,
      module: target.module,
      env: {},
      runner: "rust",
    });
  }
  pushEach(skipped, rust.unsupported);
  return { targets, skipped };
};

type Measured = { file: string; durationMs: number };
/** Probe cost is already spent. Allocate remaining work fastest first; slow files lose repeats first. */
export const planRepeats = (
  measured: readonly Measured[],
  remainingMs: number,
) => {
  const repeats = new Map(measured.map(({ file }) => [file, 1]));
  let remaining = Math.max(0, remainingMs);
  for (const { file, durationMs } of measured.toSorted(
    (a, b) => a.durationMs - b.durationMs,
  )) {
    if (!Number.isFinite(durationMs) || durationMs <= 0) {
      panic("Expected positive finite duration");
    }
    const extra = Math.min(REPEATS - 1, Math.floor(remaining / durationMs));
    repeats.set(file, 1 + extra);
    remaining -= extra * durationMs;
  }
  return repeats;
};

export type Measurement = {
  file: string;
  runs: number;
  failures: number;
  failedIterations: number[];
  /** The failed iterations as trials, so that each can be run again. */
  failedTrials?: (Trial & { iteration: number })[];
  /** How many runs say how long the file takes. */
  timedRuns?: number;
  /**
   * How many runs say how each test of the file ended. `failedTests` counts
   * within these, so that no other run reads as a pass.
   */
  judgedRuns?: number;
  /** Failed trials the change is not shown to bring: reported, not failed. */
  notBrought?: NotBroughtTrial[];
  /** The changed helper that brought in a file this change did not touch. */
  reachedBy?: string;
  // Trials each Bun test failed in, by full test name: a test that failed in
  // some trials and passed in others is a same-head flake for the quarantine
  // history (scripts/flaky-test-history.ts).
  failedTests: Record<string, number>;
  // The first assertion or error line each failing test printed, and the
  // exit status of a failing trial that named no test, so a red gate says
  // what failed without the trial output.
  failureDetails?: Record<string, string>;
  unnamedFailureStatus?: number;
  durationMs: number;
  planned: number;
  // The repeat the budget ended before it could be judged, and how long it
  // ran. It counts neither as a run nor as a failure.
  inconclusive?: { iteration: number; ranMs: number };
  // Changed tests that took more than their share of the limit in every run.
  slowTests?: SlowTest[];
  /** The highest peak of a run that made one pass of the file. */
  onePassPeakMb?: number;
  /** One pass went over its budget and every test passed: a failure. */
  onePassOverMemory?: ApiBatchPeak;
  /** Two passes in one process went over the budget for one: reported only. */
  twoPassesOverMemory?: ApiBatchPeak;
};
/** Why a failed trial of a file that a helper brought in does not count. */
type Excuse =
  /** The same tests fail with the helpers of the merge base. */
  | { type: "fails-before" }
  /** Out of time under load, in the first week of that trial. */
  | { type: "limit-under-load" }
  | { type: "not-compared"; reason: string };
type NotBroughtTrial = Trial & {
  iteration: number;
  tests: readonly string[];
  excuse: Excuse;
};
const excuseText = (excuse: Excuse): string => {
  switch (excuse.type) {
    case "fails-before":
      return "it fails with the helpers of the merge base too";
    case "limit-under-load":
      return "out of time under load, in a file this change does not touch";
    case "not-compared":
      return `not compared with the merge base: ${excuse.reason}`;
    default:
      excuse satisfies never;
      return panic("Unknown excuse");
  }
};
export type Report = {
  cleanup: FlakeCleanup;
  results: Measurement[];
  skipped: Skipped[];
  errors: string[];
  elapsedMs: number;
  /** The budget this run had; absent means the default cap. */
  budgetMs?: number;
  /** The seed of each file's first run; the next runs count up from it. */
  firstSeed?: number;
  hasLoad?: boolean;
};
export const hasFailedTests = ({ results }: Report): boolean =>
  results.some(({ failedTests }) => Object.keys(failedTests).length > 0);

const NEVER_REPEATED_IN_PROCESS = "never run twice in one process";
/** A changed Bun file the gate did not run missed the in-process check too. */
const skippedCoverage = ({ file, reason }: Skipped) =>
  reason.startsWith("not gated") && !file.endsWith(".rs")
    ? `${reason}; ${NEVER_REPEATED_IN_PROCESS}`
    : reason;
const markdown = (value: string) =>
  value
    .replaceAll("|", "\\|")
    .replaceAll(/\r?\n/gu, " ")
    .replaceAll("`", "\\`");
const coverage = (measurement: Measurement) => {
  const {
    file,
    runs,
    timedRuns = runs,
    planned,
    failedIterations,
    durationMs,
    inconclusive,
    reachedBy,
  } = measurement;
  const notes: string[] = [];
  if (failedIterations.length > 0) {
    notes.push(`failed iterations ${failedIterations.join(", ")}`);
  }
  if (reachedBy !== undefined) {
    notes.push(`imports the changed ${reachedBy}`);
  }
  if (inconclusive !== undefined) {
    // Rounded down, so it never reads as the factor that would have failed.
    const times = Math.floor((10 * inconclusive.ranMs) / durationMs) / 10;
    notes.push(
      `iteration ${inconclusive.iteration} inconclusive (cut by the budget at ${times.toFixed(1)} times the first run)`,
    );
  } else if (runs < planned) {
    notes.push("stopped before the plan (cost cap)");
  }
  if (planned < REPEATS) {
    notes.push("reduced repeats (cost cap)");
  }
  if (isDomTestFile(file)) {
    notes.push(`${NEVER_REPEATED_IN_PROCESS} (DOM file)`);
  }
  if (timedRuns < 2 && !file.endsWith(".rs")) {
    notes.push("time limits not checked (one run)");
  }
  const near = nearLimit(measurement).length;
  if (near > 0) {
    notes.push(`${near} test${near === 1 ? "" : "s"} near the time limit`);
  }
  return notes.length === 0 ? "full" : notes.join("; ");
};
const slowTestMessage = (file: string, { name, ms, limitMs }: SlowTest) => {
  const took = `${file} › ${name} took at least ${ms} ms in every run`;
  return limitMs === undefined
    ? `${took}; its limit was not checked, because the file does not state it as a number or a top-level constant`
    : `${took}, over ${LIMIT_SHARE * 100}% of its ${limitMs} ms limit; make it faster, split it, or give it a limit that fits its work with a \`// timeout: <reason>\` comment`;
};
/** A slow test fails the gate only against a limit the gate could read. */
const nearLimit = ({ slowTests = [] }: Measurement) =>
  slowTests.filter(({ limitMs }) => limitMs !== undefined);

const TRIAL_NAMES = {
  "repeated-in-process": "two passes in one process",
  shuffled: "a shuffled run",
  "late-react-work": "a run with React's work late",
  "under-load": "a run on a busy machine",
} as const satisfies Record<TrialKind, string>;

/** Growth from one pass to two is how memory kept between passes shows. */
const memoryMessage = ({
  file,
  onePassPeakMb,
  twoPassesOverMemory,
}: Measurement): string[] => {
  if (twoPassesOverMemory === undefined) {
    return [];
  }
  const { peakMb, budgetMb } = twoPassesOverMemory;
  return [
    `${file} peaked at ${peakMb} MB in ${TRIAL_NAMES["repeated-in-process"]}, over the ${budgetMb} MB budget for one pass; ` +
      `${onePassPeakMb === undefined ? "no run made one pass" : `one pass peaked at ${onePassPeakMb} MB`}. ` +
      "Reported only: check what the file keeps between passes",
  ];
};

/** A trial in words, with what it takes to run it again. */
const describeTrial = (file: string, { kind, seed }: Trial) => {
  if (!file.endsWith(".rs")) {
    return `${TRIAL_NAMES[kind]}, seed ${seed}`;
  }
  // Rust tests run in serial order and take no seed.
  return kind === "under-load" ? TRIAL_NAMES[kind] : "a run in serial order";
};

export const renderReport = (report: Report) =>
  [
    "## Changed-test flake gate (report only by default)",
    "",
    `Target: ${REPEATS} runs (Bun: seeded shuffle from ${String(report.firstSeed ?? 1)}, the first run twice in one process, or for DOM files one run with React's work late; one run ${report.hasLoad === true ? "on a busy machine" : "under load only on GitHub"}; Rust: serial order). Budget: ${((report.budgetMs ?? BUDGET_MS) / 60_000).toFixed(2)} test-minutes, including probes. Used: ${(report.elapsedMs / 60_000).toFixed(2)} minutes.`,
    "Failures include persistent failures and runner errors; they require investigation before being called flakes.",
    `A repeat the budget ends fails as a hang from ${HANG_FACTOR} times its file's first run; ended sooner it is inconclusive.`,
    report.cleanup.note,
    "",
    "| Test | Planned | Runs | Failures | Coverage |",
    "| --- | ---: | ---: | ---: | --- |",
    ...report.results.map(
      (result) =>
        `| ${markdown(result.file)} | ${result.planned} | ${result.runs} | ${result.failures} | ${coverage(result)} |`,
    ),
    ...report.skipped.map(
      (skipped) =>
        `| ${markdown(skipped.file)} | 0 | 0 | 0 | ${markdown(skippedCoverage(skipped))} |`,
    ),
    ...report.results.flatMap(
      ({
        file,
        failures,
        failureDetails = {},
        onePassOverMemory,
        unnamedFailureStatus,
      }) => {
        if (failures === 0) {
          return [];
        }
        const named = Object.entries(failureDetails).map(
          ([name, detail]) =>
            `- \`${markdown(file)}\` › ${markdown(name)}: ${markdown(detail)}`,
        );
        if (onePassOverMemory !== undefined) {
          named.push(
            `- \`${markdown(file)}\`: every test passed, but one pass of the file peaked at ${onePassOverMemory.peakMb} MB, over its ${onePassOverMemory.budgetMb} MB budget (docs/test-memory.md)`,
          );
        }
        return unnamedFailureStatus === undefined
          ? named
          : [
              ...named,
              `- \`${markdown(file)}\`: a trial failed with exit status ${String(unnamedFailureStatus)} and named no test; rerun the file to see its output`,
            ];
      },
    ),
    ...report.results.flatMap(({ file, failedTrials = [] }) =>
      failedTrials.map(
        ({ iteration, ...trial }) =>
          `- \`${markdown(file)}\`: iteration ${iteration} was ${describeTrial(file, trial)}`,
      ),
    ),
    ...report.results.flatMap(({ file, notBrought = [] }) =>
      notBrought.map(
        ({ tests, excuse, ...trial }) =>
          `- \`${markdown(file)}\` › ${markdown(tests.join(", ") || "no test named")} failed in ${describeTrial(file, trial)} (reported only: ${markdown(excuseText(excuse))})`,
      ),
    ),
    ...report.results.flatMap(({ file, slowTests = [] }) =>
      slowTests.map((test) => `- ${markdown(slowTestMessage(file, test))}`),
    ),
    ...report.results.flatMap((result) =>
      memoryMessage(result).map((message) => `- ${markdown(message)}`),
    ),
    ...report.errors.map((error) => `\nRunner error: ${markdown(error)}`),
    "",
  ].join("\n");
export const reportExitCode = (report: Report, blocking: boolean) =>
  blocking &&
  (report.errors.length > 0 ||
    report.results.some(
      (result) => result.failures > 0 || nearLimit(result).length > 0,
    ))
    ? 1
    : 0;
export const annotationData = (value: string) =>
  value.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");
export const annotationProperty = (value: string) =>
  annotationData(value).replaceAll(",", "%2C").replaceAll(":", "%3A");

/** One workflow error annotation per failed file; the file name is escaped in both the property and the message. */
export const failureAnnotation = ({
  file,
  failedIterations,
  failedTrials = [],
}: Pick<Measurement, "failedIterations" | "failedTrials" | "file">) => {
  const failures = failedIterations.map((iteration) => {
    const trial = failedTrials.find((failed) => failed.iteration === iteration);
    return trial === undefined
      ? String(iteration)
      : `${iteration} (${describeTrial(file, trial)})`;
  });
  return `::error file=${annotationProperty(file)}::${annotationData(
    `${file} failed iteration${failures.length === 1 ? "" : "s"} ${failures.join(", ")}`,
  )}`;
};

type RunOptions = {
  target: Target;
  trial: Trial;
  timeoutMs: number;
  onFailureOutput?: ((output: string) => void) | undefined;
  /** The trial was ended at its deadline; it did not exit by itself. */
  onDeadline?: (() => void) | undefined;
};
export type RunOutcome =
  | {
      type: "executed";
      passed: boolean;
      status: number;
      ranTests: boolean;
      failedTests: readonly string[];
      failureDetails?: readonly { name: string; detail: string }[];
      /** The failed tests of Bun's own report, none when it left no report.
       *  Unlike the output it holds nothing that a test printed. */
      reportedFailures?: readonly string[];
      /** More tests failed than `failedTests` names. */
      hasMoreFailures?: boolean;
      /** The report says that every failure was a test out of time. */
      onlyRanOutOfTime?: boolean;
      /** The peak memory the API runner reported, and its budget for one pass. */
      memory?: ApiBatchPeak | undefined;
      /** Set when every test passed and nothing but that peak failed the run. */
      onlyOverMemory?: ApiBatchPeak | undefined;
      /** The report's test times; absent when the trial left none. */
      passedTests?: readonly TestTime[] | undefined;
    }
  | { type: "no-tests"; reason: string };

type BunTarget = Extract<
  Target,
  { runner: "bun" | "api" | "postgres" | "web" }
>;

/**
 * What a trial changes about the run. A test that passes all of them does not
 * depend on the order of its file, on what it left behind, on how soon React
 * runs an effect, or on a machine with nothing else to do.
 */
export type TrialKind =
  /**
   * The file twice in one process: a test that leaves shared state behind
   * passes alone and fails the second time.
   */
  | "repeated-in-process"
  | "shuffled"
  /** React's scheduled work runs late (`delayReactWork`). */
  | "late-react-work"
  /** Every core also runs a busy process. */
  | "under-load";

const isDomTestFile = (file: string) => /\.dom\.test\.tsx?$/u.test(file);

/**
 * The trials of a file in the order they run, so that a tight budget drops the
 * plain shuffles first. DOM files set up their document once per process and
 * remove it at the end, so they are never repeated in one. Load is for a
 * machine nobody else works on.
 */
export const trialKinds = (
  { file, runner }: Pick<Target, "file" | "runner">,
  { hasLoad }: { hasLoad: boolean },
): readonly TrialKind[] => {
  const kinds: TrialKind[] = [];
  if (runner === "rust") {
    kinds.push("shuffled");
  } else if (isDomTestFile(file)) {
    kinds.push("shuffled", "late-react-work");
  } else {
    kinds.push("repeated-in-process", "shuffled");
  }
  if (hasLoad) {
    kinds.push("under-load");
  }
  while (kinds.length < REPEATS) {
    kinds.push("shuffled");
  }
  return kinds;
};

const LATE_REACT_WORK_PRELOAD = path.join(
  root,
  "packages/property-testing/src/late-react-work-preload.ts",
);

type Trial = { kind: TrialKind; seed: number };

export const trialCommand = (target: BunTarget, { kind, seed }: Trial) => [
  ...target.command,
  ...(kind === "late-react-work"
    ? [`--preload=${LATE_REACT_WORK_PRELOAD}`]
    : []),
  `--rerun-each=${kind === "repeated-in-process" ? 2 : 1}`,
  "--randomize",
  `--seed=${seed}`,
];

/** A trial that changes how fast the file runs says nothing about its limits. */
const isTimed = (kind: TrialKind) =>
  kind === "repeated-in-process" || kind === "shuffled";

/** Seeds any 32-bit runner takes; the same commit draws the same ones. */
export const firstSeedOf = (commit: string): number =>
  /^[\da-f]{7,}$/u.test(commit)
    ? Number.parseInt(commit.slice(0, 7), 16)
    : panic(`Not a commit: ${commit}`);

type OnlyOverMemoryOptions = {
  cases: readonly JunitTestCase[] | undefined;
  memory: ApiBatchPeak | undefined;
  status: number;
};

/**
 * The runner's status counts only with a peak and a report that agree. The
 * printed output does not: a passing test may print a failure line.
 */
const onlyOverMemory = ({
  cases = [],
  memory,
  status,
}: OnlyOverMemoryOptions): ApiBatchPeak | undefined =>
  status === OVER_MEMORY_EXIT_CODE &&
  memory !== undefined &&
  memory.peakMb > memory.budgetMb &&
  cases.some(({ skipped }) => !skipped) &&
  cases.every(({ failure }) => failure === undefined)
    ? memory
    : undefined;

type ExecutionOutcomeOptions = {
  runner: Target["runner"];
  /** The tests in the trial's report; Rust trials and lost reports have none. */
  cases?: readonly JunitTestCase[] | undefined;
  kind: TrialKind;
  outcome: FlakeProcessOutcome;
  /** Each failed test's error, read from all of the trial's output. */
  errors?: ReadonlyMap<string, string>;
} & Pick<RunOptions, "onDeadline" | "onFailureOutput">;

const executionOutcome = ({
  runner,
  cases,
  kind,
  outcome,
  errors = new Map(),
  onFailureOutput,
  onDeadline,
}: ExecutionOutcomeOptions): Extract<RunOutcome, { type: "executed" }> => {
  if (outcome.type === "timeout") {
    onDeadline?.();
    onFailureOutput?.(
      "Trial deadline expired; no completed output is available.",
    );
    return {
      type: "executed",
      passed: false,
      status: 124,
      ranTests: false,
      failedTests: [],
    };
  }
  const output = `${outcome.stdout}\n${outcome.stderr}`;
  let ranTests: boolean;
  let failedTests: readonly string[];
  let failureDetails: { name: string; detail: string }[] = [];
  switch (runner) {
    case "bun":
    case "api":
    case "postgres":
    case "web": {
      ranTests = /\b[1-9]\d* (?:pass|fail)\b/u.test(output);
      // The outcome holds only the end of the output, so a failure that more
      // than that followed is known from its recorded error alone.
      const listed = testFailures(output.split("\n"));
      const listedNames = new Set(listed.map(({ name }) => name));
      const unlisted = [...errors.keys()]
        .filter((name) => !listedNames.has(name))
        .map((name) => ({ name, detail: [] }));
      failedTests = [...listedNames.union(errors)];
      failureDetails = [...listed, ...unlisted].map(({ name, detail }) => ({
        name,
        detail:
          errors.get(name) ||
          (detail.find((line) => /\berror\b|Expected|Received/u.test(line)) ??
            detail.at(0) ??
            NO_ERROR_BLOCK),
      }));
      break;
    }
    case "rust":
      ranTests = /test result:.*\b[1-9]\d* (?:passed|failed)/u.test(output);
      failedTests = [];
      break;
    default:
      runner satisfies never;
      return panic("Unknown flake trial output");
  }
  const memory =
    runner === "api" ? readApiBatchPeak(outcome.stdout) : undefined;
  const overMemory = onlyOverMemory({
    cases,
    memory,
    status: outcome.status,
  });
  // The memory budget is for one pass of a file, and two passes in one process
  // hold more. The other trials make one pass each and stay within it.
  const passed =
    ranTests &&
    (outcome.status === 0 ||
      (kind === "repeated-in-process" && overMemory !== undefined));
  if (!passed) {
    onFailureOutput?.(output);
  }
  return {
    type: "executed",
    passed,
    status: outcome.status,
    ranTests,
    failedTests,
    memory,
    onlyOverMemory: overMemory,
    ...(runner === "rust" ? {} : { failureDetails }),
  };
};

// Records what a failing trial reported: the first line per failing test,
// or the exit status when it named none.
const recordFailure = (
  result: Measurement,
  outcome: Extract<RunOutcome, { type: "executed" }>,
) => {
  if (outcome.passed) {
    return;
  }
  if (outcome.onlyOverMemory !== undefined) {
    if (
      outcome.onlyOverMemory.peakMb > (result.onePassOverMemory?.peakMb ?? 0)
    ) {
      result.onePassOverMemory = outcome.onlyOverMemory;
    }
    return;
  }
  // Names without details (a runner that reports no detail lines) still
  // name the failure.
  const details =
    outcome.failureDetails ??
    outcome.failedTests.map((name) => ({ name, detail: NO_ERROR_BLOCK }));
  if (details.length === 0) {
    result.unnamedFailureStatus = outcome.status;
    return;
  }
  // The first trial's line wins: later trials repeat the same failure.
  result.failureDetails = {
    ...Object.fromEntries(
      [...Map.groupBy(details, ({ name }) => name)].map(([name, failures]) => [
        name,
        [...new Set(failures.map(({ detail }) => detail))].join("; "),
      ]),
    ),
    ...result.failureDetails,
  };
};

type ExecutedOutcome = Extract<RunOutcome, { type: "executed" }>;

const failedCases = (cases: readonly JunitTestCase[]) =>
  cases
    .filter(({ failure }) => failure !== undefined)
    // As Bun prints it with the result.
    .map(({ scopes, name, failure }) => ({
      name: [...scopes, name].join(" > "),
      failure,
    }));

/**
 * Whether the run failed only for tests that ran out of time. The runner's own
 * report decides, test by test; a failure that it does not hold is another one.
 */
const onlyRanOutOfTime = (
  failed: ReturnType<typeof failedCases>,
  { failureDetails = [], hasMoreFailures = false, passed }: ExecutedOutcome,
) => {
  const reported = new Set(failed.map(({ name }) => name));
  return (
    !passed &&
    !hasMoreFailures &&
    failed.length > 0 &&
    failed.length === failureDetails.length &&
    failureDetails.every(({ name }) => reported.has(name)) &&
    failed.every(({ failure }) => failure === "timeout")
  );
};

/** Bun's summary of a clean run that skipped tests and ran none. */
const skipsEveryBunTest = (outcome: FlakeProcessOutcome) => {
  if (outcome.type === "timeout" || outcome.status !== 0) {
    return false;
  }
  const lines = `${outcome.stdout}\n${outcome.stderr}`
    .split("\n")
    .map((line) => line.trim());
  return (
    lines.includes("0 pass") &&
    lines.includes("0 fail") &&
    lines.some((line) => /^[1-9]\d* skip$/u.test(line))
  );
};

export const runOnce = async (options: RunOptions): Promise<RunOutcome> => {
  if (options.trial.kind !== "under-load") {
    return await runTrial(options);
  }
  const load = await startCpuLoad({
    processes: availableParallelism(),
    limitMs: options.timeoutMs,
  });
  try {
    return await runTrial(options);
  } finally {
    await load.stop();
  }
};

const runTrial = async ({
  target,
  trial,
  timeoutMs,
  onFailureOutput,
  onDeadline,
}: RunOptions): Promise<RunOutcome> => {
  const deadline = performance.now() + timeoutMs;
  switch (target.runner) {
    case "bun":
    case "api":
    case "postgres":
    case "web": {
      // Fresh invocations reset setup and shuffle the entire file for each trial.
      // The report names each test's line and time; the output may hold
      // anything a test prints.
      const directory = mkdtempSync(path.join(tmpdir(), "flake-gate-"));
      const reportPath = path.join(directory, "junit.xml");
      const stdout = createFailureRecorder();
      const stderr = createFailureRecorder();
      let outcome: FlakeProcessOutcome;
      let cases: readonly JunitTestCase[] | undefined;
      try {
        outcome = await runFlakeProcess({
          command: [
            ...trialCommand(target, trial),
            "--reporter=junit",
            `--reporter-outfile=${reportPath}`,
          ],
          cwd: target.cwd,
          env: target.env,
          deadline,
          onText: { stdout: stdout.acceptText, stderr: stderr.acceptText },
        });
        cases = existsSync(reportPath)
          ? parseJunitTestCases(readFileSync(reportPath, "utf-8"))
          : undefined;
      } finally {
        rmSync(directory, { force: true, recursive: true });
      }
      // As with Rust's ignored tests, a file whose every test is skipped on
      // this runner (its prerequisites are absent) has nothing to repeat.
      if (skipsEveryBunTest(outcome)) {
        return {
          type: "no-tests",
          reason: "not gated (every test is skipped on this runner)",
        };
      }
      const reported = failedCases(cases ?? []);
      const execution: ExecutedOutcome = {
        ...executionOutcome({
          runner: target.runner,
          cases,
          kind: trial.kind,
          outcome,
          // Bun reports results on stderr.
          errors: new Map([...stdout.failures, ...stderr.failures]),
          onFailureOutput,
          onDeadline,
        }),
        reportedFailures: reported.map(({ name }) => name),
        hasMoreFailures: stdout.hasMoreFailures() || stderr.hasMoreFailures(),
      };
      return {
        ...execution,
        onlyRanOutOfTime: onlyRanOutOfTime(reported, execution),
        passedTests: cases === undefined ? undefined : passedTestTimes(cases),
      };
    }
    case "rust": {
      const listing = createRustTestListing(target.module);
      const discovery = await runFlakeProcess({
        command: rustListCommand(target),
        cwd: target.cwd,
        env: target.env,
        deadline,
        onStdoutLine: listing.acceptLine,
      });
      if (discovery.type === "timeout" || discovery.status !== 0) {
        return executionOutcome({
          runner: "rust",
          kind: trial.kind,
          outcome: discovery,
          onFailureOutput,
          onDeadline,
        });
      }
      const batches = listing.batches();
      if (batches.length === 0) {
        return {
          type: "no-tests",
          reason: `not gated (no tests in module ${target.module || "<crate>"})`,
        };
      }
      let ranTests = false;
      for (const names of batches) {
        const completed = await runFlakeProcess({
          command: rustExactCommand({ crate: target.crate, names }),
          cwd: target.cwd,
          env: target.env,
          deadline,
        });
        if (completed.type === "completed" && completed.status === 0) {
          const ignored =
            /^test result: ok\. 0 passed; 0 failed; (?<count>[1-9]\d*) ignored;/mu.exec(
              `${completed.stdout}\n${completed.stderr}`,
            );
          // Only a positive ignored count covering this entire exact batch proves a skip.
          if (Number(ignored?.groups?.["count"]) === names.length) {
            continue;
          }
        }
        const execution = executionOutcome({
          runner: "rust",
          kind: trial.kind,
          outcome: completed,
          onFailureOutput,
          onDeadline,
        });
        // Once listing selected names, zero execution without ignored evidence is a failure.
        if (!execution.passed) {
          return execution;
        }
        ranTests = true;
      }
      return ranTests
        ? {
            type: "executed",
            passed: true,
            status: 0,
            ranTests: true,
            failedTests: [],
          }
        : {
            type: "no-tests",
            reason: `not gated (all tests in module ${target.module || "<crate>"} are ignored)`,
          };
    }
    default:
      target satisfies never;
      return panic("Unknown flake trial runner");
  }
};

/** The limit a runner sets for a test that names none. */
const runnerLimitMs = (target: BunTarget): number => {
  if (target.runner === "api" || target.runner === "postgres") {
    return API_TEST_TIMEOUT_MS;
  }
  const flag = target.command.findIndex((part) =>
    /^--timeout(?:=|$)/u.test(part),
  );
  if (flag === -1) {
    return BUN_TEST_TIMEOUT_MS;
  }
  const value =
    target.command[flag]?.split("=").at(1) ?? target.command.at(flag + 1);
  return value !== undefined && /^\d+$/u.test(value)
    ? Number(value)
    : panic(`Unreadable test timeout: ${target.command.join(" ")}`);
};

/** Reads a test file as it is now, and as it was before the change. */
export type ReadTestSource = (
  file: string,
) => Promise<{ source: string; base: string | undefined }>;

type CheckTimeLimitsOptions = {
  report: Report;
  targets: readonly Target[];
  /** The test times each passing run of a file reported. */
  times: ReadonlyMap<string, readonly (readonly TestTime[] | undefined)[]>;
  readSource: ReadTestSource;
};

/** Holds each repeated file's changed tests to their limits. */
const checkTimeLimits = async ({
  report,
  targets,
  times,
  readSource,
}: CheckTimeLimitsOptions) => {
  for (const result of report.results) {
    const target = targets.find(({ file }) => file === result.file);
    const passed = times.get(result.file) ?? [];
    if (!target || target.runner === "rust" || passed.length < 2) {
      continue;
    }
    const runs = passed.filter((tests) => tests !== undefined);
    if (runs.length < passed.length) {
      report.errors.push(
        `${result.file}: a passing run left no test times in its JUnit report`,
      );
      continue;
    }
    const sources = await Result.tryPromise(async () =>
      readSource(result.file),
    );
    if (sources.isErr()) {
      report.errors.push(`${result.file}: ${sources.error.message}`);
      continue;
    }
    result.slowTests = slowChangedTests({
      file: result.file,
      ...sources.value,
      runnerMs: runnerLimitMs(target),
      runs,
    });
  }
};

const FAILURE_OUTPUT_LIMIT = 16_384;

type AttemptOptions = {
  run: typeof runOnce;
  report: Report;
  reportFailureOutput: (output: string) => void;
};

/**
 * Runs trials and keeps a failed one's output. The caller prints it, once it
 * has judged the trial: a repeat the budget ended early did not fail.
 */
const createAttempt = ({
  run,
  report,
  reportFailureOutput,
}: AttemptOptions) => {
  const reportedFailures = new Set<string>();
  return async (
    options: RunOptions,
  ): Promise<{ outcome: RunOutcome; printFailure: () => void }> => {
    const failed: { output: string | null } = { output: null };
    const printFailure = () => {
      if (failed.output === null || reportedFailures.has(options.target.file)) {
        return;
      }
      reportedFailures.add(options.target.file);
      reportFailureOutput(
        `Flake trial failed: ${options.target.file}, ${describeTrial(options.target.file, options.trial)}\n${failed.output.slice(-FAILURE_OUTPUT_LIMIT)}\n`,
      );
    };
    const outcome = await Result.tryPromise(async () =>
      run({
        ...options,
        onFailureOutput: (output) => {
          failed.output ??= output;
        },
      }),
    );
    if (outcome.isOk()) {
      return { outcome: outcome.value, printFailure };
    }
    report.errors.push(`${options.target.file}: ${outcome.error.message}`);
    return {
      outcome: {
        type: "executed",
        passed: false,
        status: 1,
        ranTests: false,
        failedTests: [],
      },
      printFailure,
    };
  };
};

type TrialRecord = {
  trial: Trial & { iteration: number };
  outcome: RunOutcome;
  excuse: Excuse | null;
};

/** Whether a run says how each test of its file ended. */
const isJudged = (outcome: RunOutcome, excuse: Excuse | null) =>
  outcome.type === "executed" &&
  (outcome.passed || outcome.failedTests.length > 0) &&
  excuse?.type !== "limit-under-load";

const recordMemory = (
  result: Measurement,
  { kind }: Trial,
  { memory, onlyOverMemory: overMemory }: ExecutedOutcome,
) => {
  if (kind !== "repeated-in-process") {
    if (memory !== undefined) {
      result.onePassPeakMb = Math.max(result.onePassPeakMb ?? 0, memory.peakMb);
    }
  } else if (overMemory !== undefined) {
    result.twoPassesOverMemory = overMemory;
  }
};

/** Counts one trial that is not left out as inconclusive. */
const recordTrial = (
  result: Measurement,
  { trial, outcome, excuse }: TrialRecord,
) => {
  result.runs += 1;
  result.timedRuns = (result.timedRuns ?? 0) + Number(isTimed(trial.kind));
  if (outcome.type === "no-tests" || !outcome.passed) {
    if (excuse !== null) {
      result.notBrought = [
        ...(result.notBrought ?? []),
        {
          ...trial,
          tests: outcome.type === "executed" ? outcome.failedTests : [],
          excuse,
        },
      ];
    } else {
      result.failures += 1;
      result.failedIterations.push(trial.iteration);
      result.failedTrials = [...(result.failedTrials ?? []), trial];
    }
  }
  if (outcome.type === "no-tests") {
    return;
  }
  recordFailure(result, outcome);
  recordMemory(result, trial, outcome);
  if (!isJudged(outcome, excuse)) {
    return;
  }
  result.judgedRuns = (result.judgedRuns ?? 0) + 1;
  result.failedTests = {
    ...result.failedTests,
    ...Object.fromEntries(
      outcome.failedTests.map((name) => [
        name,
        (result.failedTests[name] ?? 0) + 1,
      ]),
    ),
  };
};

type WithBaseHelpers = <Outcome>(
  run: () => Promise<Outcome>,
) => Promise<Outcome>;

/** While this rollout has a date, a file the change does not touch is only
 *  reported when its tests run out of time under load. */
const LIMITS_UNDER_LOAD = "limits-under-load";
const limitUnderLoadIsEnforced = (file: string) =>
  guardEnforcesFile({
    guard: LIMITS_UNDER_LOAD,
    file,
    changedLines: new Map(),
  });

type ExcusesOptions = {
  run: typeof runOnce;
  remaining: () => number;
  withBaseHelpers: WithBaseHelpers | undefined;
  enforcesLimitUnderLoad: (file: string) => boolean;
};

/** Whether a run with the base's helpers shows that the failure is an old one:
 *  every failed test fails there too. A file that does not load shows nothing,
 *  and neither does an incomplete list. A test may print a line that looks like
 *  a result: it counts against the failed run, never for it. */
const failsLikewise = (
  { file }: Target,
  failed: ExecutedOutcome,
  before: ExecutedOutcome,
) => {
  const names = [...failed.failedTests, ...(failed.reportedFailures ?? [])];
  const failedBefore = new Set(before.reportedFailures ?? before.failedTests);
  return (
    !before.passed &&
    failed.hasMoreFailures !== true &&
    before.hasMoreFailures !== true &&
    // Bun names a file it cannot load as the failed test.
    !before.failedTests.some(
      (name) => file === name || file.endsWith(`/${name}`),
    ) &&
    names.length > 0 &&
    names.every((name) => failedBefore.has(name))
  );
};

/**
 * Judges a failed trial of a file that only a changed helper brought in, by
 * running it again with the helpers of the merge base. Null when it counts.
 */
const createExcuses =
  ({
    run,
    remaining,
    withBaseHelpers,
    enforcesLimitUnderLoad,
  }: ExcusesOptions) =>
  async (
    target: Target,
    trial: Trial,
    outcome: RunOutcome,
  ): Promise<Excuse | null> => {
    if (
      outcome.type !== "executed" ||
      outcome.passed ||
      target.reachedBy === undefined
    ) {
      return null;
    }
    if (
      trial.kind === "under-load" &&
      outcome.onlyRanOutOfTime === true &&
      !enforcesLimitUnderLoad(target.file)
    ) {
      return { type: "limit-under-load" };
    }
    if (withBaseHelpers === undefined) {
      return null;
    }
    const onBase = async (): Promise<RunOutcome | "no-time"> => {
      const timeoutMs = remaining();
      if (timeoutMs <= 0) {
        return "no-time";
      }
      const deadline = new AbortController();
      const repeated = await run({
        target,
        trial,
        timeoutMs,
        onDeadline: () => deadline.abort(),
      });
      return deadline.signal.aborted ? "no-time" : repeated;
    };
    const compared = await Result.tryPromise(
      async (): Promise<Excuse | null> => {
        const before = await withBaseHelpers(onBase);
        if (before === "no-time") {
          return { type: "not-compared", reason: "the budget ended" };
        }
        if (
          before.type === "executed" &&
          failsLikewise(target, outcome, before)
        ) {
          return { type: "fails-before" };
        }
        return null;
      },
    );
    return compared.isOk()
      ? compared.value
      : { type: "not-compared", reason: compared.error.message };
  };

type ExecuteOptions = {
  targets: readonly Target[];
  skipped: Skipped[];
  /** Without it no test is held to its limit. */
  readSource?: ReadTestSource;
  run?: typeof runOnce;
  now?: () => number;
  budgetMs?: number;
  firstSeed?: number;
  /** Whether this machine may be kept busy for one trial of each file. */
  hasLoad?: boolean;
  /** Whether a file that only a changed helper brought in may fail for running
   *  out of time under load. */
  enforcesLimitUnderLoad?: (file: string) => boolean;
  /**
   * Runs with the changed test helpers as they were on the merge base. With it
   * a file that only a changed helper brought in fails for a trial that passes
   * that way; without it every failure counts.
   */
  withBaseHelpers?: WithBaseHelpers;
  reportFailureOutput?: ((output: string) => void) | undefined;
};
export const executeGate = async ({
  targets,
  skipped,
  readSource,
  run = runOnce,
  now = () => performance.now(),
  budgetMs = BUDGET_MS,
  firstSeed = 1,
  hasLoad = false,
  enforcesLimitUnderLoad = limitUnderLoadIsEnforced,
  withBaseHelpers,
  reportFailureOutput = (output) => {
    process.stderr.write(output);
  },
}: ExecuteOptions): Promise<Report> => {
  const start = now();
  const report: Report = {
    cleanup: cleanupCapability(),
    results: [],
    skipped: [...skipped],
    errors: [],
    elapsedMs: 0,
    budgetMs,
    firstSeed,
    hasLoad,
  };
  const measured: Measured[] = [];
  const times = new Map<string, (readonly TestTime[] | undefined)[]>();
  const trialOf = (target: Target, iteration: number): Trial => ({
    kind:
      trialKinds(target, { hasLoad }).at(iteration - 1) ??
      panic(`No trial ${iteration}: ${target.file}`),
    seed: firstSeed + iteration - 1,
  });
  const recordTimes = (file: string, { kind }: Trial, outcome: RunOutcome) => {
    if (outcome.type !== "executed" || !outcome.passed || !isTimed(kind)) {
      return;
    }
    times.set(file, [...(times.get(file) ?? []), outcome.passedTests]);
  };
  const remaining = () => Math.max(0, budgetMs - (now() - start));
  const attempt = createAttempt({ run, report, reportFailureOutput });
  const excuseOf = createExcuses({
    run,
    remaining,
    withBaseHelpers,
    enforcesLimitUnderLoad,
  });
  for (const target of targets) {
    if (remaining() <= 0) {
      report.skipped.push({
        file: target.file,
        reason: "not gated (cost cap)",
      });
      continue;
    }
    const before = now();
    const ended = { atDeadline: false };
    const trial = trialOf(target, 1);
    const { outcome, printFailure } = await attempt({
      target,
      trial,
      timeoutMs: remaining(),
      onDeadline: () => {
        ended.atDeadline = true;
      },
    });
    const durationMs = Math.max(1, now() - before);
    // Only a file that had the whole budget is judged by not ending in it.
    if (ended.atDeadline && measured.length > 0) {
      report.skipped.push({
        file: target.file,
        reason: `not gated (first run cut by the cost cap after ${(durationMs / 1000).toFixed(0)} s)`,
      });
      continue;
    }
    printFailure();
    if (outcome.type === "no-tests") {
      report.skipped.push({
        file: target.file,
        reason: outcome.reason,
      });
      continue;
    }
    measured.push({ file: target.file, durationMs });
    const excuse = await excuseOf(target, trial, outcome);
    const first: Measurement = {
      file: target.file,
      runs: 0,
      failures: 0,
      failedIterations: [],
      failedTrials: [],
      timedRuns: 0,
      judgedRuns: 0,
      ...(target.reachedBy === undefined
        ? {}
        : { reachedBy: target.reachedBy }),
      failedTests: {},
      durationMs,
      planned: 1,
    };
    recordTrial(first, {
      trial: { iteration: 1, ...trial },
      outcome,
      excuse,
    });
    recordTimes(target.file, trial, outcome);
    report.results.push(first);
  }
  const plan = planRepeats(measured, remaining());
  // The plan spends the remaining budget as one serial pool, and one test
  // process may already run several lanes, so files repeat one at a time:
  // overlapping runs would contend for the shard runner and could push a
  // stable test past its deadline.
  for (const result of report.results) {
    const target = targets.find(({ file }) => file === result.file);
    if (!target) {
      return panic(`Missing target: ${result.file}`);
    }
    const planned = plan.get(result.file);
    if (planned === undefined) {
      return panic(`Missing repeat plan: ${result.file}`);
    }
    result.planned = planned;
    for (
      let index = 1;
      index < result.planned && remaining() >= result.durationMs;
      index += 1
    ) {
      const timeoutMs = remaining();
      const ended = { atDeadline: false };
      const trial = trialOf(target, index + 1);
      const { outcome, printFailure } = await attempt({
        target,
        trial,
        timeoutMs,
        onDeadline: () => {
          ended.atDeadline = true;
        },
      });
      const hangFactor =
        trial.kind === "under-load" ? HANG_FACTOR_UNDER_LOAD : HANG_FACTOR;
      if (ended.atDeadline && timeoutMs < hangFactor * result.durationMs) {
        result.inconclusive = { iteration: index + 1, ranMs: timeoutMs };
        break;
      }
      printFailure();
      recordTrial(result, {
        trial: { iteration: index + 1, ...trial },
        outcome,
        excuse: await excuseOf(target, trial, outcome),
      });
      recordTimes(result.file, trial, outcome);
    }
  }
  if (readSource !== undefined) {
    await checkTimeLimits({ report, targets, times, readSource });
  }
  report.elapsedMs = now() - start;
  return report;
};

const gitBytes = async (repository: string, args: readonly string[]) => {
  const child = Bun.spawn(["git", ...args], {
    cwd: repository,
    stdout: "pipe",
    stderr: "inherit",
  });
  const output = await new Response(child.stdout).bytes();
  if ((await child.exited) !== 0) {
    throw new FlakeGateError({ message: `git ${args.join(" ")} failed` });
  }
  return output;
};

const gitOutput = async (repository: string, args: readonly string[]) =>
  new TextDecoder().decode(await gitBytes(repository, args));

type ChangeSizes = {
  /** Files the base does not hold under this or an earlier name. */
  added: ReadonlySet<string>;
  /** Changed lines per file. A file the diff does not list changes none. */
  lines: ReadonlyMap<string, number>;
};

/** How much of each file the commits since the merge base wrote. */
export const readChangeSizes = async (
  base: string,
  repository = root,
): Promise<ChangeSizes> => {
  const diff = async (...flags: string[]) =>
    await gitOutput(repository, [
      "diff",
      "-z",
      "--find-renames",
      ...flags,
      `${base}...HEAD`,
    ]);
  const added = await diff("--name-only", "--diff-filter=A");
  return {
    added: new Set(added.split("\0").filter(Boolean)),
    lines: parseGitChangedLines(await diff("--numstat")),
  };
};

type ReachedTargetsOptions = {
  root: string;
  changed: readonly string[];
  hasDb: boolean;
  /** How many files still fit beside the changed ones. */
  room: number;
  seed: number;
};

/** An order that follows from the seed alone. */
const bySeed = (files: readonly string[], seed: number): string[] =>
  files.toSorted((left, right) =>
    Bun.hash.wyhash(left, BigInt(seed)) < Bun.hash.wyhash(right, BigInt(seed))
      ? -1
      : 1,
  );

/**
 * Unchanged test files that import a changed helper, to repeat beside the
 * changed ones. Which of them get the room depends on the seed, so that a
 * helper with many importers does not meet the same few every time.
 */
export const reachedTargets = ({
  root: repo,
  changed,
  hasDb,
  room,
  seed,
}: ReachedTargetsOptions): { targets: Target[]; skipped: Skipped[] } => {
  const reached = testsReachedByHelpers({ root: repo, changed });
  const targets: Target[] = [];
  const skipped: Skipped[] = [];
  const withoutRoom: string[] = [];
  for (const file of bySeed([...reached.keys()], seed)) {
    if (targets.length >= room) {
      withoutRoom.push(file);
      continue;
    }
    const selection = selectTargets({
      root: repo,
      changed: [file],
      hasDb,
      apiImpact: allApiTests,
    });
    pushEach(
      targets,
      selection.targets.map((target) => ({
        ...target,
        reachedBy: reached.get(file),
      })),
    );
    pushEach(skipped, selection.skipped);
  }
  for (const file of withoutRoom) {
    skipped.push({
      file,
      reason: `not gated (no place left: repeated ${targets.length} of the ${reached.size} unchanged test files that import a changed helper; this one imports ${String(reached.get(file))})`,
    });
  }
  return { targets, skipped };
};

type RiskiestTargetsOptions = {
  targets: readonly Target[];
  skipped: readonly Skipped[];
  sizes: ChangeSizes;
};

/**
 * Keeps as many targets as the gate repeats: new files first, then those with
 * the most changed lines. The others are reported as not gated.
 */
export const riskiestTargets = ({
  targets,
  skipped,
  sizes: { added, lines },
}: RiskiestTargetsOptions) => {
  const ranked = targets.toSorted(
    (left, right) =>
      Number(added.has(right.file)) - Number(added.has(left.file)) ||
      (lines.get(right.file) ?? 0) - (lines.get(left.file) ?? 0),
  );
  return {
    targets: ranked.slice(0, MAX_REPEATED_TEST_FILES),
    skipped: [
      ...ranked.slice(MAX_REPEATED_TEST_FILES).map(({ file }) => ({
        file,
        reason: `not gated (repeated ${MAX_REPEATED_TEST_FILES} of ${targets.length} changed test files: new ones first, then the most changed lines)`,
      })),
      ...skipped,
    ],
  };
};

/**
 * Reads the file before the change at the merge base. A file the base does not
 * hold is new; any other failure to read it is an error of that file.
 */
export const readChangedSource =
  (base: string, repository = root): ReadTestSource =>
  async (file) => {
    const git = async (args: readonly string[]) =>
      await gitOutput(repository, args);
    const mergeBase = (await git(["merge-base", base, "HEAD"])).trim();
    const renames = parseGitRenames(await git(gitRenameArguments(mergeBase)));
    const previous = renames.find(({ to }) => to === file)?.from ?? file;
    const listed = await git([
      "ls-tree",
      "--name-only",
      mergeBase,
      "--",
      previous,
    ]);
    return {
      source: readFileSync(path.join(repository, file), "utf-8"),
      base:
        listed.trim() === ""
          ? undefined
          : await git(["show", `${mergeBase}:${previous}`]),
    };
  };

type BaseHelpersOptions = {
  repository: string;
  base: string;
  helpers: readonly string[];
};

/**
 * Puts the shared test code of the merge base in place for the time of a run,
 * with the files the change deleted or moved away. A file the change adds
 * stays: nothing of the merge base imports it.
 */
export const baseHelpers = ({
  repository,
  base,
  helpers,
}: BaseHelpersOptions): WithBaseHelpers => {
  const readBefore = async () => {
    if (helpers.length === 0) {
      return [];
    }
    const mergeBase = (
      await gitOutput(repository, ["merge-base", base, "HEAD"])
    ).trim();
    const held = await gitOutput(repository, [
      "ls-tree",
      "-z",
      "--name-only",
      mergeBase,
      "--",
      ...helpers,
    ]);
    return await Promise.all(
      held
        .split("\0")
        .filter(Boolean)
        .map(async (file) => {
          const absolute = path.join(repository, file);
          return {
            absolute,
            before: await gitBytes(repository, [
              "show",
              `${mergeBase}:${file}`,
            ]),
            now: existsSync(absolute) ? readFileSync(absolute) : null,
          };
        }),
    );
  };
  let versions: ReturnType<typeof readBefore> | undefined;
  return async (run) => {
    versions ??= readBefore();
    const files = await versions;
    try {
      for (const { absolute, before } of files) {
        mkdirSync(path.dirname(absolute), { recursive: true });
        writeFileSync(absolute, before);
      }
      return await run();
    } finally {
      for (const { absolute, now } of files) {
        if (now === null) {
          rmSync(absolute, { force: true });
        } else {
          writeFileSync(absolute, now);
        }
      }
    }
  };
};

/** Below the ten minutes the healing run gives one command. */
const LIMIT_PROBE_BUDGET_MS = 8 * 60_000;
/** Fewer files than this say nothing about the tests of the repository. */
const MIN_FILES_WITHIN_LIMIT = 40;
/** More files than the budget can hold. */
const LIMIT_PROBE_FILES = 400;

type ProbeLimitsOptions = {
  targets: readonly Target[];
  seed: number;
  run?: typeof runOnce;
  now?: () => number;
  budgetMs?: number;
};
export type LimitProbe = {
  /** Files that passed on a busy machine. */
  within: number;
  outOfTime: { file: string; tests: readonly string[] }[];
  /** Files that failed for another reason, which this does not judge. */
  notJudged: string[];
};

/** Runs the files once under load, as many as the budget allows. */
export const probeLimitsUnderLoad = async ({
  targets,
  seed,
  run = runOnce,
  now = Date.now,
  budgetMs = LIMIT_PROBE_BUDGET_MS,
}: ProbeLimitsOptions): Promise<LimitProbe> => {
  const probe: LimitProbe = { within: 0, outOfTime: [], notJudged: [] };
  const end = now() + budgetMs;
  for (const target of targets) {
    const timeoutMs = end - now();
    if (timeoutMs <= 0) {
      break;
    }
    const ran = await Result.tryPromise(
      async () =>
        await run({ target, trial: { kind: "under-load", seed }, timeoutMs }),
    );
    if (ran.isErr() || ran.value.type !== "executed") {
      probe.notJudged.push(target.file);
    } else if (ran.value.passed) {
      probe.within += 1;
    } else if (ran.value.onlyRanOutOfTime === true) {
      probe.outOfTime.push({
        file: target.file,
        tests: ran.value.failedTests,
      });
    } else {
      probe.notJudged.push(target.file);
    }
  }
  return probe;
};

export const limitProbePasses = ({ within, outOfTime }: LimitProbe) =>
  outOfTime.length === 0 && within >= MIN_FILES_WITHIN_LIMIT;

/** The check of the rollout: a sample of the test files that follows from the
 *  commit, each run once under load with its own limits. */
const checkLimitsUnderLoad = async () => {
  const seed = firstSeedOf(
    (await gitOutput(root, ["rev-parse", "HEAD"])).trim(),
  );
  const files = bySeed(
    trackedPaths(root).filter((file) => TEST_FILE.test(file)),
    seed,
  ).slice(0, LIMIT_PROBE_FILES);
  const { targets } = selectTargets({
    root,
    changed: files,
    hasDb: Boolean(process.env["DATABASE_URL"]),
    apiImpact: allApiTests,
  });
  const probe = await probeLimitsUnderLoad({ targets, seed });
  console.log(
    `${probe.within} test files kept their limits under load (at least ${MIN_FILES_WITHIN_LIMIT} are needed).`,
  );
  for (const { file, tests } of probe.outOfTime) {
    console.log(`Out of time under load: ${file} › ${tests.join(", ")}`);
  }
  for (const file of probe.notJudged) {
    console.log(`Not judged: ${file}`);
  }
  process.exitCode = limitProbePasses(probe) ? 0 : 1;
};

if (import.meta.main && process.argv.includes("--limits-under-load")) {
  await checkLimitsUnderLoad();
} else if (import.meta.main) {
  const report: Report = {
    cleanup: cleanupCapability(),
    results: [],
    skipped: [],
    errors: [],
    elapsedMs: 0,
  };
  const outcome = await Result.tryPromise(async () => {
    // The test job names a stacked pull request's own base for Turbo.
    const base =
      process.env["BASE_SHA"] || process.env["TURBO_SCM_BASE"] || "origin/main";
    // Match ci-plan: NUL-delimited paths, no rename inference, merge-base diff.
    // CI hands ci-plan's list over as a file: a large diff exceeds the size
    // limit of a single environment variable.
    const suppliedPath = process.env["CHANGED_FILES_PATH"];
    const suppliedChanged = suppliedPath
      ? (await Bun.file(suppliedPath).text()).trim()
      : "";
    let changed: string[];
    if (suppliedChanged) {
      changed = v.parse(v.array(v.string()), JSON.parse(suppliedChanged));
    } else {
      const diff = Bun.spawn(
        ["git", "diff", "--name-only", "-z", "--no-renames", `${base}...HEAD`],
        { cwd: root, stdout: "pipe", stderr: "inherit" },
      );
      changed = (await new Response(diff.stdout).text())
        .split("\0")
        .filter(Boolean);
      if ((await diff.exited) !== 0) {
        throw new FlakeGateError({ message: "Cannot read PR diff" });
      }
    }
    const hasDb = Boolean(process.env["DATABASE_URL"]);
    const firstSeed = firstSeedOf(
      (await gitOutput(root, ["rev-parse", "HEAD"])).trim(),
    );
    const selection = selectTargets({ root, changed, hasDb });
    const touched =
      selection.targets.length > MAX_REPEATED_TEST_FILES
        ? riskiestTargets({ ...selection, sizes: await readChangeSizes(base) })
        : selection;
    const reached = reachedTargets({
      root,
      changed,
      hasDb,
      room: MAX_REPEATED_TEST_FILES - touched.targets.length,
      seed: firstSeed,
    });
    return executeGate({
      targets: [...touched.targets, ...reached.targets],
      skipped: [...touched.skipped, ...reached.skipped],
      firstSeed,
      // The runner of a pull request is this job's alone.
      hasLoad: process.env["GITHUB_ACTIONS"] === "true",
      // The helpers are exchanged in the checkout, so only in a job's own.
      ...(process.env["GITHUB_ACTIONS"] === "true"
        ? {
            withBaseHelpers: baseHelpers({
              repository: root,
              base,
              helpers: changedHelperFiles(changed),
            }),
          }
        : {}),
      readSource: readChangedSource(base),
      budgetMs: gateBudgetMs(process.env["CI_T0"], Date.now()),
    });
  });
  if (outcome.isErr()) {
    report.errors.push(outcome.error.message);
  }
  const finalReport = outcome.isOk() ? outcome.value : report;
  writeFileSync(
    FLAKE_REPORT_EVIDENCE.file,
    JSON.stringify(finalReport satisfies FlakeReportFile, null, 2),
  );
  // The history reads one artifact per run, so a run without a failed test
  // hands over none.
  const outputPath = process.env["GITHUB_OUTPUT"];
  if (outputPath && hasFailedTests(finalReport)) {
    appendFileSync(outputPath, "failed-tests=true\n");
  }
  const summary = renderReport(finalReport);
  console.log(summary);
  if (process.env["GITHUB_STEP_SUMMARY"]) {
    appendFileSync(process.env["GITHUB_STEP_SUMMARY"], summary);
  }
  for (const result of finalReport.results.filter(
    ({ failures }) => failures > 0,
  )) {
    console.log(failureAnnotation(result));
  }
  for (const result of finalReport.results) {
    for (const message of memoryMessage(result)) {
      console.log(
        `::warning file=${annotationProperty(result.file)}::${annotationData(message)}`,
      );
    }
  }
  for (const { file, slowTests = [] } of finalReport.results) {
    for (const test of slowTests) {
      console.log(
        `::${test.limitMs === undefined ? "notice" : "error"} file=${annotationProperty(file)}::${annotationData(slowTestMessage(file, test))}`,
      );
    }
  }
  for (const error of finalReport.errors) {
    console.log(`::error::${annotationData(error)}`);
  }
  process.exitCode = reportExitCode(
    finalReport,
    process.argv.includes("--blocking"),
  );
}
