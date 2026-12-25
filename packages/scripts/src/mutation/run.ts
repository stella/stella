import { panic } from "better-result";
// Runs a package's tests against each mutant and records which tests failed.
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { type JunitTestCase, parseJunitTestCases } from "../junit-test-cases";
import { parseLcov } from "./line-map";
import type { Mutant } from "./mutants";
import { MUTANT_ENV, type MutantRequest } from "./request";

type Outcome =
  /** Tests failed: the fault was noticed, by these tests. */
  | { readonly type: "noticed"; readonly by: readonly string[] }
  /** The mutated code ran and every test passed. */
  | { readonly type: "missed" }
  /** No test loads the module. */
  | { readonly type: "not-loaded" }
  | { readonly type: "timeout" }
  /** The run failed without a failing test, such as a module that cannot load. */
  | { readonly type: "broken"; readonly output: string };

export type MutantResult = {
  readonly mutant: Mutant;
  readonly outcome: Outcome;
};

type TestRun = {
  readonly exitCode: number | null;
  /** Tests that failed, other than by running out of time. */
  readonly failed: readonly string[];
  readonly output: string;
  readonly passed: readonly string[];
  /** The run, or a test in it with a limit of its own, ran out of time. */
  readonly timedOut: boolean;
};

const LOADER = path.join(import.meta.dir, "load-mutant.ts");
const MIN_TIMEOUT_MS = 60_000;
const TIMEOUT_FACTOR = 8;
const OUTPUT_TAIL = 1500;

const readReport = (xml: string) => {
  const names = (cases: readonly JunitTestCase[]) =>
    cases.map(({ file, fullName }) => `${file} > ${fullName}`);
  const ran = parseJunitTestCases(xml).filter(({ skipped }) => !skipped);
  return {
    failed: names(ran.filter(({ failure }) => failure === "error")),
    passed: names(ran.filter(({ failure }) => failure === undefined)),
    timedOut: ran.some(({ failure }) => failure === "timeout"),
  };
};

/**
 * The package's Bun config with the fault loader ahead of its own preloads. A
 * preload that compiles sources, such as the React Compiler, would otherwise
 * claim the module first and the fault would never be planted. Bun resolves
 * preload paths against the working directory, so the copy may live elsewhere.
 */
