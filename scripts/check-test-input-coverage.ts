#!/usr/bin/env bun

// Guard: a package's tests may not read files outside the package unless
// turbo.json declares those files as inputs of that package's `test` task.
//
// CI scopes `bun run test` per package. Turbo selects a package when its own
// files, or a workspace dependency's files, changed — so a test that reaches
// through the filesystem into another package runs only when its own package
// happens to change, and Turbo may replay a cached pass over the file it
// asserts on. A guard in apps/api that asserted on apps/web route source was
// therefore invisible to web-only pull requests until main was already red.
//
// A `$TURBO_ROOT$/...` entry on `<name>#test` fixes both halves at once:
// scripts/test-scope.ts adds the package to the test filter when a changed
// file matches one, and the entry joins the task's cache key.
//
// The guard binds declaration and tests in both directions. An undeclared
// outside read fails, naming the two remedies; a declared input that no test
// in the package reads any more fails as stale, so the table can only shrink.
//
//   bun scripts/check-test-input-coverage.ts

import { panic, Result } from "better-result";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { API, ModuleKind, ModuleResolutionKind } from "tsrs/async";

import { pushEach } from "@stll/collections";
import { isPathInside, repoRelativePath } from "@stll/portable-path";

import { failCheck } from "../packages/scripts/src/check-failure";
import {
  type CallExpression,
  type ImportDeclaration,
  locator,
  type Node,
  type ObjectMethodProperty,
  type ObjectProperty,
  parseSource,
  type Program,
  type TemplateElement,
  walk,
} from "../packages/scripts/src/syntax-tree";
import { readStringLiterals, readTestInputs } from "./test-input-readers";

export { readStringLiterals, readTestInputs } from "./test-input-readers";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const WORKSPACE_PARENTS = ["apps", "packages"] as const;
const TURBO_CONFIG = "turbo.json";
const TURBO_ROOT_INPUT_PREFIX = "$TURBO_ROOT$/";
const RECURSIVE_GLOB_SUFFIX = "/**";
const TEST_TASK_SUFFIX = "#test";
// Shared test helpers read fixtures on a test's behalf, so their literals count
// as the test's reads.
const TEST_FILE_GLOBS = [
  "**/*.test.{ts,tsx}",
  "**/tests/helpers/**/*.{ts,tsx}",
  "**/test-support/**/*.{ts,tsx}",
];
const WORKSPACE_DEPENDENCY_PROTOCOL = "workspace:";

/**
 * A change to these selects every task and joins every cache key on its own
 * (Turbo's root configuration and lockfile), so a test reading them needs no
 * declaration.
 */
const TURBO_GLOBAL_INPUTS = new Set(["package.json", "bun.lock", TURBO_CONFIG]);
const TEST_MODULE_RESOLUTION_OPTIONS = {
  allowImportingTsExtensions: true,
  module: ModuleKind.ESNext,
  moduleResolution: ModuleResolutionKind.Bundler,
};

/** Directories no test reads as repository source. */
const IGNORED_SEGMENTS = [
  "node_modules",
  ".git",
  "dist",
  "build",
  ".turbo",
  ".cache",
  ".astro",
  "coverage",
] as const;
const IGNORED_SEGMENT_SET = new Set<string>(IGNORED_SEGMENTS);

/**
 * Calls whose string arguments are values rather than paths: a matcher compares
 * text the test already read (`expect(configSource).toContain("apps/web/…")`),
 * which renaming that web file cannot break. Every other call, including a
 * `test` or `describe` body where a literal may feed a read through a variable,
 * counts as a read, so the guard fails closed.
 */
const NON_READ_CALLS = new Set([
  "expect",
  "toBe",
  "toContain",
  "toContainEqual",
  "toContainKey",
  "toContainValue",
  "toEndWith",
  "toEqual",
  "toHaveProperty",
  "toInclude",
  "toMatch",
  "toMatchInlineSnapshot",
  "toMatchSnapshot",
  "toStartWith",
  "toStrictEqual",
]);

const GLOB_CHARACTER = /[*?]/u;
const MAX_BRACE_EXPANSIONS = 64;

type BraceGroup = {
  readonly alternatives: readonly string[];
  readonly prefix: string;
  readonly suffix: string;
};

/** The first closed top-level `{a,b}` group of a pattern. */
const firstBraceGroup = (pattern: string): BraceGroup | undefined => {
  const open = pattern.indexOf("{");
  if (open === -1) {
    return undefined;
  }
  let depth = 0;
  let close = -1;
  const alternatives: string[] = [];
  let current = "";
  for (let index = open; index < pattern.length; index += 1) {
    const char = pattern.charAt(index);
    if (char === "{") {
      depth += 1;
      if (depth === 1) {
        continue;
      }
    }
    if (char === "}") {
      depth -= 1;
      if (depth === 0) {
        close = index;
        break;
      }
    }
    if (char === "," && depth === 1) {
      alternatives.push(current);
      current = "";
      continue;
    }
    current += char;
  }
  if (close === -1) {
    return undefined;
  }
  alternatives.push(current);
  return {
    alternatives,
    prefix: pattern.slice(0, open),
    suffix: pattern.slice(close + 1),
  };
};

/**
 * `{apps,packages}/**` expands to `apps/**` and `packages/**`. Expansion is
 * depth-first and stops at the cap, so the cap bounds the work as well as the
 * result: a literal with many groups (an inline JSON snapshot) has
 * exponentially many expansions.
 */
export const expandBraces = (pattern: string): readonly string[] => {
  const expanded: string[] = [];
  const pending = [pattern];
  while (pending.length > 0 && expanded.length < MAX_BRACE_EXPANSIONS) {
    const next = pending.pop();
    if (next === undefined) {
      continue;
    }
    const group = firstBraceGroup(next);
    if (group === undefined) {
      expanded.push(next);
      continue;
    }
    for (const alternative of group.alternatives.toReversed()) {
      pending.push(`${group.prefix}${alternative}${group.suffix}`);
    }
  }
  return expanded;
};

type TargetCandidate = {
  /** The literal was a glob, so this path is the tree it scans. */
  readonly fromGlob: boolean;
  readonly path: string;
};

const trimTrailingSlashes = (value: string): string => {
  let end = value.length;
  while (end > 0 && value.charAt(end - 1) === "/") {
    end -= 1;
  }
  return value.slice(0, end);
};

/**
 * The directory a glob scans from. A wildcard with no directory before it
 * (`**\/*.ts`, `apps*`) scans from wherever the caller resolves it, so there is
 * no repository path to name.
 */
const globDirectory = (expansion: string, wildcard: number): string => {
  const slash = expansion.lastIndexOf("/", wildcard);
  return slash === -1 ? "" : expansion.slice(0, slash);
};

/**
 * The repository paths a literal can reach: a plain path is itself, a glob is
 * the deepest directory above its first wildcard, so a test that scans
 * `{apps,packages}` for test files reaches `apps` and `packages` themselves and
 * only a subtree input at that level covers it.
 */
export const literalTargets = (value: string): readonly TargetCandidate[] => {
  const candidates = new Map<string, TargetCandidate>();
  for (const expansion of expandBraces(value)) {
    const wildcard = expansion.search(GLOB_CHARACTER);
    const candidate =
      wildcard === -1 ? expansion : globDirectory(expansion, wildcard);
    const normalized = trimTrailingSlashes(candidate);
    if (normalized !== "") {
      candidates.set(normalized, {
        fromGlob: wildcard !== -1,
        path: normalized,
      });
    }
  }
  return [...candidates.values()];
};

/**
 * `existsSync` answers case-insensitively on macOS, which makes the root
 * `VERSION` file swallow every `"version"` literal in a test. Paths are matched
 * segment by segment against real directory entries instead, and the listings
 * are cached because one test file resolves hundreds of literals.
 */
const directoryEntries = new Map<string, ReadonlySet<string>>();

const existsExact = (root: string, relativePath: string): boolean => {
  let directory = root;
  for (const segment of relativePath.split("/")) {
    const cached = directoryEntries.get(directory);
    const entries =
      cached ??
      new Set(
        existsSync(directory) && statSync(directory).isDirectory()
          ? readdirSync(directory)
          : ([] as string[]),
      );
    if (cached === undefined) {
      directoryEntries.set(directory, entries);
    }
    if (!entries.has(segment)) {
      return false;
    }
    directory = path.join(directory, segment);
  }
  return true;
};

type TargetClassification =
  | { readonly type: "absent" }
  | { readonly type: "package-local" }
  | { readonly type: "repository"; readonly target: string };

const isRelativeSpecifier = (candidate: string): boolean =>
  candidate === "." ||
  candidate === ".." ||
  candidate.startsWith("./") ||
  candidate.startsWith("../");

const isInside = (target: string, directory: string): boolean =>
  target === directory || target.startsWith(`${directory}/`);

/**
 * A literal resolves against the package that owns the test first: `src/x.ts`
 * and `package.json` are package-relative in every workspace, and only a path
 * that exists at the repository root and nowhere in the package is an outside
 * read. A `./` or `../` specifier resolves from the test file's directory
 * instead (`path.join(import.meta.dirname, "../landing/...")`), so a read that
 * climbs out of the package is classified by where it lands.
 */
