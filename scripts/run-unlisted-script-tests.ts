#!/usr/bin/env bun

// Runs every test under scripts/ that no CI workflow step names.
//
// Root script tests are not a workspace package, so no `turbo run test` ever
// reaches them; each runs only where a workflow step calls it by path. A test
// added without that step never ran: the Dockerfile entrypoint guard sat
// orphaned while the gap it exists to catch shipped. The steps that do name a
// test stay where they are, since several are placed to run before or without
// the dependency install. This run takes the remainder, so the set of tests CI
// executes is derived from the directory rather than kept by hand.
//
// A pull request runs only the tests its diff can affect, untraced. Tracing a
// test's file accesses against its declared inputs costs minutes, so only the
// nightly `--verify-declarations` run traces, and it traces every test, the
// depth tests included.
//
// The declaration census checks every script test without running tests.
//   bun scripts/run-unlisted-script-tests.ts --check-declarations
//   bun scripts/run-unlisted-script-tests.ts [--depth] [--timeout <ms>]
//   bun scripts/run-unlisted-script-tests.ts --verify-declarations
//     [--timeout <ms>] [--depth-timeout <ms>]

import { panic, Result } from "better-result";
import {
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import * as v from "valibot";

import { pushEach } from "@stll/collections";
import { repoRelativePath } from "@stll/portable-path";

import {
  GIT_LIST_FILES,
  stagedEntries,
} from "../packages/scripts/src/git-tracked-paths";
import { API_TEST_ENVIRONMENT_PATH } from "./api-test-environment";
import { buildImportGraph } from "./api-test-impact";
import { readCiCheckCommandText } from "./ci-check-pool-registry";
import { changedFilesSince, comparisonBase } from "./ci-comparison-base";
import scriptTestInputs from "./script-test-inputs.json" with { type: "json" };

const declaredInputs = new Map(Object.entries(scriptTestInputs.inputs));

/**
 * `affected` runs the tests the diff selects, untraced. `verify-declarations`
 * runs and traces every test. `check-declarations` checks declaration presence.
 */
export const SCRIPT_TEST_MODES = {
  affected: "affected",
  checkDeclarations: "check-declarations",
  verifyDeclarations: "verify-declarations",
} as const;
type ScriptTestMode =
  (typeof SCRIPT_TEST_MODES)[keyof typeof SCRIPT_TEST_MODES];

type ScriptTestRunMode = Exclude<
  ScriptTestMode,
  typeof SCRIPT_TEST_MODES.checkDeclarations
>;

type ScriptTestArguments =
  | {
      readonly type: "valid";
      readonly timeout: number | undefined;
      readonly depth: boolean;
      readonly mode: typeof SCRIPT_TEST_MODES.affected;
    }
  | {
      readonly type: "valid";
      readonly timeout: number | undefined;
      /** The budget of a depth test, which outlasts the default one. */
      readonly depthTimeout: number | undefined;
      readonly mode: typeof SCRIPT_TEST_MODES.verifyDeclarations;
    }
  | {
      readonly type: "valid";
      readonly mode: typeof SCRIPT_TEST_MODES.checkDeclarations;
    }
  | { readonly type: "invalid"; readonly message: string };

const parseTimeout = (raw: string | undefined): number | undefined => {
  if (raw === undefined || !/^\d+$/u.test(raw)) {
    return undefined;
  }
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
};

export const parseScriptTestArguments = (
  args: readonly string[],
): ScriptTestArguments => {
  if (args.length === 1 && args[0] === "--check-declarations") {
    return { type: "valid", mode: SCRIPT_TEST_MODES.checkDeclarations };
  }
  const timeouts = new Map<string, number>();
  const flags = new Set<string>();
  const argumentsIterator = args.values();
  for (const argument of argumentsIterator) {
    const takesTimeout =
      argument === "--timeout" || argument === "--depth-timeout";
    if (
      !takesTimeout &&
      argument !== "--depth" &&
      argument !== "--verify-declarations"
    ) {
      return { type: "invalid", message: `unknown argument: ${argument}` };
    }
    if (flags.has(argument) || timeouts.has(argument)) {
      return { type: "invalid", message: `${argument} may be supplied once` };
    }
    if (!takesTimeout) {
      flags.add(argument);
      continue;
    }
    const timeout = parseTimeout(argumentsIterator.next().value);
    if (timeout === undefined) {
      return {
        type: "invalid",
        message: `${argument} requires a positive integer`,
      };
    }
    timeouts.set(argument, timeout);
  }
  const timeout = timeouts.get("--timeout");
  const depthTimeout = timeouts.get("--depth-timeout");
  const depth = flags.has("--depth");
  if (flags.has("--verify-declarations")) {
    return depth
      ? {
          type: "invalid",
          message: "--verify-declarations already runs the depth tests",
        }
      : {
          type: "valid",
          timeout,
          depthTimeout,
          mode: SCRIPT_TEST_MODES.verifyDeclarations,
        };
  }
  return depthTimeout === undefined
    ? { type: "valid", timeout, depth, mode: SCRIPT_TEST_MODES.affected }
    : {
        type: "invalid",
        message: "--depth-timeout requires --verify-declarations",
      };
};

const REPO_ROOT = path.resolve(import.meta.dirname, "..");

/**
 * The preload of every Bun process that runs several script tests. It refuses
 * the API test environment, which only a process of its own may load.
 */
const SHARED_PROCESS_PRELOAD_PATH = "scripts/shared-script-test-preload.ts";

/** The shared-process preload, as the runner passes it to Bun. */
export const SHARED_PROCESS_PRELOAD = path.join(
  REPO_ROOT,
  SHARED_PROCESS_PRELOAD_PATH,
);

type UnlistedTestCommandOptions = {
  readonly files: readonly string[];
  readonly timeout: number | undefined;
  /**
   * Whether the commands run several tests in one process, which then
   * preloads `SHARED_PROCESS_PRELOAD`.
   */
  readonly shared: boolean;
  /** Bun processes the test files are spread over; they run at once. */
  readonly groups?: number;
  /** A file's expected cost (its size); the heaviest are placed first. */
  readonly weightOf?: (file: string) => number;
};

/**
 * `files` spread over at most `groups` lists, heaviest first onto the
 * lightest list, so each list costs about the same. Ties break by path, so
 * the split is the same on every run.
 */
export const balanceTestFiles = (
  files: readonly string[],
  groups: number,
  weightOf: (file: string) => number,
): string[][] => {
  const lists = Array.from(
    { length: Math.max(1, Math.min(groups, files.length)) },
    () => ({ files: [] as string[], weight: 0 }),
  );
  const ordered = files
    .map((file) => ({ file, weight: weightOf(file) }))
    .toSorted((a, b) => {
      if (a.weight !== b.weight) {
        return b.weight - a.weight;
      }
      // Repository paths, compared by code unit: the order only has to be
      // stable, not linguistic.
      if (a.file === b.file) {
        return 0;
      }
      return a.file < b.file ? -1 : 1;
    });
  for (const { file, weight } of ordered) {
    let lightest = lists[0] ?? panic("A balance has a group");
    for (const list of lists) {
      if (list.weight < lightest.weight) {
        lightest = list;
      }
    }
    lightest.files.push(file);
    lightest.weight += weight;
  }
  return lists
    .map((list) => list.files.toSorted())
    .filter((list) => list.length > 0);
};

export const unlistedTestCommands = ({
  files,
  timeout,
  shared,
  groups = 1,
  weightOf = () => 1,
}: UnlistedTestCommandOptions): string[][] => {
  const bunTests = files.filter((file) => file.endsWith(".ts"));
  const shellTests = files.filter((file) => file.endsWith(".sh"));
  return [
    ...balanceTestFiles(bunTests, groups, weightOf).map((group) => [
      "bun",
      "test",
      ...(shared ? ["--preload", SHARED_PROCESS_PRELOAD] : []),
      ...(timeout === undefined ? [] : ["--timeout", String(timeout)]),
      // A path without `./` is a name filter: Bun would walk the whole tree
      // for matching files instead of loading the one named.
      ...group.map((file) =>
        path.isAbsolute(file) || file.startsWith("./") ? file : `./${file}`,
      ),
    ]),
    ...shellTests.map((file) => ["bash", file]),
  ];
};

export { API_TEST_ENVIRONMENT_PATH };

/**
 * The tests that install the API test environment, each of which must start
 * its own Bun process so no other test's imports run before it.
 */
export const apiEnvironmentTests = (
  files: readonly string[],
  closure: (file: string) => ReadonlySet<string>,
): Set<string> =>
  new Set(
    files.filter(
      (file) =>
        file.endsWith(".ts") && closure(file).has(API_TEST_ENVIRONMENT_PATH),
    ),
  );

const APT_TIMEOUT_MS = 180_000;
/** Install strace on a CI runner, through the repository's retry owner. */
const installStrace = () => {
  const started = performance.now();
  for (const args of [
    ["sudo", "apt-get", "update", "-qq"],
    [
      "sudo",
      "apt-get",
      "install",
      "-y",
      "-qq",
      "--no-install-recommends",
      "strace",
    ],
  ]) {
    const installed = Bun.spawnSync(
      ["bash", path.join(REPO_ROOT, "scripts/retry.sh"), ...args],
      { stdout: "inherit", stderr: "inherit", timeout: APT_TIMEOUT_MS },
    );
    if (installed.exitCode !== 0) {
      panic(`Installing strace failed: ${args.join(" ")}`);
    }
  }
  console.log(
    `Installed strace in ${((performance.now() - started) / 1000).toFixed(1)} s.`,
  );
};

export const prepareStrace = ({
  ci,
  selectedTests,
  available,
  install = installStrace,
}: {
  readonly ci: boolean;
  readonly selectedTests: number;
  readonly available: () => boolean;
  readonly install?: () => void;
}): boolean => {
  if (ci && selectedTests > 0 && !available()) {
    install();
  }
  const installed = available();
  if (ci && selectedTests > 0 && !installed) {
    panic(
      "strace is required in CI; install it with: sudo apt-get install strace",
    );
  }
  return installed;
};
const TEST_GLOB = "scripts/**/*.test.{ts,sh}";
const GLOBAL_SCRIPT_TEST_INPUT = "**";
const DEPTH_TESTS = Object.keys(
  await Bun.file(new URL("depth-script-tests.json", import.meta.url)).json(),
);
const RUNNER_PATH = "scripts/run-unlisted-script-tests.ts";
export const SCAN_PRELOAD_PATH = "scripts/script-test-scan-preload.ts";
export const SCRIPT_TEST_INPUTS_PATH = "scripts/script-test-inputs.json";

const MODULE_INPUT = /\.(?:[cm]?[jt]sx?)$/u;
const GLOB_SYNTAX = /[*?[\]{}()!]/u;

/**
 * Declared inputs that name one module. A test that runs such a module in a
 * child process (a lint plugin, a spawned script) loads everything it
 * imports, so the declaration stands for the module's import closure.
 */
export const declaredModules = (declared: readonly string[]): string[] =>
  declared.filter(
    (pattern) => MODULE_INPUT.test(pattern) && !GLOB_SYNTAX.test(pattern),
  );

/**
 * Files a traced test may open without declaring them: its own import
 * closure, the import closures of the modules it declares, and the runner's
 * instrumentation (the scan preload Bun loads into every test, with
 * everything it imports).
 */
export const tracedAllowance = (
  closure: (file: string) => ReadonlySet<string>,
  testFile: string,
  declared: readonly string[] = [],
): ReadonlySet<string> =>
  new Set([
    ...closure(testFile),
    ...declaredModules(declared).flatMap((module) => [...closure(module)]),
    ...closure(SCAN_PRELOAD_PATH),
  ]);

/**
 * Paths outside the checkout, in installed packages or in Git's own store are
 * never repository inputs; Bun's resolver probes and lists some of them.
 */
const outsideRepositoryInputs = (relative: string): boolean => {
  const segments = relative.split("/");
  return (
    segments[0] === ".." ||
    segments[0] === ".git" ||
    segments.includes("node_modules")
  );
};

const SCRIPT_TEST_ALL_RULES = {
  manifest: /(?:^|\/)package\.json$/u,
  lockfile: /(?:^|\/)bun\.lockb?$/u,
  typescript: /(?:^|\/)tsconfig[^/]*\.json$/u,
  typescriptConfig:
    /(?:^|\/)(?:packages\/typescript-config|@stll\/typescript-config)\/[^/]+\.json$/u,
  bun: /(?:^|\/)bunfig\.toml$/u,
  /** The root bunfig's `[test]` preload. */
  bunPreload: /^scripts\/api-test-start-guard\.ts$/u,
} as const;

type ScriptTestSelection = {
  readonly files: string[];
  readonly skipped: number;
  readonly reason?: string;
};

/** Tests whose declaration entry changed, or "all" when unknown. */
type DeclarationChanges = ReadonlySet<string> | "all";

type SelectScriptTestsOptions = {
  readonly tests: readonly string[];
  readonly changed: readonly string[];
  readonly root?: string;
  readonly inputs?: ScriptTestInputMap;
  readonly exemptions?: ScriptTestExemptions;
  /** Tracked files; a closure file outside it is generated output. */
  readonly tracked?: ReadonlySet<string>;
  /**
   * Tests whose entry in the declarations file changed. A declaration edit
   * selects only its own test; without this, it selects every test.
   */
  readonly declarationChanges?: DeclarationChanges;
};

type ScriptTestInputMap = Readonly<Record<string, readonly string[]>>;
type ScriptTestExemptions = Readonly<Record<string, string>>;

const scriptTestDeclarationsSchema = v.object({
  inputs: v.optional(v.record(v.string(), v.array(v.string()))),
  noTrackedInputs: v.optional(v.record(v.string(), v.string())),
});

type ScriptTestDeclarations = {
  readonly inputs?: ScriptTestInputMap | undefined;
  readonly noTrackedInputs?: ScriptTestExemptions | undefined;
};

const hasScriptTestDeclaration = (
  test: string,
  inputs: ScriptTestInputMap,
  exemptions: ScriptTestExemptions,
): boolean => Object.hasOwn(inputs, test) || Object.hasOwn(exemptions, test);

export const scriptTestDeclarationError = (
  tests: readonly string[],
  {
    inputs = {},
    noTrackedInputs = {},
  }: ScriptTestDeclarations = scriptTestInputs,
): string | undefined => {
  const missing = tests.filter(
    (test) => !hasScriptTestDeclaration(test, inputs, noTrackedInputs),
  );
  if (missing.length === 0) {
    return undefined;
  }
  return [
    `Script tests with undeclared inputs. Add these entries to "inputs" in ${SCRIPT_TEST_INPUTS_PATH}:`,
    ...missing
      .toSorted()
      .map(
        (test) =>
          `  ${JSON.stringify(test)}: ${JSON.stringify([GLOBAL_SCRIPT_TEST_INPUT])},`,
      ),
  ].join("\n");
};

/**
 * Tests whose input declaration or exemption differs between two versions of
 * the declarations file. An unreadable base version changes every test.
 */
export const changedDeclarations = (
  base: ScriptTestDeclarations | undefined,
  head: ScriptTestDeclarations,
): DeclarationChanges => {
  if (base === undefined) {
    return "all";
  }
  const entry = (declarations: ScriptTestDeclarations, test: string) =>
    JSON.stringify([
      declarations.inputs?.[test] ?? null,
      declarations.noTrackedInputs?.[test] ?? null,
    ]);
  const tests = new Set(
    [base, head].flatMap((declarations) => [
      ...Object.keys(declarations.inputs ?? {}),
      ...Object.keys(declarations.noTrackedInputs ?? {}),
    ]),
  );
  return new Set(
    [...tests].filter((test) => entry(base, test) !== entry(head, test)),
  );
};

/** The declarations file at `revision`, or undefined when unreadable. */
const declarationsAt = (
  revision: string,
): ScriptTestDeclarations | undefined => {
  const shown = Bun.spawnSync(
    ["git", "show", `${revision}:${SCRIPT_TEST_INPUTS_PATH}`],
    { cwd: REPO_ROOT, stdout: "pipe", stderr: "ignore" },
  );
  if (shown.exitCode !== 0) {
    return undefined;
  }
  const parsed = Result.try((): unknown => JSON.parse(shown.stdout.toString()));
  if (parsed.isErr()) {
    return undefined;
  }
  const declarations = v.safeParse(scriptTestDeclarationsSchema, parsed.value);
  return declarations.success ? declarations.output : undefined;
};

type ScriptTestComparison = {
  readonly changed: readonly string[];
  readonly declarationChanges: DeclarationChanges;
};

type ScriptTestPlan = {
  readonly selection: ScriptTestSelection;
  /** Tests run one per process under strace, against their declarations. */
  readonly traced: readonly string[];
};

/**
 * What a run executes and traces. A pull request never traces: a declaration
 * that stops covering a test's reads fails the nightly declaration run on
 * main instead. Without a comparison every test runs.
 */
export const planScriptTestRun = ({
  mode,
  tests,
  comparison,
  selectAffected,
}: {
  readonly mode: ScriptTestRunMode;
  readonly tests: readonly string[];
  readonly comparison: ScriptTestComparison | undefined;
  readonly selectAffected: (
    comparison: ScriptTestComparison,
  ) => ScriptTestSelection;
}): ScriptTestPlan => {
  switch (mode) {
    case SCRIPT_TEST_MODES.verifyDeclarations:
      return {
        selection: {
          files: [...tests],
          skipped: 0,
          reason: "every declaration is verified",
        },
        traced: [...tests],
      };
    case SCRIPT_TEST_MODES.affected:
      return {
        selection:
          comparison === undefined
            ? {
                files: [...tests],
                skipped: 0,
                reason: "no comparison base is available",
              }
            : selectAffected(comparison),
        traced: [],
      };
    default:
      mode satisfies never;
      return panic(`Unknown script test mode: ${String(mode)}`);
  }
};

// A submodule's gitlink is a commit pointer, not a file a test reads; the
// submodule's own files are not tracked here either.
const GITLINK_MODE = "160000";

const trackedFiles = (): Set<string> =>
  new Set(
    stagedEntries(REPO_ROOT)
      .filter(({ mode }) => mode !== GITLINK_MODE)
      .map((entry) => entry.path),
  );

/** Keep tests with unknown inputs and tests affected by the diff. */
export const selectAffectedScriptTests = ({
  tests,
  changed,
  root = REPO_ROOT,
  inputs = scriptTestInputs.inputs,
  exemptions = scriptTestInputs.noTrackedInputs,
  tracked = root === REPO_ROOT ? trackedFiles() : undefined,
  declarationChanges = "all",
}: SelectScriptTestsOptions): ScriptTestSelection => {
  const realRoot = realpathSync(root);
  const graph = buildImportGraph(realRoot, [
    ...tests.filter((test) => test.endsWith(".ts")),
    ...tests.flatMap((test) => declaredModules(inputs[test] ?? [])),
    RUNNER_PATH,
    SHARED_PROCESS_PRELOAD_PATH,
  ]);
  // Only traced runs load the scan preload, and a selection never traces, so
  // a preload change affects only the tests that import it. The shared-process
  // preload runs with nearly every test, so it counts as the runner.
  const runnerClosure = new Set([
    ...graph.closure(RUNNER_PATH),
    ...graph.closure(SHARED_PROCESS_PRELOAD_PATH),
  ]);
  // The declarations file is in the runner's closure, but an edit to one
  // test's entry affects only that test when the changed entries are known.
  const declarationsKnown =
    declarationChanges !== "all" || !changed.includes(SCRIPT_TEST_INPUTS_PATH);
  if (
    changed.some(
      (file) =>
        (runnerClosure.has(file) &&
          (file !== SCRIPT_TEST_INPUTS_PATH || !declarationsKnown)) ||
        Object.values(SCRIPT_TEST_ALL_RULES).some((rule) => rule.test(file)),
    )
  ) {
    return {
      files: [...tests],
      skipped: 0,
      reason: "shared test configuration or runner changed",
    };
  }
  const runsAlways = (test: string) =>
    !hasScriptTestDeclaration(test, inputs, exemptions) ||
    inputs[test]?.includes(GLOBAL_SCRIPT_TEST_INPUT) === true;
  const emptyReaderInputs = tests.filter(
    (test) =>
      inputs[test]?.length === 0 &&
      !Object.hasOwn(exemptions, test) &&
      [...graph.closure(test)].some(
        (file) => graph.readers.has(file) || graph.scanners.has(file),
      ),
  );
  // An unresolved or generated import has no tracked closure. The test
  // needs a global declaration before narrowed selection can be safe.
  const unresolved = tests.filter(
    (test) =>
      !runsAlways(test) &&
      [...graph.closure(test)].some(
        (file) =>
          graph.failed.has(file) ||
          (tracked !== undefined && !tracked.has(file)),
      ),
  );
  if (emptyReaderInputs.length > 0 || unresolved.length > 0) {
    panic(
      [
        emptyReaderInputs.length > 0
          ? `Script tests with undeclared data inputs: ${emptyReaderInputs.join(", ")}`
          : "",
        unresolved.length > 0
          ? `Script tests with unresolved or generated imports (declare "**"): ${unresolved.join(", ")}`
          : "",
      ]
        .filter(Boolean)
        .join("\n"),
    );
  }
  const changedSet = new Set(changed);
  const files = tests.filter((test) => {
    if (
      runsAlways(test) ||
      changedSet.has(test) ||
      (declarationChanges !== "all" && declarationChanges.has(test))
    ) {
      return true;
    }
    const reached = [test, ...declaredModules(inputs[test] ?? [])].flatMap(
      (module) => [...graph.closure(module)],
    );
    if (reached.some((file) => changedSet.has(file))) {
      return true;
    }
    return (inputs[test] ?? []).some((pattern) => {
      const glob = new Bun.Glob(pattern);
      return changed.some((file) => glob.match(file));
    });
  });
  return { files, skipped: tests.length - files.length };
};

/** Workflow text minus comment lines: a mention in a comment runs nothing. */
const withoutComments = (workflowText: string): string =>
  workflowText
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("#"))
    .join("\n");

