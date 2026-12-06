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
// The planner selects the Rust jobs on a ci.yml change only when a gated job
// itself changes, so everything else those jobs run has to select them by
// path: each local action they use and each repository path their `run:`
// steps name must be a planner input, and a step may not run a package.json
// script, whose body changes outside ci.yml and those paths.
//
//   bun scripts/check-desktop-rust-inputs.ts

import { panic } from "better-result";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

import { matchesRootInput } from "./check-test-input-coverage.ts";
import { desktopRustJobs, desktopRustRequired } from "./ci-plan-scope.ts";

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
// A repository path a `run:` string names, after a word boundary.
const RUN_PATH =
  /(?:^|[\s"'=])(?:\.\/)?((?:scripts|\.github|apps)\/[\w./-]+)/gu;
const LOCAL_ACTION = /^[$.]\//u;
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

const countNewlines = (text: string): number => text.split("\n").length - 1;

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

/** The files of a local action the planner does not select. */
const unselectedActionFiles = (root: string, directory: string) => {
  const absolute = path.join(root, directory);
  const files =
    existsSync(absolute) && statSync(absolute).isDirectory()
      ? [
          ...new Bun.Glob("**/*").scanSync({ cwd: absolute, onlyFiles: true }),
        ].map((file) => path.posix.join(directory, file))
      : [directory];
  return files.filter((file) => !desktopRustRequired([file]));
};

const BY_PATH_FIX = `call the file by path and add it to DESKTOP_RUST_INPUTS in ${PLANNER_SCRIPT}`;

/**
 * Each gated job's local actions and `run:` paths must select the jobs, and
 * no `run:` may call a package script.
 */
export const checkDesktopRustWorkflow = (root: string): readonly string[] => {
  const errors: string[] = [];
  const jobs = desktopRustJobs(
    readFileSync(path.join(root, WORKFLOW), "utf-8"),
  );
  if (Object.keys(jobs).length === 0) {
    errors.push(
      `${WORKFLOW} has no job gated on desktop_rust_checks_required.\n` +
        `    Fix: restore the gate, or update ${PLANNER_SCRIPT} and this check together.`,
    );
  }
  for (const [name, job] of Object.entries(jobs)) {
    const steps =
      typeof job === "object" && job !== null && "steps" in job
        ? job.steps
        : [];
    for (const step of Array.isArray(steps) ? steps : []) {
      if (!isRecord(step)) {
        continue;
      }
      const { run, uses } = step;
      if (typeof uses === "string" && LOCAL_ACTION.test(uses)) {
        for (const file of unselectedActionFiles(
          root,
          path.posix.normalize(uses.slice(2)),
        )) {
          errors.push(
            `${WORKFLOW}: job ${name} uses ${uses}, but the planner does not select the desktop Rust jobs for "${file}".\n` +
              `    Fix: add the action directory to DESKTOP_RUST_INPUTS in ${PLANNER_SCRIPT}.`,
          );
        }
      }
      if (typeof run !== "string") {
        continue;
      }
      const call = packageScriptCall(run);
      if (call !== undefined) {
        errors.push(
          `${WORKFLOW}: job ${name} runs a package script (${call}) in ${JSON.stringify(run)}; its body changes without selecting the job.\n` +
            `    Fix: ${BY_PATH_FIX}.`,
        );
      }
      for (const match of run.matchAll(RUN_PATH)) {
        let file = match[1] ?? "";
        while (file.endsWith(".")) {
          file = file.slice(0, -1);
        }
        if (!desktopRustRequired([file])) {
          errors.push(
            `${WORKFLOW}: job ${name} names "${file}", which the planner does not select the desktop Rust jobs for.\n` +
              `    Fix: ${BY_PATH_FIX}.`,
          );
        }
      }
    }
  }
  return errors;
};

export const checkDesktopRustInputs = (root: string): readonly string[] => {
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
    if (!desktopRustRequired([target])) {
      errors.push(
        `${PLANNER_SCRIPT} does not select the desktop Rust jobs for "${target}".\n` +
          `    Fix: add the path to DESKTOP_RUST_INPUTS in ${PLANNER_SCRIPT}.`,
      );
    }
  }

  errors.push(...checkDesktopRustWorkflow(root));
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
    "desktop Rust inputs: OK (every include_str!/include_bytes! embed is a declared input the CI planner selects, and the gated jobs run only paths it selects).",
  );
  return 0;
};

if (import.meta.main) {
  process.exit(main());
}
