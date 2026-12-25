import { panic, Result } from "better-result";
import { readFileSync } from "node:fs";
import path from "node:path";
import {
  type BindingPattern,
  type BindingRestElement,
  type Node,
  type ParamPattern,
  parseSync,
  type Program,
  type TSModuleDeclaration,
  type TSTypeName,
  visitorKeys,
} from "oxc-parser";

import { PropertyTestConfigError } from "./property-test-config-error";

export const PROPERTY_ID_FILE_PATTERN =
  "{apps,packages,scripts}/**/*.test.{ts,tsx}";
const PROPERTY_ID_FILE_GLOB = new Bun.Glob(PROPERTY_ID_FILE_PATTERN);

export const isPropertyIdCheckedFile = (file: string): boolean =>
  PROPERTY_ID_FILE_GLOB.match(file) &&
  !file.split("/").includes("node_modules");

const PROPERTY_TESTING_MODULE = "@stll/property-testing";
const PROPERTY_TESTING_PACKAGE_DIR = "packages/property-testing/";
// Every specifier that can reach the package's entry matches this, relative or
// not. A `@stll/property-testing/<name>` helper module does not: it is never
// the entry, so a file naming only those cannot load `assertProperty`.
const PROPERTY_TESTING_ENTRY_SPECIFIER_PART =
  /(?<!@stll\/)property-testing|property-testing(?!\/)/u;
const PROPERTY_TESTING_ENTRY_DIR = "packages/property-testing/src";
const ASSERT_PROPERTY = "assertProperty";
const BUN_TEST_MODULE = "bun:test";
const TEST_FUNCTIONS: ReadonlySet<string> = new Set(["test", "it"]);
const UNRESOLVABLE_HINT = "use a string literal or a single module-level const";

// A relative specifier is resolved from the importing file's directory, so
// `.`, `./index.js` inside the package and `../../packages/property-testing/src`
// from elsewhere all name the entry directory.
const isPropertyTestingSource = (file: string, source: string): boolean =>
  source === PROPERTY_TESTING_MODULE ||
  (source.startsWith(".") &&
    path.posix
      .join(path.posix.dirname(file), source)
      .replace(/\/$/u, "")
      .replace(/\.[cm]?[jt]sx?$/u, "")
      .replace(/\/index$/u, "") === PROPERTY_TESTING_ENTRY_DIR);

// Type positions name types, never the runtime `assertProperty` value.
const TYPE_POSITION_NODES: ReadonlySet<Node["type"]> = new Set([
  "TSTypeAnnotation",
  "TSTypeAliasDeclaration",
  "TSInterfaceDeclaration",
  "TSTypeParameterDeclaration",
  "TSTypeParameterInstantiation",
  "TSTypeReference",
  "TSTypeQuery",
  "TSQualifiedName",
  "TSImportType",
]);

// Type-level wrappers and parentheses never change the string a value holds.
const unwrapExpression = (node: Node): Node =>
  node.type === "TSAsExpression" ||
  node.type === "TSSatisfiesExpression" ||
  node.type === "TSTypeAssertion" ||
  node.type === "TSNonNullExpression" ||
  node.type === "ParenthesizedExpression"
    ? unwrapExpression(node.expression)
    : node;

const literalValue = (wrapped: Node): string | undefined => {
  const node = unwrapExpression(wrapped);
  if (node.type === "Literal" && typeof node.value === "string") {
    return node.value;
  }
  if (node.type === "TemplateLiteral" && node.expressions.length === 0) {
    return node.quasis.at(0)?.value.cooked ?? undefined;
  }
  return undefined;
};

const isNode = (value: unknown): value is Node =>
  typeof value === "object" &&
  value !== null &&
  "type" in value &&
  typeof value.type === "string";

const quote = (value: string): string => JSON.stringify(value);