/** Tests whose repository path appears in no workflow command. */
export const unlistedTests = (
  tests: readonly string[],
  workflowText: string,
): string[] => {
  const commands = withoutComments(workflowText);
  return tests.filter((test) => !commands.includes(test)).toSorted();
};

export const selectScriptTests = (
  discovered: readonly string[],
  depthTests: readonly string[],
  depth: boolean,
): string[] => {
  const depthSet = new Set(depthTests);
  return depth
    ? depthTests.filter((file) => discovered.includes(file))
    : discovered.filter((file) => !depthSet.has(file));
};

/**
 * Every discovered test once, the depth tests first: they run longest, and
 * the short tests then fill the lanes that free up last.
 */
export const verificationOrder = (
  discovered: readonly string[],
  depthTests: readonly string[],
): string[] => [
  ...selectScriptTests(discovered, depthTests, true),
  ...selectScriptTests(discovered, depthTests, false),
];

export const discoverScriptTests = (root = REPO_ROOT): string[] =>
  [...new Bun.Glob(TEST_GLOB).scanSync({ cwd: root })].filter(
    (file) => !file.includes("/node_modules/"),
  );

const TRACE_STRING_LIMIT = 65_535;

type TraceSyscall =
  | { type: "file"; argument: number }
  | { type: "descriptor" | "directory"; argument: number }
  | { type: "execution"; argument: number; argv: number }
  | { type: "process"; operation: "fork" }
  | { type: "process"; operation: "chdir" | "fchdir"; argument: number };