export const withFaultLoaderFirst = (config: string, loader: string) => {
  const first = `${JSON.stringify(loader)}, `;
  const list = /^preload\s*=\s*\[/mu;
  if (list.test(config)) {
    return config.replace(list, (start) => `${start}${first}`);
  }
  if (/^[ \t]*preload\b/mu.test(config)) {
    return panic("bunfig.toml: preload must be a list");
  }
  const table = /^\[test\][^\n]*$/mu;
  return table.test(config)
    ? config.replace(table, (header) => `${header}\npreload = [${first}]`)
    : `${config}\n[test]\npreload = [${first}]\n`;
};

type RunTestsOptions = {
  readonly cwd: string;
  readonly mutant: Mutant | undefined;
  readonly tests: readonly string[];
  readonly timeoutMs: number;
  /** Also counts how often each line runs. */
  readonly coverage?: boolean;
};

const runTests = async ({
  coverage = false,
  cwd,
  mutant,
  tests,
  timeoutMs,
}: RunTestsOptions) => {
  const directory = mkdtempSync(path.join(tmpdir(), "mutant-"));
  const report = path.join(directory, "report.xml");
  const loadedMarker = path.join(directory, "loaded");
  const stderr = path.join(directory, "stderr.txt");
  try {
    const request: MutantRequest | undefined = mutant && {
      file: mutant.file,
      start: mutant.start,
      end: mutant.end,
      replacement: mutant.replacement,
      loadedMarker,
    };
    const config = path.join(directory, "bunfig.toml");
    if (request) {
      const own = path.join(cwd, "bunfig.toml");
      writeFileSync(
        config,
        withFaultLoaderFirst(
          existsSync(own) ? readFileSync(own, "utf-8") : "",
          LOADER,
        ),
      );
    }
    const child = Bun.spawn(
      [
        process.execPath,
        // As the packages' own test runners: several of these run side by side.
        "--smol",
        ...(request ? [`--config=${config}`] : []),
        "test",
        // Later than the process's own deadline, so a test that hangs ends as
        // a timeout and never as a failed test, which means a noticed fault.
        `--timeout=${String(timeoutMs * 2)}`,
        "--reporter=junit",
        `--reporter-outfile=${report}`,
        ...(coverage
          ? [
              "--coverage",
              "--coverage-reporter=lcov",
              `--coverage-dir=${directory}`,
            ]
          : []),
        ...tests,
      ],
      {
        cwd,
        env: {
          ...process.env,
          ...(request ? { [MUTANT_ENV]: JSON.stringify(request) } : {}),
        },
        // A file, not a pipe: a process the tests left behind would hold a pipe
        // open after the deadline.
        stderr: Bun.file(stderr),
        stdout: "ignore",
        timeout: timeoutMs,
        killSignal: "SIGKILL",
      },
    );
    await child.exited;
    const cases = existsSync(report)
      ? readReport(readFileSync(report, "utf-8"))
      : { failed: [], passed: [], timedOut: false };
    const run: TestRun = {
      ...cases,
      exitCode: child.exitCode,
      output: readFileSync(stderr, "utf-8"),
      timedOut: cases.timedOut || child.signalCode === "SIGKILL",
    };
    const lcov = path.join(directory, "lcov.info");
    return {
      hits: existsSync(lcov)
        ? parseLcov(readFileSync(lcov, "utf-8"), (file) => {
            const absolute = path.resolve(cwd, file);
            return existsSync(absolute) ? realpathSync(absolute) : absolute;
          })
        : new Map<string, Map<number, number>>(),
      loaded: existsSync(loadedMarker),
      run,
    };
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
};

const outcomeOf = (
  { loaded, run }: { readonly loaded: boolean; readonly run: TestRun },
  baseline: TestRun,
): Outcome => {
  if (loaded && run.failed.length > 0) {
    return { type: "noticed", by: run.failed };
  }
  if (run.timedOut) {
    return { type: "timeout" };
  }
  if (!loaded) {
    return { type: "not-loaded" };
  }
  // A fault that ends the run early leaves later tests unasked.
  return run.exitCode === 0 && run.passed.length === baseline.passed.length
    ? { type: "missed" }
    : { type: "broken", output: run.output.slice(-OUTPUT_TAIL) };
};

type RunMutantsOptions = {
  /** Directory whose bunfig.toml the tests run under. */
  readonly cwd: string;
  readonly mutants: readonly Mutant[];
  /** Test path filters; none runs every test under `cwd`. */
  readonly tests: readonly string[];
  readonly concurrency: number;
  /** The least time a run gets, however fast the unchanged tests are. */
  readonly minTimeoutMs?: number;
  /** Plants only on lines the tests run, and says how often each one ran. */
  readonly coverage?: boolean;
  /** Plants each nth fault only: a sample for a large module. */
  readonly every?: number;
};

export const runMutants = async ({
  coverage = false,
  cwd,
  every = 1,
  mutants: found,
  tests,
  concurrency,
  minTimeoutMs = MIN_TIMEOUT_MS,
}: RunMutantsOptions) => {
  const startedAt = Bun.nanoseconds();
  const { hits, run: baseline } = await runTests({
    coverage,
    cwd,
    mutant: undefined,
    tests,
    timeoutMs: 10 * 60_000,
  });
  if (baseline.exitCode !== 0 || baseline.passed.length === 0) {
    panic(
      `the tests must pass unchanged before faults are planted:\n${baseline.output.slice(-OUTPUT_TAIL)}`,
    );
  }
  const baselineMs = (Bun.nanoseconds() - startedAt) / 1e6;
  const timeoutMs = Math.ceil(
    Math.max(minTimeoutMs, baselineMs * TIMEOUT_FACTOR),
  );

  if (coverage && hits.size === 0) {
    panic("the coverage run counted no lines");
  }
  const runs = ({ file, line }: Mutant) =>
    !coverage || (hits.has(file) && hits.get(file)?.get(line) !== 0);
  const reachable = found.filter(runs);
  const mutants = reachable.filter((_, index) => index % every === 0);
  const notTried = reachable.filter((_, index) => index % every !== 0);
  const notRun = found.filter((mutant) => !runs(mutant));

  const results: MutantResult[] = [];
  const queue = mutants.entries();
  const worker = async () => {
    for (const [index, mutant] of queue) {
      const tried = await runTests({ cwd, mutant, tests, timeoutMs });
      results[index] = { mutant, outcome: outcomeOf(tried, baseline) };
    }
  };
  await Promise.all(Array.from({ length: concurrency }, worker));
  // A machine that got busy after the unchanged run looks like a hang. Only a
  // fault that also hangs alone, with more time, is reported as one.
  for (const [index, { mutant, outcome }] of results.entries()) {
    if (outcome.type === "timeout") {
      const tried = await runTests({
        cwd,
        mutant,
        tests,
        timeoutMs: timeoutMs * 3,
      });
      results[index] = { mutant, outcome: outcomeOf(tried, baseline) };
    }
  }
  return { baseline, baselineMs, hits, notRun, notTried, results };
};
