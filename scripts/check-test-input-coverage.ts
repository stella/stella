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

import { panic } from "better-result";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import ts from "typescript6";

import { isPathInside, repoRelativePath } from "@stll/portable-path";

import { failCheck } from "../packages/scripts/src/check-failure";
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
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
} satisfies ts.CompilerOptions;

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

type Workspace = {
  readonly dependencies: readonly string[];
  readonly dir: string;
  readonly name: string;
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

const readWorkspaces = (root: string): readonly Workspace[] => {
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
    queue.push(...dependency.dependencies);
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

const callName = (call: ts.CallExpression): string | undefined => {
  const { expression } = call;
  if (ts.isIdentifier(expression)) {
    return expression.text;
  }
  return ts.isPropertyAccessExpression(expression)
    ? expression.name.text
    : undefined;
};

const isMethodOf = (
  call: ts.CallExpression,
  receiver: string,
  method: string,
): boolean =>
  ts.isPropertyAccessExpression(call.expression) &&
  ts.isIdentifier(call.expression.expression) &&
  call.expression.expression.text === receiver &&
  call.expression.name.text === method;

const isWriteCall = (call: ts.CallExpression): boolean => {
  const name = callName(call);
  return (
    (name !== undefined && WRITE_CALLS.has(name)) ||
    isMethodOf(call, "Bun", "write")
  );
};

type Bindings = {
  /** Names a parameter, a destructuring pattern, or a loop binds. */
  readonly opaque: ReadonlySet<string>;
  /** Every identifier that uses a name's value. */
  readonly references: ReadonlyMap<string, readonly ts.Identifier[]>;
  /** Every expression a declaration or a plain `=` assigns to a name. */
  readonly values: ReadonlyMap<string, readonly ts.Expression[]>;
};

const isIdentifierAssignment = (
  node: ts.Node,
): node is ts.BinaryExpression & { readonly left: ts.Identifier } =>
  ts.isBinaryExpression(node) &&
  ts.isIdentifier(node.left) &&
  node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
  node.operatorToken.kind <= ts.SyntaxKind.LastAssignment;

/**
 * Bindings are matched by name across the whole file, ignoring scope. That only
 * ever makes the rule stricter: every use of every same-named binding has to
 * qualify, and every value assigned to any of them.
 */
const readBindings = (sourceFile: ts.SourceFile): Bindings => {
  const opaque = new Set<string>();
  const references = new Map<string, ts.Identifier[]>();
  const values = new Map<string, ts.Expression[]>();
  const add = <T>(map: Map<string, T[]>, name: string, value: T): void => {
    const list = map.get(name);
    if (list === undefined) {
      map.set(name, [value]);
    } else {
      list.push(value);
    }
  };
  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
      const list = node.parent;
      if (
        !ts.isVariableDeclarationList(list) ||
        ts.isForInStatement(list.parent) ||
        ts.isForOfStatement(list.parent)
      ) {
        opaque.add(node.name.text);
      } else if (node.initializer !== undefined) {
        add(values, node.name.text, node.initializer);
      }
    } else if (
      (ts.isParameter(node) || ts.isBindingElement(node)) &&
      ts.isIdentifier(node.name)
    ) {
      opaque.add(node.name.text);
    } else if (isIdentifierAssignment(node)) {
      if (node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
        add(values, node.left.text, node.right);
      } else {
        opaque.add(node.left.text);
      }
    } else if (ts.isIdentifier(node)) {
      const { parent } = node;
      const isBindingName =
        (ts.isVariableDeclaration(parent) && parent.name === node) ||
        (isIdentifierAssignment(parent) && parent.left === node) ||
        (ts.isPropertyAccessExpression(parent) && parent.name === node) ||
        (ts.isPropertyAssignment(parent) && parent.name === node);
      if (!isBindingName) {
        add(references, node.text, node);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return { opaque, references, values };
};

/**
 * Whether an expression names a path inside the system temporary directory:
 * `mkdtempSync(...)`, `tmpdir()`, a `join` or `resolve` under one, or a name
 * every assignment of which is one. A parameter could hold anything, so it
 * never qualifies.
 */
const isTemporaryPath = (
  expression: ts.Expression,
  bindings: Bindings,
  seen: ReadonlySet<string>,
): boolean => {
  let inner = expression;
  while (
    ts.isAwaitExpression(inner) ||
    ts.isParenthesizedExpression(inner) ||
    ts.isAsExpression(inner) ||
    ts.isSatisfiesExpression(inner) ||
    ts.isNonNullExpression(inner)
  ) {
    inner = inner.expression;
  }
  if (ts.isCallExpression(inner)) {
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
  if (!ts.isIdentifier(inner)) {
    return false;
  }
  const name = inner.text;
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
const passesValueThrough = (parent: ts.Node, child: ts.Node): boolean =>
  ts.isArrayLiteralExpression(parent) ||
  ts.isObjectLiteralExpression(parent) ||
  ts.isPropertyAssignment(parent) ||
  ts.isShorthandPropertyAssignment(parent) ||
  ts.isSpreadElement(parent) ||
  ts.isSpreadAssignment(parent) ||
  ts.isParenthesizedExpression(parent) ||
  ts.isAsExpression(parent) ||
  ts.isSatisfiesExpression(parent) ||
  (ts.isBinaryExpression(parent) &&
    parent.operatorToken.kind === ts.SyntaxKind.PlusToken) ||
  (ts.isConditionalExpression(parent) && parent.condition !== child);

/**
 * Whether a value only ever lands in a fixture the test builds: the data of a
 * write call (`writeFileSync(file, JSON.stringify({ workspaces: ["apps/*"] }))`)
 * or a segment of a path under the temporary directory
 * (`path.join(mkdtempSync(...), "apps/web")`). A value bound to a name
 * qualifies when every use of the name does. Any other call the value meets
 * first, a read among them, disqualifies it.
 */
const isFixtureValue = (
  node: ts.Node,
  bindings: Bindings,
  seen: ReadonlySet<string>,
): boolean => {
  let child = node;
  while (!ts.isSourceFile(child)) {
    const { parent } = child;
    if (ts.isCallExpression(parent)) {
      const index = ts.isExpression(child)
        ? parent.arguments.indexOf(child)
        : -1;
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
    } else if (ts.isVariableDeclaration(parent)) {
      if (parent.initializer !== child || !ts.isIdentifier(parent.name)) {
        return false;
      }
      const name = parent.name.text;
      if (seen.has(name)) {
        return false;
      }
      const uses = bindings.references.get(name) ?? [];
      const next = new Set(seen).add(name);
      return (
        uses.length > 0 &&
        uses.every((use) => isFixtureValue(use, bindings, next))
      );
    } else if (!passesValueThrough(parent, child)) {
      return false;
    }
    child = parent;
  }
  return false;
};

const literalKey = (line: number, value: string): string => `${line}:${value}`;

/**
 * The literals of a test file that only ever build a fixture, keyed by line and
 * value as `readStringLiterals` reports them. A key shared with a literal used
 * any other way stays a read.
 */
const fixtureDataLiterals = (
  sourceFile: ts.SourceFile,
): ReadonlySet<string> => {
  const bindings = readBindings(sourceFile);
  const fixture = new Set<string>();
  const other = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      const { line } = sourceFile.getLineAndCharacterOfPosition(
        node.getStart(sourceFile),
      );
      const key = literalKey(line + 1, node.text);
      (isFixtureValue(node, bindings, new Set()) ? fixture : other).add(key);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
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
 * Whether a module can read a file or start a process itself: it imports a
 * filesystem or process module in any form, loads modules by name, or reaches
 * `Bun` other than through a member that does neither (`Bun.JSONC`).
 */
const reachesFilesystem = (sourceFile: ts.SourceFile): boolean => {
  let reaches = false;
  const visit = (node: ts.Node): void => {
    if (reaches) {
      return;
    }
    if (
      ts.isImportDeclaration(node) &&
      node.importClause?.phaseModifier !== ts.SyntaxKind.TypeKeyword &&
      ts.isStringLiteralLike(node.moduleSpecifier) &&
      FILESYSTEM_MODULES.has(node.moduleSpecifier.text)
    ) {
      reaches = true;
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference) &&
      ts.isStringLiteralLike(node.moduleReference.expression) &&
      FILESYSTEM_MODULES.has(node.moduleReference.expression.text)
    ) {
      reaches = true;
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier !== undefined &&
      ts.isStringLiteralLike(node.moduleSpecifier) &&
      FILESYSTEM_MODULES.has(node.moduleSpecifier.text)
    ) {
      reaches = true;
    } else if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) &&
          node.expression.text === "require")) &&
      node.arguments[0] !== undefined &&
      ts.isStringLiteralLike(node.arguments[0]) &&
      FILESYSTEM_MODULES.has(node.arguments[0].text)
    ) {
      reaches = true;
    } else if (ts.isIdentifier(node) && MODULE_LOADERS.has(node.text)) {
      reaches = true;
    } else if (ts.isIdentifier(node) && node.text === "Bun") {
      const { parent } = node;
      reaches = !(
        ts.isPropertyAccessExpression(parent) &&
        parent.expression === node &&
        !BUN_FILESYSTEM_MEMBERS.has(parent.name.text)
      );
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return reaches;
};

/** Nodes that hand their child's value to their parent as it is. */
const passesValueUnchanged = (parent: ts.Node, child: ts.Node): boolean =>
  ts.isParenthesizedExpression(parent) ||
  ts.isAsExpression(parent) ||
  ts.isSatisfiesExpression(parent) ||
  ts.isNonNullExpression(parent) ||
  ts.isSpreadElement(parent) ||
  ts.isSpreadAssignment(parent) ||
  (ts.isBinaryExpression(parent) &&
    (parent.operatorToken.kind === ts.SyntaxKind.PlusToken ||
      parent.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
      parent.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
      parent.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ||
      (parent.operatorToken.kind === ts.SyntaxKind.CommaToken &&
        parent.right === child))) ||
  (ts.isConditionalExpression(parent) && parent.condition !== child);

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
  parent: ts.Node,
  child: ts.Node,
): string | null | false | undefined => {
  if (
    ts.isVariableDeclaration(parent) ||
    ts.isParameter(parent) ||
    ts.isBindingElement(parent)
  ) {
    if (parent.initializer !== child) {
      return false;
    }
    return ts.isIdentifier(parent.name) ? parent.name.text : null;
  }
  if (ts.isPropertyDeclaration(parent) && parent.initializer === child) {
    return null;
  }
  if (
    ts.isBinaryExpression(parent) &&
    parent.right === child &&
    parent.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
    parent.operatorToken.kind <= ts.SyntaxKind.LastAssignment
  ) {
    return ts.isIdentifier(parent.left) ? parent.left.text : null;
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
  parent: ts.Node,
  child: ts.Node,
  holder: Holder,
): { next: ts.Node; holder: Holder } | boolean | undefined => {
  if (!(
    (ts.isPropertyAccessExpression(parent) ||
      ts.isElementAccessExpression(parent)) &&
    parent.expression === child
  )) {
    return undefined;
  }
  const member = ts.isPropertyAccessExpression(parent)
    ? parent.name.text
    : undefined;
  const call = parent.parent;
  if (!(ts.isCallExpression(call) && call.expression === parent)) {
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
  parent: ts.Node,
  child: ts.Node,
  holder: Holder,
): { next: ts.Node; holder: Holder } | boolean | undefined => {
  if (ts.isArrayLiteralExpression(parent)) {
    return { next: parent, holder: { array: true, object: holder.object } };
  }
  if (
    ts.isObjectLiteralExpression(parent) ||
    ts.isShorthandPropertyAssignment(parent) ||
    (ts.isPropertyAssignment(parent) && parent.initializer === child)
  ) {
    return { next: parent, holder: { array: holder.array, object: true } };
  }
  if (ts.isTemplateSpan(parent)) {
    return { next: parent.parent, holder: UNHELD };
  }
  if (ts.isForOfStatement(parent) && parent.expression === child) {
    return holder.array || holder.object;
  }
  if (
    ts.isReturnStatement(parent) ||
    (ts.isArrowFunction(parent) && parent.body === child)
  ) {
    return true;
  }
  return memberStep(parent, child, holder);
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
  node: ts.Node,
  flow: {
    readonly bindings: Bindings;
    readonly escapes?: ReadonlySet<string>;
  },
  seen: ReadonlySet<string>,
  start?: Holder,
): boolean => {
  let child = node;
  let holder = start ?? UNHELD;
  while (!ts.isSourceFile(child)) {
    const { parent } = child;
    if (
      (ts.isCallExpression(parent) || ts.isNewExpression(parent)) &&
      ts.isExpression(child) &&
      (parent.arguments?.includes(child) ?? false)
    ) {
      return !holder.object;
    }
    const step = holderStep(parent, child, holder);
    if (typeof step === "boolean") {
      return step;
    }
    if (step !== undefined) {
      ({ holder } = step);
      child = step.next;
      continue;
    }
    const name = boundName(parent, child);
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
    child = parent;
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

/**
 * The local names a module binds the path module or one of its flavours to:
 * `path`, `nodePath`, `{ posix }`, `p = require("node:path")`,
 * `p = await import("node:path")`.
 */
const pathModuleNames = (sourceFile: ts.SourceFile): ReadonlySet<string> => {
  const names = new Set(["path", ...PATH_FLAVOURS]);
  const visit = (node: ts.Node): void => {
    if (
      ts.isImportDeclaration(node) &&
      ts.isStringLiteralLike(node.moduleSpecifier) &&
      PATH_MODULES.has(node.moduleSpecifier.text)
    ) {
      const clause = node.importClause;
      if (clause?.name !== undefined) {
        names.add(clause.name.text);
      }
      const bindings = clause?.namedBindings;
      if (bindings !== undefined && ts.isNamespaceImport(bindings)) {
        names.add(bindings.name.text);
      } else if (bindings !== undefined) {
        for (const element of bindings.elements) {
          if (PATH_FLAVOURS.has((element.propertyName ?? element.name).text)) {
            names.add(element.name.text);
          }
        }
      }
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference) &&
      ts.isStringLiteralLike(node.moduleReference.expression) &&
      PATH_MODULES.has(node.moduleReference.expression.text)
    ) {
      names.add(node.name.text);
    } else if (
      ts.isVariableDeclaration(node) &&
      node.initializer !== undefined
    ) {
      const value = ts.isAwaitExpression(node.initializer)
        ? node.initializer.expression
        : node.initializer;
      const specifier = wholeModuleSpecifier(value);
      if (
        specifier !== undefined &&
        ts.isStringLiteralLike(specifier) &&
        PATH_MODULES.has(specifier.text)
      ) {
        if (ts.isIdentifier(node.name)) {
          names.add(node.name.text);
        } else if (ts.isObjectBindingPattern(node.name)) {
          // `const { posix: paths } = require("node:path")`
          for (const element of node.name.elements) {
            const imported = element.propertyName ?? element.name;
            if (
              ts.isIdentifier(imported) &&
              ts.isIdentifier(element.name) &&
              PATH_FLAVOURS.has(imported.text)
            ) {
              names.add(element.name.text);
            }
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return names;
};

/** Whether an expression names the path module or one of its flavours. */
const isPathModule = (
  expression: ts.Expression,
  names: ReadonlySet<string>,
): boolean =>
  (ts.isIdentifier(expression) && names.has(expression.text)) ||
  (ts.isPropertyAccessExpression(expression) &&
    PATH_FLAVOURS.has(expression.name.text) &&
    isPathModule(expression.expression, names));

/**
 * Whether a literal is an argument of a string method (`name.startsWith(".")`,
 * `parts.join(".")`): text the module compares or splits, never a path it
 * opens. A replacement, which becomes part of the result, and the path
 * module's `join` (`path.join`, `nodePath.posix.join`), which builds a path,
 * are excluded.
 */
const isTextMethodArgument = (
  node: ts.Node,
  pathNames: ReadonlySet<string>,
): boolean => {
  const { parent } = node;
  if (
    !ts.isCallExpression(parent) ||
    !ts.isExpression(node) ||
    !parent.arguments.includes(node) ||
    !ts.isPropertyAccessExpression(parent.expression)
  ) {
    return false;
  }
  const { expression: receiver, name } = parent.expression;
  const position = parent.arguments.indexOf(node);
  return (
    TEXT_METHODS.has(name.text) &&
    (position === 0 || !REPLACING_METHODS.has(name.text)) &&
    !(name.text === "join" && isPathModule(receiver, pathNames))
  );
};

/** A literal that names the module's own directory or its parent. */
const BARE_DOTS = /^\.\.?\/?$/u;

/** Whether a literal names the module an import, export or require loads. */
const isModuleSpecifier = (node: ts.Node): boolean => {
  const { parent } = node;
  return (
    ((ts.isImportDeclaration(parent) || ts.isExportDeclaration(parent)) &&
      parent.moduleSpecifier === node) ||
    ts.isExternalModuleReference(parent)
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
  named: ts.NamedImports,
  bindings: Bindings,
): readonly string[] =>
  named.elements
    .filter(
      (element) =>
        !element.isTypeOnly &&
        (bindings.references.get(element.name.text) ?? []).some((use) =>
          isCallArgument(use, { bindings }, new Set(), {
            array: true,
            object: false,
          }),
        ),
    )
    .map((element) => (element.propertyName ?? element.name).text);

/**
 * The module a node loads whole, other than through an import declaration:
 * `export ... from`, `import x = require()`, `import()` and `require()`.
 */
const wholeModuleSpecifier = (node: ts.Node): ts.Expression | undefined => {
  if (ts.isExportDeclaration(node)) {
    return node.moduleSpecifier;
  }
  if (
    ts.isImportEqualsDeclaration(node) &&
    ts.isExternalModuleReference(node.moduleReference)
  ) {
    return node.moduleReference.expression;
  }
  if (
    ts.isCallExpression(node) &&
    (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
      (ts.isIdentifier(node.expression) && node.expression.text === "require"))
  ) {
    return node.arguments[0];
  }
  return undefined;
};

/**
 * How `sourceFile` may pass on the values it takes from `target`: the
 * exported names it imports and passes to a call (`isCallArgument`), or
 * `"module"` when it imports the module whole or exports from it.
 */
const importExposure = ({
  root,
  sourceFile,
  target,
}: {
  readonly root: string;
  readonly sourceFile: ts.SourceFile;
  readonly target: string;
}): Exposure => {
  const bindings = readBindings(sourceFile);
  const resolvesToTarget = (specifier: ts.Expression): boolean => {
    if (!ts.isStringLiteralLike(specifier)) {
      return false;
    }
    const resolved = ts.resolveModuleName(
      specifier.text,
      sourceFile.fileName,
      TEST_MODULE_RESOLUTION_OPTIONS,
      ts.sys,
    ).resolvedModule;
    return (
      resolved !== undefined &&
      isPathInside(root, resolved.resolvedFileName) &&
      repoRelativePath(root, resolved.resolvedFileName) === target
    );
  };
  const names = new Set<string>();
  const found = { whole: false };
  const visit = (node: ts.Node): void => {
    if (
      ts.isImportDeclaration(node) &&
      node.importClause?.phaseModifier !== ts.SyntaxKind.TypeKeyword &&
      resolvesToTarget(node.moduleSpecifier)
    ) {
      const named = node.importClause?.namedBindings;
      if (named !== undefined && ts.isNamedImports(named)) {
        for (const name of calledImports(named, bindings)) {
          names.add(name);
        }
      }
      found.whole ||=
        node.importClause?.name !== undefined ||
        (named !== undefined && ts.isNamespaceImport(named));
    } else {
      const specifier = wholeModuleSpecifier(node);
      found.whole ||= specifier !== undefined && resolvesToTarget(specifier);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return found.whole ? "module" : names;
};

/** The local names a module binds the values it exports under `exported`. */
const exportedLocals = (
  sourceFile: ts.SourceFile,
  exported: ReadonlySet<string>,
): ReadonlySet<string> => {
  const locals = new Set<string>();
  for (const statement of sourceFile.statements) {
    if (
      ts.isVariableStatement(statement) &&
      (statement.modifiers?.some(
        (modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword,
      ) ??
        false)
    ) {
      for (const declaration of statement.declarationList.declarations) {
        if (
          ts.isIdentifier(declaration.name) &&
          exported.has(declaration.name.text)
        ) {
          locals.add(declaration.name.text);
        }
      }
    } else if (
      ts.isExportDeclaration(statement) &&
      statement.moduleSpecifier === undefined &&
      statement.exportClause !== undefined &&
      ts.isNamedExports(statement.exportClause)
    ) {
      for (const element of statement.exportClause.elements) {
        if (exported.has(element.name.text)) {
          locals.add((element.propertyName ?? element.name).text);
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
  sourceFile: ts.SourceFile,
  exposure: Exposure,
): ReadonlySet<string> => {
  const opensPaths = exposure === "module" || reachesFilesystem(sourceFile);
  const escapes =
    exposure === "module"
      ? new Set<string>()
      : exportedLocals(sourceFile, exposure);
  const bindings = readBindings(sourceFile);
  const pathNames = pathModuleNames(sourceFile);
  const data = new Set<string>();
  const read = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      const { line } = sourceFile.getLineAndCharacterOfPosition(
        node.getStart(sourceFile),
      );
      const key = literalKey(line + 1, node.text);
      const isData =
        BARE_DOTS.test(node.text) ||
        (!isModuleSpecifier(node) &&
          (isTextMethodArgument(node, pathNames) ||
            (!opensPaths &&
              !isCallArgument(node, { bindings, escapes }, new Set()))));
      (isData ? data : read).add(key);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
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

/** Local imports are test dependencies even when their source omits `.ts`. */
const localModuleReads = ({
  packageDir,
  root,
  sourceFile,
  testFile,
}: {
  readonly packageDir: string;
  readonly root: string;
  readonly sourceFile: ts.SourceFile;
  readonly testFile: string;
}): readonly LocalModuleRead[] => {
  const absoluteTestFile = path.join(root, testFile);
  const specifiers: ts.StringLiteralLike[] = [];
  const visit = (node: ts.Node): void => {
    if (
      ts.isImportDeclaration(node) &&
      node.importClause?.phaseModifier !== ts.SyntaxKind.TypeKeyword &&
      ts.isStringLiteralLike(node.moduleSpecifier)
    ) {
      specifiers.push(node.moduleSpecifier);
    } else if (
      ts.isExportDeclaration(node) &&
      !node.isTypeOnly &&
      node.moduleSpecifier !== undefined &&
      ts.isStringLiteralLike(node.moduleSpecifier)
    ) {
      specifiers.push(node.moduleSpecifier);
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      !node.isTypeOnly &&
      ts.isExternalModuleReference(node.moduleReference) &&
      ts.isStringLiteralLike(node.moduleReference.expression)
    ) {
      specifiers.push(node.moduleReference.expression);
    } else if (ts.isCallExpression(node) && node.arguments.length > 0) {
      const [argument] = node.arguments;
      const isDynamicImport =
        node.expression.kind === ts.SyntaxKind.ImportKeyword;
      const isRequire =
        ts.isIdentifier(node.expression) && node.expression.text === "require";
      if (
        (isDynamicImport || isRequire) &&
        argument !== undefined &&
        ts.isStringLiteralLike(argument)
      ) {
        specifiers.push(argument);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);

  const reads: LocalModuleRead[] = [];
  for (const specifier of specifiers) {
    if (!isRelativeSpecifier(specifier.text)) {
      continue;
    }
    const unresolved = path.posix.normalize(
      path.posix.join(path.posix.dirname(testFile), specifier.text),
    );
    if (isInside(unresolved, packageDir)) {
      continue;
    }
    const resolved = ts.resolveModuleName(
      specifier.text,
      absoluteTestFile,
      TEST_MODULE_RESOLUTION_OPTIONS,
      ts.sys,
    ).resolvedModule;
    if (resolved === undefined) {
      // The test runner reports unresolved imports; they name no source input.
      continue;
    }
    if (!isPathInside(root, resolved.resolvedFileName)) {
      continue;
    }
    const repositoryTarget = repoRelativePath(root, resolved.resolvedFileName);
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
      line:
        sourceFile.getLineAndCharacterOfPosition(specifier.getStart(sourceFile))
          .line + 1,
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
    const line = manifestSource
      .slice(0, Math.max(0, manifestSource.indexOf(`"${name}":`)))
      .split("\n").length;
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
const outsideReads = ({
  packageDir,
  root,
  workspaceDirs,
}: {
  readonly packageDir: string;
  readonly root: string;
  readonly workspaceDirs: readonly string[];
}): readonly OutsideRead[] => {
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
    sourceFile: ts.SourceFile;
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
    const sourceFile = ts.createSourceFile(
      path.join(root, file),
      source,
      ts.ScriptTarget.Latest,
      true,
    );
    scanned.push({ file, testFile, source, sourceFile });
    for (const read of localModuleReads({
      packageDir,
      root,
      sourceFile,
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
  const sourceFiles = new Map(
    scanned.map(({ file, sourceFile }) => [file, sourceFile]),
  );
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
  for (const [file, sourceFile] of sourceFiles) {
    if (imports.has(file)) {
      for (const target of imports.get(file) ?? []) {
        expose(target, importExposure({ root, sourceFile, target }));
      }
    }
  }
  for (const { file, testFile, source, sourceFile } of scanned) {
    const followedModule = file !== testFile;
    const fixtureData = fixtureDataLiterals(sourceFile);
    const moduleData = followedModule
      ? dataOnlyLiterals(sourceFile, exposures.get(file) ?? new Set())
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

export const checkTestInputCoverage = (root: string): readonly string[] => {
  const workspaces = readWorkspaces(root);
  const byName = new Map(
    workspaces.map((workspace) => [workspace.name, workspace]),
  );
  const declared = readTestInputs(root);
  const errors: string[] = [];

  for (const workspace of workspaces) {
    const inputs = declared.get(workspace.name) ?? [];
    const dependencyDirs = dependencyClosure(workspace, byName);
    const reads = outsideReads({
      packageDir: workspace.dir,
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

const main = (): number => {
  const errors = checkTestInputCoverage(REPO_ROOT);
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
  process.exit(main());
}