export const SCRIPT_TEST_TRACE_SYSCALLS = {
  open: { type: "file", argument: 0 },
  openat: { type: "file", argument: 1 },
  openat2: { type: "file", argument: 1 },
  creat: { type: "file", argument: 0 },
  stat: { type: "file", argument: 0 },
  lstat: { type: "file", argument: 0 },
  newfstatat: { type: "file", argument: 1 },
  statx: { type: "file", argument: 1 },
  fstat: { type: "descriptor", argument: 0 },
  statfs: { type: "file", argument: 0 },
  access: { type: "file", argument: 0 },
  faccessat: { type: "file", argument: 1 },
  faccessat2: { type: "file", argument: 1 },
  readlink: { type: "file", argument: 0 },
  readlinkat: { type: "file", argument: 1 },
  getxattr: { type: "file", argument: 0 },
  lgetxattr: { type: "file", argument: 0 },
  listxattr: { type: "file", argument: 0 },
  llistxattr: { type: "file", argument: 0 },
  execve: { type: "execution", argument: 0, argv: 1 },
  execveat: { type: "execution", argument: 1, argv: 2 },
  getdents: { type: "directory", argument: 0 },
  getdents64: { type: "directory", argument: 0 },
  clone: { type: "process", operation: "fork" },
  clone3: { type: "process", operation: "fork" },
  fork: { type: "process", operation: "fork" },
  vfork: { type: "process", operation: "fork" },
  chdir: { type: "process", operation: "chdir", argument: 0 },
  fchdir: { type: "process", operation: "fchdir", argument: 0 },
} as const satisfies Record<string, TraceSyscall>;

