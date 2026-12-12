#!/usr/bin/env bun

// Fails when a workspace test file runs in no gating CI job.
//
// Gating CI runs `turbo run test` over every workspace package that has a
// `test` script (scripts/test-shards.ts partitions them; its test proves no
// package falls out). A test file inside a package therefore runs only when
// that script collects it: a package without the script, a `bun test` whose
// path filters or ignore patterns miss the file, or a package runner that
// skips its directory leaves the file unrun, and nothing reports it.
//
// The rule is deliberately narrow. A tracked `*.test.ts(x)` under apps/* or
// packages/* is collected when its package's `test` script, followed through
// `bun run <script>` and the package runners below, reaches a plain `bun test`
// invocation that selects it. Every other command earns no credit, so a file
// collected some other way is listed rather than assumed. The list must name
// exactly the uncollected files: an unlisted one fails, and so does a listed
// file that is now collected or gone. It also only shrinks: `--base` refuses
// any entry the base revision's list does not have (scripts/ledger-membership.ts),
// so a new test file has to be collected, not listed. A renamed file keeps its
// entry.
//
// Root scripts/**/*.test.ts are out of scope: scripts/run-unlisted-script-tests.ts
// runs every one that no workflow step names.
//
//   bun scripts/check-workspace-test-gating.ts                exact list
//   bun scripts/check-workspace-test-gating.ts --base <ref>   CI: also only shrinks

import { panic } from "better-result";
import { readFileSync } from "node:fs";
import path from "node:path";
import * as v from "valibot";

import { listApiTestPaths } from "../apps/api/scripts/api-test-plan";
import { planTestRuns } from "../apps/web/scripts/test-run-plan";
import {
  parseReasonedLedger,
  relocateLedgerEntries,
  runLedgerMembershipGuard,
} from "./ledger-membership";
import ungated from "./ungated-workspace-tests-ledger.json" with { type: "json" };

const REPO_ROOT = path.resolve(import.meta.dir, "..");
const UNGATED_LEDGER = "scripts/ungated-workspace-tests-ledger.json";

const WORKSPACE_TEST_FILE = /^(?:apps|packages)\/[^/]+\/.+\.test\.tsx?$/u;
const WORKSPACE_TEAR_FILE =
  /^(?:apps|packages)\/[^/]+\/.+\.(?:tear\.tsx?|system\.ts)$/u;
const MAX_SCRIPT_DEPTH = 4;

/** `tear test` options whose value may follow as the next argument. */
const TEAR_TEST_VALUE_OPTIONS = new Set([
  "--test",
  "--runs",
  "--seed",
  "--max-steps",
  "--time",
  "--schedule",
  "--concurrency",
  "--replay",
  "--record",
  "--out",
  "--host",
  "--masks",
]);

/** `bun test` options whose value may follow as the next argument. */
const BUN_TEST_VALUE_OPTIONS = new Set([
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
  "--shard",
  "--timings",
]);

/** A test selection: `bun test` arguments, `tear test` arguments, or an explicit file list. */
type Collector =
  | { readonly type: "bun-test"; readonly args: readonly string[] }
  | { readonly type: "tear-test"; readonly args: readonly string[] }
  | { readonly type: "files"; readonly files: ReadonlySet<string> };

export type WorkspacePackage = {
  /** Repository-relative directory, e.g. `packages/errors`. */
  readonly dir: string;
  /** The package name, which turbo task overrides are keyed by. */
  readonly name?: string;
  readonly scripts: Readonly<Record<string, string>>;
};

/**
 * Package runners that select test files themselves. Each returns the
 * selection exactly as its runner computes it on a full run.
 */
const PACKAGE_RUNNERS = new Map<
  string,
  (packageRoot: string) => readonly Collector[]
