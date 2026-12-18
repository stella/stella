import { panic } from "better-result";
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

import { isTestFile } from "../../../.oxlint-plugins/utils";
import { type Node, parseSource, walk } from "./syntax-tree";
import { workspaceSources } from "./workspace-source-files.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "../../..");
const API_SOURCE_DIR = "apps/api/src/";
const PACKAGE_SOURCE = /\.(?:ts|tsx|mts|cts)$/u;
const API_MANIFEST = path.join(REPO_ROOT, "apps/api/package.json");

/** The module that lists every store and is the only one to make one. */
const REGISTRY = "lib/async-context/context-stores.ts";
const REGISTRY_LIST = "CONTEXT_STORES";
/** The registry's list of how to leave each package request store. */
const PACKAGE_EXITS_LIST = "PACKAGE_REQUEST_STORE_EXITS";
const REQUEST_SCOPE = "REQUEST";
const FACTORY = "contextStore";
const STORE_CLASS = "AsyncLocalStorage";
const HOOKS_MODULES = new Set(["node:async_hooks", "async_hooks"]);
/** Static helpers that read the current context but make no store. */
const STATIC_HELPERS = new Set(["snapshot", "bind"]);
/** How a package, which cannot call the API's factory, names its store. */
const PACKAGE_MARKER = /^ context-store: (?<id>[\w.-]+)$/u;
/**
 * A file the check must parse: one that names the class, its module or the
 * factory, or loads a module it does not name.
 */