export const SCRIPT_TEST_TRACE_FILTER = `trace=${Object.keys(SCRIPT_TEST_TRACE_SYSCALLS).join(",")}`;
const traceSyscalls = new Map(Object.entries(SCRIPT_TEST_TRACE_SYSCALLS));

const syscallArguments = (source: string): string[] => {
  const args: string[] = [];
  let start = 0;
  let depth = 0;
  let quoted = false;
  let escaped = false;
  let annotation = false;
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (char === "\\") {
      escaped = true;
      continue;
    }
    if (!annotation && char === '"') {
      quoted = !quoted;
      continue;
    }
    if (quoted) {
      continue;
    }
    // Socket descriptor annotations include peer arrows inside their brackets.
    if (char === "<") {
      annotation = true;
    } else if (char === ">" && source[index - 1] !== "-") {
      annotation = false;
    }
    if (annotation) {
      continue;
    }
    if (char === "(" || char === "[" || char === "{") {
      depth += 1;
    } else if (char === ")" && depth === 0) {
      args.push(source.slice(start, index).trim());
      return args;
    } else if (char === ")" || char === "]" || char === "}") {
      depth -= 1;
    } else if (char === "," && depth === 0) {
      args.push(source.slice(start, index).trim());
      start = index + 1;
    }
  }
  return panic(`Incomplete syscall arguments: ${source}`);
};

const traceCall = (line: string) => {
  const match = /\b([a-z][a-z0-9_]*)\(/u.exec(line);
  if (match === null) {
    return undefined;
  }
  const syscall = traceSyscalls.get(match.at(1) ?? "");
  if (syscall === undefined) {
    panic(`Unregistered traced syscall: ${line}`);
  }
  return {
    syscall,
    args: syscallArguments(line.slice(match.index + match[0].length)),
  };
};

const descriptorPath = (argument: string) => {
  const match = /^(?:AT_FDCWD|\d+)<((?:\\.|[^>])*)>$/u.exec(argument);
  return match === null ? undefined : decodeTraceString(match.at(1) ?? "");
};

const traceCallFailed = (line: string) => /\)\s+=\s+-1\b/u.test(line);

// A link read that fails with EINVAL found the path and saw it is not a
// symbolic link; Bun resolves real paths this way, one component at a time.
const traceLinkReadOfNonLink = (line: string) =>
  /\breadlink(?:at)?\(/u.test(line) && /\)\s+=\s+-1\s+EINVAL\b/u.test(line);

/** A failed call that probed for a path, so its absence is an input. */
const traceProbedAbsence = (line: string) =>
  traceCallFailed(line) && !traceLinkReadOfNonLink(line);

const TRACE_ESCAPES: Readonly<Record<string, number>> = {
  n: 0x0a,
  t: 0x09,
  r: 0x0d,
  v: 0x0b,
  f: 0x0c,
  "\\": 0x5c,
  '"': 0x22,
  "'": 0x27,
};

/**
 * A path as strace printed it, back as the bytes it names: strace writes
 * `\t`, `\n`, `\\`, `\"` and similar C escapes, and every other unprintable
 * or non-ASCII byte as a 1–3 digit octal escape.
 */
