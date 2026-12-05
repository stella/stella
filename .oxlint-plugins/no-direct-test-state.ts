import {
  eslintCompatPlugin,
  type ESTree,
  type Variable,
} from "@oxlint/plugins";
import { panic } from "better-result";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

import { repoRelativePath } from "@stll/portable-path";

import { API_TEST_PRELOADS } from "../apps/api/scripts/test-preloads.ts";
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

/**
 * The `[test]` preloads a bunfig lists. A list this reader cannot parse
 * panics: skipping it would ban writes in a preload the runner loads.
 */
const bunfigTestPreloads = (source: string): string[] => {
  const lines = source.split("\n").map((line) => {
    const comment = line.indexOf("#");
    return (comment === -1 ? line : line.slice(0, comment)).trim();
  });
  const start = lines.indexOf("[test]");
  if (start === -1) {
    return [];
  }
  const end = lines.findIndex(
    (line, index) => index > start && line.startsWith("["),
  );
  const section = lines.slice(start + 1, end === -1 ? undefined : end);
  const key = section.findIndex((line) => line.startsWith("preload"));
  if (key === -1) {
    return [];
  }
  const value = section.slice(key).join("\n");
  const open = value.indexOf("[");
  const close = value.indexOf("]");
  if (open === -1 || close < open) {
    return panic(
      `${API_ROOT}/bunfig.toml lists [test] preloads this rule cannot read`,
    );
  }
  return Array.from(
    value.slice(open + 1, close).matchAll(/"(?<entry>[^"]+)"/gu),
    (match) => match.groups?.entry ?? panic("A matched preload has an entry"),
  );
};

// A preload runs before any module parses the environment, so its writes are
// the setup every test then reads. Derived from bunfig and the runners' own
// preload registry, so a new preload is exempt where it is registered.
const API_TEST_PRELOAD_FILES: ReadonlySet<string> = new Set(
  [
    ...bunfigTestPreloads(
      readFileSync(path.join(REPO_ROOT, API_ROOT, "bunfig.toml"), "utf-8"),
    ),
    ...Object.values(API_TEST_PRELOADS),
  ].map((entry) => path.posix.join(API_ROOT, entry)),
);
// `Bun.env` is `process.env`; either global, or its module, owns `env`.
const ENVIRONMENT_HOSTS = new Set(["process", "Bun"]);
const ENVIRONMENT_HOST_MODULES = new Set(["node:process", "process", "bun"]);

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
      return (
        isEnvironmentHost(stableInitializer(variable), new Set(seen)) ||
        variable.references.some(
          (reference) =>
            reference.isWrite() &&
            isEnvironmentHost(reference.writeExpr, new Set(seen)),
        )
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
        isState(node.object, seen)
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
    const definition = variable.defs.at(0);
    if (definition?.node.type !== "VariableDeclarator") {
      return false;
    }
    const declaration = definition.node;
    if (declaration.id.type === "Identifier") {
      return (
        isState(declaration.init, new Set(seen)) ||
        variable.references.some(
          (reference) =>
            reference.isWrite() && isState(reference.writeExpr, new Set(seen)),
        )
      );
    }
    if (declaration.id.type !== "ObjectPattern") {
      return false;
    }
    return declaration.id.properties.some(
      (property) =>
        property.type === "Property" &&
        isIdentifierReference(property.value) &&
        property.value.name === node.name &&
        ((getPropertyName(property.key) === "env" &&
          isEnvironmentHost(declaration.init)) ||
          isState(declaration.init, new Set(seen))),
    );
  };

  return { isGlobal, isState, variableOf };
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

        const { isGlobal, isState, variableOf } = createStateResolver(context);

        const mutates = (input: unknown): boolean => {
          const node = unwrapExpression(input);
          if (node?.type === "MemberExpression") {
            return isState(node.object) || isState(node);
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
