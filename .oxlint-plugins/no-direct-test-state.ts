import type { ESTree, Plugin, Variable } from "@oxlint/plugins";
import { panic, Result } from "better-result";
import { readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { parseSync } from "oxc-parser";

import { isPathStrictlyInside, repoRelativePath } from "@stll/portable-path";

import { apiTestPreloadFiles } from "../apps/api/scripts/test-preloads.ts";
import { canonicalModuleId } from "./module-id.ts";
import {
  type FilenameContext,
  filenameForContext,
  getPropertyName,
  isAstNode,
  isIdentifierReference,
  memberPropertyName,
  resolveImport,
  resolveVariable,
  type ScopeContext,
  stableInitializer,
  unwrapExpression,
} from "./utils.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const FIXTURE_PACKAGE = "@stll/test-state";
const FIXTURE_FACTORY = "createTestState";
// Files inside the package import the fixture by relative path, which
// canonicalises to its source path rather than the package name; the source
// path comes from the package's own export, so a moved entry cannot drift.
const FIXTURE_MODULES = new Set([
  FIXTURE_PACKAGE,
  canonicalModuleId(
    repoRelativePath(
      REPO_ROOT,
      createRequire(import.meta.url).resolve(FIXTURE_PACKAGE),
    ),
    "",
  ),
]);
const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$/u;
const API_ROOT = "apps/api";
// Helpers under the API test tree mutate the same process state as the test
// files that call them.
const API_TEST_TREE = `${API_ROOT}/src/tests/`;
/** The file's path from `apps/api/src/tests/` on, or null outside that tree. */
const apiTestTreePath = (filename: string) => {
  const start = filename.indexOf(API_TEST_TREE);
  return start === -1 ? null : filename.slice(start);
};

// A preload runs before any module parses the environment, so its writes are
// the setup every test then reads.
const API_TEST_PRELOAD_FILES = apiTestPreloadFiles();
// `Bun.env` is `process.env`; either global, or its module, owns `env`.
const ENVIRONMENT_HOSTS = new Set(["process", "Bun"]);
const ENVIRONMENT_HOST_MODULES = new Set(["node:process", "process", "bun"]);

// Validated configuration is what a module builds with @stll/env builders:
// such a module's exported non-function constants are the objects
// `createTestState({ config })` restores, so the guarded set follows the
// modules that build configuration rather than a list of their names.
const CONFIG_BUILDER_MODULE = "@stll/env";
const CONFIG_BUILDERS = new Set(["createServerEnv", "createClientEnv"]);
const SOURCE_EXTENSIONS = [
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
];
const MODULE_FILE_SUFFIXES = SOURCE_EXTENSIONS.flatMap((extension) => [
  extension,
  `/index${extension}`,
]);
// Module identities keep every extension but a source one, so these name
// data, styles and assets, never a module that builds configuration.
const NON_SOURCE_EXTENSION =
  /\.(?:json|jsonc|css|scss|sass|less|svg|png|jpe?g|gif|webp|avif|ico|wasm|txt|md|html|xml|ya?ml|toml|woff2?|ttf|otf|node)$/u;
/** A candidate path that names nothing: no such file, or a file in its way. */
const MISSING_PATH_CODES = new Set(["ENOENT", "ENOTDIR"]);
// A persistent lint process sees files change: an entry holds while the
// file's size and modification time do.
const configExportsByFile = new Map<
  string,
  { size: number; mtimeMs: number; exports: ReadonlySet<string> }
>();

const configExportsOfFile = (file: string): ReadonlySet<string> => {
  const source = Result.try(() => readFileSync(file, "utf-8"));
  if (Result.isError(source)) {
    return panic(
      `Cannot read ${file} to find its validated configuration exports`,
      source.error,
    );
  }
  const { program, errors } = parseSync(file, source.value, {
    sourceType: "module",
    range: true,
  });
  if (errors.length > 0) {
    panic(`Cannot parse ${file} to find its validated configuration exports`);
  }
  const buildsConfig = program.body.some(
    (statement) =>
      statement.type === "ImportDeclaration" &&
      statement.source.value === CONFIG_BUILDER_MODULE &&
      statement.specifiers.some(
        (specifier) =>
          specifier.type === "ImportSpecifier" &&
          CONFIG_BUILDERS.has(getPropertyName(specifier.imported) ?? ""),
      ),
  );
  if (!buildsConfig) {
    return new Set();
  }
  const objects = new Set<string>();
  const exported = new Map<string, string>();
  for (const statement of program.body) {
    const declaration =
      statement.type === "ExportNamedDeclaration"
        ? statement.declaration
        : statement;
    if (declaration?.type === "VariableDeclaration") {
      for (const { id, init } of declaration.declarations) {
        if (
          id.type === "Identifier" &&
          init?.type !== "ArrowFunctionExpression" &&
          init?.type !== "FunctionExpression"
        ) {
          objects.add(id.name);
          if (statement.type === "ExportNamedDeclaration") {
            exported.set(id.name, id.name);
          }
        }
      }
    }
    if (statement.type === "ExportNamedDeclaration" && !statement.source) {
      for (const specifier of statement.specifiers) {
        const local = getPropertyName(specifier.local);
        const name = getPropertyName(specifier.exported);
        if (local !== null && name !== null) {
          exported.set(name, local);
        }
      }
    }
  }
  return new Set(
    [...exported]
      .filter(([, local]) => objects.has(local))
      .map(([name]) => name),
  );
};

const NO_EXPORTS: ReadonlySet<string> = new Set();

/**
 * The validated configuration objects a repository module exports. Only a
 * file inside the repository can be one; nothing outside it is read.
 */
export const configExportsOf = (moduleId: string): ReadonlySet<string> => {
  if (moduleId.includes("?") || NON_SOURCE_EXTENSION.test(moduleId)) {
    return NO_EXPORTS;
  }
  for (const suffix of MODULE_FILE_SUFFIXES) {
    const file = path.resolve(REPO_ROOT, `${moduleId}${suffix}`);
    if (!isPathStrictlyInside(REPO_ROOT, file)) {
      return NO_EXPORTS;
    }
    const stats = Result.try(() => statSync(file));
    if (Result.isError(stats)) {
      const { cause } = stats.error;
      if (
        cause instanceof Error &&
        "code" in cause &&
        typeof cause.code === "string" &&
        MISSING_PATH_CODES.has(cause.code)
      ) {
        continue;
      }
      return panic(`Cannot stat ${file} to resolve ${moduleId}`, stats.error);
    }
    if (!stats.value.isFile()) {
      continue;
    }
    const { size, mtimeMs } = stats.value;
    const cached = configExportsByFile.get(file);
    if (cached?.size === size && cached.mtimeMs === mtimeMs) {
      return cached.exports;
    }
    const exports = configExportsOfFile(file);
    configExportsByFile.set(file, { size, mtimeMs, exports });
    return exports;
  }
  return NO_EXPORTS;
};

type Provenance = "state" | "copy";

type BindingSource = {
  expression: unknown;
  /** Property names from `expression` to the binding; null for an array slot. */
  keys: readonly (string | null)[];
  /**
   * `alias` binds the value at `keys` itself; `copy` (an object rest) binds a
   * fresh object holding that value's own properties, whose values it shares.
   */
  binding: "alias" | "copy";
};

/**
 * What a binding identifier takes its value from: a default on the way out of
 * its pattern, then the declaration's or assignment's right-hand side. A
 * parameter without a default, a loop target or a catch binding has none.
 */
const bindingSources = (identifier: ESTree.Node): BindingSource[] => {
  const sources: BindingSource[] = [];
  const keys: (string | null)[] = [];
  let binding: BindingSource["binding"] = "alias";
  let node: ESTree.Node = identifier;
  for (let parent = node.parent; parent !== null; parent = node.parent) {
    if (parent.type === "AssignmentPattern") {
      if (parent.left === node) {
        sources.push({ expression: parent.right, keys: [...keys], binding });
      }
    } else if (parent.type === "Property" && parent.value === node) {
      keys.unshift(getPropertyName(parent.key));
    } else if (parent.type === "ArrayPattern") {
      keys.unshift(null);
    } else if (parent.type === "RestElement") {
      // An array rest still holds the source's elements; an object rest
      // copies the source object's remaining properties.
      if (parent.parent.type === "ObjectPattern") {
        binding = "copy";
      }
    } else if (parent.type === "VariableDeclarator") {
      return parent.id === node
        ? [...sources, { expression: parent.init, keys, binding }]
        : sources;
    } else if (parent.type === "AssignmentExpression") {
      return parent.left === node
        ? [...sources, { expression: parent.right, keys, binding }]
        : sources;
    } else if (parent.type !== "ObjectPattern") {
      return sources;
    }
    node = parent;
  }
  return sources;
};

/** Every value a variable is declared or later assigned with. */
const sourcesOf = (variable: Variable) =>
  [
    ...variable.defs.map((definition) => definition.name),
    ...variable.references
      .filter((reference) => reference.isWrite())
      .map((reference) => reference.identifier),
  ].flatMap((binding) => bindingSources(binding));

const createStateResolver = (context: ScopeContext & FilenameContext) => {
  const variableOf = (node: unknown) =>
    isIdentifierReference(node) ? resolveVariable(context, node) : null;
  const isGlobal = (node: unknown) => {
    const variable = variableOf(node);
    return variable === null || variable.defs.length === 0;
  };

  /** `Object.assign`, `Reflect.set` and the like, through stable aliases. */
  const builtinCall = (input: unknown) => {
    let callee = unwrapExpression(input);
    const seen = new Set<Variable>();
    while (isIdentifierReference(callee)) {
      const variable = variableOf(callee);
      if (variable === null || seen.has(variable)) {
        break;
      }
      seen.add(variable);
      callee = stableInitializer(variable);
    }
    if (
      callee?.type !== "MemberExpression" ||
      !isIdentifierReference(callee.object) ||
      !isGlobal(callee.object)
    ) {
      return null;
    }
    return { owner: callee.object.name, method: memberPropertyName(callee) };
  };

  const isEnvironmentHost = (
    input: unknown,
    seen = new Set<Variable>(),
  ): boolean => {
    const node = unwrapExpression(input);
    const binding = resolveImport(context, node);
    if (
      binding !== null &&
      ENVIRONMENT_HOST_MODULES.has(binding.moduleId) &&
      (binding.imported === "default" || binding.imported === "*")
    ) {
      return true;
    }
    if (isIdentifierReference(node)) {
      const variable = variableOf(node);
      if (variable === null || variable.defs.length === 0) {
        return ENVIRONMENT_HOSTS.has(node.name);
      }
      if (seen.has(variable)) {
        return false;
      }
      seen.add(variable);
      return sourcesOf(variable).some(
        ({ expression, keys }) =>
          keys.length === 0 && isEnvironmentHost(expression, new Set(seen)),
      );
    }
    const property = memberPropertyName(node);
    return (
      node?.type === "MemberExpression" &&
      property !== null &&
      ENVIRONMENT_HOSTS.has(property) &&
      isIdentifierReference(node.object) &&
      node.object.name === "globalThis" &&
      isGlobal(node.object)
    );
  };

  /**
   * What a value is to the test-state check: the shared state itself (the
   * parsed configuration, `process.env`, or any value read out of them), a
   * shallow copy of it (an object rest), whose own top-level keys are its own
   * while its values stay shared, or neither (null).
   */
  const provenanceOf = (
    input: unknown,
    seen = new Set<Variable>(),
  ): Provenance | null => {
    const node = unwrapExpression(input);
    const binding = resolveImport(context, node);
    if (
      binding !== null &&
      ((binding.imported === "env" &&
        ENVIRONMENT_HOST_MODULES.has(binding.moduleId)) ||
        configExportsOf(binding.moduleId).has(binding.imported))
    ) {
      return "state";
    }
    if (node?.type === "MemberExpression") {
      if (
        memberPropertyName(node) === "env" &&
        isEnvironmentHost(node.object)
      ) {
        return "state";
      }
      // A property of the state, or of a copy of it, is a shared value.
      return provenanceOf(node.object, new Set(seen)) === null ? null : "state";
    }
    if (node?.type === "ObjectExpression" && Array.isArray(node.properties)) {
      // A fresh object: its own keys are its own, the values it spreads or
      // holds stay shared, exactly like an object rest.
      const held = node.properties.map((property) =>
        isAstNode(property)
          ? provenanceOf(property.argument ?? property.value, new Set(seen))
          : null,
      );
      return held.some((value) => value !== null) ? "copy" : null;
    }
    if (node?.type === "CallExpression" && Array.isArray(node.arguments)) {
      const call = builtinCall(node.callee);
      if (call?.owner !== "Object" || call.method !== "assign") {
        return null;
      }
      // `Object.assign` returns its target, now holding the sources' values.
      const [target, ...values] = node.arguments.map((argument) =>
        provenanceOf(argument, new Set(seen)),
      );
      if (target === "state") {
        return "state";
      }
      return [target, ...values].some((value) => value !== null)
        ? "copy"
        : null;
    }
    if (!isIdentifierReference(node)) {
      return null;
    }
    const variable = variableOf(node);
    if (variable === null || seen.has(variable)) {
      return null;
    }
    seen.add(variable);
    const found = sourcesOf(variable).map(
      ({ expression, keys, binding: bound }) => {
        const read =
          keys.at(0) === "env" && isEnvironmentHost(expression)
            ? "state"
            : provenanceOf(expression, new Set(seen));
        // The value at `keys` is the source itself, or a value read out of it.
        const value = keys.length === 0 || read === null ? read : "state";
        return value !== null && bound === "copy" ? "copy" : value;
      },
    );
    if (found.includes("state")) {
      return "state";
    }
    return found.includes("copy") ? "copy" : null;
  };

  const isState = (input: unknown) => provenanceOf(input) === "state";

  return { builtinCall, isEnvironmentHost, isState };
};

const testRegistration = (
  context: ScopeContext & FilenameContext,
  input: unknown,
) => {
  let callee = unwrapExpression(input);
  while (callee?.type === "MemberExpression") {
    if (resolveImport(context, callee)?.moduleId === "bun:test") {
      break;
    }
    callee = unwrapExpression(callee.object);
  }
  const binding = resolveImport(context, callee);
  if (binding?.moduleId !== "bun:test") {
    return null;
  }
  return [
    "beforeAll",
    "beforeEach",
    "afterEach",
    "afterAll",
    "test",
    "it",
    "describe",
  ].includes(binding.imported)
    ? binding.imported
    : null;
};

const FUNCTION_TYPES: ReadonlySet<string> = new Set([
  "ArrowFunctionExpression",
  "FunctionDeclaration",
  "FunctionExpression",
]);

/** Whether a node runs when its module loads, a function called where it is
 *  written included. */
const runsAtModuleLoad = (node: ESTree.Node) => {
  for (let outer = node.parent; outer !== null; outer = outer.parent) {
    if (
      FUNCTION_TYPES.has(outer.type) &&
      !(
        outer.parent?.type === "CallExpression" && outer.parent.callee === outer
      )
    ) {
      return false;
    }
  }
  return true;
};

const isReflectiveWrite = (owner: string, method: string | null) => {
  if (method === null) {
    return false;
  }
  switch (owner) {
    case "Object":
      return [
        "assign",
        "defineProperty",
        "defineProperties",
        "setPrototypeOf",
        "freeze",
        "seal",
        "preventExtensions",
      ].includes(method);
    case "Reflect":
      return [
        "set",
        "deleteProperty",
        "defineProperty",
        "setPrototypeOf",
        "preventExtensions",
      ].includes(method);
    default:
      return false;
  }
};

export default {
  meta: { name: "no-direct-test-state" },
  rules: {
    "no-direct-test-state": {
      meta: {
        type: "problem",
        messages: {
          mutation:
            "Use createTestState from @stll/test-state to mutate test environment or validated configuration; it restores file and test setup automatically.",
          concurrent:
            "Files using createTestState must run serial tests; concurrent tests share the environment and validated configuration.",
          registration:
            "Register createTestState at the test file's top level before any test, describe or lifecycle hook so its cleanup runs before setup hooks.",
          sharedFixture:
            "A fixture created when a shared module loads belongs to the first test file that imports it and is closed for the next one. Wrap the helper's body in withTestConfig from @stll/test-state, or create the state in the test file.",
          fileSetup:
            "Use the fixture's beforeAll method for file-scoped state setup; ordinary beforeAll hooks cannot declare the fixture's restoration scope.",
        },
      },
      createOnce(context) {
        let filename = "";
        let testFile = false;
        let guardsWrites = false;
        let mutations: ESTree.Node[] = [];
        let hasFixture = false;
        let concurrent: ESTree.Node[] = [];
        let earlyRegistrations: ESTree.Node[] = [];
        let fileSetup: ESTree.Node[] = [];
        let nestedFixtures: ESTree.Node[] = [];
        let sharedFixtures: ESTree.Node[] = [];

        const { builtinCall, isEnvironmentHost, isState } =
          createStateResolver(context);

        const mutates = (input: unknown): boolean => {
          if (!guardsWrites) {
            return false;
          }
          const node = unwrapExpression(input);
          if (node?.type === "MemberExpression") {
            // The target is state through its object, or it is an
            // environment host's `env` itself (`process.env = {}`).
            return (
              isState(node.object) ||
              (memberPropertyName(node) === "env" &&
                isEnvironmentHost(node.object))
            );
          }
          if (
            node?.type === "ObjectPattern" &&
            Array.isArray(node.properties)
          ) {
            return node.properties.some(
              (property) =>
                isAstNode(property) &&
                mutates(property.value ?? property.argument),
            );
          }
          if (node?.type === "ArrayPattern" && Array.isArray(node.elements)) {
            return node.elements.some(mutates);
          }
          if (node?.type === "AssignmentPattern") {
            return mutates(node.left);
          }
          return false;
        };

        return {
          before() {
            filename = repoRelativePath(REPO_ROOT, filenameForContext(context));
            testFile = TEST_FILE.test(filename);
            const helper = apiTestTreePath(filename);
            guardsWrites =
              testFile ||
              (helper !== null && !API_TEST_PRELOAD_FILES.has(helper));
            // Decided before any visitor, so an ineligible file resolves no
            // imports and reads no other module.
            if (
              !guardsWrites &&
              !context.sourceCode.text.includes(FIXTURE_FACTORY)
            ) {
              return false;
            }
            mutations = [];
            hasFixture = false;
            concurrent = [];
            earlyRegistrations = [];
            fileSetup = [];
            nestedFixtures = [];
            sharedFixtures = [];
            return true;
          },
          AssignmentExpression(node) {
            if (mutates(node.left)) {
              mutations.push(node);
            }
          },
          ForOfStatement(node) {
            if (mutates(node.left)) {
              mutations.push(node);
            }
          },
          ForInStatement(node) {
            if (mutates(node.left)) {
              mutations.push(node);
            }
          },
          UpdateExpression(node) {
            if (mutates(node.argument)) {
              mutations.push(node);
            }
          },
          UnaryExpression(node) {
            if (node.operator === "delete" && mutates(node.argument)) {
              mutations.push(node);
            }
          },
          CallExpression(node) {
            const imported = resolveImport(context, node.callee);
            const registration = testRegistration(context, node.callee);
            if (registration !== null) {
              if (!hasFixture) {
                earlyRegistrations.push(node);
              }
              if (registration === "beforeAll") {
                fileSetup.push(node);
              }
            }
            if (
              imported !== null &&
              FIXTURE_MODULES.has(imported.moduleId) &&
              imported.imported === FIXTURE_FACTORY
            ) {
              hasFixture = true;
              if (!testFile && runsAtModuleLoad(node)) {
                sharedFixtures.push(node);
              }
              const parent = node.parent;
              const statement =
                parent.type === "VariableDeclarator" ? parent.parent : parent;
              if (statement.parent?.type !== "Program") {
                nestedFixtures.push(node);
              }
            }
            const call = builtinCall(node.callee);
            if (
              guardsWrites &&
              call !== null &&
              isReflectiveWrite(call.owner, call.method) &&
              isState(node.arguments.at(0))
            ) {
              mutations.push(node);
            }
          },
          MemberExpression(node) {
            if (!isAstNode(node) || memberPropertyName(node) !== "concurrent") {
              return;
            }
            const binding = resolveImport(context, node.object);
            if (
              binding?.moduleId === "bun:test" &&
              (binding.imported === "test" ||
                binding.imported === "it" ||
                binding.imported === "describe")
            ) {
              concurrent.push(node);
            }
          },
          "Program:exit"() {
            for (const fixture of sharedFixtures) {
              context.report({ node: fixture, messageId: "sharedFixture" });
            }
            for (const mutation of mutations) {
              context.report({ node: mutation, messageId: "mutation" });
            }
            if (testFile && hasFixture) {
              for (const registration of [
                ...earlyRegistrations,
                ...nestedFixtures,
              ]) {
                context.report({
                  node: registration,
                  messageId: "registration",
                });
              }
              for (const setup of fileSetup) {
                context.report({ node: setup, messageId: "fileSetup" });
              }
              for (const member of concurrent) {
                context.report({ node: member, messageId: "concurrent" });
              }
            }
          },
        };
      },
    },
  },
} satisfies Plugin;