export const decodeTraceString = (value: string): string => {
  // Nearly every path is plain ASCII, which strace prints as it is.
  if (!value.includes("\\")) {
    return value;
  }
  const bytes: number[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const char = String.fromCodePoint(value.codePointAt(index) ?? 0);
    if (char !== "\\") {
      pushEach(bytes, Buffer.from(char, "utf-8"));
      index += char.length - 1;
      continue;
    }
    const next = value[index + 1] ?? "";
    const escape = TRACE_ESCAPES[next];
    if (escape !== undefined) {
      bytes.push(escape);
      index += 1;
      continue;
    }
    let digits = "";
    while (
      digits.length < 3 &&
      (value[index + 1 + digits.length] ?? "") >= "0" &&
      (value[index + 1 + digits.length] ?? "") <= "7"
    ) {
      digits += value[index + 1 + digits.length];
    }
    if (digits === "") {
      panic(`Unknown strace escape in trace record: ${value}`);
    }
    bytes.push(Number.parseInt(digits, 8));
    index += digits.length;
  }
  return Buffer.from(bytes).toString("utf-8");
};
// strace marks a string it cut short with "..." after the closing quote. A
// quote inside a string is printed escaped (`\"...` in a traced script is
// text), so only a quote after an even run of backslashes closes one.
const TRUNCATED_STRING = /(?<!\\)(?:\\\\)*"\.\.\./u;
const assertWholeRecord = (line: string) => {
  if (line.includes('"...') && TRUNCATED_STRING.test(line)) {
    panic(`Truncated trace record; raise the strace string limit: ${line}`);
  }
};

/** A trace as strace wrote it, or as `traceContexts` already read it. */
type Trace = string | readonly TraceContext[];

const contextsOf = (trace: Trace, root: string): readonly TraceContext[] =>
  typeof trace === "string" ? traceContexts({ trace, root }) : trace;

export const undeclaredTracedFiles = ({
  trace,
  closure,
  declared,
  tracked,
  root = REPO_ROOT,
}: {
  readonly trace: Trace;
  readonly closure: ReadonlySet<string>;
  readonly declared: readonly string[];
  readonly tracked: ReadonlySet<string>;
  readonly root?: string;
}): string[] => {
  const globs = declared.map((pattern) => new Bun.Glob(pattern));
  const opened = new Set<string>();
  // A test opens the same files thousands of times; each path is judged once
  // per outcome of the call.
  const judged = new Set<string>();
  for (const { line, call, cwd } of contextsOf(trace, root)) {
    if (call.syscall.type === "process" || call.syscall.type === "directory") {
      continue;
    }
    const argument = call.args.at(call.syscall.argument) ?? "";
    const quotedPath = quotedArgument(argument);
    const openedPath =
      call.syscall.type === "descriptor"
        ? descriptorPath(argument)
        : quotedPath;
    if (openedPath === undefined) {
      continue;
    }
    if (call.syscall.type === "descriptor" && !path.isAbsolute(openedPath)) {
      continue;
    }
    const directory =
      call.syscall.type !== "descriptor" && call.syscall.argument > 0
        ? descriptorPath(call.args.at(0) ?? "")
        : undefined;
    const absolute = resolveTracePath({
      value: openedPath,
      cwd: directory === undefined ? cwd : workingDirectory(directory),
      context: `cannot resolve the working directory of a file probe: ${line}`,
    });
    const probedAbsence = traceProbedAbsence(line);
    const judgement = `${probedAbsence ? "absent" : "present"}:${absolute}`;
    if (judged.has(judgement)) {
      continue;
    }
    judged.add(judgement);
    const relative = repoRelativePath(root, absolute);
    if (
      outsideRepositoryInputs(relative) ||
      closure.has(relative) ||
      (!tracked.has(relative) && !probedAbsence) ||
      // Bun reads these for every test, and a change to any of them already
      // selects every test.
      Object.values(SCRIPT_TEST_ALL_RULES).some((rule) =>
        rule.test(relative),
      ) ||
      globs.some((glob) => glob.match(relative))
    ) {
      continue;
    }
    opened.add(relative);
  }
  return [...opened].toSorted();
};

type ScanRecord = {
  readonly directory: string;
  readonly pattern?: string;
  /** Seen only as a directory listing in the trace, from any caller. */
  readonly listing?: true;
};

const repositoryScan = (
  directory: string,
  root: string,
): { readonly absolute: string; readonly relative: string } | undefined => {
  const absolute = path.resolve(root, directory);
  const relative = repoRelativePath(root, absolute).replace(/\/$/u, "");
  if (outsideRepositoryInputs(relative)) {
    return undefined;
  }
  return { absolute, relative: relative === "." ? "" : relative };
};

const patternStaticPrefix = (pattern: string | undefined): string => {
  if (pattern === undefined) {
    return "";
  }
  const prefix: string[] = [];
  for (const segment of pattern.split("/")) {
    if (segment === "" || GLOB_SYNTAX.test(segment)) {
      break;
    }
    prefix.push(segment);
  }
  return prefix.join("/");
};

/** The directories a scan walks from its start to its pattern's prefix. */
const walkedDirectoriesOf = (record: ScanRecord): string[] => {
  const walked = [path.resolve(record.directory)];
  for (const segment of patternStaticPrefix(record.pattern)
    .split("/")
    .filter(Boolean)) {
    walked.push(path.join(walked.at(-1) ?? record.directory, segment));
  }
  return walked;
};

const closureDirectories = (
  closure: ReadonlySet<string> | undefined,
  root: string,
): ReadonlySet<string> => {
  const directories = new Set<string>();
  if (closure === undefined || closure.size === 0) {
    return directories;
  }
  const resolvedRoot = path.resolve(root);
  const rootPrefix = resolvedRoot + path.sep;
  directories.add(resolvedRoot);
  for (const file of closure) {
    let current = path.dirname(path.resolve(resolvedRoot, file));
    while (current === resolvedRoot || current.startsWith(rootPrefix)) {
      directories.add(current);
      const parent = path.dirname(current);
      if (parent === current) {
        break;
      }
      current = parent;
    }
  }
  return directories;
};

const scanCovered = ({
  record,
  declared,
  root,
}: {
  readonly record: ScanRecord;
  readonly declared: readonly string[];
  readonly root: string;
}): boolean => {
  const effectiveDirectory = path.resolve(
    record.directory,
    patternStaticPrefix(record.pattern),
  );
  const repository = repositoryScan(effectiveDirectory, root);
  if (repository === undefined) {
    return true;
  }
  const directorySegments = repository.relative.split("/").filter(Boolean);
  return declared.some((pattern) => {
    const segments = pattern.split("/");
    if (
      segments.at(-1) !== "**" ||
      segments.length > directorySegments.length + 1
    ) {
      return false;
    }
    return segments
      .slice(0, -1)
      .every((segment, index) => segment === directorySegments[index]);
  });
};

export const scanInputDeclaration = (
  directory: string,
  root = REPO_ROOT,
): string => {
  const repository = repositoryScan(directory, root);
  if (repository === undefined) {
    panic(`Cannot declare a scan outside the repository: ${directory}`);
  }
  return repository.relative === "" ? "**" : `${repository.relative}/**`;
};

const tracePid = (line: string): string | undefined =>
  /^\s*(\d+)\s/u.exec(line)?.[1];

