import { panic } from "better-result";
import path from "node:path";

import { pushEach } from "@stll/collections";
import { repoRelativePath } from "@stll/portable-path";
import { narrowsTestSelection } from "@stll/scripts/src/chat-matrix-scenarios";

/**
 * Splits `bun run test` arguments into the `bun test` invocations the web
 * package needs. The suite has three kinds of test file, each with its own
 * runner flags, so a bare `bun test <file>` either misses the flags or, when
 * the kinds are chained in one script, runs every other kind in full.
 */

/**
 * The test files a run executes in full, relative to apps/web: the files it
 * names, or a whole suite. A positional filter, or a caller flag that leaves
 * tests or files out, narrows the run, so it vouches for no file.
 */
export type TestRunScope =
  | { readonly kind: "files"; readonly files: readonly string[] }
  | { readonly kind: "suite"; readonly suite: "dom" | "e2e-unit" | "unit" }
  | { readonly kind: "filtered" };

type TestRun = {
  readonly label: string;
  readonly args: readonly string[];
  readonly scope: TestRunScope;
};

export type PathKind = "file" | "directory" | "missing";

export type TestRunPlan = {
  readonly runs: readonly TestRun[];
  /** Path-like arguments that name nothing on disk. */
  readonly missingPaths: readonly string[];
};

type TestRunPlanInput = {
  readonly argv: readonly string[];
  /** Whether a positional argument names a file or directory on disk. */
  readonly pathKind: (arg: string) => PathKind;
  /** Test files under a directory argument, relative to the package root. */
  readonly testFilesIn: (directory: string) => readonly string[];
  /** Number of processes the DOM files and the unit files of the full suite are each split into. */
  readonly parts?: number;
  /** The web package root that relative paths resolve against. */
  readonly packageRoot?: string;
};

const WEB_PACKAGE_ROOT = path.resolve(import.meta.dir, "..");

/**
 * The parts a full run splits its DOM files and its unit files into. What the
 * files of one process load stays until it exits, so the split keeps each
 * process within the memory limit. It is the same on every machine; only the
 * number of parts that run at a time differs.
 */
export const SUITE_PARTS = 2;

const TEST_FILE_GLOB = new Bun.Glob("**/*.test.{ts,tsx}");

/** The test files under a directory of the package at `packageRoot`. */
export const webTestFilesIn =
  (packageRoot: string) =>
  (directory: string): readonly string[] =>
    [...TEST_FILE_GLOB.scanSync({ cwd: path.resolve(packageRoot, directory) })]
      .filter((file) => !file.split(path.sep).includes("node_modules"))
      .map((file) => path.join(directory, file))
      .toSorted();

// A DOM test registers a global document, so it runs in an isolated process
// whichever extension it has; in the shared unit process it would see the
// module mocks and globals of the files around it.
const DOM_TEST_SUFFIXES = [".dom.test.ts", ".dom.test.tsx"];
// Bun resets modules that import a mock between files. Isolate the Start
// server mocks with the DOM tests so the shared preload and subsequent tests
// keep the same i18n store.
const ISOLATED_SERVER_TESTS = [
  "src/server-render-admission.test.ts",
  "src/server.test.ts",
];
const E2E_UNIT_DIRECTORY = "e2e/unit";
const E2E_DIRECTORY_PATTERN = "e2e/**";

const DEFAULT_RUNS: readonly TestRun[] = [
  {
    label: "unit",
    args: [
      `--path-ignore-patterns=${E2E_DIRECTORY_PATTERN}`,
      ...ISOLATED_SERVER_TESTS.map(
        (file) => `--path-ignore-patterns=**/${file}`,
      ),
      ...DOM_TEST_SUFFIXES.map(
        (suffix) => `--path-ignore-patterns=**/*${suffix}`,
      ),
    ],
    scope: { kind: "suite", suite: "unit" },
  },
  {
    label: "dom",
    args: ["--isolate", ".dom.test", ...ISOLATED_SERVER_TESTS],
    scope: { kind: "suite", suite: "dom" },
  },
  {
    label: "e2e-unit",
    args: ["--parallel=2", E2E_UNIT_DIRECTORY],
    scope: { kind: "suite", suite: "e2e-unit" },
  },
];

