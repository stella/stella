#!/usr/bin/env bun

// Guard: the desktop native test task's turbo.json inputs, the files Rust
// embeds from outside the crate, and the CI planner's desktop Rust selection
// must all name the same paths.
//
// `apps/desktop/src-tauri` reads fixtures, translations, the clipboard type
// source, and generated API-contract files from outside the crate with
// `include_str!`/`include_bytes!`. Two lists have to stay in sync with
// those embeds: `@stll/desktop#test:native`.inputs in turbo.json (so Turbo
// caches a native pass only on the files it actually compiles) and
// `desktopRustRequired` in `scripts/ci-plan-scope.ts` (so CI runs the Rust
// jobs on a change to any of them). This script reads the Rust source itself
// as the source of truth.
//
// An embed not covered by any input fails; so does an input no embed falls
// under any more (the list can only shrink to what the crate still reads),
// and so does a path the planner would not select. A macro argument that
// is not a plain string literal cannot be verified, so it fails outright
// instead of being skipped.
//
// The planner selects the Rust jobs on a ci.yml or package.json change only
// when what they run changes there, so everything else they run has to
// select them by path: every file their steps reach, through local actions,
// the paths scripts name and TypeScript imports, must be a planner input; no
// step may run a package.json script, whose body changes outside those
// paths; and the package.json fields their steps read must be the ones the
// planner compares. A repository path behind a variable or expression other
// than the checkout root or the running action's directory fails, since the
// check cannot tell which file it names; so do a step that runs outside the
// checkout root, a package.json read the planner does not compare, and an
// import that does not resolve. Imports resolve as Bun resolves them at run
// time, through the importer's tsconfig paths and workspace package exports.
// An import that resolves into node_modules changes only with the lockfile,
// so the installed packages the jobs load must be exactly the planner's
// DESKTOP_RUST_PACKAGES, whose lockfile entries it compares; likewise the
// workspace packages they import by name, with the export subpaths they
// import, and those whose files import an installed or workspace package,
// must be DESKTOP_RUST_WORKSPACES. A job that
// runs Bun reads its settings from the checkout root, so the planner must
// select the jobs for each of them.
//
//   bun scripts/check-desktop-rust-inputs.ts