>([
  [
    "apps/api: bun scripts/run-tests.ts",
    (packageRoot) => [
      { type: "files", files: new Set(listApiTestPaths(packageRoot)) },
    ],
  ],
  [
    "apps/web: bun scripts/run-tests.ts",
    () =>
      planTestRuns({
        argv: [],
        pathKind: () => "missing",
        testFilesIn: () => [],
      }).runs.map(({ args }): Collector => ({ type: "bun-test", args })),
  ],
]);

/** Characters a backslash escapes inside double quotes. */
const DOUBLE_QUOTE_ESCAPES = new Set(['"', "\\", "$", "`"]);

/**
 * Splits a command into the words the shell passes on: quotes join the text
 * around them (`--name='a b'` is one word) and a backslash escapes the next
 * character.
 */
const shellWords = (command: string): readonly string[] => {
  const words: string[] = [];
  let word: string | undefined;
  let quote: "'" | '"' | undefined;
  for (let index = 0; index < command.length; index += 1) {
    const char = command[index] ?? "";
    const next = command[index + 1];
    if (quote === "'") {
      quote = char === "'" ? undefined : quote;
      word = char === "'" ? word : `${word ?? ""}${char}`;
    } else if (quote === '"') {
      if (char === '"') {
        quote = undefined;
      } else if (
        char === "\\" &&
        next !== undefined &&
        DOUBLE_QUOTE_ESCAPES.has(next)
      ) {
        word = `${word ?? ""}${next}`;
        index += 1;
      } else {
        word = `${word ?? ""}${char}`;
      }
    } else if (/\s/u.test(char)) {
      if (word !== undefined) {
        words.push(word);
      }
      word = undefined;
    } else if (char === "'" || char === '"') {
      quote = char;
      word ??= "";
    } else if (char === "\\" && next !== undefined) {
      word = `${word ?? ""}${next}`;
      index += 1;
    } else {
      word = `${word ?? ""}${char}`;
    }
  }
  if (word !== undefined) {
    words.push(word);
  }
  return words;
};

/**
 * A segment earns credit only as a plain command: any pipe, list, redirect,
 * subshell or substitution could mask its exit status or change what it runs.
 */
const SHELL_CONTROL = /[|;&<>()`$\\]/u;

/**
 * Quoted text the shell passes on literally: anything in single quotes, and
 * double-quoted text with nothing the shell would expand.
 */
const LITERAL_QUOTES = /'[^']*'|"[^"$`\\]*"/gu;

/** Splits a command into its `&&` list, leaving quoted `&&` in its argument. */
const andList = (command: string): readonly string[] => {
  const segments: string[] = [];
  let quote: string | undefined;
  let start = 0;
  for (let index = 0; index < command.length; index += 1) {
    const char = command[index];
    if (quote === "'") {
      quote = char === "'" ? undefined : quote;
    } else if (char === "\\") {
      // Outside single quotes a backslash escapes the next character.
      index += 1;
    } else if (quote === '"') {
      quote = char === '"' ? undefined : quote;
    } else if (char === "'" || char === '"') {
      quote = char;
    } else if (char === "&" && command[index + 1] === "&") {
      segments.push(command.slice(start, index));
      index += 1;
      start = index + 1;
    }
  }
  segments.push(command.slice(start));
  return segments;
};

/** The script `bun run <script> [args...]` delegates to, and its arguments. */
const delegation = (
  words: readonly string[],
): { script: string; args: readonly string[] } | undefined =>
  words[0] === "bun" && words[1] === "run" && words[2] !== undefined
    ? { script: words[2], args: words.slice(3) }
    : undefined;

/**
 * How a script is reached: its nesting depth, and the arguments a
 * `bun run <script> <args>` caller appends to the script's last command.
 */
type ScriptCall = {
  readonly depth?: number;
  readonly forwarded?: readonly string[];
};

