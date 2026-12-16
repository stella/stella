import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

import { type Node, parseSource, walk } from "./syntax-tree";

const API_SOURCE = path.resolve(import.meta.dirname, "../../../apps/api/src");

/** The module that lists every store and is the only one to make one. */
const REGISTRY = "lib/async-context/context-stores.ts";
const REGISTRY_LIST = "CONTEXT_STORES";
const FACTORY = "contextStore";
const STORE_CLASS = "AsyncLocalStorage";
const HOOKS_MODULES = new Set(["node:async_hooks", "async_hooks"]);
/** Static helpers that read the current context but make no store. */
const STATIC_HELPERS = new Set(["snapshot", "bind"]);
const STORE_MENTION = /async_hooks|AsyncLocalStorage|contextStore/u;

const isHooksSource = (node: Node): boolean =>
  node.type === "Literal" &&
  typeof node.value === "string" &&
  HOOKS_MODULES.has(node.value);

type StoreFindings = {
  /** Lines that reach the store class other than by its static helpers. */
  readonly strays: readonly number[];
  /** The id each `contextStore(...)` call names; `null` when not a literal. */
  readonly ids: readonly (string | null)[];
};

/** How `source` reaches the store class, and which listed stores it makes. */
export const storeFindings = (
  fileName: string,
  source: string,
): StoreFindings => {
  const parsed = parseSource(fileName, source);
  const strays: number[] = [];
  const ids: (string | null)[] = [];
  const stray = (node: Node) => {
    strays.push(parsed.locate(node.start).line);
  };
  walk(parsed.program, (node, ancestors) => {
    const parent = ancestors.at(-1);
    if (node.type === "ImportDeclaration" && isHooksSource(node.source)) {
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
  return { strays, ids };
};

/** The ids `CONTEXT_STORES` lists, from the registry's source. */
const listedIds = (source: string): readonly string[] => {
  const parsed = parseSource(REGISTRY, source);
  const ids: string[] = [];
  walk(parsed.program, (node, ancestors) => {
    const declarator = ancestors.findLast(
      (ancestor) => ancestor.type === "VariableDeclarator",
    );
    if (
      node.type === "Property" &&
      declarator?.type === "VariableDeclarator" &&
      declarator.id.type === "Identifier" &&
      declarator.id.name === REGISTRY_LIST &&
      node.key.type === "Literal" &&
      typeof node.key.value === "string"
    ) {
      ids.push(node.key.value);
    }
  });
  return ids;
};

test("every store in the API is made from the list, once under each id", () => {
  const strays = new Map<string, readonly number[]>();
  const made: (string | null)[] = [];
  for (const file of new Bun.Glob("**/*.ts").scanSync({ cwd: API_SOURCE })) {
    const source = readFileSync(path.join(API_SOURCE, file), "utf-8");
    // Only a file that names the class, its module or the factory can reach
    // a store; parsing the rest would find nothing.
    if (file === REGISTRY || !STORE_MENTION.test(source)) {
      continue;
    }
    const findings = storeFindings(file, source);
    if (findings.strays.length > 0) {
      strays.set(file, findings.strays);
    }
    made.push(...findings.ids);
  }
  expect(Object.fromEntries(strays)).toEqual({});
  const listed = listedIds(
    readFileSync(path.join(API_SOURCE, REGISTRY), "utf-8"),
  );
  expect(listed.length).toBeGreaterThan(0);
  const byId = (left: string | null, right: string | null) =>
    String(left).localeCompare(String(right));
  expect(made.toSorted(byId)).toEqual(listed.toSorted(byId));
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
])("$name", ({ source, strays }) => {
  expect(storeFindings("probe.ts", source).strays).toEqual(strays);
});

test("a store made under a computed id is not counted as listed", () => {
  expect(
    storeFindings("probe.ts", `const s = contextStore(pick());`).ids,
  ).toEqual([null]);
});
