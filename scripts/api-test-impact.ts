import { panic, Result } from "better-result";
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { isBuiltin } from "node:module";
import path from "node:path";
import * as v from "valibot";

import { pushEach } from "@stll/collections";
import { isPathInside, repoRelativePath } from "@stll/portable-path";

import { listApiTestPaths } from "../apps/api/scripts/api-test-plan";
import {
  SNAPSHOT_BUILDER_PATH,
  snapshotInputPaths,
} from "../apps/api/scripts/test-db-snapshot-inputs";
import { partitionTestFiles } from "../apps/api/scripts/test-file-shards";
import {
  API_TEST_DURATIONS_FILE_ENV,
  loadMeasuredTestDurations,
  testFileDurationWeights,
} from "../apps/api/scripts/test-timings";
import {
  type Node,
  parseSource,
  walk,
} from "../packages/scripts/src/syntax-tree";
import { API_TEST_SHARD_IDS } from "./api-test-shard-plan";
import { derivedOutputChanges } from "./derived-output-changes";

const REPOSITORY_ROOT = path.resolve(import.meta.dir, "..");
const MAX_SHARDS = API_TEST_SHARD_IDS.length;
/**
 * Recorded test seconds one selected shard may carry, added over its lanes.
 * Just under a full run's shard (about 1400 of 16600 recorded seconds): every
 * shard spends minutes on its setup, so smaller shards mostly add setup.
 */
export const API_SHARD_SECONDS = 1200;
/**
 * Files one selected shard may carry when none has a recorded duration. The
 * ten slowest files together record about 1700 seconds, so no choice of files
 * makes a shard much longer than a full run's.
 */
const UNMEASURED_FILES_PER_SHARD = 10;
const MODULE_PATTERN = /\.(?:[cm]?[jt]s|[jt]sx)$/u;

// Test runner entrypoints whose transitive import closure must widen the full
// API suite whenever a runner helper changes.
export const API_TEST_RUNNER_ENTRYPOINTS = [
  "apps/api/scripts/run-tests.ts",
  "apps/api/scripts/run-postgres-tests.ts",
  "apps/api/scripts/run-valkey-tests.ts",
  "apps/api/scripts/run-corpus-engine-suites.ts",
  "apps/api/scripts/corpus-engine-test-env.ts",
  "apps/api/scripts/run-perf-tests.ts",
  "apps/api/scripts/prepare-postgres-tests.ts",
  "apps/api/scripts/refresh-test-durations.ts",
  "apps/api/scripts/load-test-env.ts",
  "apps/api/scripts/shared-test-postgres.ts",
] as const;

// Each rule has a regression case; broad configuration changes certify the full suite.
export const API_ALL_RULES = {
  manifest: /(?:^|\/)package\.json$/u,
  lockfile: /(?:^|\/)bun\.lockb?$/u,
  typescript: /(?:^|\/)tsconfig[^/]*$/u,
  bun: /(?:^|\/)bunfig\.toml$/u,
  npm: /(?:^|\/)\.npmrc$/u,
  turbo: /(?:^|\/)turbo\.json$/u,
  patches: /^patches\//u,
  // Keep this list aligned with the local actions used by the API-running jobs
  // in ci.yml. api-test-impact.test.ts fails when a new action is wired there.
  github:
    /^\.github\/(?:workflows\/ci\.yml|actions\/(?:ci-install|docker-login|flaky-test-quarantine)(?:\/.*)?)$/u,
  migrations: /^apps\/api\/drizzle\//u,
  database: /^apps\/api\/src\/db\//u,
  runner:
    /^apps\/api\/scripts\/(?:(?:run-tests|build-pglite-snapshot|run-postgres-tests|run-valkey-tests|run-corpus-engine-suites|corpus-engine-test-env|run-perf-tests|prepare-postgres-tests|refresh-test-durations|generate-capability-runtime|load-test-env|shared-test-postgres|migrate-shared-test-template)\.ts|lib\/)/u,
  // No test imports the runner of the Tear models, which an API shard runs.
  models: /^scripts\/run-tear\.ts$/u,
  selector:
    /^(?:scripts\/(?:test-scope|test-shards|api-test-impact|derived-output-changes|ci-api-test-plan|ci-postgres-test-plan|ci-postgres-shard-plan|ci-postgres-selector-miss)\.(?:test\.)?ts|packages\/scripts\/src\/test-shard-planning\.ts)$/u,
  environment: /^apps\/api\/\.env/u,
  postgres: /^docker\/postgres\//u,
  data: /^(?:apps\/api|packages)\/(?!.*\.(?:[cm]?[jt]s|[jt]sx)$)/u,
} as const;

// Changes to core auth, permissions, tenant-boundary, MCP, or security test
// modules always select the full `apps/api/src/tests/security/` suite even
// when a security test does not directly import the edited file.
export const API_SECURITY_BOUNDARY_RULES = {
  auth: /^apps\/api\/src\/(?:agent-auth\/|lib\/auth(?:\/|\.ts$|-adapter-options\.ts$|-artifacts\.ts$))/u,
  authModel: /^packages\/auth-model\//u,
  permissions: /^packages\/permissions\//u,
  handlerBoundary:
    /^apps\/api\/src\/lib\/(?:api-handlers|branded-types|workspaces\/authorized-workspace-ids)\.ts$/u,
  mcpBoundary: /^(?:apps\/api\/src\/mcp\/|packages\/mcp-kit\/)/u,
  securitySuite: /^apps\/api\/src\/tests\/security\//u,
} as const;

const API_SECURITY_TEST_PREFIX = "apps/api/src/tests/security/";