// Names a binding pattern introduces: identifiers, destructuring, defaults,
// rest elements and constructor parameter properties.
const patternNames = (
  node: BindingPattern | BindingRestElement | ParamPattern,
): string[] => {
  switch (node.type) {
    case "Identifier": {
      return [node.name];
    }
    case "ObjectPattern": {
      return node.properties.flatMap((property) =>
        patternNames(
          property.type === "RestElement" ? property.argument : property.value,
        ),
      );
    }
    case "ArrayPattern": {
      return node.elements.flatMap((element) =>
        element === null ? [] : patternNames(element),
      );
    }
    case "RestElement": {
      return patternNames(node.argument);
    }
    case "AssignmentPattern": {
      return patternNames(node.left);
    }
    case "TSParameterProperty": {
      return patternNames(node.parameter);
    }
    default: {
      node satisfies never;
      return panic("Unhandled binding pattern");
    }
  }
};

// `namespace A.B {}` binds `A`; `declare module "x"` binds nothing.
const moduleName = (node: TSModuleDeclaration["id"] | TSTypeName): string[] => {
  switch (node.type) {
    case "Identifier": {
      return [node.name];
    }
    case "TSQualifiedName": {
      return moduleName(node.left);
    }
    case "Literal":
    case "ThisExpression": {
      return [];
    }
    default: {
      node satisfies never;
      return panic("Unhandled module declaration name");
    }
  }
};

// Every value binding in the file, counted per name, so a name bound more
// than once (shadowed or redeclared) is never resolved to a module constant.
const bindingCounts = (program: Program): Map<string, number> => {
  const counts = new Map<string, number>();
  const add = (names: readonly string[]): void => {
    for (const name of names) {
      counts.set(name, (counts.get(name) ?? 0) + 1);
    }
  };
  // Only the binding-introducing node types matter here, so this reads a
  // subset of the AST union rather than switching over all of it.
  const bindings = (node: Node): string[] => {
    if (node.type === "VariableDeclarator") {
      return patternNames(node.id);
    }
    if (
      node.type === "FunctionDeclaration" ||
      node.type === "FunctionExpression" ||
      node.type === "ArrowFunctionExpression"
    ) {
      const params = node.params.flatMap((param) => patternNames(param));
      return node.type === "ArrowFunctionExpression" || node.id === null
        ? params
        : [node.id.name, ...params];
    }
    if (node.type === "ClassDeclaration" || node.type === "ClassExpression") {
      return node.id === null ? [] : [node.id.name];
    }
    if (node.type === "CatchClause") {
      return node.param === null ? [] : patternNames(node.param);
    }
    // Type-only imports bind no value, so they cannot shadow a constant.
    if (node.type === "ImportDeclaration") {
      return node.importKind === "type"
        ? []
        : node.specifiers.flatMap((specifier) =>
            specifier.type === "ImportSpecifier" &&
            specifier.importKind === "type"
              ? []
              : [specifier.local.name],
          );
    }
    if (node.type === "TSImportEqualsDeclaration") {
      return node.importKind === "type" ? [] : [node.id.name];
    }
    if (node.type === "TSEnumDeclaration") {
      return [node.id.name];
    }
    if (node.type === "TSModuleDeclaration") {
      return moduleName(node.id);
    }
    return [];
  };
  const visit = (node: Node): void => {
    add(bindings(node));
    for (const key of visitorKeys[node.type] ?? []) {
      const child: unknown = Reflect.get(node, key);
      if (Array.isArray(child)) {
        for (const item of child) {
          if (isNode(item)) {
            visit(item);
          }
        }
      } else if (isNode(child)) {
        visit(child);
      }
    }
  };
  visit(program);
  return counts;
};

// Local names bound to `assertProperty`, to the property-testing module
// namespace, to `test`/`it`, and to the `bun:test` namespace, plus every
// module-level way of loading the package the checker cannot follow.
type ImportBindings = {
  assertions: Set<string>;
  assertionNamespaces: Set<string>;
  tests: Set<string>;
  testNamespaces: Set<string>;
  unsupported: string[];
};

const unsupportedLoad = (form: string): string =>
  `unsupported way to load ${PROPERTY_TESTING_MODULE} (${form}); import { ${ASSERT_PROPERTY} } or a namespace from it`;