const normalize = (filePath: string): string =>
  filePath.replace(/^\.\//u, "").replaceAll("\\", "/");

/** `file` relative to `root` with `/` separators, as a run scope holds it. */
// Bun resolves a relative path against the package root, so `./`, `..` and
// absolute spellings of one file all collapse to the same entry.
const packageRelative = (root: string, file: string): string => {
  const posixRoot = normalize(root);
  if (path.posix.isAbsolute(posixRoot)) {
    return repoRelativePath(
      posixRoot,
      path.posix.resolve(posixRoot, normalize(file)),
      path.posix,
    );
  }
  return repoRelativePath(root, path.win32.resolve(root, file), path.win32);
};

const requiresIsolation = (filePath: string): boolean =>
  ISOLATED_SERVER_TESTS.includes(filePath) ||
  DOM_TEST_SUFFIXES.some((suffix) => filePath.endsWith(suffix));

const isUnderE2e = (filePath: string): boolean =>
  normalize(filePath).startsWith("e2e/");

/**
 * A missing argument that looks like a path is a mistyped path, not a name
 * filter: passing it on would let Bun match some other file by substring.
 */
const looksLikePath = (arg: string): boolean =>
  arg.includes("/") ||
  arg.includes("\\") ||
  arg.endsWith(".test.ts") ||
  arg.endsWith(".test.tsx");

const isE2eUnitTest = (filePath: string): boolean => {
  const normalized = normalize(filePath);
  return (
    normalized.startsWith(`${E2E_UNIT_DIRECTORY}/`) ||
    normalized.includes(`/${E2E_UNIT_DIRECTORY}/`)
  );
};

/** Whether a run executes `file` (relative to apps/web) in full. */
export const runCoversFile = (scope: TestRunScope, file: string): boolean => {
  const normalized = normalize(file);
  switch (scope.kind) {
    case "files":
      return scope.files.includes(normalized);
    case "filtered":
      return false;
    case "suite":
      switch (scope.suite) {
        case "unit":
          return !requiresIsolation(normalized) && !isUnderE2e(normalized);
        case "dom":
          return requiresIsolation(normalized);
        case "e2e-unit":
          return normalized.startsWith(`${E2E_UNIT_DIRECTORY}/`);
        default:
          scope.suite satisfies never;
          return panic("Unhandled web test suite");
      }
    default:
      scope satisfies never;
      return panic("Unhandled web test run scope");
  }
};

const REPORTER = "--reporter";
const REPORTER_OUTFILE = "--reporter-outfile";

/** The value of `flag` given as `flag=value` or `flag value`; Bun applies
 *  the last one given. */
const flagValue = (
  args: readonly string[],
  flag: string,
): string | undefined => {
  let value: string | undefined;
  for (const [index, arg] of args.entries()) {
    if (arg.startsWith(`${flag}=`)) {
      value = arg.slice(flag.length + 1);
    } else if (arg === flag) {
      value = args[index + 1];
    }
  }
  return value;
};

/**
 * A run's arguments with a JUnit report, and where the report goes. A
 * `--reporter-outfile` the caller gave (split per run) is reused; otherwise
 * the report goes to `fallbackPath`. A run the caller gave another reporter
 * gets no report.
 */
export const withJunitReport = (
  args: readonly string[],
  fallbackPath: string,
):
  | { readonly args: readonly string[]; readonly junitPath: string }
  | undefined => {
  const reporter = flagValue(args, REPORTER);
  if (reporter !== undefined && reporter !== "junit") {
    return undefined;
  }
  const outfile = flagValue(args, REPORTER_OUTFILE);
  return {
    args: [
      ...args,
      ...(reporter === undefined ? [`${REPORTER}=junit`] : []),
      ...(outfile === undefined ? [`${REPORTER_OUTFILE}=${fallbackPath}`] : []),
    ],
    junitPath: outfile ?? fallbackPath,
  };
};

/**
 * `bun test` options whose value may follow as the next argument; that value
 * is never a test path, even when a file or directory of the same name exists.
 */
const VALUE_OPTIONS = new Set([
  "-t",
  "--test-name-pattern",
  "--timeout",
  "--rerun-each",
  "--retry",
  "-r",
  "--preload",
  "--seed",
  "--reporter",
  "--reporter-outfile",
  "--coverage-reporter",
  "--coverage-dir",
  "--path-ignore-patterns",
  "--max-concurrency",
]);

/** `results.xml` for the `dom` run becomes `results.dom.xml`. */
const suiteOutfile = (outfile: string, label: string): string => {
  const extension = path.extname(outfile);
  return `${outfile.slice(0, outfile.length - extension.length)}.${label}${extension}`;
};

/**
 * Several runs given one `--reporter-outfile` would each overwrite the
 * previous run's report, so each run writes its own file instead.
 */
const withSuiteOutfiles = (runs: readonly TestRun[]): readonly TestRun[] =>
  runs.length < 2
    ? runs
    : runs.map((run) => ({
        ...run,
        args: run.args.map((arg, index) => {
          if (arg.startsWith(`${REPORTER_OUTFILE}=`)) {
            const outfile = arg.slice(REPORTER_OUTFILE.length + 1);
            return `${REPORTER_OUTFILE}=${suiteOutfile(outfile, run.label)}`;
          }
          return run.args[index - 1] === REPORTER_OUTFILE
            ? suiteOutfile(arg, run.label)
            : arg;
        }),
      }));

/**
 * With no paths, the three default runs, each carrying the pass-through flags.
 * With paths, only the named files, grouped by kind; a directory expands to
 * the test files under it. An argument is a path only when it exists on disk
 * and is not the value of an option such as `-t "<name>"`; a path-like
 * argument that names nothing is reported rather than run as a filter.
 * When more than one run is planned, a `--reporter-outfile` is split per run.
 */
// Bun reads a bare relative name as a filter, so relative paths are pinned
// with `./`; absolute paths (POSIX, drive-rooted or UNC) already resolve.
const toPath = (file: string): string =>
  path.win32.isAbsolute(file) ? file : `./${file}`;

/**
 * The parts that hold a file. A file's part follows from its own name, so a
 * change that adds or removes a file leaves every other file where it was,
 * with the same files before it.
 */
const splitFiles = (
  files: readonly string[],
  parts: number,
): readonly { readonly part: number; readonly files: readonly string[] }[] =>
  Array.from({ length: parts }, (_, part) => ({
    part: part + 1,
    files: files.filter(
      (file) => BigInt(Bun.hash(file)) % BigInt(parts) === BigInt(part),
    ),
  })).filter((split) => split.files.length > 0);

const buildDefaultRuns = ({
  parts,
  flags,
  narrowed,
  testFilesIn,
}: {
  readonly parts: number;
  readonly flags: readonly string[];
  /** The caller's arguments leave tests or files out. */
  readonly narrowed: boolean;
  readonly testFilesIn: (directory: string) => readonly string[];
}): readonly TestRun[] => {
  const withFlags = (run: TestRun): TestRun => ({
    label: run.label,
    args: [...run.args, ...flags],
    scope: narrowed ? { kind: "filtered" } : run.scope,
  });
  if (parts <= 1) {
    return DEFAULT_RUNS.map(withFlags);
  }
  const files = [...new Set(testFilesIn(".").map(normalize))];
  const partRuns = (
    label: "dom" | "unit",
    isolation: readonly string[],
  ): readonly TestRun[] => {
    const suite: TestRunScope = { kind: "suite", suite: label };
    const suiteFiles = files.filter((file) => runCoversFile(suite, file));
    return suiteFiles.length === 0
      ? DEFAULT_RUNS.filter((run) => run.label === label).map(withFlags)
      : splitFiles(suiteFiles, parts).map(({ part, files: partFiles }) => ({
          label: `${label}-${String(part)}`,
          args: [...isolation, ...partFiles.map(toPath), ...flags],
          scope: narrowed
            ? { kind: "filtered" }
            : { kind: "files", files: partFiles },
        }));
  };
  // The DOM parts take longest: started first, parallel lanes overlap them
  // instead of waiting on a serial tail.
  return [
    ...partRuns("dom", ["--isolate"]),
    ...partRuns("unit", []),
    ...DEFAULT_RUNS.filter((run) => run.label === "e2e-unit").map(withFlags),
  ];
};

export const planTestRuns = ({
  argv,
  pathKind,
  testFilesIn,
  parts = 1,
  packageRoot = WEB_PACKAGE_ROOT,
}: TestRunPlanInput): TestRunPlan => {
  const flags: string[] = [];
  const files: string[] = [];
  const missingPaths: string[] = [];
  let namedPaths = false;
  let positionalFilter = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? panic("Argument index out of range");
    if (arg === "--") {
      continue;
    }
    if (arg.startsWith("-")) {
      flags.push(arg);
      const value = argv[index + 1];
      if (VALUE_OPTIONS.has(arg) && value !== undefined) {
        flags.push(value);
        index += 1;
      }
      continue;
    }
    const kind = pathKind(arg);
    if (kind === "file") {
      namedPaths = true;
      files.push(normalize(arg));
    } else if (kind === "directory") {
      namedPaths = true;
      pushEach(files, testFilesIn(arg).map(normalize));
    } else if (looksLikePath(arg)) {
      missingPaths.push(arg);
    } else {
      positionalFilter = true;
      flags.push(arg);
    }
  }

  if (missingPaths.length > 0) {
    return { runs: [], missingPaths };
  }

  // A filter, `-t`, `--only`, `--changed` or `--path-ignore-patterns` from
  // the caller: the runs execute no file in full. Only the caller's flags
  // count; the unit run ignores DOM and e2e paths by design.
  const narrowed = positionalFilter || narrowsTestSelection(flags);
  if (!namedPaths) {
    return {
      runs: withSuiteOutfiles(
        buildDefaultRuns({
          // Bun runs every file any of its filters matches, so a bare name
          // next to a part's own files would no longer narrow the run.
          parts: positionalFilter ? 1 : parts,
          flags,
          narrowed,
          testFilesIn,
        }),
      ),
      missingPaths,
    };
  }

  const unique = [...new Set(files)];
  const isolated = (file: string) =>
    requiresIsolation(packageRelative(packageRoot, file));
  const dom = unique.filter(isolated);
  const e2eUnit = unique.filter(
    (file) => !isolated(file) && isE2eUnitTest(file),
  );
  const unit = unique.filter((file) => !isolated(file) && !isE2eUnitTest(file));
  const runs = [
    { label: "unit", args: unit.map(toPath), files: unit },
    { label: "dom", args: ["--isolate", ...dom.map(toPath)], files: dom },
    {
      label: "e2e-unit",
      args: ["--parallel=2", ...e2eUnit.map(toPath)],
      files: e2eUnit,
    },
  ]
    .filter((run) => run.files.length > 0)
    .map(({ label, args, files: runFiles }): TestRun => ({
      label,
      args: [...args, ...flags],
      scope: narrowed
        ? { kind: "filtered" }
        : {
            kind: "files",
            files: runFiles.map((file) => packageRelative(packageRoot, file)),
          },
    }));
  return { runs: withSuiteOutfiles(runs), missingPaths };
};