/** The collectors a package script reaches through `&&`-chained commands. */
export const scriptCollectors = (
  pkg: WorkspacePackage,
  scriptName: string,
  packageRoot: string,
  { depth = 0, forwarded = [] }: ScriptCall = {},
): readonly Collector[] => {
  const command = pkg.scripts[scriptName];
  if (command === undefined || depth > MAX_SCRIPT_DEPTH) {
    return [];
  }
  const segments = andList(command);
  return segments.flatMap((segment, index) =>
    segmentCollectors(pkg, segment, packageRoot, {
      depth,
      forwarded: index === segments.length - 1 ? forwarded : [],
    }),
  );
};

/** The collectors one `&&`-separated command reaches. */
const segmentCollectors = (
  pkg: WorkspacePackage,
  rawSegment: string,
  packageRoot: string,
  { depth = 0, forwarded = [] }: ScriptCall,
): readonly Collector[] => {
  const segment = rawSegment.trim();
  if (SHELL_CONTROL.test(segment.replaceAll(LITERAL_QUOTES, "''"))) {
    return [];
  }
  const runner = PACKAGE_RUNNERS.get(`${pkg.dir}: ${segment}`);
  if (runner !== undefined) {
    return runner(packageRoot);
  }
  const words = [...shellWords(segment), ...forwarded];
  if (
    words[0] === "NODE_ENV=test" &&
    words[1] === "STELLA_LOCAL_DEV=1" &&
    words[2] === "bun" &&
    words[3] === "../../scripts/run-tear.ts"
  ) {
    return [{ type: "tear-test", args: words.slice(4) }];
  }
  if (words[0] === "tear" && words[1] === "test") {
    return [{ type: "tear-test", args: words.slice(2) }];
  }
  if (words[0] !== "bun") {
    return [];
  }
  const runnerIndex = words[1] === "--env-file=.env.example" ? 2 : 1;
  if (words[runnerIndex] === "../../scripts/run-tear.ts") {
    return [{ type: "tear-test", args: words.slice(runnerIndex + 1) }];
  }
  const bunTearIndex = words.indexOf("tear");
  if (
    bunTearIndex >= 2 &&
    words[bunTearIndex + 1] === "test" &&
    words
      .slice(1, bunTearIndex)
      .every((flag) => flag === "--bun" || flag.startsWith("--env-file="))
  ) {
    return [{ type: "tear-test", args: words.slice(bunTearIndex + 2) }];
  }
  if (words[1] === "test") {
    return [{ type: "bun-test", args: words.slice(2) }];
  }
  const delegate = delegation(words);
  return delegate === undefined
    ? []
    : scriptCollectors(pkg, delegate.script, packageRoot, {
        depth: depth + 1,
        forwarded: delegate.args,
      });
};

type TurboTasks = Readonly<
  Record<string, { readonly dependsOn?: readonly string[] } | undefined>
>;

/**
 * Whether turbo runs the package's own `test:tear` before its `test`. A
 * `<name>#test` entry replaces the generic `test` task for that package.
 */
export const turboRunsTearWithTest = (
  tasks: TurboTasks,
  name: string | undefined,
): boolean =>
  (
    (name === undefined ? undefined : tasks[`${name}#test`]) ?? tasks["test"]
  )?.dependsOn?.includes("test:tear") ?? false;

/** What gating CI collects for a package: its `test` script plus a turbo-run `test:tear`. */
export const packageTestCollectors = (
  pkg: WorkspacePackage,
  packageRoot: string,
  tasks: TurboTasks,
): readonly Collector[] => [
  ...scriptCollectors(pkg, "test", packageRoot),
  // Turbo schedules the edge even for a package without a `test` script.
  ...(turboRunsTearWithTest(tasks, pkg.name)
    ? scriptCollectors(pkg, "test:tear", packageRoot).filter(
        (collector) => collector.type === "tear-test",
      )
    : []),
];

/**
 * Whether a script ends with its only test runner, following a final
 * `bun run <script>` into the script it delegates to.
 */