import { panic, Result } from "better-result";
import {
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import path from "node:path";

import { pushEach } from "@stll/collections";
import { isPathInside, repoRelativePath } from "@stll/portable-path";

import { matchesRootInput } from "./check-test-input-coverage.ts";
import {
  DESKTOP_RUST_MANIFEST_FIELDS,
  DESKTOP_RUST_PACKAGES,
  DESKTOP_RUST_WORKSPACES,
  desktopRustJobs,
  desktopRustRequired,
} from "./ci-plan-scope.ts";
import {
  type ImportResolver,
  sourceImportClosure,
} from "./detect-route-smoke-changes.ts";
import {
  INSTALL_SETTINGS,
  packageClosure,
  parseLockfile,
  WORKSPACE_DEPENDENCY_FIELDS,
} from "./landing-deploy-scope.ts";
import { sourceLineNumber } from "./source-line-number.ts";
import { repositoryActionPath } from "./workflow-actions";

// The gated jobs' local actions are listed from disk, so a Markdown file in
// one is an input of this check.
export const CI_MARKDOWN_READER_INPUTS = [".github/actions/**/*.md"];

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const TURBO_CONFIG = "turbo.json";
const TURBO_ROOT_INPUT_PREFIX = "$TURBO_ROOT$/";
const DESKTOP_DIR = "apps/desktop";
const CRATE_DIR = "apps/desktop/src-tauri";
const CRATE_SUBTREE_INPUT = "src-tauri/**";
// rustup resolves the crate's compiler from this file, so a change to it
// changes every native test result.
const TOOLCHAIN_FILE = "apps/desktop/rust-toolchain.toml";
const TASK_NAME = "@stll/desktop#test:native";
const PLANNER_SCRIPT = "scripts/ci-plan-scope.ts";
const WORKFLOW = ".github/workflows/ci.yml";
const NODE_MODULES = "node_modules";
const LOCKFILE = "bun.lock";
const SUBPATH_IMPORT_PREFIX = "#";
const BUN_COMMAND = "bun";
const SCOPE_PREFIX = "@";
// Prefixes that name the checkout root, or the running action's directory.
const WORKSPACE_PREFIX =
  /\$\{\{\s*github\.workspace\s*\}\}\/|\$GITHUB_WORKSPACE\/|\$\{GITHUB_WORKSPACE\}\//gu;
const ACTION_PATH_PREFIX =
  /\$\{\{\s*github\.action_path\s*\}\}\/|\$GITHUB_ACTION_PATH\/|\$\{GITHUB_ACTION_PATH\}\//gu;
// Regular-expression syntax characters; `-` is literal outside a class.
const REGEX_SPECIAL = /[$()*+.?[\\\]^{|}/]/gu;
// Commands that run package.json scripts or a Makefile's recipes.
const SCRIPT_RUNNERS = new Set(["make", "npm", "npx", "pnpm", "yarn"]);
// Bun's own commands, which run no package script.
const BUN_BUILTINS = new Set([
  "audit",
  "build",
  "create",
  "exec",
  "fmt",
  "info",
  "init",
  "outdated",
  "patch",
  "pm",
  "publish",
  "repl",
  "test",
  "unlink",
  "upgrade",
  "why",
  "x",
]);
// Bun commands that install and so run the root lifecycle scripts, unless
// given `--ignore-scripts`.
const BUN_INSTALLS = new Set([
  "a",
  "add",
  "i",
  "install",
  "link",
  "remove",
  "rm",
  "update",
]);
// Bun options whose value is the next word.
const BUN_VALUE_OPTIONS = new Set([
  "--config",
  "--cwd",
  "--env-file",
  "--filter",
  "--preload",
  "-F",
  "-c",
  "-r",
]);
const BUN_EVAL_OPTIONS = new Set(["--eval", "--print", "-e", "-p"]);
const SCRIPT_FILE = /\.[cm]?[jt]sx?$/u;
const NEGATION_PREFIX = "!";
const LINE_COMMENT = "//";
const BLOCK_COMMENT_OPEN = "/*";
const BLOCK_COMMENT_CLOSE = "*/";
const INCLUDE_MACRO_NAMES = ["include_str!", "include_bytes!"] as const;
const MACRO_CALL_OPEN = "(";
const WHITESPACE = /\s/u;
const UNICODE_ESCAPE_MARKER = "u";
const UNICODE_ESCAPE_CLOSE = "}";

type IncludeMacroCall =
  | {
      readonly kind: "literal";
      readonly macro: string;
      readonly line: number;
      readonly literal: string;
    }
  | {
      readonly kind: "non-literal";
      readonly macro: string;
      readonly line: number;
    };

const countNewlines = (text: string): number =>
  sourceLineNumber(text, text.length) - 1;

/**
 * Every `include_str!`/`include_bytes!` call in a Rust source file. Comments
 * and unrelated string literals are skipped so a doc comment that mentions
 * the macro by name, or an unrelated string containing its text, is never
 * mistaken for a call. The macro's argument may sit on the line after the
 * opening paren, so whitespace between `(` and the literal is skipped too. A
 * call whose argument is not a plain string literal (`concat!`, `env!`, an
 * identifier) is reported rather than silently skipped: the guard cannot
 * verify what it cannot resolve.
 */
export const extractIncludeMacroCalls = (
  source: string,
): readonly IncludeMacroCall[] => {
  const calls: IncludeMacroCall[] = [];
  let index = 0;
  let line = 1;

  const readStringLiteral = (): string => {
    index += 1;
    let value = "";
    while (index < source.length) {
      const char = source.charAt(index);
      if (char === "\\") {
        value += source.charAt(index + 1);
        index += 2;
        continue;
      }
      if (char === '"') {
        index += 1;
        return value;
      }
      if (char === "\n") {
        line += 1;
      }
      value += char;
      index += 1;
    }
    return panic(
      `check-desktop-rust-inputs: unterminated string literal starting at line ${line}`,
    );
  };

  const matchIncludeMacro = (position: number): string | undefined =>
    INCLUDE_MACRO_NAMES.find((name) =>
      source.startsWith(`${name}${MACRO_CALL_OPEN}`, position),
    );

  /**
   * A char literal (`'"'`, `'\''`, `'\u{1F600}'`) can hold a double quote,
   * which would otherwise desync the scanner's string-literal matching. A
   * lifetime (`'a`, `'static`) is not a char literal: it never closes with a
   * `'`, so the lookahead finds no match and the quote is left for the
   * default case to skip on its own.
   */
  const skipCharLiteral = (): boolean => {
    let cursor = index + 1;
    if (source.charAt(cursor) === "\\") {
      cursor =
        source.charAt(cursor + 1) === UNICODE_ESCAPE_MARKER
          ? (() => {
              const close = source.indexOf(UNICODE_ESCAPE_CLOSE, cursor);
              return close === -1 ? cursor + 2 : close + 1;
            })()
          : cursor + 2;
    } else {
      cursor += 1;
    }
    if (source.charAt(cursor) !== "'") {
      return false;
    }
    index = cursor + 1;
    return true;
  };

  while (index < source.length) {
    if (source.startsWith(LINE_COMMENT, index)) {
      const end = source.indexOf("\n", index);
      index = end === -1 ? source.length : end;
      continue;
    }
    if (source.startsWith(BLOCK_COMMENT_OPEN, index)) {
      const end = source.indexOf(BLOCK_COMMENT_CLOSE, index + 2);
      const stop =
        end === -1 ? source.length : end + BLOCK_COMMENT_CLOSE.length;
      line += countNewlines(source.slice(index, stop));
      index = stop;
      continue;
    }
    if (source.charAt(index) === "'" && skipCharLiteral()) {
      continue;
    }
    if (source.charAt(index) === '"') {
      readStringLiteral();
      continue;
    }
    if (source.charAt(index) === "\n") {
      line += 1;
      index += 1;
      continue;
    }

    const macro = matchIncludeMacro(index);
    if (macro === undefined) {
      index += 1;
      continue;
    }

    const callLine = line;
    index += macro.length + MACRO_CALL_OPEN.length;
    while (index < source.length && WHITESPACE.test(source.charAt(index))) {
      if (source.charAt(index) === "\n") {
        line += 1;
      }
      index += 1;
    }
    if (source.charAt(index) === '"') {
      calls.push({
        kind: "literal",
        line: callLine,
        literal: readStringLiteral(),
        macro,
      });
    } else {
      calls.push({ kind: "non-literal", line: callLine, macro });
    }
  }

  return calls;
};

/**
 * The repository-relative path an embed resolves to, `include_str!` paths
 * being relative to the source file that contains them (Rust's own rule).
 */
export const resolveEmbedPath = (
  rustFileRepoPath: string,
  literal: string,
): string => {
  const directory = path.posix.dirname(rustFileRepoPath);
  const resolved = path.posix.normalize(path.posix.join(directory, literal));
  if (resolved === ".." || resolved.startsWith("../")) {
    panic(
      `check-desktop-rust-inputs: ${rustFileRepoPath} embeds "${literal}", which resolves outside the repository`,
    );
  }
  return resolved;
};

const isInsideCrate = (target: string): boolean =>
  target === CRATE_DIR || target.startsWith(`${CRATE_DIR}/`);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const readTaskInputs = (root: string): readonly string[] => {
  const parsed: unknown = Bun.JSONC.parse(
    readFileSync(path.join(root, TURBO_CONFIG), "utf-8"),
  );
  const tasks = isRecord(parsed) ? parsed["tasks"] : undefined;
  if (!isRecord(tasks)) {
    panic(`${TURBO_CONFIG} must declare tasks`);
  }
  const task = tasks[TASK_NAME];
  if (!isRecord(task)) {
    panic(`${TURBO_CONFIG} must declare tasks["${TASK_NAME}"]`);
  }
  const inputs = task["inputs"];
  if (!Array.isArray(inputs)) {
    panic(`${TURBO_CONFIG}: tasks["${TASK_NAME}"].inputs must be an array`);
  }
  return inputs.filter((entry): entry is string => typeof entry === "string");
};

type DeclaredInput = { readonly raw: string; readonly resolved: string };

/**
 * Declared inputs resolved to repository-relative targets so they compare
 * directly against an embed's resolved path. A package-relative entry
 * resolves against `apps/desktop`; a `$TURBO_ROOT$/` entry against the repo
 * root. Negations are dropped: they exclude paths from the cache key, not
 * from coverage.
 */
const declaredInputs = (root: string): readonly DeclaredInput[] =>
  readTaskInputs(root)
    .filter((entry) => !entry.startsWith(NEGATION_PREFIX))
    .map((entry) => ({
      raw: entry,
      resolved: entry.startsWith(TURBO_ROOT_INPUT_PREFIX)
        ? entry.slice(TURBO_ROOT_INPUT_PREFIX.length)
        : path.posix.join(DESKTOP_DIR, entry),
    }));

const rustSourceFiles = (root: string): readonly string[] =>
  [
    ...new Bun.Glob("**/*.rs").scanSync({
      cwd: path.join(root, CRATE_DIR),
      onlyFiles: true,
    }),
  ]
    .filter((relative) => !relative.split("/").includes("target"))
    .toSorted();

type Embed = { readonly file: string; readonly line: number };

/** The package script a `bun` invocation runs, from the words after `bun`. */
const bunScriptCall = (args: readonly string[]) => {
  for (let index = 0; index < args.length; index += 1) {
    const word = args[index] ?? "";
    if (BUN_EVAL_OPTIONS.has(word)) {
      return undefined;
    }
    if (word.startsWith("-")) {
      index += BUN_VALUE_OPTIONS.has(word) ? 1 : 0;
      continue;
    }
    if (word === "run") {
      return "bun run";
    }
    if (BUN_INSTALLS.has(word)) {
      return args.includes("--ignore-scripts")
        ? undefined
        : `bun ${word} (root lifecycle scripts)`;
    }
    return word.includes("/") ||
      SCRIPT_FILE.test(word) ||
      BUN_BUILTINS.has(word)
      ? undefined
      : `bun ${word}`;
  }
  return undefined;
};

/**
 * The package script call in a `run:` string, if any. Every word counts, not
 * just a command's first, so a runner passed to a wrapper such as
 * `retry.sh npm run x` is found too.
 */
export const packageScriptCall = (run: string) => {
  for (const segment of run.split(/[\n;&|()]/u)) {
    const words = segment
      .trim()
      .split(/\s+/u)
      .map((word) => word.replaceAll(/["']/gu, ""));
    for (const [index, word] of words.entries()) {
      const name = path.posix.basename(word);
      const rest = words.slice(index + 1);
      if (SCRIPT_RUNNERS.has(name)) {
        return name;
      }
      if (
        name === "node" &&
        rest.some((arg) => arg.split("=", 1)[0] === "--run")
      ) {
        return "node --run";
      }
      const bunCall = name === "bun" ? bunScriptCall(rest) : undefined;
      if (bunCall !== undefined) {
        return bunCall;
      }
    }
  }
  return undefined;
};

/** The files of a local action's directory. */
const actionFiles = (root: string, directory: string) => {
  const absolute = path.join(root, directory);
  return existsSync(absolute) && statSync(absolute).isDirectory()
    ? [
        ...new Bun.Glob("**/*").scanSync({ cwd: absolute, onlyFiles: true }),
      ].map((file) => path.posix.join(directory, file))
    : [directory];
};

const isDirectory = (root: string, target: string) => {
  const absolute = path.join(root, target);
  return existsSync(absolute) && statSync(absolute).isDirectory();
};

const BY_PATH_FIX = `call the file by path and add it to DESKTOP_RUST_INPUTS in ${PLANNER_SCRIPT}`;
const SETUP_BUN = "oven-sh/setup-bun@";
// setup-bun's `bun-version-file` reads Bun's version from these package.json
// fields (src/utils.ts of the pinned release).
const SETUP_BUN_MANIFEST_FIELDS = ["packageManager", "engines.bun"];
const SHELL_SCRIPT = /\.(?:sh|ps1)$/u;
const ACTION_FILE = /(?:^|\/)action\.ya?ml$/u;

type Reach = { readonly target: string; readonly from: string };

// Working directories that are the checkout root.
const ROOT_WORKING_DIRECTORIES = new Set([".", "./"]);
const MANIFEST = "package.json";

/** What the gated jobs reach: errors so far, files to follow, fields read. */
type WorkflowScan = {
  readonly root: string;
  readonly errors: string[];
  readonly pending: Reach[];
  readonly manifestFields: Set<string>;
  /** A repository path, after a word boundary. */
  readonly repoPath: RegExp;
  /**
   * A variable or expression prefix directly before a repository path, or
   * any variable, expression or command substitution climbing out with `..`.
   */
  readonly prefixedPath: RegExp;
  /** Scripts whose import closure is already queued. */
  readonly importsFollowed: Set<string>;
  /** Installed packages the reached imports load. */
  readonly packages: Set<string>;
  /**
   * Directories of workspaces imported by name, with the export subpaths
   * imported, or importing a package.
   */
  readonly workspaces: Map<string, Set<string>>;
  /** The workspace package each directory belongs to, once looked up. */
  readonly directoryWorkspaces: Map<string, WorkspaceManifest | undefined>;
  /** Whether a reached step or script runs Bun. */
  runsBun: boolean;
  /** Whether the planner selects the desktop Rust jobs for the files. */
  readonly selects: (files: readonly string[]) => boolean;
};

/** Where a step or script text comes from, and the action it runs in. */
type TextSource = {
  readonly from: string;
  readonly actionDirectory: string | undefined;
};

/** The two path patterns, over the repository's real top-level directories. */
const repoPathPatterns = (root: string) => {
  const directories = readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) =>
      entry.name.replaceAll(REGEX_SPECIAL, (character) => `\\${character}`),
    )
    .join("|");
  return {
    repoPath: new RegExp(
      String.raw`(?:^|[\s"'=])(?:[$.]\/)?((?:${directories})\/[\w./-]+)`,
      "gu",
    ),
    prefixedPath: new RegExp(
      String.raw`(?:(?:\$\{\{[^}]*\}\}|\$\{\w+\}|\$\w+)\/(?:${directories}|\.\.)|\)\/\.\.)(?![\w.-])`,
      "gu",
    ),
  };
};

/** The action directory a file inside `.github/actions/<name>/` belongs to. */
const enclosingAction = (file: string) => {
  const [github, actions, name] = file.split("/");
  return github === ".github" && actions === "actions" && name !== undefined
    ? `${github}/${actions}/${name}`
    : undefined;
};

/** Whether a `run:` string calls Bun, directly or through a wrapper. */
const runsBun = (run: string) =>
  run
    .split(/[\s;&|()"']/u)
    .some((word) => path.posix.basename(word) === BUN_COMMAND);

/** Queues the paths a step or script names and rejects package scripts. */
const scanText = (
  scan: WorkflowScan,
  rawText: string,
  { from, actionDirectory }: TextSource,
) => {
  let text = rawText.replaceAll(WORKSPACE_PREFIX, "");
  if (actionDirectory !== undefined) {
    text = text.replaceAll(ACTION_PATH_PREFIX, () => `${actionDirectory}/`);
  }
  for (const [prefixed] of text.matchAll(scan.prefixedPath)) {
    scan.errors.push(
      `${from} names "${prefixed}": unknown path prefix, so the planner cannot tell which file it runs.\n` +
        `    Fix: write the path repo-relative.`,
    );
  }
  if (text.includes(MANIFEST)) {
    scan.errors.push(
      `${from} reads package.json; the planner compares only the fields setup-bun's bun-version-file reads, so a change to anything else would not select the desktop Rust jobs.\n` +
        `    Fix: take the value from a step the planner models, or add the fields to DESKTOP_RUST_MANIFEST_FIELDS in ${PLANNER_SCRIPT} and teach this check the read.`,
    );
  }
  scan.runsBun ||= runsBun(text);
  const call = packageScriptCall(text);
  if (call !== undefined) {
    scan.errors.push(
      `${from} runs a package script (${call}); its body changes without selecting the desktop Rust jobs.\n` +
        `    Fix: ${BY_PATH_FIX}.`,
    );
  }
  for (const match of text.matchAll(scan.repoPath)) {
    let target = match[1] ?? "";
    while (target.endsWith(".")) {
      target = target.slice(0, -1);
    }
    // An action-path prefix can climb out of the action directory.
    scan.pending.push({ target: path.posix.normalize(target), from });
  }
};

/**
 * Paths in a step are matched from the checkout root, so a step that runs
 * elsewhere would name files this check cannot place.
 */
const requireRootWorkingDirectory = (
  scan: WorkflowScan,
  directory: unknown,
  from: string,
) => {
  if (
    directory === undefined ||
    (typeof directory === "string" &&
      ROOT_WORKING_DIRECTORIES.has(directory.trim()))
  ) {
    return;
  }
  scan.errors.push(
    `${from} sets working-directory ${JSON.stringify(directory)}, so the paths it runs are not repo-relative.\n` +
      `    Fix: run from the checkout root and name each file repo-relative.`,
  );
};

/** The `defaults.run.working-directory` a workflow or job sets. */
const defaultWorkingDirectory = (owner: unknown) => {
  const defaults = isRecord(owner) ? owner["defaults"] : undefined;
  const run = isRecord(defaults) ? defaults["run"] : undefined;
  return isRecord(run) ? run["working-directory"] : undefined;
};

/** Records what one workflow or composite action step runs and reads. */
const scanStep = (scan: WorkflowScan, step: unknown, source: TextSource) => {
  const { from } = source;
  if (!isRecord(step)) {
    return;
  }
  const { run, uses } = step;
  requireRootWorkingDirectory(scan, step["working-directory"], from);
  const inputs = step["with"];
  if (JSON.stringify(inputs ?? {}).includes("package.json")) {
    const setupBun =
      typeof uses === "string" &&
      uses.startsWith(SETUP_BUN) &&
      isRecord(inputs) &&
      inputs["bun-version-file"] === "package.json";
    if (setupBun) {
      for (const field of SETUP_BUN_MANIFEST_FIELDS) {
        scan.manifestFields.add(field);
      }
    } else {
      scan.errors.push(
        `${from} reads package.json in a step the planner does not model (${JSON.stringify(inputs)}).\n` +
          `    Fix: add the fields it reads to DESKTOP_RUST_MANIFEST_FIELDS in ${PLANNER_SCRIPT} and teach this check the step.`,
      );
    }
  }
  if (typeof uses === "string" && uses.startsWith("./")) {
    for (const target of actionFiles(
      scan.root,
      path.posix.normalize(repositoryActionPath(uses).slice(2)),
    )) {
      scan.pending.push({ target, from });
    }
  }
  if (typeof run === "string") {
    scanText(scan, run, source);
  }
};

/**
 * The package a file installed under node_modules belongs to, from its
 * innermost node_modules directory, as Bun's global store and nested
 * installs both lay it out.
 */
const installedPackage = (file: string) => {
  const parts = file.split(path.sep);
  const index = parts.lastIndexOf(NODE_MODULES);
  const name = index === -1 ? undefined : parts[index + 1];
  if (name === undefined) {
    return undefined;
  }
  return name.startsWith(SCOPE_PREFIX)
    ? `${name}/${parts[index + 2] ?? ""}`
    : name;
};

type WorkspaceManifest = {
  readonly directory: string;
  readonly name: string | undefined;
  /** Whether the package.json declares `exports`, which the planner compares. */
  readonly declaresExports: boolean;
  /** The dependency names it declares, aliases included. */
  readonly dependencies: ReadonlySet<string>;
};

const EXPORT_ROOT = ".";

/** The workspace at a directory, recorded with no export subpath yet. */
const workspaceSubpaths = (scan: WorkflowScan, directory: string) => {
  const subpaths = scan.workspaces.get(directory) ?? new Set<string>();
  scan.workspaces.set(directory, subpaths);
  return subpaths;
};

/** A bare specifier's package name: `@scope/name/sub` is `@scope/name`. */
const specifierPackage = (specifier: string) => {
  const [first = "", second = ""] = specifier.split("/");
  return first.startsWith(SCOPE_PREFIX) ? `${first}/${second}` : first;
};

const isBareSpecifier = (specifier: string) =>
  !specifier.startsWith(".") && !path.isAbsolute(specifier);

/** The nearest package.json at or above a repository directory. */
const directoryWorkspace = (
  scan: WorkflowScan,
  directory: string,
): WorkspaceManifest | undefined => {
  if (scan.directoryWorkspaces.has(directory)) {
    return scan.directoryWorkspaces.get(directory);
  }
  const manifest = path.join(scan.root, directory, MANIFEST);
  let workspace: WorkspaceManifest | undefined;
  if (existsSync(manifest)) {
    const parsed: unknown = JSON.parse(readFileSync(manifest, "utf-8"));
    const declared = isRecord(parsed) ? parsed["name"] : undefined;
    workspace = {
      directory,
      name: typeof declared === "string" ? declared : undefined,
      declaresExports: isRecord(parsed) && parsed["exports"] !== undefined,
      dependencies: new Set(
        WORKSPACE_DEPENDENCY_FIELDS.flatMap((field) => {
          const ranges = isRecord(parsed) ? parsed[field] : undefined;
          return isRecord(ranges) ? Object.keys(ranges) : [];
        }),
      ),
    };
  } else if (directory !== ".") {
    workspace = directoryWorkspace(scan, path.posix.dirname(directory));
  }
  scan.directoryWorkspaces.set(directory, workspace);
  return workspace;
};

/**
 * The package.json named `name` at or above a directory. A nested manifest
 * under a resolved target, such as an unnamed `dist/package.json`, does
 * not own a bare import of the package.
 */
const namedWorkspace = (
  scan: WorkflowScan,
  { directory, name }: { directory: string; name: string },
): WorkspaceManifest | undefined => {
  const workspace = directoryWorkspace(scan, directory);
  if (workspace === undefined || workspace.name === name) {
    return workspace;
  }
  return workspace.directory === "."
    ? undefined
    : namedWorkspace(scan, {
        directory: path.posix.dirname(workspace.directory),
        name,
      });
};

/**
 * The lockfile key an installed import loads: its package name, or the
 * alias the importer's package.json declares for it (`npm:` aliases install
 * under the real name but lock under the alias). An import the check cannot
 * tie to a key is an error.
 */
const lockfileKey = (
  scan: WorkflowScan,
  { importer, specifier, installed }: InstalledImport,
) => {
  const name = specifierPackage(specifier);
  if (isBareSpecifier(specifier) && name === installed) {
    return installed;
  }
  const importerWorkspace = directoryWorkspace(
    scan,
    path.posix.dirname(importer),
  );
  if (
    isBareSpecifier(specifier) &&
    importerWorkspace?.dependencies.has(name) === true
  ) {
    return name;
  }
  scan.errors.push(
    `${importer} imports "${specifier}", installed as "${installed}", without declaring it as a dependency, so the planner cannot tell which lockfile entry it loads.\n` +
      `    Fix: import the package by the name its package.json declares.`,
  );
  return undefined;
};

type InstalledImport = {
  readonly importer: string;
  readonly specifier: string;
  readonly installed: string;
};

/** Records the workspace whose declared dependencies an importer resolves. */
const recordImporterWorkspace = (scan: WorkflowScan, importer: string) => {
  const workspace = directoryWorkspace(scan, path.posix.dirname(importer));
  if (workspace?.name === undefined) {
    scan.errors.push(
      `${importer} imports a package but belongs to no named package.json, so the planner cannot tell which declared dependencies it resolves.\n` +
        `    Fix: give its package.json a name.`,
    );
    return;
  }
  workspaceSubpaths(scan, workspace.directory);
};

/**
 * Resolves an import as Bun does at run time: through the importer's
 * tsconfig paths and each workspace package's exports. A failure is an
 * error, so an import this check cannot place never goes unchecked. An
 * installed package is recorded rather than followed: it changes only with
 * the lockfile, whose entries for it the planner compares.
 */
const installedImports =
  (scan: WorkflowScan): ImportResolver =>
  (importer, specifier) => {
    const directory = path.join(scan.root, path.posix.dirname(importer));
    return Result.try(() => Bun.resolveSync(specifier, directory)).match({
      ok: (resolved) => {
        // A builtin such as `node:fs` resolves to itself.
        if (!path.isAbsolute(resolved)) {
          return [];
        }
        // Bun returns a real path only where it followed a symlink.
        const root = realpathSync(scan.root);
        const file = realpathSync(resolved);
        const installed = installedPackage(file);
        if (installed !== undefined) {
          const key = lockfileKey(scan, { importer, specifier, installed });
          if (key !== undefined) {
            scan.packages.add(key);
          }
          recordImporterWorkspace(scan, importer);
          return [];
        }
        if (!isPathInside(root, file)) {
          scan.errors.push(
            `${importer} imports "${specifier}", which resolves to ${file}, outside the repository and node_modules, so the planner cannot tell when it changes.\n` +
              `    Fix: import a repository file or an installed package.`,
          );
          return [];
        }
        const relative = repoRelativePath(root, file);
        // The importer's package.json `imports` field resolves a # import.
        if (specifier.startsWith(SUBPATH_IMPORT_PREFIX)) {
          recordImporterWorkspace(scan, importer);
          return [relative];
        }
        // A workspace package imported by name, through its node_modules link.
        const name = specifierPackage(specifier);
        const workspace = isBareSpecifier(specifier)
          ? namedWorkspace(scan, {
              directory: path.posix.dirname(relative),
              name,
            })
          : undefined;
        if (workspace?.name === name) {
          const subpath = `${EXPORT_ROOT}${specifier.slice(name.length)}`;
          workspaceSubpaths(scan, workspace.directory).add(subpath);
          recordImporterWorkspace(scan, importer);
          // Without exports a subpath resolves straight to a file path,
          // which the planner does not compare.
          if (subpath !== EXPORT_ROOT && !workspace.declaresExports) {
            const manifest = path.posix.join(workspace.directory, MANIFEST);
            scan.errors.push(
              `${importer} imports "${specifier}", a subpath of a workspace without exports, so the planner cannot tell when its resolution changes.\n` +
                `    Fix: add an exports entry for "${subpath}" to ${manifest}.`,
            );
          }
        }
        return [relative];
      },
      err: () => {
        scan.errors.push(
          `${importer} imports "${specifier}", which does not resolve, so this check cannot tell which file it loads.\n` +
            `    Fix: install dependencies, or import a file or workspace package that exists.`,
        );
        return [];
      },
    });
  };

/** Queues what a reached file runs in turn. */
const followFile = (scan: WorkflowScan, target: string) => {
  const absolute = path.join(scan.root, target);
  if (!existsSync(absolute)) {
    return;
  }
  if (SCRIPT_FILE.test(target)) {
    if (scan.importsFollowed.has(target)) {
      return;
    }
    const closure = sourceImportClosure(
      [target],
      scan.root,
      installedImports(scan),
    );
    for (const file of closure) {
      scan.importsFollowed.add(file);
      scan.pending.push({ target: file, from: target });
    }
  } else if (ACTION_FILE.test(target)) {
    const action: unknown = Bun.YAML.parse(readFileSync(absolute, "utf-8"));
    const runs = isRecord(action) ? action["runs"] : undefined;
    const steps = isRecord(runs) ? runs["steps"] : undefined;
    for (const step of Array.isArray(steps) ? steps : []) {
      scanStep(scan, step, {
        from: target,
        actionDirectory: path.posix.dirname(target),
      });
    }
  } else if (SHELL_SCRIPT.test(target)) {
    scanText(scan, readFileSync(absolute, "utf-8"), {
      from: target,
      actionDirectory: enclosingAction(target),
    });
  }
};

/**
 * Follows every reached file to a fixed point: a script's or action's text
 * names further paths, and a TypeScript or JavaScript file reaches its
 * import closure. Every reached file must select the desktop Rust jobs.
 */
const followReached = (scan: WorkflowScan) => {
  const reached = new Set<string>();
  for (
    let next = scan.pending.pop();
    next !== undefined;
    next = scan.pending.pop()
  ) {
    const { target, from } = next;
    if (reached.has(target) || isDirectory(scan.root, target)) {
      continue;
    }
    reached.add(target);
    if (!scan.selects([target])) {
      scan.errors.push(
        `${from} reaches "${target}", which the planner does not select the desktop Rust jobs for.\n` +
          `    Fix: ${BY_PATH_FIX}.`,
      );
    }
    followFile(scan, target);
  }
};

/**
 * The planner compares only lockfile entries for the installed packages the
 * jobs load, so none of them may link to a workspace, whose files would
 * then load with no path selecting the jobs.
 */
const compareLockLinks = (scan: WorkflowScan): readonly string[] => {
  if (scan.packages.size === 0) {
    return [];
  }
  const lockPath = path.join(scan.root, LOCKFILE);
  const lock = existsSync(lockPath)
    ? Result.try(() =>
        parseLockfile(Bun.JSONC.parse(readFileSync(lockPath, "utf-8"))),
      ).unwrapOr(undefined)
    : undefined;
  if (lock === undefined) {
    return [
      `The desktop Rust jobs load installed packages, but ${LOCKFILE} is missing or does not parse, so this check cannot tell what they resolve to.\n` +
        `    Fix: restore ${LOCKFILE}.`,
    ];
  }
  const closure = packageClosure(lock, [...scan.packages]);
  if (closure.type === "missing") {
    return [
      `${LOCKFILE} installs no ${closure.names.join(", ")}, which the desktop Rust jobs load.\n` +
        `    Fix: regenerate ${LOCKFILE}.`,
    ];
  }
  const linked = [...closure.closure.workspaceDirectories].toSorted();
  return linked.length === 0
    ? []
    : [
        `The desktop Rust jobs' lockfile links installed packages they load to workspace ${linked.join(", ")}; the planner compares only lockfile entries there, so an edit to its files would not select the jobs.\n` +
          `    Fix: import the workspace directly from a file the jobs reach, or drop the link.`,
      ];
};

/** The planner selection this check holds to what the gated jobs read. */
type PlannerLists = {
  readonly manifestFields: readonly string[];
  readonly packages: readonly string[];
  readonly workspaces: Readonly<Record<string, readonly string[]>>;
  readonly selects: (files: readonly string[]) => boolean;
};

const PLANNER_LISTS = {
  manifestFields: DESKTOP_RUST_MANIFEST_FIELDS,
  packages: DESKTOP_RUST_PACKAGES,
  workspaces: DESKTOP_RUST_WORKSPACES,
  selects: desktopRustRequired,
} satisfies PlannerLists;

/** Bun reads its root settings on every run, so a job that runs Bun reads them. */
const compareBunSettings = (scan: WorkflowScan): readonly string[] =>
  scan.runsBun
    ? INSTALL_SETTINGS.filter((setting) => !scan.selects([setting])).map(
        (setting) =>
          `The desktop Rust jobs run Bun, which reads "${setting}" from the checkout root, but the planner does not select them for it.\n` +
          `    Fix: add it to DESKTOP_RUST_INPUTS in ${PLANNER_SCRIPT}.`,
      )
    : [];

const difference = (left: readonly string[], right: readonly string[]) =>
  left.filter((entry) => !right.includes(entry));

type LoadedList = {
  readonly loaded: ReadonlySet<string>;
  readonly listed: readonly string[];
};

/** What the jobs load must be what the planner compares in the lockfile. */
const comparePackages = ({
  loaded: loadedSet,
  listed,
}: LoadedList): readonly string[] => {
  const loaded = [...loadedSet].toSorted();
  const compared = [...listed].toSorted();
  if (JSON.stringify(loaded) === JSON.stringify(compared)) {
    return [];
  }
  const replacement = [
    "export const DESKTOP_RUST_PACKAGES = [",
    ...loaded.map((name) => `  ${JSON.stringify(name)},`),
    "] as const;",
  ].join("\n");
  return [
    `The desktop Rust jobs load installed packages the planner does not compare (${JSON.stringify(difference(loaded, compared))}), or it compares installed packages they no longer load (${JSON.stringify(difference(compared, loaded))}), so a lockfile change to one would not select them.\n` +
      `    Fix: set DESKTOP_RUST_PACKAGES in ${PLANNER_SCRIPT} to:\n${replacement}`,
  ];
};

type LoadedWorkspaces = {
  readonly loaded: ReadonlyMap<string, ReadonlySet<string>>;
  readonly listed: Readonly<Record<string, readonly string[]>>;
};

/**
 * The workspaces the jobs load, and the export subpaths they import from
 * each, must be those whose bun.lock and package.json entries the planner
 * compares.
 */
const compareWorkspaces = ({
  loaded,
  listed,
}: LoadedWorkspaces): readonly string[] => {
  const sorted = (entries: Iterable<[string, Iterable<string>]>) =>
    [...entries]
      .map(
        ([directory, subpaths]) =>
          [directory, [...subpaths].toSorted()] as const,
      )
      .toSorted(([left], [right]) => (left < right ? -1 : 1));
  const actual = sorted(loaded);
  const compared = sorted(Object.entries(listed));
  if (JSON.stringify(actual) === JSON.stringify(compared)) {
    return [];
  }
  const replacement = [
    "export const DESKTOP_RUST_WORKSPACES = {",
    ...actual.map(
      ([directory, subpaths]) =>
        `  ${JSON.stringify(directory)}: ${JSON.stringify(subpaths)},`,
    ),
    "} as const;",
  ].join("\n");
  return [
    `The desktop Rust jobs load workspace packages and export subpaths ${JSON.stringify(Object.fromEntries(actual))}, but the planner compares ${JSON.stringify(Object.fromEntries(compared))}, so a lockfile or package.json change to one would not select them.\n` +
      `    Fix: set DESKTOP_RUST_WORKSPACES in ${PLANNER_SCRIPT} to:\n${replacement}`,
  ];
};

/**
 * Everything a gated job runs, followed through scripts, local actions and
 * imports, must select the jobs; none of it may call a package script; and
 * the package.json fields its steps read and the installed packages it
 * loads must be the ones the planner compares.
 */
export const checkDesktopRustWorkflow = (
  root: string,
  planner: PlannerLists = PLANNER_LISTS,
): readonly string[] => {
  const scan: WorkflowScan = {
    root,
    errors: [],
    pending: [],
    manifestFields: new Set(),
    ...repoPathPatterns(root),
    importsFollowed: new Set(),
    packages: new Set(),
    workspaces: new Map(),
    directoryWorkspaces: new Map(),
    runsBun: false,
    selects: planner.selects,
  };
  const workflowText = readFileSync(path.join(root, WORKFLOW), "utf-8");
  const jobs = desktopRustJobs(workflowText);
  requireRootWorkingDirectory(
    scan,
    defaultWorkingDirectory(Bun.YAML.parse(workflowText)),
    `${WORKFLOW} defaults`,
  );
  if (Object.keys(jobs).length === 0) {
    scan.errors.push(
      `${WORKFLOW} has no job gated on desktop_rust_checks_required.\n` +
        `    Fix: restore the gate, or update ${PLANNER_SCRIPT} and this check together.`,
    );
  }
  for (const [name, job] of Object.entries(jobs)) {
    requireRootWorkingDirectory(
      scan,
      defaultWorkingDirectory(job),
      `${WORKFLOW} job ${name} defaults`,
    );
    const steps = isRecord(job) ? job["steps"] : undefined;
    for (const step of Array.isArray(steps) ? steps : []) {
      scanStep(scan, step, {
        from: `${WORKFLOW} job ${name}`,
        actionDirectory: undefined,
      });
    }
  }
  followReached(scan);
  const read = [...scan.manifestFields].toSorted();
  const compared = [...planner.manifestFields].toSorted();
  if (JSON.stringify(read) !== JSON.stringify(compared)) {
    scan.errors.push(
      `The desktop Rust jobs read package.json fields ${JSON.stringify(read)}, but the planner compares ${JSON.stringify(compared)}.\n` +
        `    Fix: make DESKTOP_RUST_MANIFEST_FIELDS in ${PLANNER_SCRIPT} list exactly the fields they read.`,
    );
  }
  return [
    ...scan.errors,
    ...comparePackages({ loaded: scan.packages, listed: planner.packages }),
    ...compareLockLinks(scan),
    ...compareWorkspaces({
      loaded: scan.workspaces,
      listed: planner.workspaces,
    }),
    ...compareBunSettings(scan),
  ];
};

export const checkDesktopRustInputs = (
  root: string,
  planner: PlannerLists = PLANNER_LISTS,
): readonly string[] => {
  const errors: string[] = [];
  const embeds = new Map<string, Embed>();

  for (const relative of rustSourceFiles(root)) {
    const rustFileRepoPath = `${CRATE_DIR}/${relative}`;
    const source = readFileSync(path.join(root, rustFileRepoPath), "utf-8");

    for (const call of extractIncludeMacroCalls(source)) {
      if (call.kind === "non-literal") {
        errors.push(
          `${rustFileRepoPath}:${call.line} calls ${call.macro}(...) with an argument that is not a plain string literal.\n` +
            `    Fix: check-desktop-rust-inputs.ts can only verify a literal path; embed a plain string literal instead.`,
        );
        continue;
      }
      const target = resolveEmbedPath(rustFileRepoPath, call.literal);
      if (isInsideCrate(target) || embeds.has(target)) {
        continue;
      }
      embeds.set(target, { file: rustFileRepoPath, line: call.line });
    }
  }

  const inputs = declaredInputs(root);

  if (
    !inputs.some((input) => matchesRootInput(TOOLCHAIN_FILE, input.resolved))
  ) {
    errors.push(
      `${TOOLCHAIN_FILE} selects the crate's compiler, but no ${TASK_NAME} input covers it.\n` +
        `    Fix: add "rust-toolchain.toml" to tasks["${TASK_NAME}"].inputs in ${TURBO_CONFIG}.`,
    );
  }

  for (const [target, { file, line }] of embeds) {
    const covered = inputs.some((input) =>
      matchesRootInput(target, input.resolved),
    );
    if (!covered) {
      errors.push(
        `${file}:${line} embeds "${target}" from outside the crate, which no ${TASK_NAME} input covers.\n` +
          `    Fix: add "${target}" (or a "dir/**" subtree above it) to tasks["${TASK_NAME}"].inputs in ${TURBO_CONFIG}.`,
      );
    }
  }

  for (const input of inputs) {
    if (input.raw === CRATE_SUBTREE_INPUT) {
      continue;
    }
    const matched = [...embeds.keys(), TOOLCHAIN_FILE].some((target) =>
      matchesRootInput(target, input.resolved),
    );
    if (!matched) {
      errors.push(
        `${TURBO_CONFIG}: tasks["${TASK_NAME}"].inputs declares "${input.raw}", which no include_str!/include_bytes! embed falls under any more.\n` +
          `    Fix: delete the input, or narrow it to what the crate still embeds.`,
      );
    }
  }

  for (const target of [...embeds.keys(), TOOLCHAIN_FILE]) {
    if (!planner.selects([target])) {
      errors.push(
        `${PLANNER_SCRIPT} does not select the desktop Rust jobs for "${target}".\n` +
          `    Fix: add the path to DESKTOP_RUST_INPUTS in ${PLANNER_SCRIPT}.`,
      );
    }
  }

  pushEach(errors, checkDesktopRustWorkflow(root, planner));
  return errors;
};

const main = (): number => {
  const errors = checkDesktopRustInputs(REPO_ROOT);
  if (errors.length > 0) {
    console.error(
      "Desktop Rust embeds, gated jobs, turbo.json inputs, and the CI planner are out of sync:\n",
    );
    for (const error of errors) {
      console.error(`- ${error}\n`);
    }
    return 1;
  }
  console.log(
    "desktop Rust inputs: OK (every include_str!/include_bytes! embed is a declared input the CI planner selects, and the gated jobs run only paths it selects and load only packages it compares).",
  );
  return 0;
};

if (import.meta.main) {
  process.exit(main());
}