type WorkingDirectory = {
  anchor: {
    state: { type: "unknown" } | { type: "known"; directory: string };
  };
  changes: readonly string[];
};

const workingDirectory = (directory: string | undefined): WorkingDirectory => ({
  anchor: {
    state:
      directory === undefined
        ? { type: "unknown" }
        : { type: "known", directory },
  },
  changes: [],
});

const changeWorkingDirectory = (
  cwd: WorkingDirectory,
  change: string,
): WorkingDirectory =>
  path.isAbsolute(change)
    ? workingDirectory(change)
    : { anchor: cwd.anchor, changes: cwd.changes.concat(change) };

// Later annotations can resolve earlier records through their shared anchor;
// each directory change creates an immutable location relative to that anchor.
const observeWorkingDirectory = (cwd: WorkingDirectory, observed: string) => {
  if (cwd.anchor.state.type === "known") {
    return;
  }
  const [first = "", ...rest] = cwd.changes.filter(Boolean);
  const segments = path
    .join(first, rest.join(path.sep))
    .split(path.sep)
    .filter((part) => part !== "" && part !== ".");
  if (segments.includes("..")) {
    return;
  }
  let original = observed;
  for (const segment of segments.toReversed()) {
    if (path.basename(original) !== segment) {
      return;
    }
    original = path.dirname(original);
  }
  cwd.anchor.state = { type: "known", directory: original };
};

type ResolveTracePathOptions = {
  value: string;
  cwd: WorkingDirectory;
  context: string;
};

const resolveTracePath = ({ value, cwd, context }: ResolveTracePathOptions) => {
  if (path.isAbsolute(value)) {
    return path.normalize(value);
  }
  switch (cwd.anchor.state.type) {
    case "known": {
      let directory = cwd.anchor.state.directory;
      for (const change of cwd.changes) {
        directory = path.resolve(directory, change);
      }
      return path.resolve(directory, value);
    }
    case "unknown":
      return panic(context);
    default: {
      cwd.anchor.state satisfies never;
      return panic("Unhandled working-directory state");
    }
  }
};

const quotedArgument = (argument: string) => {
  const match = /^"((?:\\.|[^"])*)"$/u.exec(argument);
  return match === null ? undefined : decodeTraceString(match.at(1) ?? "");
};

type TraceContext = {
  line: string;
  call: NonNullable<ReturnType<typeof traceCall>>;
  cwd: WorkingDirectory;
};

type TraceContextsOptions = {
  trace: string;
  root: string;
};

const traceContexts = ({
  trace,
  root,
}: TraceContextsOptions): TraceContext[] => {
  const records = joinedTraceRecords(trace);
  const rootPid = tracePid(records.at(0) ?? "");
  const owners = new Map<string, { cwd: WorkingDirectory }>();
  const contexts: TraceContext[] = [];
  for (const line of records) {
    assertWholeRecord(line);
    const pid = tracePid(line);
    const call = traceCall(line);
    if (pid === undefined || call === undefined) {
      continue;
    }
    let owner = owners.get(pid);
    if (owner === undefined) {
      owner = {
        cwd: workingDirectory(
          pid === rootPid && call.syscall.type === "execution"
            ? root
            : undefined,
        ),
      };
      owners.set(pid, owner);
    }
    const descriptor = call.args.at(0) ?? "";
    const observed = descriptor.startsWith("AT_FDCWD<")
      ? descriptorPath(descriptor)
      : undefined;
    if (observed !== undefined) {
      observeWorkingDirectory(owner.cwd, observed);
      owner.cwd = workingDirectory(observed);
    }
    if (call.syscall.type !== "process") {
      contexts.push({ line, call, cwd: owner.cwd });
      continue;
    }
    switch (call.syscall.operation) {
      case "fork": {
        const child = /\)\s+=\s+([1-9]\d*)\b/u.exec(line)?.at(1);
        if (child !== undefined) {
          owners.set(
            child,
            line.includes("CLONE_FS") ? owner : { cwd: owner.cwd },
          );
        }
        break;
      }
      case "chdir": {
        if (/\)\s+=\s+0\b/u.test(line)) {
          const target =
            quotedArgument(call.args.at(call.syscall.argument) ?? "") ??
            panic("Successful chdir is missing its path");
          owner.cwd = changeWorkingDirectory(owner.cwd, target);
        }
        break;
      }
      case "fchdir": {
        if (/\)\s+=\s+0\b/u.test(line)) {
          owner.cwd = workingDirectory(
            descriptorPath(call.args.at(call.syscall.argument) ?? ""),
          );
        }
        break;
      }
      default: {
        call.syscall satisfies never;
        return panic("Unhandled process trace operation");
      }
    }
  }
  return contexts;
};

const joinedTraceRecords = (trace: string): string[] => {
  const records: string[] = [];
  const unfinished = new Map<string, { source: string; index: number }>();
  for (const line of trace.split("\n")) {
    const pid = tracePid(line);
    if (pid === undefined) {
      continue;
    }
    if (line.includes("<unfinished ...>")) {
      unfinished.set(pid, {
        source: line.slice(0, line.lastIndexOf("<unfinished ...>")).trimEnd(),
        index: records.length,
      });
      records.push("");
      continue;
    }
    const resumed = /^\s*\d+\s+<\.\.\.\s+\S+\s+resumed>(.*)$/u.exec(line);
    if (resumed !== null) {
      const start = unfinished.get(pid);
      if (start !== undefined) {
        records[start.index] = `${start.source}${resumed[1] ?? ""}`;
        unfinished.delete(pid);
      }
      continue;
    }
    records.push(line);
  }
  // A call left unfinished when its thread exits or is killed never returned,
  // so it read nothing the test could depend on. A dropped clone or chdir
  // still fails closed downstream: its process has no known working directory.
  return records.filter((record) => record !== "");
};

// Git options that come before the subcommand and take a separate value.
const GIT_VALUE_OPTIONS: ReadonlySet<string> = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--config-env",
  "--exec-path",
  "--super-prefix",
]);

/**
 * The subcommand of a `git` invocation after its global options, the
 * directory its `-C` options move it to (relative to where it starts), and
 * the subcommand's own arguments.
 */
export const gitInvocation = (args: readonly string[]) => {
  let directory = ".";
  let index = 1;
  while ((args[index] ?? "").startsWith("-")) {
    const option = args[index] ?? "";
    if (option === "-C") {
      // Like `cd`: an absolute operand replaces the directory so far.
      const operand = args[index + 1] ?? ".";
      directory = path.isAbsolute(operand)
        ? path.normalize(operand)
        : path.join(directory, operand);
    }
    index += GIT_VALUE_OPTIONS.has(option) ? 2 : 1;
  }
  return {
    subcommand: args[index],
    directory,
    rest: args.slice(index + 1),
  };
};