// The form of a call that loads a module at run time, when its specifier
// reaches the package: `require()`, `import.meta.require()` or `import()`.
const dynamicLoadForm = (
  node: Node,
  loads: (specifier: Node | undefined) => boolean,
): string | undefined => {
  if (node.type === "ImportExpression") {
    return loads(node.source) ? "dynamic import()" : undefined;
  }
  if (node.type !== "CallExpression") {
    return undefined;
  }
  const { callee } = node;
  const callsRequire =
    (callee.type === "Identifier" && callee.name === "require") ||
    (callee.type === "MemberExpression" &&
      !callee.computed &&
      callee.object.type === "MetaProperty" &&
      callee.property.type === "Identifier" &&
      callee.property.name === "require");
  return callsRequire && loads(node.arguments.at(0)) ? "require()" : undefined;
};

const readImportBindings = (file: string, program: Program): ImportBindings => {
  const bindings: ImportBindings = {
    assertions: new Set(),
    assertionNamespaces: new Set(),
    tests: new Set(),
    testNamespaces: new Set(),
    unsupported: [],
  };
  for (const statement of program.body) {
    if (
      (statement.type === "ExportNamedDeclaration" &&
        statement.source !== null) ||
      statement.type === "ExportAllDeclaration"
    ) {
      // `export { type X } from` re-exports only types, like `export type`.
      const typeOnly =
        statement.exportKind === "type" ||
        (statement.type === "ExportNamedDeclaration" &&
          statement.specifiers.every(
            (specifier) => specifier.exportKind === "type",
          ));
      if (
        !typeOnly &&
        statement.source !== null &&
        isPropertyTestingSource(file, statement.source.value)
      ) {
        bindings.unsupported.push(unsupportedLoad("re-export"));
      }
      continue;
    }
    if (statement.type === "TSImportEqualsDeclaration") {
      if (
        statement.importKind !== "type" &&
        statement.moduleReference.type === "TSExternalModuleReference" &&
        isPropertyTestingSource(
          file,
          statement.moduleReference.expression.value,
        )
      ) {
        bindings.unsupported.push(unsupportedLoad("import = require"));
      }
      continue;
    }
    if (
      statement.type !== "ImportDeclaration" ||
      statement.importKind === "type"
    ) {
      continue;
    }
    const fromPropertyTesting = isPropertyTestingSource(
      file,
      statement.source.value,
    );
    const fromBunTest = statement.source.value === BUN_TEST_MODULE;
    for (const binding of statement.specifiers) {
      switch (binding.type) {
        case "ImportNamespaceSpecifier": {
          if (fromPropertyTesting) {
            bindings.assertionNamespaces.add(binding.local.name);
          }
          if (fromBunTest) {
            bindings.testNamespaces.add(binding.local.name);
          }
          break;
        }
        case "ImportDefaultSpecifier": {
          if (fromPropertyTesting) {
            bindings.unsupported.push(unsupportedLoad("default import"));
          }
          break;
        }
        case "ImportSpecifier": {
          if (binding.importKind === "type") {
            break;
          }
          const name =
            binding.imported.type === "Identifier"
              ? binding.imported.name
              : binding.imported.value;
          if (fromPropertyTesting && name === ASSERT_PROPERTY) {
            bindings.assertions.add(binding.local.name);
          }
          if (fromBunTest && TEST_FUNCTIONS.has(name)) {
            bindings.tests.add(binding.local.name);
          }
          break;
        }
        default: {
          binding satisfies never;
          return panic("Unhandled import specifier");
        }
      }
    }
  }
  return bindings;
};