const STORE_MENTION =
  /async_hooks|AsyncLocalStorage|contextStore|\b(?:import|require)\s*\(\s*(?:[^\s"'`]|`[^`]*\$\{)/u;
/**
 * Product sources that load a module by a computed name, which could make a
 * store unread here: each is named with why it cannot, and the check fails
 * when one no longer loads one. A test file's loads run in the test process,
 * never in the API's, so they are not counted.
 */
const COMPUTED_LOADS: Readonly<Record<string, string>> = {
  "packages/start-runtime/src/local-module-loader.ts":
    "Loads the web server bundle and API scripts' local modules; no API source calls it.",
};

/** Where a store's source is: the API makes one by `contextStore`, a package by a marked `new`. */
const STORE_ORIGINS = { api: "api", package: "package" } as const;
type StoreOrigin = (typeof STORE_ORIGINS)[keyof typeof STORE_ORIGINS];

const isHooksSource = (node: Node | null): boolean =>
  node?.type === "Literal" &&
  typeof node.value === "string" &&
  HOOKS_MODULES.has(node.value);

/** A module name the source spells out, so the check can read it. */
const isNamedSource = (node: Node | undefined): boolean =>
  (node?.type === "Literal" && typeof node.value === "string") ||
  (node?.type === "TemplateLiteral" && node.expressions.length === 0);

type StoreFindings = {
  /** Lines that reach the store class other than by its static helpers. */
  readonly strays: readonly number[];
  /** Lines that load a module by a computed name. */
  readonly computedLoads: readonly number[];
  /** The id each store made names; `null` when not a literal. */
  readonly ids: readonly (string | null)[];
};

/** How `source` reaches the store class, and which listed stores it makes. */
export const storeFindings = (
  fileName: string,
  source: string,
  origin: StoreOrigin,
): StoreFindings => {
  const parsed = parseSource(fileName, source);
  const strays: number[] = [];
  const computedLoads: number[] = [];
  const ids: (string | null)[] = [];
  const lineOf = (node: Node) => parsed.locate(node.start).line;
  const stray = (node: Node) => {
    strays.push(lineOf(node));
  };
  const markers = new Map(
    parsed.comments.flatMap((comment) => {
      const id = PACKAGE_MARKER.exec(comment.value)?.groups?.["id"];
      return comment.type === "Line" && id !== undefined
        ? [[parsed.locate(comment.end).line + 1, id] as const]
        : [];
    }),
  );
  walk(parsed.program, (node, ancestors) => {
    const parent = ancestors.at(-1);
    if (
      (node.type === "ExportAllDeclaration" ||
        node.type === "ExportNamedDeclaration") &&
      isHooksSource(node.source)
    ) {
      stray(node);
    } else if (
      (node.type === "ImportExpression" && !isNamedSource(node.source)) ||
      (node.type === "CallExpression" &&
        node.callee.type === "Identifier" &&
        node.callee.name === "require" &&
        !isNamedSource(node.arguments.at(0)))
    ) {
      computedLoads.push(lineOf(node));
    } else if (
      origin === STORE_ORIGINS.package &&
      node.type === "Identifier" &&
      node.name === STORE_CLASS &&
      parent?.type === "NewExpression" &&
      parent.callee === node
    ) {
      // The marker sits on the line above the statement that makes the store.
      const statement = ancestors.findLast(
        (ancestor) => ancestor.type === "VariableDeclaration",
      );
      const id = markers.get(lineOf(statement ?? parent));
      if (id === undefined) {
        stray(node);
      } else {
        ids.push(id);
      }
    } else if (
      node.type === "ImportDeclaration" &&
      isHooksSource(node.source)
    ) {
      for (const specifier of node.specifiers) {
        // Only the class under its own name, so every use below is visible.
        if (
          specifier.type !== "ImportSpecifier" ||
          (specifier.imported.type === "Identifier" &&
            specifier.imported.name === STORE_CLASS &&
            specifier.local.name !== STORE_CLASS)
        ) {
          stray(specifier);
        }
      }
    } else if (
      (node.type === "ImportExpression" && isHooksSource(node.source)) ||
      (node.type === "CallExpression" &&
        node.callee.type === "Identifier" &&
        node.callee.name === "require" &&
        node.arguments.some(isHooksSource))
    ) {
      stray(node);
    } else if (
      node.type === "Identifier" &&
      node.name === STORE_CLASS &&
      parent?.type !== "ImportSpecifier" &&
      parent?.type !== "TSTypeReference" &&
      !(
        parent?.type === "MemberExpression" &&
        parent.object === node &&
        !parent.computed &&
        parent.property.type === "Identifier" &&
        STATIC_HELPERS.has(parent.property.name)
      )
    ) {
      stray(node);
    } else if (
      node.type === "CallExpression" &&
      node.callee.type === "Identifier" &&
      node.callee.name === FACTORY
    ) {
      const id = node.arguments.at(0);
      ids.push(
        id?.type === "Literal" && typeof id.value === "string"
          ? id.value
          : null,
      );
    }
  });
  // An export names the class in its own specifier too: one line, one stray.
  return { strays: [...new Set(strays)], computedLoads, ids };
};

/**
 * The keys a registry object literal lists, from the registry's source, each
 * with the name its value spells when that is an identifier.
 */
const listedEntries = (
  source: string,
  list: string,
): readonly { id: string; value: string | null }[] => {
  const parsed = parseSource(REGISTRY, source);
  const entries: { id: string; value: string | null }[] = [];
  walk(parsed.program, (node, ancestors) => {
    const declarator = ancestors.findLast(
      (ancestor) => ancestor.type === "VariableDeclarator",
    );
    if (
      node.type === "Property" &&
      declarator?.type === "VariableDeclarator" &&
      declarator.id.type === "Identifier" &&
      declarator.id.name === list &&
      node.key.type === "Literal" &&
      typeof node.key.value === "string"
    ) {
      entries.push({
        id: node.key.value,
        value: node.value.type === "Identifier" ? node.value.name : null,
      });
    }
  });
  return entries;
};

/** The source directories of the workspace packages the API runs in-process. */
const inProcessPackageDirs = (): readonly string[] => {
  const manifests = new Map<string, { dir: string; deps: readonly string[] }>();
  for (const file of new Bun.Glob("packages/*/package.json").scanSync({
    cwd: REPO_ROOT,
  })) {
    const manifest = workspaceManifest(path.join(REPO_ROOT, file));
    manifests.set(manifest.name, {
      dir: path.dirname(file),
      deps: manifest.deps,
    });
  }
  const dirs = new Set<string>();
  const pending = [...workspaceManifest(API_MANIFEST).deps];
  for (let name = pending.pop(); name !== undefined; name = pending.pop()) {
    const known = manifests.get(name);
    // A workspace dependency with no package here would go unread.
    expect({ name, known: known !== undefined }).toEqual({ name, known: true });
    if (known !== undefined && !dirs.has(known.dir)) {
      dirs.add(known.dir);
      pending.push(...known.deps);
    }
  }
  return [...dirs];
};

/** A manifest's name and the workspace packages it depends on at run time. */
const workspaceManifest = (file: string) => {
  const manifest: unknown = JSON.parse(readFileSync(file, "utf-8"));
  if (
    typeof manifest !== "object" ||
    manifest === null ||
    !("name" in manifest) ||
    typeof manifest.name !== "string"
  ) {
    return panic(`${file} names no package`);
  }
  const dependencies =
    "dependencies" in manifest &&
    typeof manifest.dependencies === "object" &&
    manifest.dependencies !== null
      ? Object.entries(manifest.dependencies)
      : [];
  return {
    name: manifest.name,
    deps: dependencies.flatMap(([dep, version]) =>
      typeof version === "string" && version.startsWith("workspace:")
        ? [dep]
        : [],
    ),
  };
};

/**
 * Every source the API process runs, by its path from the repository root.
 * Git owns the inventory, so a submodule's checkout or a build output never
 * changes what the check reads.
 */
const runSources = function* (): Generator<{
  file: string;
  origin: StoreOrigin;
}> {
  const packageDirs = inProcessPackageDirs().map((dir) => `${dir}/`);
  for (const file of workspaceSources(REPO_ROOT)) {
    if (file.startsWith(API_SOURCE_DIR) && file.endsWith(".ts")) {
      yield { file, origin: STORE_ORIGINS.api };
    } else if (
      packageDirs.some((dir) => file.startsWith(dir)) &&
      PACKAGE_SOURCE.test(file) &&
      !isTestFile(file)
    ) {
      yield { file, origin: STORE_ORIGINS.package };
    }
  }
};

test("every store the API runs is made from the list, once under each id", () => {
  const strays = new Map<string, readonly number[]>();
  const computedLoads = new Map<string, readonly number[]>();
  const made: (string | null)[] = [];
  const madeInPackages = new Set<string | null>();
  const registry = path.join("apps/api/src", REGISTRY);
  for (const { file, origin } of runSources()) {
    const source = readFileSync(path.join(REPO_ROOT, file), "utf-8");
    // Only a file that names the class, its module or the factory, or loads a
    // module it does not name, can reach a store; the rest would find nothing.
    if (file === registry || !STORE_MENTION.test(source)) {
      continue;
    }
    const findings = storeFindings(file, source, origin);
    if (findings.strays.length > 0) {
      strays.set(file, findings.strays);
    }
    if (findings.computedLoads.length > 0 && !isTestFile(file)) {
      computedLoads.set(file, findings.computedLoads);
    }
    made.push(...findings.ids);
    if (origin === STORE_ORIGINS.package) {
      for (const id of findings.ids) {
        madeInPackages.add(id);
      }
    }
  }
  expect(Object.fromEntries(strays)).toEqual({});
  expect([...computedLoads.keys()].toSorted()).toEqual(
    Object.keys(COMPUTED_LOADS).toSorted(),
  );
  const registrySource = readFileSync(path.join(REPO_ROOT, registry), "utf-8");
  const listedStores = listedEntries(registrySource, REGISTRY_LIST);
  const listed = listedStores.map(({ id }) => id);
  expect(listed.length).toBeGreaterThan(0);
  const byId = (left: string | null, right: string | null) =>
    String(left).localeCompare(String(right));
  expect(made.toSorted(byId)).toEqual(listed.toSorted(byId));
  // The process scope leaves a package's request store only through its
  // listed exit: one missing there would keep a request's value.
  const packageRequestStores = listedStores
    .filter(
      ({ id, value }) => value === REQUEST_SCOPE && madeInPackages.has(id),
    )
    .map(({ id }) => id);
  expect(packageRequestStores.length).toBeGreaterThan(0);
  expect(
    listedEntries(registrySource, PACKAGE_EXITS_LIST)
      .map(({ id }) => id)
      .toSorted(),
  ).toEqual(packageRequestStores.toSorted());
});

test.each([
  {
    name: "a store made directly",
    source: `import { AsyncLocalStorage } from "node:async_hooks";\nconst s = new AsyncLocalStorage();`,
    strays: [2],
  },
  {
    name: "the class under another name",
    source: `import { AsyncLocalStorage as Store } from "node:async_hooks";\nconst s = new Store();`,
    strays: [1],
  },
  {
    name: "the module as a namespace",
    source: `import * as hooks from "node:async_hooks";\nconst s = new hooks.AsyncLocalStorage();`,
    strays: [1, 2],
  },
  {
    name: "the module required",
    source: `const hooks = require("async_hooks");`,
    strays: [1],
  },
  {
    name: "the class handed on",
    source: `import { AsyncLocalStorage } from "node:async_hooks";\nmake(AsyncLocalStorage);`,
    strays: [2],
  },
  {
    name: "a snapshot and a store's type",
    source: `import { AsyncLocalStorage } from "node:async_hooks";\nlet s: AsyncLocalStorage<number> | undefined;\nconst run = AsyncLocalStorage.snapshot();`,
    strays: [],
  },
  {
    name: "the module re-exported whole",
    source: `export * from "node:async_hooks";`,
    strays: [1],
  },
  {
    name: "the class re-exported",
    source: `export { AsyncLocalStorage as Store } from "async_hooks";`,
    strays: [1],
  },
])("$name", ({ source, strays }) => {
  expect(storeFindings("probe.ts", source, STORE_ORIGINS.api).strays).toEqual(
    strays,
  );
});

test("a store made under a computed id is not counted as listed", () => {
  expect(
    storeFindings(
      "probe.ts",
      `const s = contextStore(pick());`,
      STORE_ORIGINS.api,
    ).ids,
  ).toEqual([null]);
});

test("a module loaded by a computed name is found, a named one is not", () => {
  const source = [
    `const named = await import("node:fs");`,
    "const plain = await import(`./a.ts`);",
    `const computed = await import(target);`,
    `const built = await import(\`node:\${name}\`);`,
    `const required = require(target);`,
  ].join("\n");
  expect(
    storeFindings("probe.ts", source, STORE_ORIGINS.api).computedLoads,
  ).toEqual([3, 4, 5]);
});

test.each([
  {
    name: "a marked store is made under its id",
    source: `import { AsyncLocalStorage } from "node:async_hooks";\n// context-store: pkg.scope\nconst scope = new AsyncLocalStorage<number>();`,
    origin: STORE_ORIGINS.package,
    findings: { strays: [], computedLoads: [], ids: ["pkg.scope"] },
  },
  {
    name: "an unmarked store in a package",
    source: `import { AsyncLocalStorage } from "node:async_hooks";\nconst scope = new AsyncLocalStorage<number>();`,
    origin: STORE_ORIGINS.package,
    findings: { strays: [2], computedLoads: [], ids: [] },
  },
  {
    name: "a marker two lines away",
    source: `import { AsyncLocalStorage } from "node:async_hooks";\n// context-store: pkg.scope\n\nconst scope = new AsyncLocalStorage<number>();`,
    origin: STORE_ORIGINS.package,
    findings: { strays: [4], computedLoads: [], ids: [] },
  },
  {
    name: "a marked store in the API, which makes stores by the factory",
    source: `import { AsyncLocalStorage } from "node:async_hooks";\n// context-store: pkg.scope\nconst scope = new AsyncLocalStorage<number>();`,
    origin: STORE_ORIGINS.api,
    findings: { strays: [3], computedLoads: [], ids: [] },
  },
])("$name", ({ source, origin, findings }) => {
  expect(storeFindings("probe.ts", source, origin)).toEqual(findings);
});
