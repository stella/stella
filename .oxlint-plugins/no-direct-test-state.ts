import {
  eslintCompatPlugin,
  type ESTree,
  type Variable,
} from "@oxlint/plugins";
import { createRequire } from "node:module";
import path from "node:path";

import { repoRelativePath } from "@stll/portable-path";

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
const CONFIG_MODULE = "apps/api/src/env";
const FIXTURE_PACKAGE = "@stll/test-state";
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
   * Whether the binding sources take state, or an `env` read off an
   * environment host, as their value.
   */
  const fromState = (
    { expression, keys }: BindingSource,
    seen: Set<Variable>,
  ): boolean =>
    isState(expression, new Set(seen)) ||
    (keys.at(0) === "env" && isEnvironmentHost(expression));

  /** A variable bound to an object-rest copy of state: its values are shared. */
  const copiesState = (input: unknown, seen: Set<Variable>) => {
    const node = unwrapExpression(input);
    const variable = variableOf(node);
    return (
      variable !== null &&
      !seen.has(variable) &&
      sourcesOf(variable).some(
        (source) =>
          source.binding === "copy" &&
          fromState(source, new Set([...seen, variable])),
      )
    );
  };

  const isState = (input: unknown, seen = new Set<Variable>()): boolean => {
    const node = unwrapExpression(input);
    const binding = resolveImport(context, node);
    if (
      binding?.imported === "env" &&
      (binding.moduleId === CONFIG_MODULE ||
        ENVIRONMENT_HOST_MODULES.has(binding.moduleId))
    ) {
      return true;
    }
    if (node?.type === "MemberExpression") {
      return (
        (memberPropertyName(node) === "env" &&
          isEnvironmentHost(node.object)) ||
        isState(node.object, new Set(seen)) ||
        copiesState(node.object, seen)
      );
    }
    if (!isIdentifierReference(node)) {
      return false;
    }
    const variable = variableOf(node);
    if (variable === null || seen.has(variable)) {
      return false;
    }
    seen.add(variable);
    // A copy is a new object: writing its own keys leaves the state alone.
    return sourcesOf(variable).some(
      (source) => source.binding === "alias" && fromState(source, seen),
    );
  };

  return { isEnvironmentHost, isGlobal, isState, variableOf };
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

export default eslintCompatPlugin({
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
          fileSetup:
            "Use the fixture's beforeAll method for file-scoped state setup; ordinary beforeAll hooks cannot declare the fixture's restoration scope.",
        },
      },
      createOnce(context) {
        let filename = "";
        let mutations: ESTree.Node[] = [];
        let hasFixture = false;
        let concurrent: ESTree.Node[] = [];
        let earlyRegistrations: ESTree.Node[] = [];
        let fileSetup: ESTree.Node[] = [];
        let nestedFixtures: ESTree.Node[] = [];

        const { isEnvironmentHost, isGlobal, isState, variableOf } =
          createStateResolver(context);

        const mutates = (input: unknown): boolean => {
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
            mutations = [];
            hasFixture = false;
            concurrent = [];
            earlyRegistrations = [];
            fileSetup = [];
            nestedFixtures = [];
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
              imported.imported === "createTestState"
            ) {
              hasFixture = true;
              const parent = node.parent;
              const statement =
                parent.type === "VariableDeclarator" ? parent.parent : parent;
              if (statement.parent?.type !== "Program") {
                nestedFixtures.push(node);
              }
            }
            let callee = unwrapExpression(node.callee);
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
              return;
            }
            const method = memberPropertyName(callee);
            const reflectiveWrite = isReflectiveWrite(
              callee.object.name,
              method,
            );
            if (reflectiveWrite && isState(node.arguments.at(0))) {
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
            const testFile = TEST_FILE.test(filename);
            const helper = apiTestTreePath(filename);
            if (
              !testFile &&
              (helper === null || API_TEST_PRELOAD_FILES.has(helper))
            ) {
              return;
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
});