// A title or id may name a module-level `const` string, shared by both, when
// no other binding anywhere in the file reuses that name.
const readModuleConstants = (program: Program): Map<string, string> => {
  const counts = bindingCounts(program);
  const constants = new Map<string, string>();
  for (const statement of program.body) {
    const declaration =
      statement.type === "ExportNamedDeclaration"
        ? statement.declaration
        : statement;
    if (declaration?.type !== "VariableDeclaration") {
      continue;
    }
    if (declaration.kind !== "const") {
      continue;
    }
    for (const declarator of declaration.declarations) {
      const value =
        declarator.init === null ? undefined : literalValue(declarator.init);
      if (
        declarator.id.type === "Identifier" &&
        value !== undefined &&
        counts.get(declarator.id.name) === 1
      ) {
        constants.set(declarator.id.name, value);
      }
    }
  }
  return constants;
};

/**
 * Reads every `assertProperty(id, ...)` id in a test file. Each id must equal
 * its enclosing `test(...)` title and be unique within the file, because pinned
 * seeds are keyed `file::id` and the runner resolves them by test name.
 */
export const readPropertyIds = (
  file: string,
  source: string,
): Result<Set<string>, PropertyTestConfigError> => {
  const parsed = parseSync(file, source);
  const parseErrors = parsed.errors.filter((error) => {
    const severity: string = error.severity;
    return severity === "Error";
  });
  if (parseErrors.length > 0) {
    return Result.err(
      new PropertyTestConfigError(
        `${file} does not parse: ${parseErrors.map(({ message }) => message).join("; ")}`,
      ),
    );
  }
  const {
    assertions,
    assertionNamespaces,
    tests,
    testNamespaces,
    unsupported,
  } = readImportBindings(file, parsed.program);
  const constants = readModuleConstants(parsed.program);
  const stringValue = (wrapped: Node): string | undefined => {
    const node = unwrapExpression(wrapped);
    return node.type === "Identifier"
      ? constants.get(node.name)
      : literalValue(node);
  };

  const ids = new Set<string>();
  const violations = [...unsupported];
  const loadsPropertyTesting = (specifier: Node | undefined): boolean => {
    const value = specifier === undefined ? undefined : stringValue(specifier);
    return value !== undefined && isPropertyTestingSource(file, value);
  };

  const checkAssertion = (argument: Node | undefined, title?: string): void => {
    const id = argument === undefined ? undefined : stringValue(argument);
    if (id === undefined) {
      violations.push(
        title === undefined
          ? `cannot resolve the property id or its enclosing test title; ${UNRESOLVABLE_HINT}`
          : `cannot resolve the property id (expected ${quote(title)}, its enclosing test title); ${UNRESOLVABLE_HINT}`,
      );
      return;
    }
    if (title === undefined) {
      violations.push(
        `cannot resolve the enclosing test title of property id ${quote(id)}; ${UNRESOLVABLE_HINT}`,
      );
      return;
    }
    if (id !== title) {
      violations.push(
        `property id ${quote(id)} must equal its enclosing test title ${quote(title)}`,
      );
      return;
    }
    if (ids.has(id)) {
      violations.push(`duplicate property id ${quote(id)}`);
      return;
    }
    ids.add(id);
  };

  const memberName = (node: Node): string | undefined => {
    if (node.type !== "MemberExpression") {
      return undefined;
    }
    if (!node.computed) {
      return node.property.type === "Identifier"
        ? node.property.name
        : undefined;
    }
    return stringValue(node.property);
  };
  const isAssertionCallee = (node: Node): boolean =>
    (node.type === "Identifier" && assertions.has(node.name)) ||
    (node.type === "MemberExpression" &&
      node.object.type === "Identifier" &&
      assertionNamespaces.has(node.object.name) &&
      memberName(node) === ASSERT_PROPERTY);
  // `test`, `it` and every Bun form built on them: modifiers
  // (`test.skip`, `test.only.each`), conditional factories (`test.if(c)`,
  // `test.skipIf(c)`, `test.todoIf(c)`) and tables (`test.each(rows)`),
  // reached directly or through a `bun:test` namespace. A `test.each` title is
  // its template, placeholders included, and every row shares the one id.
  const isTestCallee = (node: Node): boolean => {
    if (node.type === "Identifier") {
      return tests.has(node.name);
    }
    if (node.type === "CallExpression") {
      return isTestCallee(node.callee);
    }
    if (node.type === "MemberExpression" && !node.computed) {
      if (
        node.object.type === "Identifier" &&
        testNamespaces.has(node.object.name)
      ) {
        return TEST_FUNCTIONS.has(memberName(node) ?? "");
      }
      return isTestCallee(node.object);
    }
    return false;
  };

  const visitChildren = (node: Node, title?: string): void => {
    for (const key of visitorKeys[node.type] ?? []) {
      const child: unknown = Reflect.get(node, key);
      if (Array.isArray(child)) {
        for (const item of child) {
          if (isNode(item)) {
            visit(item, title);
          }
        }
      } else if (isNode(child)) {
        visit(child, title);
      }
    }
  };

  // Fails closed: every reference to `assertProperty` must be a direct call
  // whose id and enclosing test title resolve to strings.
  const visit = (node: Node, title?: string): void => {
    if (
      node.type === "ImportDeclaration" ||
      TYPE_POSITION_NODES.has(node.type)
    ) {
      return;
    }
    const loadForm = dynamicLoadForm(node, loadsPropertyTesting);
    if (loadForm !== undefined) {
      violations.push(unsupportedLoad(loadForm));
    }
    if (node.type === "CallExpression") {
      if (isAssertionCallee(node.callee)) {
        checkAssertion(node.arguments.at(0), title);
        for (const argument of node.arguments.slice(1)) {
          visit(argument, title);
        }
        return;
      }
      if (isTestCallee(node.callee)) {
        const label = node.arguments.at(0);
        const testTitle = label === undefined ? undefined : stringValue(label);
        visit(node.callee, title);
        for (const argument of node.arguments) {
          visit(
            argument,
            argument.type === "ArrowFunctionExpression" ||
              argument.type === "FunctionExpression"
              ? testTitle
              : title,
          );
        }
        return;
      }
    }
    if (node.type === "Identifier") {
      if (assertions.has(node.name) || assertionNamespaces.has(node.name)) {
        violations.push(
          `cannot resolve a reference to ${quote(node.name)}; call ${ASSERT_PROPERTY} directly with a string id`,
        );
      }
      return;
    }
    if (node.type === "MemberExpression") {
      if (
        node.object.type === "Identifier" &&
        assertionNamespaces.has(node.object.name)
      ) {
        const name = memberName(node);
        if (name === undefined || name === ASSERT_PROPERTY) {
          violations.push(
            `cannot resolve a reference to ${quote(`${node.object.name}.${name ?? "[…]"}`)}; call ${ASSERT_PROPERTY} directly with a string id`,
          );
        }
      } else {
        visit(node.object, title);
      }
      // A static property name is not a reference to a local binding.
      if (node.computed) {
        visit(node.property, title);
      }
      return;
    }
    if (node.type === "Property") {
      if (node.computed) {
        visit(node.key, title);
      }
      visit(node.value, title);
      return;
    }
    visitChildren(node, title);
  };
  visit(parsed.program);
  if (violations.length > 0) {
    return Result.err(
      new PropertyTestConfigError(
        violations.map((violation) => `${file}: ${violation}`).join("\n"),
      ),
    );
  }
  return Result.ok(ids);
};

/**
 * Checks the property ids of the given repository-relative files, skipping
 * files outside the checked set and files that cannot load the package's
 * entry: they neither name its module specifier nor sit inside it.
 */
export const checkPropertyIdFiles = (
  root: string,
  files: Iterable<string>,
): PropertyTestConfigError[] => {
  const errors: PropertyTestConfigError[] = [];
  for (const file of files) {
    if (!isPropertyIdCheckedFile(file)) {
      continue;
    }
    const source = readFileSync(path.join(root, file), "utf-8");
    if (
      !file.startsWith(PROPERTY_TESTING_PACKAGE_DIR) &&
      !PROPERTY_TESTING_ENTRY_SPECIFIER_PART.test(source)
    ) {
      continue;
    }
    const result = readPropertyIds(file, source);
    if (result.isErr()) {
      errors.push(result.error);
    }
  }
  return errors;
};