/** The directories a scanning command lists, or undefined for any other. */
const commandOperands = (
  executable: string,
  args: readonly string[],
  git: ReturnType<typeof gitInvocation> | undefined,
): string[] | undefined => {
  const gitArguments = git?.rest ?? [];
  const separator = gitArguments.indexOf("--");
  if (git?.subcommand === GIT_LIST_FILES) {
    return (
      separator === -1 ? gitArguments : gitArguments.slice(separator + 1)
    ).filter((argument) => !argument.startsWith("-"));
  }
  if (
    git?.subcommand === "grep" ||
    (git?.subcommand === "diff" && gitArguments.includes("--name-only"))
  ) {
    return separator === -1 ? [] : gitArguments.slice(separator + 1);
  }
  if (executable === "find") {
    const findArguments = args.slice(1);
    const expression = findArguments.findIndex(
      (argument) =>
        argument.startsWith("-") || argument === "!" || argument === "(",
    );
    return expression === -1
      ? findArguments
      : findArguments.slice(0, expression);
  }
  if (executable === "ls") {
    return args.slice(1).filter((arg) => !arg.startsWith("-"));
  }
  return undefined;
};

type CommandScansOptions = {
  trace: Trace;
  root: string;
  testFile: string | undefined;
};

const commandScans = ({
  trace,
  root,
  testFile,
}: CommandScansOptions): ScanRecord[] => {
  const scans: ScanRecord[] = [];
  for (const { line, call, cwd } of contextsOf(trace, root)) {
    if (call.syscall.type === "directory") {
      const directory = descriptorPath(
        call.args.at(call.syscall.argument) ?? "",
      );
      if (directory === undefined) {
        if (traceCallFailed(line)) {
          continue;
        }
        panic("Directory listing is missing its descriptor path");
      }
      scans.push({
        directory: resolveTracePath({
          value: directory,
          cwd,
          context:
            "cannot resolve the working directory of a directory listing",
        }),
        listing: true,
      });
      continue;
    }
    if (call.syscall.type !== "execution") {
      continue;
    }
    const argv = call.args.at(call.syscall.argv) ?? "";
    const args = [...argv.matchAll(/"((?:\\.|[^"\\])*)"/gu)].map((match) =>
      decodeTraceString(match.at(1) ?? ""),
    );
    const executable = path.basename(args.at(0) ?? "");
    const git = executable === "git" ? gitInvocation(args) : undefined;
    const invocationCwd =
      git === undefined ? cwd : changeWorkingDirectory(cwd, git.directory);
    const operands = commandOperands(executable, args, git);
    if (operands === undefined) {
      continue;
    }
    for (const operand of operands.length === 0 ? ["."] : operands) {
      scans.push({
        directory: resolveTracePath({
          value: operand,
          cwd: invocationCwd,
          context: `${testFile ?? "script test"}: cannot resolve the working directory of a scan by ${executable}`,
        }),
      });
    }
  }
  return scans;
};

export const uncoveredScans = ({
  scanLog,
  trace = "",
  closure,
  declared,
  root = REPO_ROOT,
  testFile,
}: {
  readonly scanLog: string;
  readonly trace?: Trace;
  readonly closure?: ReadonlySet<string>;
  readonly declared: readonly string[];
  // Kept in the public options because callers already own this census; scan
  // coverage itself is deliberately independent of today's tracked files.
  readonly tracked: ReadonlySet<string>;
  readonly root?: string;
  readonly testFile?: string;
}): ScanRecord[] => {
  const parseRecord = (line: string): ScanRecord => {
    const parsed: unknown = JSON.parse(line);
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      !("directory" in parsed) ||
      typeof parsed.directory !== "string" ||
      ("pattern" in parsed && typeof parsed.pattern !== "string") ||
      ("recursive" in parsed && parsed.recursive !== true)
    ) {
      panic(`Invalid script test scan record: ${line}`);
    }
    const directory = resolveTracePath({
      value: parsed.directory,
      cwd: workingDirectory(undefined),
      context: "cannot resolve the working directory of a scan log record",
    });
    if ("pattern" in parsed && typeof parsed.pattern === "string") {
      return {
        directory,
        pattern: parsed.pattern,
      };
    }
    return {
      directory,
    };
  };
  const records = scanLog.split("\n").filter(Boolean).map(parseRecord);
  const commandRecords = commandScans({ trace, root, testFile });
  const resolverDirectories = closureDirectories(closure, root);
  // A glob lists each directory from where it starts down to its static
  // prefix; the glob's own record carries the coverage check.
  const walkedDirectories = new Set(records.flatMap(walkedDirectoriesOf));
  // Bun module resolution issues getdents64 on directories along the static
  // import closure; JS-level scans (scanLog) and child-process scans (execve)
  // never set listing: true and still require structural coverage everywhere.
  return [...records, ...commandRecords].filter((record) => {
    const listed = path.resolve(root, record.directory);
    return (
      !(
        record.listing === true &&
        (resolverDirectories.has(listed) || walkedDirectories.has(listed))
      ) && !scanCovered({ record, declared, root })
    );
  });
};

type Verification = {
  readonly testFile: string;
  readonly graph: ReturnType<typeof buildImportGraph>;
  readonly tracked: ReadonlySet<string>;
};

type RunOptions = {
  readonly command: readonly string[];
  /** Trace the one test file of `command` against its declarations. */
  readonly verification?: Verification;
};

/**
 * Runs `command` with its output in files, then prints it whole, so commands
 * running at once never interleave their reports. Files, not pipes: a piped
 * stdout is truncated for large test reports.
 */