// Turbo owns cross-workspace test inputs. Matching one widens before the
// import graph, which cannot observe arbitrary root-level file readers,
// unless the input lies under another app: see `declaredAppChanges`.
const apiExternalInputs = (root: string): string[] => {
  const turbo = v.parse(
    v.object({
      tasks: v.object({
        "@stll/api#test": v.object({ inputs: v.array(v.string()) }),
      }),
    }),
    Bun.JSONC.parse(readFileSync(path.join(root, "turbo.json"), "utf-8")),
  );
  const external: string[] = [];
  for (const input of turbo.tasks["@stll/api#test"].inputs) {
    if (input === "$TURBO_DEFAULT$" || input.startsWith("!")) {
      continue;
    }
    const pattern = input.startsWith("$TURBO_ROOT$/")
      ? path.posix.normalize(input.slice("$TURBO_ROOT$/".length))
      : path.posix.join("apps/api", input);
    if (pattern.includes("$") || path.posix.isAbsolute(pattern)) {
      panic(`Unknown API test input: ${input}`);
    }
    if (pattern !== "apps/api" && !pattern.startsWith("apps/api/")) {
      external.push(pattern);
    }
  }
  return external;
};

/**
 * Declared root inputs whose only reader is a module the import graph sees.
 * A change to one selects the tests whose closure holds that reader instead
 * of the whole suite. `scripts/guard-rollout-policy.ts` is the one module that
 * reads the rollout folder (api-test-impact.test.ts checks no API source
 * names it).
 */
export const API_INPUT_READERS: readonly {
  input: string;
  reader: string;
}[] = [
  {
    input: "scripts/guard-rollouts/**",
    reader: "scripts/guard-rollout-policy.ts",
  },
];

/**
 * The modules that key, build and lease the prepared test schema. All they
 * read of the repository, the builder they start included, is what
 * `snapshotInputPaths` lists.
 */
export const SNAPSHOT_MODULES: ReadonlySet<string> = new Set([
  "apps/api/scripts/test-db-snapshot-cache.ts",
  "apps/api/scripts/test-db-snapshot-inputs.ts",
  "apps/api/src/tests/pglite-direct-snapshot.ts",
]);

/**
 * The repository files the prepared test schema is built from, or undefined
 * when the list cannot be trusted and the snapshot may read any file.
 */
export const readSnapshotInputs = (
  root: string,
  list: typeof snapshotInputPaths = snapshotInputPaths,
): ReadonlySet<string> | undefined => {
  const listed = Result.try(() =>
    list(root, path.join(root, SNAPSHOT_BUILDER_PATH)),
  );
  if (listed.isErr()) {
    console.error("Snapshot inputs are unreadable", listed.error);
    return undefined;
  }
  const inputs = new Set<string>();
  for (const file of listed.value) {
    if (isPathInside(root, file)) {
      inputs.add(repoRelativePath(root, file));
    } else if (!file.split(path.sep).includes("node_modules")) {
      // A workspace package linked from another checkout.
      return undefined;
    }
  }
  return inputs.size === 0 ? undefined : inputs;
};

// The app a path lies under, other than the API itself.
const appOf = (file: string): string | undefined => {
  const app = /^apps\/([^/]+)\//u.exec(file)?.[1];
  return app === "api" ? undefined : app;
};

/**
 * The changed files that match a declared external input only under their
 * own app (`apps/web/**`), or undefined when one matches any other input.
 * The graph sees another app's files: an API test imports its modules, or
 * reads them through a reader whose paths reach the app. So such a change
 * selects the tests that reach it, and widens only when none does. A file
 * whose every matched input has a declared reader adds that reader instead.
 */
const declaredAppChanges = (
  changed: readonly string[],
  inputs: readonly string[],
  readers: Set<string>,
): { file: string; app: string }[] | undefined => {
  const matchers = inputs.map((input) => ({
    input,
    glob: new Bun.Glob(input),
  }));
  const changes: { file: string; app: string }[] = [];
  for (const file of changed) {
    const matched = matchers
      .filter(({ glob }) => glob.match(file))
      .map(({ input }) => input);
    if (matched.length === 0) {
      continue;
    }
    const declared = matched.map(
      (input) =>
        API_INPUT_READERS.find((entry) => entry.input === input)?.reader,
    );
    if (declared.every((reader) => reader !== undefined)) {
      for (const reader of declared) {
        readers.add(reader);
      }
      continue;
    }
    const app = appOf(file);
    if (
      app === undefined ||
      !matched.every((input) => input.startsWith(`apps/${app}/`))
    ) {
      return undefined;
    }
    changes.push({ file, app });
  }
  return changes;
};

export type ApiTestImpact = {
  mode: "all" | "selected" | "none";
  files: string[];
  shards: number;
};
export const allApiTests = (): ApiTestImpact => ({
  mode: "all",
  files: [],
  shards: MAX_SHARDS,
});

const exportTarget = (value: unknown): string | undefined => {
  if (typeof value === "string") {
    return value;
  }
  if (typeof value !== "object" || value === null) {
    return undefined;
  }
  // Conditional exports use declaration order, not a preferred-condition order.
  for (const [condition, entry] of Object.entries(value)) {
    if (!["bun", "import", "node", "default"].includes(condition)) {
      continue;
    }
    const target = exportTarget(entry);
    if (target !== undefined) {
      return target;
    }
  }
  return undefined;
};

const workspaceExports = (root: string) => {
  const packages = new Map<string, { directory: string; exports: unknown }>();
  for (const workspace of ["apps", "packages"]) {
    const directory = path.join(root, workspace);
    if (!existsSync(directory)) {
      continue;
    }
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (!entry.isDirectory()) {
        continue;
      }
      const manifest = path.join(directory, entry.name, "package.json");
      if (!existsSync(manifest)) {
        continue;
      }
      const json: unknown = JSON.parse(readFileSync(manifest, "utf-8"));
      if (typeof json !== "object" || json === null) {
        panic(`Invalid manifest: ${manifest}`);
      }
      const name: unknown = Reflect.get(json, "name");
      if (typeof name !== "string") {
        panic(`Missing workspace name: ${manifest}`);
      }
      packages.set(name, {
        directory: path.dirname(manifest),
        exports: Reflect.get(json, "exports"),
      });
    }
  }
  return packages;
};

