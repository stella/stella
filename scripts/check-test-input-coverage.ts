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

type OutsideRead = {
  readonly line: number;
  readonly target: string;
  readonly testFile: string;
  readonly value: string;
  /** Read by a root module a test imports, not by the test itself. */
  readonly transitive?: true;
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
 * Every repository path the package's tests reach outside their own package.
 * A module a test imports from outside every workspace (a root `scripts/`
 * helper) runs as part of the test, so what it imports and reads is marked
 * `transitive`: such a read justifies a declared input. It does not yet
 * require one, since many root helpers read paths no test task declares.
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
              testFile,
              transitive: true,
              value: `${file} imports ${read.value}`,
            }
          : { ...read, testFile },
      );
      if (
        SOURCE_MODULE.test(target) &&
        !followed.has(target) &&
        !workspaceDirs.some((dir) => isInside(target, dir))
      ) {
        followed.add(target);
        pending.push({ file: target, testFile });
      }
    }
    const fixtureData = fixtureDataLiterals(sourceFile);
    for (const { callee, line, value } of readStringLiterals(source)) {
      if (callee !== undefined && NON_READ_CALLS.has(callee)) {
        continue;
      }
      if (fixtureData.has(literalKey(line, value))) {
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
  return [
    ...new Map(
      reads.map((read) => [
        // A transitive read never replaces the test's own read of a path.
        `${read.testFile}:${read.line}:${read.target}:${read.transitive === true ? "transitive" : "direct"}`,
        read,
      ]),
    ).values(),
  ];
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
      if (transitive) {
        continue;
      }
      // Dependency reads need no extra input, but an explicit input still
      // counts as used when the test reads it.
      if ([...dependencyDirs].some((dir) => isInside(target, dir))) {
        continue;
      }
      errors.push(
        `${testFile}:${line} reads "${value}" (${target}), which ${workspace.name} does not own.\n` +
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