export const classifyTarget = ({
  candidate: { fromGlob, path: candidate },
  packageDir,
  root,
  testDir,
}: {
  readonly candidate: TargetCandidate;
  readonly packageDir: string;
  readonly root: string;
  /** Repository-relative directory of the test file. */
  readonly testDir: string;
}): TargetClassification => {
  if (
    candidate.startsWith("/") ||
    candidate
      .split("/")
      .some((segment) =>
        IGNORED_SEGMENTS.some((ignored) => ignored === segment),
      )
  ) {
    return { type: "absent" };
  }
  if (isRelativeSpecifier(candidate)) {
    const resolved = path.posix.normalize(path.posix.join(testDir, candidate));
    if (resolved === ".." || resolved.startsWith("../")) {
      return { type: "absent" };
    }
    if (isInside(resolved, packageDir)) {
      return { type: "package-local" };
    }
    return existsExact(root, resolved)
      ? { target: resolved, type: "repository" }
      : { type: "absent" };
  }
  if (existsExact(path.join(root, packageDir), candidate)) {
    return { type: "package-local" };
  }
  if (!existsExact(root, candidate)) {
    return { type: "absent" };
  }
  // A root-level name with no directory in it ("docs", "docker", ".env") is a
  // field value, a command, or a fixture filename far more often than a read.
  // Dotenv suffixes remain fixture names; actual reads use an explicit path.
  // Only a named file with an extension (`oxlint.config.ts`) reads as a path —
  // unless the literal was a glob, which says outright that it scans a tree.
  if (
    !fromGlob &&
    !candidate.includes("/") &&
    (/^\.env(?:\.|$)/u.test(candidate) ||
      candidate.lastIndexOf(".") <= 0 ||
      statSync(path.join(root, candidate)).isDirectory())
  ) {
    return { type: "absent" };
  }
  return { target: candidate, type: "repository" };
};

/**
 * Turbo inputs are matched as an exact path or a `dir/**` subtree. A pattern
 * with any other wildcard is rejected rather than guessed at: the guard cannot
 * report coverage it cannot compute.
 */
export const matchesRootInput = (target: string, input: string): boolean => {
  if (input === target) {
    return true;
  }
  if (!input.endsWith(RECURSIVE_GLOB_SUFFIX)) {
    if (GLOB_CHARACTER.test(input)) {
      panic(
        `${TURBO_CONFIG}: test input ${TURBO_ROOT_INPUT_PREFIX}${input} must be an exact path or a "dir/**" subtree`,
      );
    }
    return false;
  }
  const directory = input.slice(0, -RECURSIVE_GLOB_SUFFIX.length);
  return target === directory || target.startsWith(`${directory}/`);
};