const endsWithOnlyRunner = (
  pkg: WorkspacePackage,
  scriptName: string,
  packageRoot: string,
  { depth = 0, forwarded = [] }: ScriptCall = {},
): boolean => {
  const command = pkg.scripts[scriptName];
  if (command === undefined || depth > MAX_SCRIPT_DEPTH) {
    return true;
  }
  const segments = andList(command);
  const collecting = segments.map(
    (segment, index) =>
      segmentCollectors(pkg, segment, packageRoot, {
        depth,
        forwarded: index === segments.length - 1 ? forwarded : [],
      }).length > 0,
  );
  const runners = collecting.filter(Boolean).length;
  if (runners === 0) {
    return true;
  }
  if (runners !== 1 || collecting.at(-1) !== true) {
    return false;
  }
  const words = [...shellWords((segments.at(-1) ?? "").trim()), ...forwarded];
  const delegate = delegation(words);
  if (delegate !== undefined) {
    return endsWithOnlyRunner(pkg, delegate.script, packageRoot, {
      depth: depth + 1,
      forwarded: delegate.args,
    });
  }
  // Bun runs every file any filter matches, so a fixed filter keeps a
  // forwarded file from narrowing the run. A package runner selects its own.
  return (
    words[0] !== "bun" ||
    words[1] !== "test" ||
    bunTestSelection(words.slice(2)).filters.length === 0
  );
};

/**
 * `bun run test <file>` appends `<file>` to the script's last command, so a
 * `test` script must end with its only test runner, and that runner must not
 * fix a path filter. Anything chained after it receives the arguments instead,
 * and a fixed filter still matches every other file: either way the runner runs
 * everything.
 */
export const testScriptArgumentFindings = (
  packages: readonly WorkspacePackage[],
  rootOf: (pkg: WorkspacePackage) => string,
): readonly string[] =>
  packages.flatMap((pkg) =>
    endsWithOnlyRunner(pkg, "test", rootOf(pkg))
      ? []
      : [
          `${pkg.dir}/package.json: the \`test\` script must end with its only test runner, with no fixed path filter, because \`bun run test <file>\` passes the file to the last command and Bun runs every file any filter matches. Run other suites, such as test:tear, as their own turbo task that \`test\` depends on, and keep files out with --path-ignore-patterns.`,
        ],
  );

const compiledIgnoreGlobs = new Map<string, Bun.Glob>();

const matchesIgnorePattern = (pattern: string, file: string): boolean => {
  let matcher = compiledIgnoreGlobs.get(pattern);
  if (matcher === undefined) {
    matcher = new Bun.Glob(pattern);
    compiledIgnoreGlobs.set(pattern, matcher);
  }
  return matcher.match(file);
};

/**
 * Whether `bun test <args>`, run in the package root, collects `file` (a
 * package-relative path). Bun skips hidden directories and node_modules,
 * treats a `./` argument as a path prefix and any other positional argument
 * as a substring of the relative path, and drops `--path-ignore-patterns`
 * globs.
 */
/** `bun test` arguments as positional filters and ignore globs; option values are neither. */
const bunTestSelection = (
  args: readonly string[],
): { filters: readonly string[]; ignores: readonly string[] } => {
  const filters: string[] = [];
  const ignores: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? "";
    if (arg === "--") {
      continue;
    }
    if (arg.startsWith("-")) {
      const equals = arg.indexOf("=");
      const option = equals === -1 ? arg : arg.slice(0, equals);
      const inline = equals === -1 ? undefined : arg.slice(equals + 1);
      const value =
        inline ??
        (BUN_TEST_VALUE_OPTIONS.has(option) ? args[++index] : undefined);
      if (option === "--path-ignore-patterns" && value !== undefined) {
        ignores.push(value);
      }
      continue;
    }
    filters.push(arg);
  }
  return { filters, ignores };
};