const transpilers = {
  ts: new Bun.Transpiler({ loader: "ts" }),
  tsx: new Bun.Transpiler({ loader: "tsx" }),
  js: new Bun.Transpiler({ loader: "jsx" }),
};

// A spawned process runs files the import graph never visits (a helper that
// runs a script with `cwd` under another app), so starting one counts as a
// read: its reach is the paths the module names, like any other reader. The
// shell is `Bun.$` or a `$` imported from "bun".
const READER_CALL_PATTERN =
  /\b(?:readFile(?:Sync)?|readdir(?:Sync)?|Glob|child_process)\b|\bBun\s*\.\s*(?:(?:file|spawn(?:Sync)?)\b|\$)|\bspawn(?:Sync)?\s*\(/u;
const BUN_NAMED_IMPORTS = /\{([^{}]*)\}\s*from\s*["']bun["']/gu;
const SHELL_SPECIFIER = /(?:^|[^\w$])\$(?![\w$])/u;
const READER_PATTERN = {
  test: (source: string): boolean =>
    READER_CALL_PATTERN.test(source) ||
    [...source.matchAll(BUN_NAMED_IMPORTS)].some(([, names = ""]) =>
      SHELL_SPECIFIER.test(names),
    ),
};
// Computed imports cannot appear in scanImports; directory scanners and
// computed module loaders therefore run whenever source files change.
const SCANNER_PATTERN =
  /\b(?:readdir(?:Sync)?|Glob|glob)\b|import\.meta\.glob|\b(?:import|require)\s*\(\s*[^"'\s]/u;

// Any loader needs one of these in the raw text: `import` before a
// parenthesis or a comment, the word `require` or `createRequire` anywhere
// (a call, a property, a value held or passed on), or a Unicode escape that
// can spell one. Other modules skip the syntax tree.
const LOADER_CALL_PATTERN =
  /\bimport\s*(?:\(|\/[*/])|\b(?:createRequire|require)\b|\\u/u;

type ModuleReach = "all" | ReadonlySet<string>;

const TEXT_REACH_PREFILTER =
  /\b(?:REPOSITORY_ROOT|repoRoot|repositoryRoot|workspaceRoot)\b|process\s*\.\s*cwd|apps\/(?!api\/)|["'`]apps\/?["'`]|\.\.\/|["'`]\.\.["'`]/u;

// Module specifiers are not paths a test reads; strip them cheaply before
// the prefilter so only modules with other path text are parsed.
const withoutModuleSpecifiers = (source: string): string =>
  source
    .replaceAll(/\b(?:from|import)\s*["'`][^"'`\n]*["'`]/gu, "")
    .replaceAll(/\b(?:import|require)\s*\(\s*["'`][^"'`\n]*["'`]\s*\)/gu, "");

const mayHaveTextReach = (source: string): boolean =>
  TEXT_REACH_PREFILTER.test(withoutModuleSpecifiers(source));

// App names are recorded as written; selection compares them with the apps a
// change touches, so a name that is not an app never selects anything.
const textReach = (file: string, source: string): ModuleReach => {
  if (!mayHaveTextReach(source)) {
    return new Set();
  }
  // `source` is transpiled code: comments are gone and import syntax is
  // normalized, so module specifiers can be removed without a parse.
  const code = withoutModuleSpecifiers(source);
  if (
    /\b(?:REPOSITORY_ROOT|repoRoot|repositoryRoot|workspaceRoot)\b/u.test(
      code,
    ) ||
    /process\s*\.\s*cwd\s*\(/u.test(code) ||
    /apps\/(?:\*|\*\*|\{[^}/]+\}|\$\{)(?=\/|["'`]|$|[^/]*\})/u.test(code) ||
    // A path assembled from segments (`path.join("apps", name)`) can name
    // any app.
    /["'`]apps\/?["'`]/u.test(code)
  ) {
    return "all";
  }
  // A climb leaves the module's own workspace only when it climbs past that
  // workspace's root: `../../..` from `apps/api/src/lib/x/` stays in
  // `apps/api`. Counted from `../` runs and from `".."` call arguments.
  const climbs: string[][] = [
    ...[...code.matchAll(/((?:\.\.\/)+)([^/'"`$}\s]*)/gu)].map((match) => [
      ...Array.from({ length: (match[1] ?? "").length / 3 }, () => ".."),
      match[2] ?? "",
    ]),
    // A `join`/`resolve` call's quoted segments, in order, from the module's
    // directory; the arguments are read with balanced parentheses so a nested
    // call (`join(dirname(x), "..", "web")`) keeps them.
    ...[...code.matchAll(/\b(?:join|resolve)\s*\(/gu)].map((match) => {
      const start = match.index + match[0].length;
      let depth = 1;
      let end = start;
      while (end < code.length && depth > 0) {
        if (code[end] === "(") {
          depth += 1;
        } else if (code[end] === ")") {
          depth -= 1;
        }
        end += 1;
      }
      return [
        ...code.slice(start, end - 1).matchAll(/["'`]([^"'`]*)["'`]/gu),
      ].map((literal) => literal[1] ?? "");
    }),
  ].filter((segments) =>
    segments.some((segment) => segment.split("/").includes("..")),
  );
  const workspace = /^(?:apps|packages)\/[^/]+/u.exec(file)?.[0];
  const apps = new Set<string>();
  for (const segments of climbs) {
    const target = path.posix.normalize(
      [path.posix.dirname(file), ...segments].filter(Boolean).join("/"),
    );
    if (
      workspace !== undefined &&
      (target === workspace || target.startsWith(`${workspace}/`))
    ) {
      continue;
    }
    const app = /^apps\/([^/]+)/u.exec(target)?.[1];
    if (app === undefined || app === "api") {
      return "all";
    }
    apps.add(app);
  }
  for (const match of code.matchAll(
    /(?:apps\/|\.\.\/)([^/'"`$}\s]+)(?=\/|["'`]|$)/gu,
  )) {
    const app = match[1];
    // A glob character anywhere in the app segment (`apps/web*`) can match
    // any app name.
    if (app !== undefined && /[*?[{]/u.test(app)) {
      return "all";
    }
    if (app !== undefined && app !== "api" && app !== "..") {
      apps.add(app);
    }
  }
  return apps;
};

/** A specifier the code spells out: a string, or a template without a substitution. */
const isLiteralSpecifier = (node: Node | null | undefined): boolean =>
  (node?.type === "Literal" && typeof node.value === "string") ||
  (node?.type === "TemplateLiteral" && node.expressions.length === 0);

/** A property's name where the code spells it: `a.name`, `a["name"]`,
 *  ``a[`name`]``. */
const memberName = (node: Node & { type: "MemberExpression" }) => {
  if (!node.computed && node.property.type === "Identifier") {
    return node.property.name;
  }
  if (
    node.property.type === "TemplateLiteral" &&
    node.property.expressions.length === 0
  ) {
    return node.property.quasis.at(0)?.value.cooked ?? undefined;
  }
  return node.property.type === "Literal" &&
    typeof node.property.value === "string"
    ? node.property.value
    : undefined;
};

/**
 * Whether an identifier named `require` is one scanImports reads: a call of
 * it with a spelled-out specifier, `require.resolve`, which loads nothing,
 * `typeof require`, a declaration or parameter of that name, or a key that
 * only names a property.
 */
const isScannedRequire = (node: Node, ancestors: readonly Node[]): boolean => {
  const parent = ancestors.at(-1);
  if (parent === undefined) {
    return false;
  }
  if (parent.type === "CallExpression") {
    return parent.callee === node && isLiteralSpecifier(parent.arguments.at(0));
  }
  if (parent.type === "MemberExpression") {
    // `x.require` is a member the caller reads on its own.
    return parent.object !== node || memberName(parent) === "resolve";
  }
  if (parent.type === "UnaryExpression") {
    return parent.operator === "typeof";
  }
  if (parent.type === "VariableDeclarator") {
    return parent.id === node;
  }
  if (parent.type === "Property") {
    // `{ require }` passes the loader on, and `const { require } = x`
    // takes one.
    return (
      parent.key === node &&
      !parent.computed &&
      !parent.shorthand &&
      ancestors.at(-2)?.type !== "ObjectPattern"
    );
  }
  if (
    parent.type === "FunctionDeclaration" ||
    parent.type === "FunctionExpression" ||
    parent.type === "ArrowFunctionExpression"
  ) {
    return parent.params.some((param) => param === node);
  }
  if (
    parent.type === "MethodDefinition" ||
    parent.type === "PropertyDefinition" ||
    parent.type === "TSPropertySignature" ||
    parent.type === "TSMethodSignature"
  ) {
    return parent.key === node;
  }
  return parent.type === "TSTypeQuery";
};

/** The specifier a call spells out as its first argument, if any. */
const literalSpecifier = (call: Node): string | undefined => {
  if (call.type !== "CallExpression") {
    return undefined;
  }
  const argument = call.arguments.at(0);
  if (argument?.type === "Literal" && typeof argument.value === "string") {
    return argument.value;
  }
  return argument?.type === "TemplateLiteral" &&
    argument.expressions.length === 0
    ? (argument.quasis.at(0)?.value.cooked ?? undefined)
    : undefined;
};

const isImportMetaUrl = (node: Node | undefined): boolean =>
  node?.type === "MemberExpression" &&
  node.object.type === "MetaProperty" &&
  memberName(node) === "url";

/**
 * What a loader scanImports does not read loads: the module a call of it
 * spells out, resolved from the calling module like an import; or
 * "computed" where the name is not spelled out, or where it resolves from
 * elsewhere and is not a package name, which resolves alike from anywhere.
 */
type UnscannedLoad = { specifier: string } | "computed";

/**
 * Whether a value holds the runtime's own `require`: `import.meta`,
 * `module`, `globalThis`, `process.mainModule` or `require.main`. Any other
 * object's `require` is a method of its own.
 */
const holdsLoader = (object: Node): boolean => {
  if (object.type === "MetaProperty") {
    return true;
  }
  if (object.type === "Identifier") {
    return object.name === "module" || object.name === "globalThis";
  }
  return (
    object.type === "MemberExpression" &&
    object.object.type === "Identifier" &&
    ((object.object.name === "process" &&
      memberName(object) === "mainModule") ||
      (object.object.name === "require" && memberName(object) === "main"))
  );
};

/**
 * A call of `module.require`, `import.meta.require` or another loader's
 * `.require`, which loads relative to the calling module; nothing for its
 * `.resolve`, which only names a file.
 */
const requireMemberLoad = (
  node: Node,
  ancestors: readonly Node[],
): UnscannedLoad | undefined => {
  const parent = ancestors.at(-1);
  if (
    parent?.type === "MemberExpression" &&
    parent.object === node &&
    memberName(parent) === "resolve"
  ) {
    return undefined;
  }
  const specifier =
    parent?.type === "CallExpression" && parent.callee === node
      ? literalSpecifier(parent)
      : undefined;
  return specifier === undefined ? "computed" : { specifier };
};

/** Whether a loader made by `factory` resolves names from the calling module. */
const loadsFromCaller = (factory: Node): boolean =>
  factory.type === "CallExpression" && isImportMetaUrl(factory.arguments.at(0));

/**
 * What a call of a loader `createRequire(base)` makes loads: the module it
 * spells out where that resolves alike from the calling module (a package
 * name, or any name with `import.meta.url` as the base); anything else. A
 * relative name and a `#` subpath import resolve from the base's own
 * directory and package.
 */
const loaderCallLoad = (factory: Node, call: Node): UnscannedLoad => {
  const specifier = literalSpecifier(call);
  return specifier !== undefined &&
    (loadsFromCaller(factory) || !/^[./#]/u.test(specifier))
    ? { specifier }
    : "computed";
};

/**
 * What every read of a loader binding loads, by its name anywhere in the
 * module (another binding of the name only adds reads): nothing for
 * `.resolve`, which only names a file, the module a call spells out, and
 * anything for any other use.
 */
const loaderBindingLoads = (
  program: Node,
  name: string,
  factory: Node,
  declaration: Node,
): UnscannedLoad[] => {
  const loads: UnscannedLoad[] = [];
  walk(program, (node, ancestors) => {
    const parent = ancestors.at(-1);
    if (
      node.type !== "Identifier" ||
      node.name !== name ||
      node === declaration ||
      (parent?.type === "MemberExpression" &&
        parent.property === node &&
        !parent.computed) ||
      (parent?.type === "Property" && parent.key === node && !parent.computed)
    ) {
      return "visit-children";
    }
    if (
      parent?.type === "MemberExpression" &&
      parent.object === node &&
      memberName(parent) === "resolve"
    ) {
      return "visit-children";
    }
    loads.push(
      parent?.type === "CallExpression" && parent.callee === node
        ? loaderCallLoad(factory, parent)
        : "computed",
    );
    return "visit-children";
  });
  return loads;
};

/**
 * What `createRequire(...)` at this node (the factory's binding, or
 * `namespace.createRequire`) loads: nothing when its import names it, when
 * it only `.resolve`s a name, or when it is bound to `require` with the
 * calling module as its base, whose calls scanImports reads by that name;
 * anything when bound to `require` with another base, since scanImports
 * then resolves those calls from the wrong directory; what each read of a
 * loader bound to another name loads; the module a direct call of the
 * loader spells out; anything otherwise.
 */
const requireFactoryLoads = (
  program: Node,
  node: Node,
  ancestors: readonly Node[],
): UnscannedLoad[] => {
  const parent = ancestors.at(-1);
  if (parent?.type === "ImportSpecifier") {
    return [];
  }
  if (parent?.type !== "CallExpression" || parent.callee !== node) {
    return ["computed"];
  }
  const use = ancestors.at(-2);
  if (
    use?.type === "MemberExpression" &&
    use.object === parent &&
    memberName(use) === "resolve"
  ) {
    return [];
  }
  if (
    use?.type === "VariableDeclarator" &&
    use.init === parent &&
    use.id.type === "Identifier"
  ) {
    if (use.id.name === "require") {
      return loadsFromCaller(parent) ? [] : ["computed"];
    }
    return loaderBindingLoads(program, use.id.name, parent, use.id);
  }
  return use?.type === "CallExpression" && use.callee === parent
    ? [loaderCallLoad(parent, use)]
    : ["computed"];
};
const LOADER_FACTORY_MODULES = new Set(["module", "node:module"]);

/**
 * The names a module may call `createRequire` by: `createRequire` itself,
 * and any local name it imports the factory as; and the names it holds the
 * whole `node:module` module by, whose `.createRequire` is the factory.
 */
const loaderFactoryBindings = (program: Node) => {
  const factories = new Set(["createRequire"]);
  const namespaces = new Set<string>();
  if (program.type !== "Program") {
    return { factories, namespaces };
  }
  for (const statement of program.body) {
    if (
      statement.type !== "ImportDeclaration" ||
      !LOADER_FACTORY_MODULES.has(statement.source.value)
    ) {
      continue;
    }
    for (const specifier of statement.specifiers) {
      if (specifier.type !== "ImportSpecifier") {
        namespaces.add(specifier.local.name);
      } else if (
        (specifier.imported.type === "Identifier"
          ? specifier.imported.name
          : specifier.imported.value) === "createRequire"
      ) {
        factories.add(specifier.local.name);
      }
    }
  }
  return { factories, namespaces };
};

/**
 * Whether an identifier only names a property: `other.createRequire` off a
 * named value other than the module's namespace, a key
 * `{ createRequire: x }`, or a class member of that name. Neither reads the
 * factory. Read off anything else, such as `require("node:module")`, or
 * destructured out, it may be the factory.
 */
const namesOnlyAProperty = (node: Node, ancestors: readonly Node[]) => {
  const parent = ancestors.at(-1);
  if (parent?.type === "MemberExpression") {
    return (
      parent.property === node &&
      !parent.computed &&
      parent.object.type === "Identifier"
    );
  }
  if (parent?.type === "Property") {
    return (
      parent.key === node &&
      !parent.computed &&
      !parent.shorthand &&
      ancestors.at(-2)?.type !== "ObjectPattern"
    );
  }
  return (
    (parent?.type === "MethodDefinition" ||
      parent?.type === "PropertyDefinition") &&
    parent.key === node &&
    !parent.computed
  );
};

/**
 * The modules a module loads that scanImports cannot see: whether it loads
 * one it does not name (`import()` or `require()` of a computed name, or
 * `require` held or passed on as a value), and the specifiers it spells out
 * to a loader scanImports does not read (`module.require`,
 * `import.meta.require`, a `createRequire` loader), which the graph follows
 * like imports.
 */
const unscannedLoads = (
  program: Node,
): { computed: boolean; specifiers: string[] } => {
  let computed = false;
  const specifiers: string[] = [];
  const add = (load: UnscannedLoad | undefined) => {
    if (load === "computed") {
      computed = true;
    } else if (load !== undefined) {
      specifiers.push(load.specifier);
    }
  };
  const { factories, namespaces } = loaderFactoryBindings(program);
  // Literal edges are still collected once a load is computed: a consumer
  // that does not read the flag still follows them.
  walk(program, (node, ancestors) => {
    if (node.type === "ImportExpression") {
      computed ||= !isLiteralSpecifier(node.source);
    } else if (node.type === "MemberExpression") {
      const name = memberName(node);
      if (name === "require" && holdsLoader(node.object)) {
        add(requireMemberLoad(node, ancestors));
      } else if (
        name === "createRequire" &&
        node.object.type === "Identifier" &&
        namespaces.has(node.object.name)
      ) {
        for (const load of requireFactoryLoads(program, node, ancestors)) {
          add(load);
        }
      }
    } else if (node.type === "Identifier" && node.name === "require") {
      computed ||= !isScannedRequire(node, ancestors);
    } else if (
      node.type === "Identifier" &&
      factories.has(node.name) &&
      !namesOnlyAProperty(node, ancestors)
    ) {
      for (const load of requireFactoryLoads(program, node, ancestors)) {
        add(load);
      }
    }
    return "visit-children";
  });
  return { computed, specifiers };
};

/**
 * Reads a module for the import graph: its static imports and whether its
 * code (not its comments) reads files or scans directories, so prose that
 * mentions a glob cannot mark a hub module as a scanner and widen every plan
 * through it. Only sources whose raw text matches are transpiled, which keeps
 * the graph fast. The transpiler rejects a leading shebang that Bun itself
 * runs, and one unscannable module widens every failure-strict plan to the
 * full suite, so strip it first.
 */
export const analyzeModule = (file: string, source: string) => {
  let transpiler = transpilers.js;
  if (file.endsWith(".tsx")) {
    transpiler = transpilers.tsx;
  } else if (/\.[cm]?ts$/u.test(file)) {
    transpiler = transpilers.ts;
  }
  const runnable = source.replace(/^#![^\n]*/u, "");
  const scannedImports = transpiler.scanImports(runnable);
  const mentionsReads = READER_PATTERN.test(runnable);
  const mentionsScans = SCANNER_PATTERN.test(runnable);
  const reachCandidate = mayHaveTextReach(runnable);
  const shouldTransform = mentionsReads || mentionsScans || reachCandidate;
  const code = shouldTransform ? transpiler.transformSync(runnable) : "";
  const loads =
    LOADER_CALL_PATTERN.test(runnable) || mentionsReads || mentionsScans
      ? unscannedLoads(parseSource(file, runnable).program)
      : { computed: false, specifiers: [] };
  return {
    computedImports: loads.computed,
    imports: [
      ...scannedImports,
      ...loads.specifiers.map((specifier) => ({
        path: specifier,
        kind: "require-call" as const,
      })),
    ],
    reads: mentionsReads && READER_PATTERN.test(code),
    reach: reachCandidate ? textReach(file, code) : new Set<string>(),
    scans: mentionsScans && SCANNER_PATTERN.test(code),
  };
};

type ModuleAnalysis = Readonly<ReturnType<typeof analyzeModule>>;

const analyses = new Map<
  string,
  { readonly source: string; readonly analysis: ModuleAnalysis }
>();

/**
 * A module's analysis depends on its name and text alone, so a process that
 * builds several graphs parses each version of a module once.
 */
const cachedAnalysis = (file: string, source: string): ModuleAnalysis => {
  const cached = analyses.get(file);
  if (cached?.source === source) {
    return cached.analysis;
  }
  const analysis = analyzeModule(file, source);
  analyses.set(file, { source, analysis });
  return analysis;
};

type UnresolvedImport = {
  readonly specifier: string;
  /** Where a workspace package's exports place it, as a repository path. */
  readonly target: string | undefined;
};

export const buildImportGraph = (
  repositoryRoot: string,
  starts: readonly string[],
  traversal: "direct" | "transitive" = "transitive",
) => {
  const root = realpathSync(path.resolve(repositoryRoot));
  const packages = workspaceExports(root);
  const edges = new Map<string, string[]>();
  const readers = new Set<string>();
  const scanners = new Set<string>();
  const reaches = new Map<string, ModuleReach>();
  const failed = new Set<string>();
  const unresolved = new Map<string, UnresolvedImport[]>();
  const computedImports = new Set<string>();
  const resolveWorkspace = (specifier: string): string | undefined => {
    const name = specifier.startsWith("@")
      ? specifier.split("/").slice(0, 2).join("/")
      : specifier.split("/").at(0);
    const pkg = name === undefined ? undefined : packages.get(name);
    if (pkg === undefined || name === undefined) {
      return undefined;
    }
    const key = `.${specifier.slice(name.length)}`;
    const exports = pkg.exports;
    let target = key === "." ? exportTarget(exports) : undefined;
    if (typeof exports === "object" && exports !== null) {
      target ??= exportTarget(Reflect.get(exports, key));
      if (target === undefined) {
        for (const pattern of Object.keys(exports)) {
          const star = pattern.indexOf("*");
          if (
            star === -1 ||
            !key.startsWith(pattern.slice(0, star)) ||
            !key.endsWith(pattern.slice(star + 1))
          ) {
            continue;
          }
          const template = exportTarget(Reflect.get(exports, pattern));
          if (template !== undefined) {
            target = template.replaceAll("*", () =>
              key.slice(star, key.length - (pattern.length - star - 1)),
            );
            break;
          }
        }
      }
    }
    return target === undefined ? undefined : path.join(pkg.directory, target);
  };
  const pending = starts.map((file) => path.join(root, file));
  while (pending.length > 0) {
    const absolute = pending.pop() ?? panic("Graph queue is empty");
    const file = repoRelativePath(root, absolute);
    if (edges.has(file)) {
      continue;
    }
    const dependencies: string[] = [];
    edges.set(file, dependencies);
    if (!MODULE_PATTERN.test(file)) {
      continue;
    }
    const scanned = Result.try(() => {
      const analysis = cachedAnalysis(file, readFileSync(absolute, "utf-8"));
      const { imports, reach, reads, scans } = analysis;
      if (analysis.computedImports) {
        computedImports.add(file);
      }
      if (reads) {
        readers.add(file);
      }
      if (scans) {
        scanners.add(file);
      }
      reaches.set(file, reach);
      return imports;
    });
    if (scanned.isErr()) {
      failed.add(file);
      continue;
    }
    for (const { path: specifier } of scanned.value) {
      if (
        isBuiltin(specifier) ||
        specifier === "bun" ||
        specifier.startsWith("bun:")
      ) {
        continue;
      }
      const resolution = Result.try(() => {
        const bun = Result.try(() =>
          Bun.resolveSync(specifier, path.dirname(absolute)),
        );
        const resolved = bun.isOk() ? bun.value : resolveWorkspace(specifier);
        if (resolved === undefined) {
          panic(`Cannot resolve ${specifier} from ${file}`);
        }
        if (!path.isAbsolute(resolved)) {
          return undefined;
        }
        let real = realpathSync(resolved);
        // Shared local installs can point workspace links at another checkout.
        // Re-anchor only those packages through this checkout's exports map.
        if (!real.startsWith(`${root}/`)) {
          const workspace = resolveWorkspace(specifier);
          if (workspace !== undefined) {
            real = realpathSync(workspace);
          }
        }
        if (!real.startsWith(`${root}/`) || real.includes("/node_modules/")) {
          return undefined;
        }
        return real;
      });
      if (resolution.isErr()) {
        failed.add(file);
        const target = resolveWorkspace(specifier);
        unresolved.set(file, [
          ...(unresolved.get(file) ?? []),
          {
            specifier,
            target:
              target === undefined ? undefined : repoRelativePath(root, target),
          },
        ]);
        continue;
      }
      if (resolution.value === undefined) {
        continue;
      }
      dependencies.push(repoRelativePath(root, resolution.value));
      if (traversal === "transitive") {
        pending.push(resolution.value);
      }
    }
  }
  const closure = (start: string) => {
    const seen = new Set<string>();
    const queue = [start];
    while (queue.length > 0) {
      const file = queue.pop() ?? panic("Closure queue is empty");
      if (seen.has(file)) {
        continue;
      }
      seen.add(file);
      pushEach(queue, edges.get(file) ?? []);
    }
    return seen;
  };
  const dependencies = (file: string): readonly string[] =>
    edges.get(file) ?? [];
  return {
    closure,
    dependencies,
    failed,
    readers,
    reaches,
    scanners,
    computedImports,
    unresolved,
  };
};

const holdsSnapshot = (files: Iterable<string>) =>
  [...files].some((file) => SNAPSHOT_MODULES.has(file));

type SnapshotReadsOptions = {
  changed: readonly string[];
  graph: ReturnType<typeof buildImportGraph>;
  root: string;
};

/** Which modules read files, once the snapshot's own reads are known. */
const snapshotReads = ({ changed, graph, root }: SnapshotReadsOptions) => {
  const inputs = holdsSnapshot(graph.reaches.keys())
    ? readSnapshotInputs(root)
    : undefined;
  const readsOnlySnapshotInputs = (file: string) =>
    inputs !== undefined && SNAPSHOT_MODULES.has(file);
  return {
    changesSnapshot:
      inputs !== undefined && changed.some((file) => inputs.has(file)),
    isFileReader: (file: string) =>
      !readsOnlySnapshotInputs(file) &&
      (graph.readers.has(file) || graph.scanners.has(file)),
    readsOnlySnapshotInputs,
  };
};

const selectedShardCount = (
  files: string[],
  durationPath: string | undefined,
): number => {
  const measured = loadMeasuredTestDurations({ files, path: durationPath });
  const durations = testFileDurationWeights(files, measured);
  const seconds = files.reduce(
    (sum, file) =>
      sum + (durations[file] ?? panic(`Missing resolved duration for ${file}`)),
    0,
  );
  // Without one measurement the weights only compare files: their sum says
  // nothing about time, so the number of files sizes the shards.
  const wanted =
    Object.keys(measured).length === 0
      ? Math.ceil(files.length / UNMEASURED_FILES_PER_SHARD)
      : Math.max(1, Math.ceil(seconds / API_SHARD_SECONDS));
  const shards = Math.min(MAX_SHARDS, files.length, wanted);
  partitionTestFiles({ files, durations, count: shards }); // Validate measurements before publishing a plan.
  return shards;
};

type SelectApiTestImpactOptions = {
  changed: readonly string[];
  durationPath?: string;
  root?: string;
  graphFailurePolicy?: "affected" | "all";
};

/** A graph or metadata failure must widen selection, including CLI failures. */
export const selectApiTestImpact = ({
  changed,
  durationPath = process.env[API_TEST_DURATIONS_FILE_ENV],
  root = REPOSITORY_ROOT,
  graphFailurePolicy = "affected",
}: SelectApiTestImpactOptions): ApiTestImpact => {
  try {
    if (
      changed.some((file) =>
        Object.values(API_ALL_RULES).some((rule) => rule.test(file)),
      )
    ) {
      return allApiTests();
    }
    const inputReaders = new Set<string>();
    const appInputChanges = declaredAppChanges(
      changed,
      apiExternalInputs(root),
      inputReaders,
    );
    if (appInputChanges === undefined) {
      return allApiTests();
    }
    const realRoot = realpathSync(root);
    const apiRoot = path.join(realRoot, "apps/api");
    const tests = listApiTestPaths(apiRoot).map((file) => `apps/api/${file}`);
    const preload = "apps/api/src/tests/setup-env.ts";
    const runnerEntries = API_TEST_RUNNER_ENTRYPOINTS.filter((file) =>
      existsSync(path.join(realRoot, file)),
    );
    // Scan changed modules too: a new/deleted/unparseable module cannot hide
    // behind a graph that only visits existing test dependencies.
    const graph = buildImportGraph(realRoot, [
      ...tests,
      preload,
      ...runnerEntries,
      ...changed.filter(
        (file) =>
          /^(apps\/api|packages)\//u.test(file) && MODULE_PATTERN.test(file),
      ),
    ]);
    const preloadClosure = graph.closure(preload);
    // Runner helpers live in apps/api/scripts and the shared scripts package;
    // the runner also imports app modules, which select their own tests.
    const runnerClosure = new Set<string>();
    for (const entry of runnerEntries) {
      for (const file of graph.closure(entry)) {
        if (
          file.startsWith("apps/api/scripts/") ||
          file.startsWith("packages/scripts/src/")
        ) {
          runnerClosure.add(file);
        }
      }
    }
    if (
      [...inputReaders].some(
        (reader) =>
          preloadClosure.has(reader) ||
          runnerEntries.some((entry) => graph.closure(entry).has(reader)),
      ) ||
      (graphFailurePolicy === "all" && graph.failed.size > 0) ||
      [...preloadClosure].some((file) => graph.failed.has(file)) ||
      [...runnerClosure].some((file) => graph.failed.has(file)) ||
      changed.some(
        (file) =>
          preloadClosure.has(file) ||
          runnerClosure.has(file) ||
          graph.failed.has(file),
      )
    ) {
      return allApiTests();
    }
    const touchesApiOrPackages = changed.some((file) =>
      /^(?:apps\/api|packages)\//u.test(file),
    );
    const touchesSecurityBoundary = changed.some((file) =>
      Object.values(API_SECURITY_BOUNDARY_RULES).some((rule) =>
        rule.test(file),
      ),
    );
    const changedApps = new Set(
      changed.flatMap((file) => {
        const app = appOf(file);
        return app === undefined ? [] : [app];
      }),
    );
    const changedSet = new Set(changed);
    const isRewritten = derivedOutputChanges(changed);
    const { changesSnapshot, isFileReader, readsOnlySnapshotInputs } =
      snapshotReads({ changed, graph, root: realRoot });
    // Readers and scanners that import each module directly, built once so
    // the per-test check is a set lookup instead of a closure scan.
    const importingReaders = new Map<string, string[]>();
    if (changedApps.size > 0) {
      for (const reader of graph.reaches.keys()) {
        if (!isFileReader(reader)) {
          continue;
        }
        for (const dependency of graph.dependencies(reader)) {
          importingReaders.set(dependency, [
            ...(importingReaders.get(dependency) ?? []),
            reader,
          ]);
        }
      }
    }
    // Whether a test's closure may read one of `apps`' files. A module that
    // failed analysis or resolution hides what it imports or reads, so it
    // counts on its own. Otherwise the closure needs a reader or scanner, and
    // a module naming one of the apps or a root path ("all") a reader uses.
    const readsApps = (
      closure: ReadonlySet<string>,
      apps: ReadonlySet<string>,
    ) =>
      [...closure].some((file) => graph.failed.has(file)) ||
      ([...closure].some(isFileReader) &&
        [...closure].some((file) => {
          if (readsOnlySnapshotInputs(file)) {
            return false;
          }
          const reach = graph.reaches.get(file);
          // "all" is a text match (`process.cwd()` in a stack trace counts),
          // so it counts only where a path is plausibly read: in a reader or
          // scanner, in what one of them imports directly, or in a module
          // that imports one directly (and hands it a path it built). App
          // names count anywhere in the closure.
          return (
            (reach === "all" &&
              (isFileReader(file) ||
                (importingReaders.get(file) ?? []).some((reader) =>
                  closure.has(reader),
                ) ||
                graph.dependencies(file).some(isFileReader))) ||
            (reach !== undefined &&
              reach !== "all" &&
              [...apps].some((app) => reach.has(app)))
          );
        }));
    // A declared app input no test imports or reads cannot be attributed.
    const unreached = new Map(
      appInputChanges.map(({ file, app }) => [file, app] as const),
    );
    // Neither can a declared reader no test imports.
    const unreachedReaders = new Set(inputReaders);
    const files = tests
      .filter((test) => {
        const closure = graph.closure(test);
        for (const reader of unreachedReaders) {
          if (closure.has(reader)) {
            unreachedReaders.delete(reader);
          }
        }
        if (unreached.size > 0) {
          const read = new Set(
            [...new Set(unreached.values())].filter((app) =>
              readsApps(closure, new Set([app])),
            ),
          );
          for (const [file, app] of unreached) {
            if (closure.has(file) || read.has(app)) {
              unreached.delete(file);
            }
          }
        }
        if (
          touchesSecurityBoundary &&
          test.startsWith(API_SECURITY_TEST_PREFIX)
        ) {
          return true;
        }
        return (
          [...closure].some(
            (file) =>
              changedSet.has(file) ||
              inputReaders.has(file) ||
              isRewritten(file),
          ) ||
          // A module that failed analysis may hide an import of the reader.
          (inputReaders.size > 0 &&
            [...closure].some((file) => graph.failed.has(file))) ||
          (changesSnapshot && holdsSnapshot(closure)) ||
          (touchesApiOrPackages &&
            [...closure].some(
              (file) => isFileReader(file) || graph.failed.has(file),
            )) ||
          (changedApps.size > 0 && readsApps(closure, changedApps))
        );
      })
      .map((file) => file.slice("apps/api/".length));
    if (unreached.size > 0 || unreachedReaders.size > 0) {
      return allApiTests();
    }
    if (files.length === 0) {
      return { mode: "none", files: [], shards: 0 };
    }
    return {
      mode: "selected",
      files,
      shards: selectedShardCount(files, durationPath),
    };
  } catch (error) {
    console.error(
      "API test impact selection failed; using the full suite",
      error,
    );
    return allApiTests();
  }
};

if (import.meta.main) {
  console.log(
    JSON.stringify(selectApiTestImpact({ changed: process.argv.slice(2) })),
  );
}