export type Workspace = {
  readonly dependencies: readonly string[];
  readonly dir: string;
  readonly name: string;
  /** Names of its package.json scripts. */
  readonly scripts: readonly string[];
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const workspaceDependencies = (manifest: Record<string, unknown>): string[] => {
  const names: string[] = [];
  for (const field of ["dependencies", "devDependencies", "peerDependencies"]) {
    const declared = manifest[field];
    if (!isRecord(declared)) {
      continue;
    }
    for (const [name, range] of Object.entries(declared)) {
      if (
        typeof range === "string" &&
        range.startsWith(WORKSPACE_DEPENDENCY_PROTOCOL)
      ) {
        names.push(name);
      }
    }
  }
  return names;
};

export const readWorkspaces = (root: string): readonly Workspace[] => {
  const workspaces: Workspace[] = [];
  for (const parent of WORKSPACE_PARENTS) {
    const parentDir = path.join(root, parent);
    if (!existsSync(parentDir)) {
      continue;
    }
    for (const entry of readdirSync(parentDir, { withFileTypes: true })) {
      const dir = `${parent}/${entry.name}`;
      const manifestFile = path.join(root, dir, "package.json");
      if (!entry.isDirectory() || !existsSync(manifestFile)) {
        continue;
      }
      const manifest: unknown = JSON.parse(readFileSync(manifestFile, "utf-8"));
      if (!isRecord(manifest) || typeof manifest["name"] !== "string") {
        panic(`${dir}/package.json must declare a name`);
      }
      workspaces.push({
        dependencies: workspaceDependencies(manifest),
        dir,
        name: manifest["name"],
        scripts: isRecord(manifest["scripts"])
          ? Object.keys(manifest["scripts"])
          : [],
      });
    }
  }
  return workspaces.toSorted((left, right) => (left.dir < right.dir ? -1 : 1));
};

/** Dependents are selected by Turbo already, so a dependency's files are covered. */
const dependencyClosure = (
  workspace: Workspace,
  byName: ReadonlyMap<string, Workspace>,
): ReadonlySet<string> => {
  const closure = new Set<string>();
  const queue = [...workspace.dependencies];
  while (queue.length > 0) {
    const name = queue.pop();
    if (name === undefined) {
      continue;
    }
    const dependency = byName.get(name);
    if (dependency === undefined || closure.has(dependency.dir)) {
      continue;
    }
    closure.add(dependency.dir);
    pushEach(queue, dependency.dependencies);
  }
  return closure;
};

const testFiles = (root: string, workspaceDir: string): readonly string[] =>
  [
    ...new Set(
      TEST_FILE_GLOBS.flatMap((pattern) =>
        Array.from(
          new Bun.Glob(pattern).scanSync({
            cwd: path.join(root, workspaceDir),
            onlyFiles: true,
          }),
        ),
      ),
    ),
  ]
    .filter(
      (file) =>
        !file
          .split("/")
          .some((segment) =>
            IGNORED_SEGMENTS.some((ignored) => ignored === segment),
          ),
    )
    .toSorted();

/**
 * Calls that write every argument after the first into a file, local helpers
 * of the same name included. The destination stays a read candidate.
 */
const WRITE_CALLS = new Set([
  "appendFile",
  "appendFileSync",
  "writeFile",
  "writeFileSync",
]);
/** Calls that create or name the system temporary directory. */
const TEMP_DIRECTORY_CALLS = new Set(["mkdtemp", "mkdtempSync", "tmpdir"]);
/** Calls whose result is a path under their first argument. */
const PATH_EXTENSION_CALLS = new Set(["join", "resolve"]);
/** Calls whose result names the same entry as their first argument. */
const PATH_IDENTITY_CALLS = new Set(["realpath", "realpathSync"]);

/** A parsed module and what the readers below look up in it. */
type SyntaxModule = {
  readonly program: Program;
  /** Every node's parent: oxc nodes carry no parent links. */
  readonly parents: ReadonlyMap<Node, Node>;
  /**
   * The destructuring an assignment or a `for` head without a declaration
   * writes to (`[first = fallback] = list`). TypeScript reads it as the array
   * and object literals it looks like, so a default in it is an assignment.
   */
  readonly assignmentPatterns: ReadonlySet<Node>;
  /** The 1-based line of an offset. */
  readonly line: (offset: number) => number;
};

const markAssignmentPattern = (
  node: Node | null,
  patterns: Set<Node>,
): void => {
  if (node?.type === "ArrayPattern") {
    patterns.add(node);
    for (const element of node.elements) {
      markAssignmentPattern(element, patterns);
    }
  } else if (node?.type === "ObjectPattern") {
    patterns.add(node);
    for (const property of node.properties) {
      patterns.add(property);
      markAssignmentPattern(
        property.type === "Property" ? property.value : property.argument,
        patterns,
      );
    }
  } else if (node?.type === "AssignmentPattern") {
    patterns.add(node);
    markAssignmentPattern(node.left, patterns);
  } else if (node?.type === "RestElement") {
    patterns.add(node);
    markAssignmentPattern(node.argument, patterns);
  }
};

const parseModule = (fileName: string, source: string): SyntaxModule => {
  const { program, locate } = parseSource(fileName, source);
  const parents = new Map<Node, Node>();
  const assignmentPatterns = new Set<Node>();
  walk(program, (node, ancestors) => {
    const parent = ancestors.at(-1);
    if (parent !== undefined) {
      parents.set(node, parent);
    }
    if (node.type === "AssignmentExpression") {
      markAssignmentPattern(node.left, assignmentPatterns);
    } else if (
      (node.type === "ForInStatement" || node.type === "ForOfStatement") &&
      node.left.type !== "VariableDeclaration"
    ) {
      markAssignmentPattern(node.left, assignmentPatterns);
    }
  });
  return {
    assignmentPatterns,
    line: (offset) => locate(offset).line,
    parents,
    program,
  };
};

/**
 * A node's parent as TypeScript's tree has it. An optional chain has no node
 * of its own there, so the climb steps over oxc's `ChainExpression`.
 */
const parentStep = (
  node: Node,
  parents: ReadonlyMap<Node, Node>,
): { readonly child: Node; readonly parent: Node } | undefined => {
  let child = node;
  let parent = parents.get(child);
  while (parent?.type === "ChainExpression") {
    child = parent;
    parent = parents.get(parent);
  }
  return parent === undefined ? undefined : { child, parent };
};

/** Escapes a template cooks to a character of their own. */
const SIMPLE_ESCAPES: Readonly<Record<string, string>> = {
  '"': '"',
  "'": "'",
  b: "\b",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
  v: "\v",
};
const HEX_DIGIT = /^[\da-f]$/iu;
const OCTAL_DIGIT = /^[0-7]$/u;
/** Escapes that end a line continuation: they cook to nothing. */
const LINE_TERMINATORS = new Set(["\n", "\r", "\u2028", "\u2029"]);

/**
 * A `\u{...}` escape starting at `start`: its character, or its raw text
 * when it names no code point.
 */
const codePointEscape = (
  raw: string,
  start: number,
): readonly [string, number] => {
  let end = start + 3;
  while (end < raw.length && HEX_DIGIT.test(raw.charAt(end))) {
    end += 1;
  }
  const digits = raw.slice(start + 3, end);
  const value = digits === "" ? -1 : Number.parseInt(digits, 16);
  const closed = raw.charAt(end) === "}";
  if (closed) {
    end += 1;
  }
  return value < 0 || value > 0x10_ff_ff || !closed
    ? [raw.slice(start, end), end]
    : [String.fromCodePoint(value), end];
};

/**
 * A `\uXXXX` or `\xXX` escape starting at `start` with `length` hex digits:
 * its character, or its raw text up to the first digit missing.
 */
const hexEscape = (
  raw: string,
  start: number,
  length: number,
): readonly [string, number] => {
  for (let end = start + 2; end < start + 2 + length; end += 1) {
    if (!HEX_DIGIT.test(raw.charAt(end))) {
      return [raw.slice(start, end), end];
    }
  }
  const end = start + 2 + length;
  return [
    String.fromCodePoint(Number.parseInt(raw.slice(start + 2, end), 16)),
    end,
  ];
};

/**
 * The text of the escape starting at `start` in a template's raw text, and
 * where it ends, as TypeScript's scanner cooks it in a tagged template: an
 * invalid escape (`\unknown`, `\x7`, `\1`) keeps its raw text.
 */
const templateEscape = (
  raw: string,
  start: number,
): readonly [string, number] => {
  const escaped = raw.charAt(start + 1);
  let end = start + 2;
  if (escaped === "0" && !/^\d$/u.test(raw.charAt(end))) {
    return ["\0", end];
  }
  if (/^[0-7]$/u.test(escaped)) {
    // Up to two more octal digits after 0 to 3, one more after 4 to 7.
    for (let more = escaped <= "3" ? 2 : 1; more > 0; more -= 1) {
      if (OCTAL_DIGIT.test(raw.charAt(end))) {
        end += 1;
      }
    }
    return [raw.slice(start, end), end];
  }
  if (escaped === "8" || escaped === "9") {
    return [raw.slice(start, end), end];
  }
  if (escaped === "u") {
    return raw.charAt(end) === "{"
      ? codePointEscape(raw, start)
      : hexEscape(raw, start, 4);
  }
  if (escaped === "x") {
    return hexEscape(raw, start, 2);
  }
  if (LINE_TERMINATORS.has(escaped)) {
    return ["", escaped === "\r" && raw.charAt(end) === "\n" ? end + 1 : end];
  }
  return [SIMPLE_ESCAPES[escaped] ?? escaped, end];
};

/**
 * A template part's text as TypeScript reads it. oxc cooks none of a tagged
 * template part that holds an invalid escape (in practice `String.raw`);
 * TypeScript cooks its valid escapes and keeps the invalid ones raw.
 */
const templateText = (quasi: TemplateElement): string => {
  if (quasi.value.cooked !== null) {
    return quasi.value.cooked;
  }
  const { raw } = quasi.value;
  let text = "";
  let index = 0;
  for (
    let backslash = raw.indexOf("\\");
    backslash !== -1;
    backslash = raw.indexOf("\\", index)
  ) {
    const [value, end] = templateEscape(raw, backslash);
    text += raw.slice(index, backslash) + value;
    index = end;
  }
  return text + raw.slice(index);
};

/** A string literal's or a plain template's text, else none. */
const stringText = (node: Node | null | undefined): string | undefined => {
  if (node?.type === "Literal") {
    return typeof node.value === "string" ? node.value : undefined;
  }
  if (node?.type === "TemplateLiteral" && node.expressions.length === 0) {
    const [quasi] = node.quasis;
    return quasi === undefined ? undefined : templateText(quasi);
  }
  return undefined;
};

/** An import or export name, written as an identifier or a string. */
const moduleExportName = (node: Node): string =>
  node.type === "Identifier"
    ? node.name
    : (stringText(node) ?? panic(`Unexpected module export name ${node.type}`));

/** A member read's name (`#name` for a private one), or none when computed. */
const memberName = (node: Node): string | undefined => {
  if (node.type !== "MemberExpression" || node.computed) {
    return undefined;
  }
  return node.property.type === "PrivateIdentifier"
    ? `#${node.property.name}`
    : node.property.name;
};

/** A node's index in a list of nodes, or -1. */
const indexIn = (list: readonly Node[], node: Node): number =>
  list.indexOf(node);

const callName = (call: CallExpression): string | undefined =>
  call.callee.type === "Identifier"
    ? call.callee.name
    : memberName(call.callee);

const isMethodOf = (
  call: CallExpression,
  receiver: string,
  method: string,
): boolean =>
  call.callee.type === "MemberExpression" &&
  call.callee.object.type === "Identifier" &&
  call.callee.object.name === receiver &&
  memberName(call.callee) === method;

const isWriteCall = (call: CallExpression): boolean => {
  const name = callName(call);
  return (
    (name !== undefined && WRITE_CALLS.has(name)) ||
    isMethodOf(call, "Bun", "write")
  );
};

/** An entry of an object literal (not of a destructuring). */
const isObjectLiteralEntry = (
  node: Node,
  parents: ReadonlyMap<Node, Node>,
): node is ObjectProperty | ObjectMethodProperty =>
  node.type === "Property" && parents.get(node)?.type === "ObjectExpression";

/**
 * TypeScript's `PropertyAssignment` (`key: value`) or
 * `ShorthandPropertyAssignment` (`key`): an entry of an object literal that
 * is no method or accessor.
 */
const objectLiteralEntryKind = (
  node: Node,
  parents: ReadonlyMap<Node, Node>,
): "shorthand" | "assignment" | undefined => {
  if (!isObjectLiteralEntry(node, parents)) {
    return undefined;
  }
  if (node.shorthand) {
    return "shorthand";
  }
  return node.kind === "init" && !node.method ? "assignment" : undefined;
};

/** Whether a destructuring entry is a shorthand (`{ name }`, `{ name = x }`). */
const isShorthandProperty = (node: Node | undefined): boolean =>
  node?.type === "Property" && node.shorthand;

/**
 * The identifiers a parameter or a destructuring binds: TypeScript's
 * parameter and binding element names.
 */
const bindingIdentifiers = function* (
  pattern: Node | null,
): Generator<Node & { readonly type: "Identifier" }> {
  if (pattern?.type === "Identifier") {
    yield pattern;
  } else if (pattern?.type === "TSParameterProperty") {
    yield* bindingIdentifiers(pattern.parameter);
  } else if (pattern?.type === "AssignmentPattern") {
    yield* bindingIdentifiers(pattern.left);
  } else if (pattern?.type === "RestElement") {
    yield* bindingIdentifiers(pattern.argument);
  } else if (pattern?.type === "ArrayPattern") {
    for (const element of pattern.elements) {
      yield* bindingIdentifiers(element);
    }
  } else if (pattern?.type === "ObjectPattern") {
    for (const property of pattern.properties) {
      yield* bindingIdentifiers(
        property.type === "Property" ? property.value : property,
      );
    }
  }
};

/** The parameters of a function, a method, a signature or a function type. */
const parametersOf = (node: Node): readonly Node[] => {
  if (
    node.type === "FunctionDeclaration" ||
    node.type === "FunctionExpression" ||
    node.type === "ArrowFunctionExpression" ||
    node.type === "TSDeclareFunction" ||
    node.type === "TSEmptyBodyFunctionExpression" ||
    node.type === "TSMethodSignature" ||
    node.type === "TSCallSignatureDeclaration" ||
    node.type === "TSConstructSignatureDeclaration" ||
    node.type === "TSFunctionType" ||
    node.type === "TSConstructorType"
  ) {
    return node.params;
  }
  return node.type === "TSIndexSignature" ? node.parameters : [];
};

type Bindings = {
  /** The module the bindings come from, whose tree a value climbs. */
  readonly module: SyntaxModule;
  /** Names a parameter, a destructuring pattern, or a loop binds. */
  readonly opaque: ReadonlySet<string>;
  /** Every identifier that uses a name's value. */
  readonly references: ReadonlyMap<string, readonly Node[]>;
  /** Every expression a declaration or a plain `=` assigns to a name. */
  readonly values: ReadonlyMap<string, readonly Node[]>;
};

/**
 * Whether an identifier counts as a use of a name the way TypeScript's
 * identifiers do: every one but a declared variable's name, the name an
 * assignment writes, a member read's name and an object literal's key. Type
 * names, labels, import names and JSX names all count.
 */
/** Whether a JSX name counts as a use: JSX's `this` is a keyword to TypeScript, and a member's name no use. */
const isJsxReference = (
  node: Node & { readonly type: "JSXIdentifier" },
  parent: Node,
): boolean =>
  !(
    (parent.type === "JSXMemberExpression" && parent.property === node) ||
    (node.name === "this" &&
      (parent.type === "JSXMemberExpression" ||
        parent.type === "JSXOpeningElement" ||
        parent.type === "JSXClosingElement"))
  );

/**
 * Whether an entry's identifier counts as a use: a key-value entry's key, of
 * an object literal or of an object an assignment writes to, does not; a
 * destructuring declaration's key does.
 */
const isEntryReference = (
  node: Node,
  entry: Node & { readonly type: "Property" },
  module: SyntaxModule,
): boolean => {
  const holder = module.parents.get(entry);
  return !(
    entry.key === node &&
    !entry.computed &&
    !entry.shorthand &&
    !entry.method &&
    entry.kind === "init" &&
    (holder?.type === "ObjectExpression" ||
      (holder !== undefined && module.assignmentPatterns.has(holder)))
  );
};

/**
 * Whether an identifier counts as a use of a name the way TypeScript's
 * identifiers do: every one but a declared variable's name, the name an
 * assignment writes, a member read's name and an object literal's key. Type
 * names, labels, import names and JSX names all count.
 */
const isReference = (
  node: Node & { readonly type: "Identifier" | "JSXIdentifier" },
  module: SyntaxModule,
): boolean => {
  const parent = module.parents.get(node);
  if (parent === undefined) {
    return true;
  }
  if (node.type === "JSXIdentifier") {
    return isJsxReference(node, parent);
  }
  if (parent.type === "Property") {
    return isEntryReference(node, parent, module);
  }
  return !(
    (parent.type === "VariableDeclarator" && parent.id === node) ||
    (parent.type === "CatchClause" && parent.param === node) ||
    (parent.type === "AssignmentExpression" && parent.left === node) ||
    (parent.type === "AssignmentPattern" &&
      parent.left === node &&
      module.assignmentPatterns.has(parent) &&
      !isShorthandProperty(module.parents.get(parent))) ||
    (parent.type === "MemberExpression" &&
      !parent.computed &&
      parent.property === node) ||
    (parent.type === "MetaProperty" && parent.meta === node) ||
    // A class constructor has no name node in TypeScript's tree.
    ((parent.type === "MethodDefinition" ||
      parent.type === "TSAbstractMethodDefinition") &&
      parent.kind === "constructor" &&
      parent.key === node)
  );
};

/**
 * Bindings are matched by name across the whole file, ignoring scope. That only
 * ever makes the rule stricter: every use of every same-named binding has to
 * qualify, and every value assigned to any of them.
 */
const readBindings = (module: SyntaxModule): Bindings => {
  const opaque = new Set<string>();
  const references = new Map<string, Node[]>();
  const values = new Map<string, Node[]>();
  const add = <T>(map: Map<string, T[]>, name: string, value: T): void => {
    const list = map.get(name);
    if (list === undefined) {
      map.set(name, [value]);
    } else {
      list.push(value);
    }
  };
  const bindOpaque = (pattern: Node | null): void => {
    for (const identifier of bindingIdentifiers(pattern)) {
      opaque.add(identifier.name);
    }
  };
  walk(module.program, (node, ancestors) => {
    if (node.type === "VariableDeclarator") {
      const head = ancestors.at(-2);
      const inLoopHead =
        (head?.type === "ForInStatement" || head?.type === "ForOfStatement") &&
        head.left === ancestors.at(-1);
      if (node.id.type !== "Identifier" || inLoopHead) {
        bindOpaque(node.id);
      } else if (node.init !== null) {
        add(values, node.id.name, node.init);
      }
    } else if (node.type === "CatchClause") {
      bindOpaque(node.param);
    } else if (node.type === "AssignmentExpression") {
      if (node.left.type === "Identifier") {
        if (node.operator === "=") {
          add(values, node.left.name, node.right);
        } else {
          opaque.add(node.left.name);
        }
      }
    } else if (node.type === "AssignmentPattern") {
      // A default where an assignment writes is an assignment of its own,
      // except a shorthand's (`{ name = fallback } = value`).
      if (
        node.left.type === "Identifier" &&
        module.assignmentPatterns.has(node) &&
        !isShorthandProperty(ancestors.at(-1))
      ) {
        add(values, node.left.name, node.right);
      }
    } else if (node.type === "Identifier" || node.type === "JSXIdentifier") {
      if (isReference(node, module)) {
        add(references, node.name, node);
      }
    } else {
      for (const parameter of parametersOf(node)) {
        bindOpaque(parameter);
      }
    }
  });
  return { module, opaque, references, values };
};

/**
 * Whether an expression names a path inside the system temporary directory:
 * `mkdtempSync(...)`, `tmpdir()`, a `join` or `resolve` under one, or a name
 * every assignment of which is one. A parameter could hold anything, so it
 * never qualifies.
 */
const isTemporaryPath = (
  expression: Node,
  bindings: Bindings,
  seen: ReadonlySet<string>,
): boolean => {
  let inner = expression;
  while (
    inner.type === "AwaitExpression" ||
    inner.type === "ParenthesizedExpression" ||
    inner.type === "TSAsExpression" ||
    inner.type === "TSSatisfiesExpression" ||
    inner.type === "TSNonNullExpression" ||
    inner.type === "ChainExpression"
  ) {
    inner =
      inner.type === "AwaitExpression" ? inner.argument : inner.expression;
  }
  if (inner.type === "CallExpression") {
    const name = callName(inner);
    if (name !== undefined && TEMP_DIRECTORY_CALLS.has(name)) {
      return true;
    }
    const [first] = inner.arguments;
    return (
      name !== undefined &&
      first !== undefined &&
      (PATH_EXTENSION_CALLS.has(name) || PATH_IDENTITY_CALLS.has(name)) &&
      isTemporaryPath(first, bindings, seen)
    );
  }
  if (inner.type !== "Identifier") {
    return false;
  }
  const { name } = inner;
  if (seen.has(name) || bindings.opaque.has(name)) {
    return false;
  }
  const assigned = bindings.values.get(name) ?? [];
  const next = new Set(seen).add(name);
  return (
    assigned.length > 0 &&
    assigned.every((value) => isTemporaryPath(value, bindings, next))
  );
};

/**
 * Nodes that carry a value into their parent unchanged in kind: a literal in
 * an array, an object, a concatenation or a branch is still that value.
 */
const passesValueThrough = (
  parent: Node,
  child: Node,
  parents: ReadonlyMap<Node, Node>,
): boolean => {
  const entry = objectLiteralEntryKind(parent, parents);
  return (
    parent.type === "ArrayExpression" ||
    parent.type === "ObjectExpression" ||
    entry === "shorthand" ||
    // A computed key is an expression of its own, no part of the value.
    (entry === "assignment" &&
      !(
        parent.type === "Property" &&
        parent.computed &&
        parent.key === child
      )) ||
    parent.type === "SpreadElement" ||
    parent.type === "ParenthesizedExpression" ||
    parent.type === "TSAsExpression" ||
    parent.type === "TSSatisfiesExpression" ||
    (parent.type === "BinaryExpression" && parent.operator === "+") ||
    (parent.type === "ConditionalExpression" && parent.test !== child)
  );
};

/**
 * Whether a value only ever lands in a fixture the test builds: the data of a
 * write call (`writeFileSync(file, JSON.stringify({ workspaces: ["apps/*"] }))`)
 * or a segment of a path under the temporary directory
 * (`path.join(mkdtempSync(...), "apps/web")`). A value bound to a name
 * qualifies when every use of the name does. Any other call the value meets
 * first, a read among them, disqualifies it.
 */
const isFixtureValue = (
  node: Node,
  bindings: Bindings,
  seen: ReadonlySet<string>,
): boolean => {
  const { parents } = bindings.module;
  for (
    let step = parentStep(node, parents);
    step !== undefined;
    step = parentStep(step.parent, parents)
  ) {
    const { child, parent } = step;
    if (parent.type === "CallExpression") {
      const index = indexIn(parent.arguments, child);
      if (index === -1) {
        return false;
      }
      if (isWriteCall(parent)) {
        return index >= 1;
      }
      const name = callName(parent);
      if (name !== undefined && PATH_EXTENSION_CALLS.has(name)) {
        const [base] = parent.arguments;
        return (
          index >= 1 &&
          base !== undefined &&
          isTemporaryPath(base, bindings, new Set())
        );
      }
      if (!isMethodOf(parent, "JSON", "stringify") || index !== 0) {
        return false;
      }
    } else if (parent.type === "VariableDeclarator") {
      if (parent.init !== child || parent.id.type !== "Identifier") {
        return false;
      }
      const { name } = parent.id;
      if (seen.has(name)) {
        return false;
      }
      const uses = bindings.references.get(name) ?? [];
      const next = new Set(seen).add(name);
      return (
        uses.length > 0 &&
        uses.every((use) => isFixtureValue(use, bindings, next))
      );
    } else if (!passesValueThrough(parent, child, parents)) {
      return false;
    }
  }
  return false;
};

const literalKey = (line: number, value: string): string => `${line}:${value}`;

/**
 * The literals of a test file that only ever build a fixture, keyed by line and
 * value as `readStringLiterals` reports them. A key shared with a literal used
 * any other way stays a read.
 */
const fixtureDataLiterals = (module: SyntaxModule): ReadonlySet<string> => {
  const bindings = readBindings(module);
  const fixture = new Set<string>();
  const other = new Set<string>();
  walk(module.program, (node) => {
    const text = stringText(node);
    if (text !== undefined) {
      const key = literalKey(module.line(node.start), text);
      (isFixtureValue(node, bindings, new Set()) ? fixture : other).add(key);
    }
  });
  return new Set([...fixture].filter((key) => !other.has(key)));
};

/** Modules whose import lets a module read files or start a process. */
const FILESYSTEM_MODULES = new Set([
  "bun",
  "child_process",
  "fs",
  "fs/promises",
  "node:child_process",
  "node:fs",
  "node:fs/promises",
]);
/** `Bun` members that read files or start a process. */
const BUN_FILESYSTEM_MEMBERS = new Set([
  "$",
  "file",
  "Glob",
  "spawn",
  "spawnSync",
]);
/** Names that load a module by a name only known at run time. */
const MODULE_LOADERS = new Set(["createRequire", "getBuiltinModule"]);

/**
 * The module a node loads whole, other than through an import declaration:
 * `export ... from`, `import x = require()`, `import()` and `require()`.
 */
const wholeModuleSpecifier = (node: Node): Node | undefined => {
  if (node.type === "ExportNamedDeclaration") {
    return node.source ?? undefined;
  }
  if (node.type === "ExportAllDeclaration") {
    return node.source;
  }
  if (
    node.type === "TSImportEqualsDeclaration" &&
    node.moduleReference.type === "TSExternalModuleReference"
  ) {
    return node.moduleReference.expression;
  }
  if (node.type === "ImportExpression") {
    return node.source;
  }
  if (
    node.type === "CallExpression" &&
    node.callee.type === "Identifier" &&
    node.callee.name === "require"
  ) {
    return node.arguments[0];
  }
  return undefined;
};

const isFilesystemModule = (specifier: Node | null | undefined): boolean => {
  const text = stringText(specifier);
  return text !== undefined && FILESYSTEM_MODULES.has(text);
};

/** Whether an identifier, a JSX name included, reaches the filesystem. */
const identifierReachesFilesystem = (
  node: Node & { readonly type: "Identifier" | "JSXIdentifier" },
  parents: ReadonlyMap<Node, Node>,
): boolean => {
  if (MODULE_LOADERS.has(node.name)) {
    return true;
  }
  if (node.name !== "Bun") {
    return false;
  }
  const parent = parents.get(node);
  if (parent?.type === "MemberExpression") {
    const member = memberName(parent);
    return !(
      parent.object === node &&
      member !== undefined &&
      !BUN_FILESYSTEM_MEMBERS.has(member)
    );
  }
  return !(
    parent?.type === "JSXMemberExpression" &&
    parent.object === node &&
    !BUN_FILESYSTEM_MEMBERS.has(parent.property.name)
  );
};

/**
 * Whether a module can read a file or start a process itself: it imports a
 * filesystem or process module in any form, loads modules by name, or reaches
 * `Bun` other than through a member that does neither (`Bun.JSONC`).
 */
const reachesFilesystem = (module: SyntaxModule): boolean => {
  let reaches = false;
  walk(module.program, (node) => {
    if (reaches) {
      return "skip-children";
    }
    if (node.type === "ImportDeclaration") {
      reaches = node.importKind !== "type" && isFilesystemModule(node.source);
    } else if (node.type === "Identifier" || node.type === "JSXIdentifier") {
      reaches = identifierReachesFilesystem(node, module.parents);
    } else {
      reaches = isFilesystemModule(wholeModuleSpecifier(node));
    }
    return undefined;
  });
  return reaches;
};

/** Nodes that hand their child's value to their parent as it is. */
const passesValueUnchanged = (parent: Node, child: Node): boolean =>
  parent.type === "ParenthesizedExpression" ||
  parent.type === "TSAsExpression" ||
  parent.type === "TSSatisfiesExpression" ||
  parent.type === "TSNonNullExpression" ||
  parent.type === "SpreadElement" ||
  (parent.type === "BinaryExpression" && parent.operator === "+") ||
  // `??`, `||` and `&&`.
  parent.type === "LogicalExpression" ||
  (parent.type === "SequenceExpression" &&
    parent.expressions.at(-1) === child) ||
  (parent.type === "ConditionalExpression" && parent.test !== child);

/** Array methods that hand each element to a function. */
const ITERATION_METHODS = new Set([
  "every",
  "filter",
  "find",
  "findIndex",
  "flatMap",
  "forEach",
  "map",
  "reduce",
  "some",
]);
/** Properties that keep nothing of the value they are read from. */
const TERMINAL_PROPERTIES = new Set(["length", "size"]);
/** Methods whose result keeps nothing of the value they are called on. */
const TERMINAL_METHODS = new Set(["has", "includes", "indexOf", "lastIndexOf"]);

/**
 * The name a value is bound to when the child is a declaration's initializer,
 * a parameter's or a destructured name's default, or what an assignment to a
 * name assigns; `null` when it is bound anywhere else (a destructuring, a
 * member, a class field), and `false` when it sits in any other part of a
 * binding.
 */
const boundName = (
  parent: Node,
  child: Node,
  module: SyntaxModule,
): string | null | false | undefined => {
  if (parent.type === "VariableDeclarator") {
    if (parent.init !== child) {
      return false;
    }
    return parent.id.type === "Identifier" ? parent.id.name : null;
  }
  if (parent.type === "AssignmentPattern") {
    // A shorthand's default where an assignment writes
    // (`{ name = fallback } = value`) binds nothing the walk follows.
    if (
      parent.right !== child ||
      (module.assignmentPatterns.has(parent) &&
        isShorthandProperty(module.parents.get(parent)))
    ) {
      return false;
    }
    return parent.left.type === "Identifier" ? parent.left.name : null;
  }
  if (
    (parent.type === "PropertyDefinition" ||
      parent.type === "AccessorProperty") &&
    parent.value === child
  ) {
    return null;
  }
  if (parent.type === "AssignmentExpression" && parent.right === child) {
    return parent.left.type === "Identifier" ? parent.left.name : null;
  }
  return undefined;
};

/** Where a path sits on its way up: an element, or a field of an object. */
type Holder = { readonly array: boolean; readonly object: boolean };

/**
 * The step a path takes from a member read of the value holding it
 * (`files.length`, `config.files`, `files[0]`, `files.toSorted()`), or
 * undefined when the child is not read through a member.
 */
const memberStep = (
  parent: Node,
  child: Node,
  holder: Holder,
  parents: ReadonlyMap<Node, Node>,
): { next: Node; holder: Holder } | boolean | undefined => {
  if (!(parent.type === "MemberExpression" && parent.object === child)) {
    return undefined;
  }
  const member = memberName(parent);
  const call = parents.get(parent);
  if (!(call?.type === "CallExpression" && call.callee === parent)) {
    // A count keeps nothing of an array or a string. Once the value sits in
    // an object, the same name may be the field that holds it, so the walk
    // goes on (an array of such objects errs on the side of a read).
    if (
      member !== undefined &&
      TERMINAL_PROPERTIES.has(member) &&
      !holder.object
    ) {
      return false;
    }
    // A field or an element read out of the value carries it on.
    return { next: parent, holder: { array: holder.array, object: false } };
  }
  if (member !== undefined && TERMINAL_METHODS.has(member)) {
    return false;
  }
  if (member !== undefined && ITERATION_METHODS.has(member)) {
    return holder.array || holder.object;
  }
  // A method's result (`files.toSorted()`, `list.split(",")`) may hold the
  // value as elements; a joined one is a single string.
  return {
    next: call,
    holder: { array: member !== "join", object: false },
  };
};

/** A path on its own, held by nothing yet. */
const UNHELD: Holder = { array: false, object: false };

/**
 * The step a path takes from the value holding it: into an array, an object
 * or a template that embeds it; a loop over it, or a function returning it,
 * ends the walk. Undefined when the parent is none of these.
 */
const holderStep = (
  parent: Node,
  child: Node,
  holder: Holder,
  parents: ReadonlyMap<Node, Node>,
): { next: Node; holder: Holder } | boolean | undefined => {
  if (parent.type === "ArrayExpression") {
    return { next: parent, holder: { array: true, object: holder.object } };
  }
  const entry = objectLiteralEntryKind(parent, parents);
  if (
    parent.type === "ObjectExpression" ||
    entry === "shorthand" ||
    (entry === "assignment" &&
      parent.type === "Property" &&
      parent.value === child)
  ) {
    return { next: parent, holder: { array: holder.array, object: true } };
  }
  if (parent.type === "TemplateLiteral") {
    return { next: parent, holder: UNHELD };
  }
  if (parent.type === "ForOfStatement" && parent.right === child) {
    return holder.array || holder.object;
  }
  if (
    parent.type === "ReturnStatement" ||
    (parent.type === "ArrowFunctionExpression" && parent.body === child)
  ) {
    return true;
  }
  return memberStep(parent, child, holder, parents);
};

/** Whether the child is an argument of a call, a constructor or an `import()`. */
const isArgumentOf = (parent: Node, child: Node): boolean => {
  if (parent.type === "CallExpression" || parent.type === "NewExpression") {
    return indexIn(parent.arguments, child) !== -1;
  }
  return (
    parent.type === "ImportExpression" &&
    (parent.source === child || parent.options === child)
  );
};

/**
 * Whether a path reaches a call or a constructor as an argument of its own,
 * directly or through a name bound to it: only there can a function the
 * module imports read it. An array element counts when the array itself is
 * passed, spread into a call, iterated, or joined into one string, and a
 * field or element read out of a value carries the value on. So do a
 * template that embeds it, a function that returns it, and a destructuring
 * that takes it apart. A path inside an object handed to a call as a whole
 * (`defineConfig({ files: [...] })`) is a field of a value. A path bound to
 * one of `escapes`, the names whose value a module that imports them passes
 * to a call, counts too.
 */
const isCallArgument = (
  node: Node,
  flow: {
    readonly bindings: Bindings;
    readonly escapes?: ReadonlySet<string>;
  },
  seen: ReadonlySet<string>,
  start?: Holder,
): boolean => {
  const { module } = flow.bindings;
  let step = parentStep(node, module.parents);
  let holder = start ?? UNHELD;
  while (step !== undefined) {
    const { child, parent } = step;
    if (isArgumentOf(parent, child)) {
      return !holder.object;
    }
    const held = holderStep(parent, child, holder, module.parents);
    if (typeof held === "boolean") {
      return held;
    }
    if (held !== undefined) {
      ({ holder } = held);
      step = parentStep(held.next, module.parents);
      continue;
    }
    const name = boundName(parent, child, module);
    if (name === false) {
      return false;
    }
    if (name === null) {
      return true;
    }
    if (name !== undefined) {
      if (flow.escapes?.has(name) === true) {
        return true;
      }
      if (seen.has(name)) {
        return false;
      }
      const next = new Set(seen).add(name);
      const value = holder;
      return (flow.bindings.references.get(name) ?? []).some((use) =>
        isCallArgument(use, flow, next, value),
      );
    }
    if (!passesValueUnchanged(parent, child)) {
      return false;
    }
    step = parentStep(parent, module.parents);
  }
  return false;
};

/** String methods whose arguments are text to compare or split on. */
const TEXT_METHODS = new Set([
  "endsWith",
  "includes",
  "indexOf",
  "join",
  "lastIndexOf",
  "replace",
  "replaceAll",
  "split",
  "startsWith",
]);
/** Text methods whose second argument becomes part of their result. */
const REPLACING_METHODS = new Set(["replace", "replaceAll"]);
/** Modules whose `join` builds a path rather than text. */
const PATH_MODULES = new Set([
  "node:path",
  "node:path/posix",
  "node:path/win32",
  "path",
  "path/posix",
  "path/win32",
]);
/** The path module's flavours, each with its own `join`. */
const PATH_FLAVOURS = new Set(["posix", "win32"]);

const isPathModuleSpecifier = (specifier: Node | null | undefined): boolean => {
  const text = stringText(specifier);
  return text !== undefined && PATH_MODULES.has(text);
};

/**
 * The names a destructuring of the path module binds to one of its flavours:
 * `const { posix: paths } = require("node:path")`.
 */
const pathFlavourNames = function* (pattern: Node): Generator<string> {
  if (pattern.type !== "ObjectPattern") {
    return;
  }
  for (const property of pattern.properties) {
    const target =
      property.type === "Property" ? property.value : property.argument;
    const name = target.type === "AssignmentPattern" ? target.left : target;
    // A computed key names no flavour; a shorthand's key is its name.
    const imported = property.type === "Property" ? property.key : name;
    if (
      !(property.type === "Property" && property.computed) &&
      imported.type === "Identifier" &&
      name.type === "Identifier" &&
      PATH_FLAVOURS.has(imported.name)
    ) {
      yield name.name;
    }
  }
};

/** The names a declaration binds when its value is the path module loaded. */
const loadedPathModuleNames = (
  declarator: Node & { readonly type: "VariableDeclarator" },
): readonly string[] => {
  if (declarator.init === null) {
    return [];
  }
  const value =
    declarator.init.type === "AwaitExpression"
      ? declarator.init.argument
      : declarator.init;
  const loaded = value.type === "ChainExpression" ? value.expression : value;
  if (!isPathModuleSpecifier(wholeModuleSpecifier(loaded))) {
    return [];
  }
  return declarator.id.type === "Identifier"
    ? [declarator.id.name]
    : [...pathFlavourNames(declarator.id)];
};

/**
 * The local names a module binds the path module or one of its flavours to:
 * `path`, `nodePath`, `{ posix }`, `p = require("node:path")`,
 * `p = await import("node:path")`.
 */
const pathModuleNames = (module: SyntaxModule): ReadonlySet<string> => {
  const names = new Set(["path", ...PATH_FLAVOURS]);
  walk(module.program, (node) => {
    if (
      node.type === "ImportDeclaration" &&
      isPathModuleSpecifier(node.source)
    ) {
      for (const specifier of node.specifiers) {
        if (
          specifier.type !== "ImportSpecifier" ||
          PATH_FLAVOURS.has(moduleExportName(specifier.imported))
        ) {
          names.add(specifier.local.name);
        }
      }
    } else if (
      node.type === "TSImportEqualsDeclaration" &&
      isPathModuleSpecifier(wholeModuleSpecifier(node))
    ) {
      names.add(node.id.name);
    } else if (node.type === "VariableDeclarator") {
      for (const name of loadedPathModuleNames(node)) {
        names.add(name);
      }
    }
  });
  return names;
};

/** Whether an expression names the path module or one of its flavours. */
const isPathModule = (
  expression: Node,
  names: ReadonlySet<string>,
): boolean => {
  if (expression.type === "Identifier") {
    return names.has(expression.name);
  }
  const member = memberName(expression);
  return (
    expression.type === "MemberExpression" &&
    member !== undefined &&
    PATH_FLAVOURS.has(member) &&
    isPathModule(expression.object, names)
  );
};

/**
 * Whether a literal is an argument of a string method (`name.startsWith(".")`,
 * `parts.join(".")`): text the module compares or splits, never a path it
 * opens. A replacement, which becomes part of the result, and the path
 * module's `join` (`path.join`, `nodePath.posix.join`), which builds a path,
 * are excluded.
 */
const isTextMethodArgument = (
  node: Node,
  pathNames: ReadonlySet<string>,
  parents: ReadonlyMap<Node, Node>,
): boolean => {
  const parent = parents.get(node);
  if (parent?.type !== "CallExpression") {
    return false;
  }
  const position = indexIn(parent.arguments, node);
  const name = memberName(parent.callee);
  if (
    position === -1 ||
    parent.callee.type !== "MemberExpression" ||
    name === undefined
  ) {
    return false;
  }
  return (
    TEXT_METHODS.has(name) &&
    (position === 0 || !REPLACING_METHODS.has(name)) &&
    !(name === "join" && isPathModule(parent.callee.object, pathNames))
  );
};

/** A literal that names the module's own directory or its parent. */
const BARE_DOTS = /^\.\.?\/?$/u;

/** Whether a literal names the module an import, export or require loads. */
const isModuleSpecifier = (
  node: Node,
  parents: ReadonlyMap<Node, Node>,
): boolean => {
  const parent = parents.get(node);
  return (
    ((parent?.type === "ImportDeclaration" ||
      parent?.type === "ExportNamedDeclaration" ||
      parent?.type === "ExportAllDeclaration") &&
      parent.source === node) ||
    parent?.type === "TSExternalModuleReference"
  );
};

/**
 * How the followed modules that import a module may pass on its values:
 * `"module"` for any of them (a default, namespace or dynamic import, a
 * re-export, or an import by a module whose own values are passed on), else
 * the exported names one passes to a call.
 */
type Exposure = "module" | ReadonlySet<string>;

/** Merges two ways a module is exposed; `"module"` covers every name. */
const mergeExposure = (
  left: Exposure | undefined,
  right: Exposure,
): Exposure =>
  left === "module" || right === "module"
    ? "module"
    : new Set([...(left ?? []), ...right]);

/** The exported names of named imports whose local binding reaches a call. */
const calledImports = (
  declaration: ImportDeclaration,
  bindings: Bindings,
): readonly string[] =>
  declaration.specifiers.flatMap((specifier) =>
    specifier.type === "ImportSpecifier" &&
    specifier.importKind !== "type" &&
    (bindings.references.get(specifier.local.name) ?? []).some((use) =>
      isCallArgument(use, { bindings }, new Set(), {
        array: true,
        object: false,
      }),
    )
      ? [moduleExportName(specifier.imported)]
      : [],
  );

/** Resolves a module specifier from a file the way a test run's bundler does. */
type ResolveModule = (
  specifier: string,
  containingFile: string,
) => Promise<string | undefined>;

/** The specifier through which a node may take a module's values. */
const exposingSpecifier = (node: Node): Node | undefined => {
  if (node.type === "ImportDeclaration") {
    return node.importKind === "type" ? undefined : node.source;
  }
  return wholeModuleSpecifier(node);
};

/**
 * How `module` may pass on the values it takes from `target`: the exported
 * names it imports and passes to a call (`isCallArgument`), or `"module"`
 * when it imports the module whole or exports from it.
 */
const importExposure = async ({
  file,
  module,
  resolve,
  root,
  target,
}: {
  readonly file: string;
  readonly module: SyntaxModule;
  readonly resolve: ResolveModule;
  readonly root: string;
  readonly target: string;
}): Promise<Exposure> => {
  const bindings = readBindings(module);
  const specifiers = new Set<string>();
  walk(module.program, (node) => {
    const text = stringText(exposingSpecifier(node));
    if (text !== undefined) {
      specifiers.add(text);
    }
  });
  const resolved = new Map(
    await Promise.all(
      [...specifiers].map(
        async (specifier) =>
          [specifier, await resolve(specifier, file)] as const,
      ),
    ),
  );
  const resolvesToTarget = (specifier: Node | null | undefined): boolean => {
    const text = stringText(specifier);
    const resolvedFileName =
      text === undefined ? undefined : resolved.get(text);
    return (
      resolvedFileName !== undefined &&
      isPathInside(root, resolvedFileName) &&
      repoRelativePath(root, resolvedFileName) === target
    );
  };
  const names = new Set<string>();
  const found = { whole: false };
  walk(module.program, (node) => {
    if (
      node.type === "ImportDeclaration" &&
      node.importKind !== "type" &&
      resolvesToTarget(node.source)
    ) {
      for (const name of calledImports(node, bindings)) {
        names.add(name);
      }
      found.whole ||= node.specifiers.some(
        (specifier) => specifier.type !== "ImportSpecifier",
      );
    } else {
      const specifier = wholeModuleSpecifier(node);
      found.whole ||= specifier !== undefined && resolvesToTarget(specifier);
    }
  });
  return found.whole ? "module" : names;
};

/** The local names a module binds the values it exports under `exported`. */
const exportedLocals = (
  module: SyntaxModule,
  exported: ReadonlySet<string>,
): ReadonlySet<string> => {
  const locals = new Set<string>();
  for (const statement of module.program.body) {
    if (
      statement.type === "ExportNamedDeclaration" &&
      statement.declaration?.type === "VariableDeclaration"
    ) {
      for (const declaration of statement.declaration.declarations) {
        if (
          declaration.id.type === "Identifier" &&
          exported.has(declaration.id.name)
        ) {
          locals.add(declaration.id.name);
        }
      }
    } else if (
      statement.type === "ExportNamedDeclaration" &&
      statement.source === null &&
      statement.declaration === null
    ) {
      for (const specifier of statement.specifiers) {
        if (exported.has(moduleExportName(specifier.exported))) {
          locals.add(moduleExportName(specifier.local));
        }
      }
    }
  }
  return locals;
};

/**
 * The literals a followed module holds only as data, keyed by line and value
 * as `readStringLiterals` reports them.
 *
 * A module that cannot read a file or start a process reads no path it holds
 * as a value: a path list or a lint override it exports is a value the test
 * compares, and a change to the file it names cannot change what the test
 * sees. A path stays a read when the module passes it to a call of its own
 * (`isCallArgument`), since the function it calls may read it; when another
 * followed module imports the name it is bound to and passes that to a call;
 * when one may pass on any of its values (`exposure` is `"module"`); and when
 * it names a module to load. A path the test itself takes from a module and
 * opens is outside this scan, as it is for a module a test imports from a
 * package: the scan sees the literals of the test, not the values it imports.
 *
 * In any followed module, a string method's text argument is no path, and a bare
 * `"."` or `".."` names no directory of the module: a filesystem call resolves
 * it against the working directory, and an import is followed as an import.
 * Read against the module's own directory, either would name the whole tree
 * it sits in.
 */
const dataOnlyLiterals = (
  module: SyntaxModule,
  exposure: Exposure,
): ReadonlySet<string> => {
  const opensPaths = exposure === "module" || reachesFilesystem(module);
  const escapes =
    exposure === "module"
      ? new Set<string>()
      : exportedLocals(module, exposure);
  const bindings = readBindings(module);
  const pathNames = pathModuleNames(module);
  const data = new Set<string>();
  const read = new Set<string>();
  walk(module.program, (node) => {
    const text = stringText(node);
    if (text !== undefined) {
      const key = literalKey(module.line(node.start), text);
      const isData =
        BARE_DOTS.test(text) ||
        (!isModuleSpecifier(node, module.parents) &&
          (isTextMethodArgument(node, pathNames, module.parents) ||
            (!opensPaths &&
              !isCallArgument(node, { bindings, escapes }, new Set()))));
      (isData ? data : read).add(key);
    }
  });
  return new Set([...data].filter((key) => !read.has(key)));
};

type OutsideRead = {
  readonly line: number;
  readonly target: string;
  readonly testFile: string;
  readonly value: string;
  /** Read by a root module a test imports, not by the test itself. */
  readonly transitive?: true;
  /** The followed module that makes a transitive read. */
  readonly module?: string;
};

type LocalModuleRead = {
  readonly line: number;
  readonly target: string;
  readonly value: string;
};

/** The specifier of a module an import, export or require loads at run time. */
const runtimeModuleSpecifier = (node: Node): Node | undefined => {
  if (node.type === "ImportDeclaration") {
    return node.importKind === "type" ? undefined : node.source;
  }
  if (
    node.type === "ExportNamedDeclaration" ||
    node.type === "ExportAllDeclaration" ||
    node.type === "TSImportEqualsDeclaration"
  ) {
    const kind =
      node.type === "TSImportEqualsDeclaration"
        ? node.importKind
        : node.exportKind;
    return kind === "type" ? undefined : wholeModuleSpecifier(node);
  }
  return wholeModuleSpecifier(node);
};

/** Local imports are test dependencies even when their source omits `.ts`. */
const localModuleReads = async ({
  module,
  packageDir,
  resolve,
  root,
  testFile,
}: {
  readonly module: SyntaxModule;
  readonly packageDir: string;
  readonly resolve: ResolveModule;
  readonly root: string;
  readonly testFile: string;
}): Promise<readonly LocalModuleRead[]> => {
  const absoluteTestFile = path.join(root, testFile);
  const specifiers: { readonly start: number; readonly text: string }[] = [];
  walk(module.program, (node) => {
    const specifier = runtimeModuleSpecifier(node);
    const text = stringText(specifier);
    if (specifier !== undefined && text !== undefined) {
      specifiers.push({ start: specifier.start, text });
    }
  });

  const local = specifiers.filter(
    (specifier) =>
      isRelativeSpecifier(specifier.text) &&
      // A specifier that stays in the package names no outside input.
      !isInside(
        path.posix.normalize(
          path.posix.join(path.posix.dirname(testFile), specifier.text),
        ),
        packageDir,
      ),
  );
  const resolved = await Promise.all(
    local.map(async (specifier) => ({
      specifier,
      resolvedFileName: await resolve(specifier.text, absoluteTestFile),
    })),
  );
  const reads: LocalModuleRead[] = [];
  for (const { specifier, resolvedFileName } of resolved) {
    if (resolvedFileName === undefined) {
      // The test runner reports unresolved imports; they name no source input.
      continue;
    }
    if (!isPathInside(root, resolvedFileName)) {
      continue;
    }
    const repositoryTarget = repoRelativePath(root, resolvedFileName);
    if (repositoryTarget === "") {
      continue;
    }
    if (
      repositoryTarget
        .split("/")
        .some((segment) => IGNORED_SEGMENT_SET.has(segment))
    ) {
      continue;
    }
    reads.push({
      line: module.line(specifier.start),
      target: repositoryTarget,
      value: specifier.text,
    });
  }
  return reads;
};

const TEST_SCRIPT = "test";
/** A command that runs another script of the same package. */
const SAME_PACKAGE_SCRIPT = /\b(?:bun|npm|pnpm|yarn)\s+run\s+([\w:.-]+)/gu;
/** Shell punctuation and `--flag=value` separators around a path argument. */
const COMMAND_TOKEN_SEPARATOR = /[\s;&|()=]+/u;

/**
 * Files the package's `test` script runs before or around the tests
 * (`bun ../../scripts/prepare-mcp-apps.ts && bun test`), following the
 * package's own scripts it calls. They are part of the test task as much as a
 * file a test reads.
 */
const testScriptReads = ({
  packageDir,
  root,
}: {
  readonly packageDir: string;
  readonly root: string;
}): readonly OutsideRead[] => {
  const manifestFile = `${packageDir}/package.json`;
  const manifestSource = readFileSync(path.join(root, manifestFile), "utf-8");
  const locate = locator(manifestSource);
  const manifest: unknown = JSON.parse(manifestSource);
  const scripts = isRecord(manifest) ? manifest["scripts"] : undefined;
  if (!isRecord(scripts)) {
    return [];
  }
  const reads: OutsideRead[] = [];
  const visited = new Set<string>();
  const pending = [TEST_SCRIPT];
  while (pending.length > 0) {
    const name = pending.pop();
    const command = name === undefined ? undefined : scripts[name];
    if (
      name === undefined ||
      visited.has(name) ||
      typeof command !== "string"
    ) {
      continue;
    }
    visited.add(name);
    for (const [, script] of command.matchAll(SAME_PACKAGE_SCRIPT)) {
      if (script !== undefined) {
        pending.push(script);
      }
    }
    const { line } = locate(manifestSource.indexOf(`"${name}":`));
    for (const token of command.split(COMMAND_TOKEN_SEPARATOR)) {
      const value = token.replaceAll(/["']/gu, "");
      if (!isRelativeSpecifier(value)) {
        continue;
      }
      const classification = classifyTarget({
        candidate: { fromGlob: false, path: value },
        packageDir,
        root,
        testDir: packageDir,
      });
      if (classification.type === "repository") {
        reads.push({
          line,
          target: classification.target,
          testFile: manifestFile,
          value,
        });
      }
    }
  }
  return reads;
};

/** A source module the import scan can follow. */
const SOURCE_MODULE = /\.(?:[cm]?[jt]s|[jt]sx)$/u;

/**
 * One read per test, line and target. A transitive read never replaces the
 * test's own read of a path, and every followed module that reads a target
 * stays named in its diagnostic.
 */
const uniqueReads = (reads: readonly OutsideRead[]): readonly OutsideRead[] => {
  const unique = new Map<string, OutsideRead>();
  // The last read of a target by each followed module, by deduplication key.
  const readers = new Map<string, Map<string, string>>();
  for (const read of reads) {
    const key = `${read.testFile}:${read.line}:${read.target}:${read.transitive === true ? "transitive" : "direct"}`;
    unique.set(key, read);
    if (read.module !== undefined) {
      readers.set(
        key,
        (readers.get(key) ?? new Map()).set(read.module, read.value),
      );
    }
  }
  return [...unique].map(([key, read]) => {
    const values = readers.get(key);
    return values === undefined
      ? read
      : { ...read, value: [...values.values()].join("; ") };
  });
};

/**
 * Every repository path the package's tests reach outside their own package.
 * A module a test imports from outside every workspace (a root `scripts/`
 * helper) runs as part of the test, so what it imports and reads is marked
 * `transitive` and needs a declared input like the test's own read. A path
 * such a module only holds as data is no read (`dataOnlyLiterals`), unless
 * another followed module passes it on (`importExposure`).
 */
const outsideReads = async ({
  packageDir,
  resolve,
  root,
  workspaceDirs,
}: {
  readonly packageDir: string;
  readonly resolve: ResolveModule;
  readonly root: string;
  readonly workspaceDirs: readonly string[];
}): Promise<readonly OutsideRead[]> => {
  const reads: OutsideRead[] = [
    ...testScriptReads({ packageDir, root }).filter(
      ({ target }) => !TURBO_GLOBAL_INPUTS.has(target),
    ),
  ];
  const outsidePackage = (target: string) =>
    !TURBO_GLOBAL_INPUTS.has(target) &&
    target !== packageDir &&
    !target.startsWith(`${packageDir}/`);
  const followed = new Set<string>();
  const pending: { file: string; testFile: string }[] = testFiles(
    root,
    packageDir,
  ).map((relative) => {
    const testFile = `${packageDir}/${relative}`;
    return { file: testFile, testFile };
  });
  const scanned: {
    file: string;
    testFile: string;
    source: string;
    module: SyntaxModule;
  }[] = [];
  // Followed modules each followed module imports.
  const imports = new Map<string, Set<string>>();
  while (pending.length > 0) {
    const next = pending.pop();
    if (next === undefined) {
      break;
    }
    const { file, testFile } = next;
    const followedModule = file !== testFile;
    const source = readFileSync(path.join(root, file), "utf-8");
    const module = parseModule(path.join(root, file), source);
    scanned.push({ file, testFile, source, module });
    for (const read of await localModuleReads({
      module,
      packageDir,
      resolve,
      root,
      testFile: file,
    })) {
      const { target } = read;
      if (!outsidePackage(target)) {
        continue;
      }
      reads.push(
        followedModule
          ? {
              ...read,
              line: 1,
              module: file,
              testFile,
              transitive: true,
              value: `${file} imports ${read.value}`,
            }
          : { ...read, testFile },
      );
      if (
        SOURCE_MODULE.test(target) &&
        !workspaceDirs.some((dir) => isInside(target, dir))
      ) {
        if (followedModule) {
          imports.set(file, (imports.get(file) ?? new Set()).add(target));
        }
        if (!followed.has(target)) {
          followed.add(target);
          pending.push({ file: target, testFile });
        }
      }
    }
  }
  // A followed module may pass on the values it imports, and the values of
  // every module those import once it passes any on.
  const modules = new Map(scanned.map(({ file, module }) => [file, module]));
  const exposures = new Map<string, Exposure>();
  const expose = (file: string, exposure: Exposure): void => {
    const before = exposures.get(file);
    const after = mergeExposure(before, exposure);
    if (
      before !== undefined &&
      (before === after ||
        (before !== "module" &&
          after !== "module" &&
          after.size === before.size))
    ) {
      return;
    }
    exposures.set(file, after);
    if (after === "module" || after.size > 0) {
      for (const target of imports.get(file) ?? []) {
        expose(target, "module");
      }
    }
  };
  // Each exposure only reads its module, so they resolve together and apply
  // in import order.
  const importExposures = await Promise.all(
    [...modules].flatMap(([file, module]) =>
      [...(imports.get(file) ?? [])].map(async (target) => ({
        exposure: await importExposure({
          file: path.join(root, file),
          module,
          resolve,
          root,
          target,
        }),
        target,
      })),
    ),
  );
  for (const { exposure, target } of importExposures) {
    expose(target, exposure);
  }
  for (const { file, testFile, source, module } of scanned) {
    const followedModule = file !== testFile;
    const fixtureData = fixtureDataLiterals(module);
    const moduleData = followedModule
      ? dataOnlyLiterals(module, exposures.get(file) ?? new Set())
      : new Set<string>();
    for (const { callee, line, value } of readStringLiterals(source)) {
      if (callee !== undefined && NON_READ_CALLS.has(callee)) {
        continue;
      }
      const key = literalKey(line, value);
      if (fixtureData.has(key) || moduleData.has(key)) {
        continue;
      }
      for (const candidate of literalTargets(value)) {
        const classification = classifyTarget({
          candidate,
          packageDir,
          root,
          testDir: path.posix.dirname(file),
        });
        if (classification.type !== "repository") {
          continue;
        }
        const { target } = classification;
        if (!outsidePackage(target)) {
          continue;
        }
        reads.push(
          followedModule
            ? {
                line: 1,
                module: file,
                target,
                testFile,
                transitive: true,
                value: `${file} reads ${value}`,
              }
            : { line, target, testFile, value },
        );
      }
    }
  }
  return uniqueReads(reads);
};

/**
 * Resolves specifiers with TypeScript's bundler resolution, each specifier and
 * directory once.
 */
const openModuleResolver = async (
  root: string,
): Promise<{ resolve: ResolveModule; close: () => Promise<void> }> => {
  const api = new API({ cwd: root });
  const opened = await Result.tryPromise(
    async () => await api.createModuleResolver(TEST_MODULE_RESOLUTION_OPTIONS),
  );
  if (opened.isErr()) {
    await api.close();
    return panic("Could not open the test module resolver", opened.error);
  }
  const resolver = opened.value;
  const resolved = new Map<string, Promise<string | undefined>>();
  return {
    close: async () => {
      await api.close();
    },
    resolve: async (specifier, containingFile) => {
      const directory = path.dirname(containingFile);
      const key = `${directory}\0${specifier}`;
      const cached =
        resolved.get(key) ??
        resolver
          .resolveModuleName(specifier, directory)
          .then(({ resolvedModule }) => resolvedModule?.resolvedFileName);
      resolved.set(key, cached);
      return await cached;
    },
  };
};

const coverageErrors = async (
  root: string,
  resolve: ResolveModule,
): Promise<readonly string[]> => {
  const workspaces = readWorkspaces(root);
  const byName = new Map(
    workspaces.map((workspace) => [workspace.name, workspace]),
  );
  const declared = readTestInputs(root);
  const errors: string[] = [];

  for (const workspace of workspaces) {
    const inputs = declared.get(workspace.name) ?? [];
    const dependencyDirs = dependencyClosure(workspace, byName);
    const reads = await outsideReads({
      packageDir: workspace.dir,
      resolve,
      root,
      workspaceDirs: workspaces.map(({ dir }) => dir),
    });
    const matched = new Set<string>();

    for (const { line, target, testFile, transitive, value } of reads) {
      const input = inputs.find((entry) => matchesRootInput(target, entry));
      if (input !== undefined) {
        matched.add(input);
        continue;
      }
      // Dependency reads need no extra input, but an explicit input still
      // counts as used when the test reads it.
      if ([...dependencyDirs].some((dir) => isInside(target, dir))) {
        continue;
      }
      errors.push(
        `${transitive === true ? `${testFile} runs ${value}` : `${testFile}:${line} reads "${value}"`} (${target}), which ${workspace.name} does not own.\n` +
          `    Turbo runs ${workspace.name}#test only when ${workspace.dir} or one of its workspace dependencies changes, so this assertion is invisible to a change in ${target}.\n` +
          `    Fix: declare "${TURBO_ROOT_INPUT_PREFIX}${target}" (or a subtree above it) in "${workspace.name}${TEST_TASK_SUFFIX}".inputs in ${TURBO_CONFIG}, or move the assertion into the package that owns ${target}.`,
      );
    }

    for (const input of inputs) {
      if (matched.has(input)) {
        continue;
      }
      errors.push(
        `${TURBO_CONFIG}: "${workspace.name}${TEST_TASK_SUFFIX}".inputs declares "${TURBO_ROOT_INPUT_PREFIX}${input}", which no test in ${workspace.dir} reads any more.\n` +
          `    Fix: delete the input, or narrow it to what the tests still read.`,
      );
    }
  }

  return errors;
};

export const checkTestInputCoverage = async (
  root: string,
): Promise<readonly string[]> => {
  const resolver = await openModuleResolver(root);
  try {
    return await coverageErrors(root, resolver.resolve);
  } finally {
    await resolver.close();
  }
};

const main = async (): Promise<number> => {
  const errors = await checkTestInputCoverage(REPO_ROOT);
  if (errors.length > 0) {
    return failCheck({
      check: "check-test-input-coverage",
      summary: `${errors.length} cross-package test input coverage issue(s) found`,
      details: errors,
      remediation:
        "Declare every cross-package test read under `$TURBO_ROOT$/...` in the package's `test.inputs` in turbo.json, and remove stale entries.",
      rerunCommand: "bun run check:test-input-coverage",
    });
  }
  console.log(
    "test input coverage: OK (every cross-package test read is a declared test input).",
  );
  return 0;
};

if (import.meta.main) {
  process.exit(await main());
}