export const bunTestCollects = (
  args: readonly string[],
  file: string,
): boolean => {
  if (
    file
      .split("/")
      .some((part) => part.startsWith(".") || part === "node_modules")
  ) {
    return false;
  }
  const { filters, ignores } = bunTestSelection(args);
  if (ignores.some((pattern) => matchesIgnorePattern(pattern, file))) {
    return false;
  }
  return (
    filters.length === 0 ||
    filters.some((filter) =>
      filter.startsWith("./")
        ? file === filter.slice(2) ||
          file.startsWith(`${filter.slice(2).replace(/\/$/u, "")}/`)
        : file.includes(filter),
    )
  );
};

/**
 * Whether `tear test <args>`, run in the package root, collects `file` (a
 * package-relative `*.tear.ts(x)` path). Without positional arguments, `tear test`
 * discovers every `*.tear.ts(x)` under the package root; with positional paths,
 * each selects that file or directory prefix.
 */
export const tearTestCollects = (
  args: readonly string[],
  file: string,
): boolean => {
  if (
    file
      .split("/")
      .some((part) => part.startsWith(".") || part === "node_modules")
  ) {
    return false;
  }
  const targets: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? "";
    if (arg === "--") {
      continue;
    }
    if (arg.startsWith("-")) {
      const equals = arg.indexOf("=");
      const option = equals === -1 ? arg : arg.slice(0, equals);
      if (equals === -1 && TEAR_TEST_VALUE_OPTIONS.has(option)) {
        index += 1;
      }
      continue;
    }
    let target = arg.startsWith("./") ? arg.slice(2) : arg;
    while (target.endsWith("/")) {
      target = target.slice(0, -1);
    }
    targets.push(target);
  }
  return (
    (targets.length === 0 && file.split("/").length - 1 <= 4) ||
    targets.some((target) => file === target || file.startsWith(`${target}/`))
  );
};

const collects = (collector: Collector, file: string): boolean => {
  const isTear = /\.(?:tear\.tsx?|system\.ts)$/u.test(file);
  if (collector.type === "tear-test") {
    return isTear && tearTestCollects(collector.args, file);
  }
  if (isTear) {
    return false;
  }
  return collector.type === "files"
    ? collector.files.has(file)
    : bunTestCollects(collector.args, file);
};

/** Every tracked workspace test file no package `test` script collects. */
export const uncollectedTestFiles = ({
  files,
  packages,
  collectorsFor,
}: {
  readonly files: readonly string[];
  readonly packages: readonly WorkspacePackage[];
  readonly collectorsFor: (pkg: WorkspacePackage) => readonly Collector[];
}): readonly string[] => {
  const byDir = new Map(packages.map((pkg) => [pkg.dir, pkg]));
  const collectors = new Map<string, readonly Collector[]>();
  return files
    .filter(
      (file) =>
        WORKSPACE_TEST_FILE.test(file) || WORKSPACE_TEAR_FILE.test(file),
    )
    .filter((file) => {
      const dir = file.split("/").slice(0, 2).join("/");
      const pkg = byDir.get(dir);
      if (pkg === undefined) {
        return true;
      }
      const own = collectors.get(dir) ?? collectorsFor(pkg);
      collectors.set(dir, own);
      const relative = file.slice(dir.length + 1);
      return !own.some((collector) => collects(collector, relative));
    })
    .toSorted();
};

type LedgerEntry = { readonly id: string; readonly reason: string };