const run = async ({ command, verification }: RunOptions): Promise<boolean> => {
  const directory = mkdtempSync(path.join(tmpdir(), "unlisted-script-tests-"));
  const stdoutPath = path.join(directory, "stdout.log");
  const stderrPath = path.join(directory, "stderr.log");
  try {
    const tracePath = path.join(directory, "trace.log");
    const scanLogPath = path.join(directory, "scans.log");
    writeFileSync(scanLogPath, "");
    const testCommand =
      verification !== undefined &&
      command[0] === "bun" &&
      command[1] === "test"
        ? [
            command[0],
            command[1],
            "--preload",
            path.join(REPO_ROOT, SCAN_PRELOAD_PATH),
            ...command.slice(2),
          ]
        : [...command];
    const invoked =
      verification === undefined
        ? testCommand
        : [
            "strace",
            "-f",
            // A kernel filter stops the test only at the traced calls; without
            // it every syscall of Bun's threads round-trips through strace.
            "--seccomp-bpf",
            "-yy",
            // strace cuts strings at 32 bytes by default; a cut path would
            // not match a tracked file and escape verification.
            "-s",
            String(TRACE_STRING_LIMIT),
            "-e",
            SCRIPT_TEST_TRACE_FILTER,
            "-o",
            tracePath,
            ...testCommand,
          ];
    const started = performance.now();
    const child = Bun.spawn(invoked, {
      cwd: REPO_ROOT,
      stdout: Bun.file(stdoutPath),
      stderr: Bun.file(stderrPath),
      env:
        verification === undefined
          ? process.env
          : { ...process.env, SCRIPT_TEST_SCAN_LOG: scanLogPath },
    });
    const exitCode = await child.exited;
    console.log(`$ ${command.join(" ")}`);
    process.stdout.write(readFileSync(stdoutPath, "utf-8"));
    process.stderr.write(readFileSync(stderrPath, "utf-8"));
    if (verification === undefined) {
      return exitCode === 0;
    }
    const { testFile, graph, tracked } = verification;
    const exited = performance.now();
    const contexts = traceContexts({
      trace: readFileSync(tracePath, "utf-8"),
      root: REPO_ROOT,
    });
    const closure = tracedAllowance(
      (file) => graph.closure(file),
      testFile,
      declaredInputs.get(testFile) ?? [],
    );
    const undeclared = undeclaredTracedFiles({
      trace: contexts,
      closure,
      declared: declaredInputs.get(testFile) ?? [],
      tracked,
    });
    const scans = uncoveredScans({
      scanLog: readFileSync(scanLogPath, "utf-8"),
      trace: contexts,
      closure,
      declared: declaredInputs.get(testFile) ?? [],
      tracked,
      testFile,
    });
    console.log(
      `Traced ${testFile} in ${Math.round(exited - started)}ms, analyzed in ${Math.round(performance.now() - exited)}ms.`,
    );
    for (const file of undeclared) {
      console.error(`${testFile} opened undeclared tracked file ${file}`);
    }
    for (const uncovered of scans) {
      const declaration = scanInputDeclaration(uncovered.directory);
      console.error(
        `${testFile}: scans ${uncovered.directory} (${uncovered.pattern ?? "directory entries"}) without a declared glob covering it; add ${JSON.stringify(declaration)} to inputs[${JSON.stringify(testFile)}] in ${SCRIPT_TEST_INPUTS_PATH}`,
      );
    }
    return exitCode === 0 && undeclared.length === 0 && scans.length === 0;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
};

/** Bun test processes at once: two, so this check and the other checks
 *  of the job's pool stay close to the runner's four cores. */
const UNLISTED_TEST_GROUPS = 2;

/** Traced tests at once. The nightly job runs nothing else, so its four
 *  cores carry three tests, their tracers and this process. */
const TRACED_TEST_LANES = 3;

if (import.meta.main) {
  const options = parseScriptTestArguments(process.argv.slice(2));
  if (options.type === "invalid") {
    console.error(
      `Usage: bun scripts/run-unlisted-script-tests.ts [--check-declarations | [--depth] [--timeout <positive integer>] | --verify-declarations [--timeout <positive integer>] [--depth-timeout <positive integer>]]\n${options.message}`,
    );
    process.exitCode = 2;
  } else if (options.mode === SCRIPT_TEST_MODES.checkDeclarations) {
    const tests = discoverScriptTests();
    const error = scriptTestDeclarationError(tests);
    if (error === undefined) {
      console.log(
        `Checked input declarations for ${tests.length} script test file(s).`,
      );
    } else {
      console.error(error);
      process.exitCode = 1;
    }
  } else {
    // Pooled checks run their commands from the check pool registries.
    const workflowText = readCiCheckCommandText(REPO_ROOT);
    const discovered = unlistedTests(discoverScriptTests(), workflowText);
    const unlisted =
      options.mode === SCRIPT_TEST_MODES.verifyDeclarations
        ? verificationOrder(discovered, DEPTH_TESTS)
        : selectScriptTests(discovered, DEPTH_TESTS, options.depth);
    const base =
      options.mode === SCRIPT_TEST_MODES.affected
        ? comparisonBase()
        : undefined;
    const changed = base === undefined ? [] : changedFilesSince(base);
    const { selection, traced: tracedTests } = planScriptTestRun({
      mode: options.mode,
      tests: unlisted,
      comparison:
        base === undefined
          ? undefined
          : {
              changed,
              declarationChanges: changed.includes(SCRIPT_TEST_INPUTS_PATH)
                ? changedDeclarations(declarationsAt(base), scriptTestInputs)
                : new Set<string>(),
            },
      selectAffected: ({ changed: files, declarationChanges }) =>
        selectAffectedScriptTests({
          tests: unlisted,
          changed: files,
          declarationChanges,
        }),
    });
    console.log(
      `Selected ${selection.files.length} and skipped ${selection.skipped} unlisted script test file(s).`,
    );
    if (selection.reason !== undefined) {
      console.log(`Full run: ${selection.reason}.`);
    }
    const traced = new Set(tracedTests);
    const hasStrace = () =>
      Bun.spawnSync(["sh", "-c", "command -v strace"], { stdout: "ignore" })
        .exitCode === 0;
    // Hosted runner images ship without strace. CI installs it only when a
    // test will be traced, so a change that traces none pays nothing for it.
    const straceAvailable = prepareStrace({
      ci: process.env["CI"] === "true",
      selectedTests: traced.size,
      available: hasStrace,
    });
    if (traced.size > 0 && !straceAvailable) {
      console.log("Tracing skipped: strace is not installed.");
      traced.clear();
    }
    console.log(
      traced.size === 0
        ? "Running untraced; the nightly declaration run verifies declared inputs."
        : `Tracing ${traced.size} test file(s) against their declared inputs.`,
    );
    const graph = buildImportGraph(REPO_ROOT, [
      ...selection.files.filter((file) => file.endsWith(".ts")),
      ...selection.files.flatMap((file) =>
        traced.has(file) ? declaredModules(declaredInputs.get(file) ?? []) : [],
      ),
      RUNNER_PATH,
      SCAN_PRELOAD_PATH,
    ]);
    const untraced = selection.files.filter((file) => !traced.has(file));
    const apiEnvironment = apiEnvironmentTests(untraced, graph.closure);
    const tracked = traced.size === 0 ? new Set<string>() : trackedFiles();
    const weightOf = (entry: string) =>
      statSync(path.join(REPO_ROOT, entry)).size;
    const depthTests = new Set(DEPTH_TESTS);
    const timeoutOf = (file: string) =>
      options.mode === SCRIPT_TEST_MODES.verifyDeclarations &&
      depthTests.has(file)
        ? (options.depthTimeout ?? options.timeout)
        : options.timeout;
    const aloneCommand = (file: string) =>
      unlistedTestCommands({
        files: [file],
        timeout: timeoutOf(file),
        shared: false,
      })[0] ?? panic(`No command for ${file}`);
    // A shared process has one time limit, so a test with its own runs alone.
    const alone = new Set(
      untraced.filter(
        (file) =>
          apiEnvironment.has(file) || timeoutOf(file) !== options.timeout,
      ),
    );
    const commands: RunOptions[] = [
      // Each traced test runs alone, so its trace names only its accesses.
      ...[...traced].map((file) => ({
        command: aloneCommand(file),
        verification: { testFile: file, graph, tracked },
      })),
      ...[...alone].map((file) => ({ command: aloneCommand(file) })),
      ...unlistedTestCommands({
        files: untraced.filter((file) => !alone.has(file)),
        timeout: options.timeout,
        shared: true,
        groups: UNLISTED_TEST_GROUPS,
        weightOf,
      }).map((command) => ({ command })),
    ];
    let nextCommand = 0;
    const results: boolean[] = [];
    await Promise.all(
      Array.from(
        {
          length: Math.min(
            traced.size === 0 ? UNLISTED_TEST_GROUPS : TRACED_TEST_LANES,
            commands.length,
          ),
        },
        async () => {
          while (nextCommand < commands.length) {
            const entry = commands[nextCommand];
            nextCommand += 1;
            if (entry !== undefined) {
              results.push(await run(entry));
            }
          }
        },
      ),
    );
    if (results.includes(false)) {
      panic("Unlisted script tests failed");
    }
    console.log(`Ran ${selection.files.length} unlisted script test file(s).`);
  }
}