/** The list must name exactly the uncollected files, each with a reason. */
export const ledgerFindings = (
  ledger: readonly LedgerEntry[],
  uncollected: readonly string[],
): readonly string[] => {
  const listed = new Set(ledger.map((entry) => entry.id));
  const actual = new Set(uncollected);
  return [
    ...uncollected
      .filter((file) => !listed.has(file))
      .map(
        (file) =>
          `${file} runs in no gating job: make its package's \`test\` script collect it, or list it in ${UNGATED_LEDGER} with a reason.`,
      ),
    ...ledger
      .filter((entry) => !actual.has(entry.id))
      .map(
        (entry) =>
          `${entry.id} is listed in ${UNGATED_LEDGER} but is now collected or gone: remove its entry.`,
      ),
    ...ledger
      .filter((entry) => entry.reason.trim().length === 0)
      .map((entry) => `${entry.id} has no reason in ${UNGATED_LEDGER}.`),
    ...ledger
      .filter(
        (entry, index) =>
          ledger.findIndex((other) => other.id === entry.id) !== index,
      )
      .map((entry) => `${entry.id} is listed twice in ${UNGATED_LEDGER}.`),
  ];
};

const trackedFiles = (): readonly string[] => {
  const result = Bun.spawnSync(["git", "ls-files", "-z", "apps", "packages"], {
    cwd: REPO_ROOT,
    stderr: "pipe",
  });
  if (result.exitCode !== 0) {
    return panic(`git ls-files failed: ${result.stderr.toString()}`);
  }
  return result.stdout.toString().split("\0").filter(Boolean);
};

const readWorkspacePackages = (
  files: readonly string[],
): readonly WorkspacePackage[] =>
  files
    .filter((file) => /^(?:apps|packages)\/[^/]+\/package\.json$/u.test(file))
    .map((file) => {
      const manifest: { name?: string; scripts?: Record<string, string> } =
        JSON.parse(readFileSync(path.join(REPO_ROOT, file), "utf-8"));
      return {
        dir: path.dirname(file),
        ...(manifest.name === undefined ? {} : { name: manifest.name }),
        scripts: manifest.scripts ?? {},
      };
    });

const turboSchema = v.object({
  tasks: v.record(
    v.string(),
    v.object({ dependsOn: v.exactOptional(v.array(v.string())) }),
  ),
});

const readTurboTasks = (): TurboTasks =>
  v.parse(
    turboSchema,
    Bun.JSONC.parse(readFileSync(path.join(REPO_ROOT, "turbo.json"), "utf-8")),
  ).tasks;

export const checkWorkspaceTestGating = (): readonly string[] => {
  const files = trackedFiles();
  const packages = readWorkspacePackages(files);
  const tasks = readTurboTasks();
  const rootOf = (pkg: WorkspacePackage) => path.join(REPO_ROOT, pkg.dir);
  const uncollected = uncollectedTestFiles({
    files,
    packages,
    collectorsFor: (pkg) => packageTestCollectors(pkg, rootOf(pkg), tasks),
  });
  return [
    ...testScriptArgumentFindings(packages, rootOf),
    ...ledgerFindings(ungated, uncollected),
  ];
};

/** Refuses any list entry the base revision's list does not have. */
export const checkUngatedLedgerMembership = ({
  args,
  repoRoot = REPO_ROOT,
  log,
  error,
}: {
  readonly args: readonly string[];
  readonly repoRoot?: string;
  readonly log: (message: string) => void;
  readonly error: (message: string) => void;
}): number =>
  runLedgerMembershipGuard({
    ledgerRel: UNGATED_LEDGER,
    repoRoot,
    parseLedger: parseReasonedLedger,
    normalizeBaseEntries: (options) =>
      relocateLedgerEntries({ ...options, repoRoot }),
    label: "ungated-workspace-tests",
    remediation:
      "make the package's `test` script collect the file instead of listing it",
    args,
    log,
    error,
  });

if (import.meta.main) {
  const findings = checkWorkspaceTestGating();
  if (findings.length > 0) {
    console.error(findings.join("\n"));
    process.exit(1);
  }
  console.log(
    `Workspace test gating OK (${ungated.length} listed uncollected files).`,
  );
  const args = process.argv.slice(2);
  if (args.includes("--base")) {
    process.exit(
      checkUngatedLedgerMembership({
        args,
        log: console.log,
        error: console.error,
      }),
    );
  }
}
