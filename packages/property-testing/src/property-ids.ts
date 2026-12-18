import { panic, Result } from "better-result";
import { readFileSync } from "node:fs";
import path from "node:path";
import {
  type BindingPattern,
  type BindingRestElement,
  type Node,
  type ParamPattern,
  parseSync,
  type TSModuleDeclaration,
  type TSTypeName,
  visitorKeys,
} from "oxc-parser";

import { PropertyTestConfigError } from "./property-test-config-error";

export const PROPERTY_ID_FILE_PATTERN =
  "{apps,packages,scripts}/**/*.test.{ts,tsx}";
const PROPERTY_ID_FILE_GLOB = new Bun.Glob(PROPERTY_ID_FILE_PATTERN);

// This package deliberately exercises invalid assertions and parser fixtures.
export const isPropertyIdCheckedFile = (file: string): boolean =>
  PROPERTY_ID_FILE_GLOB.match(file) &&
  !file.split("/").includes("node_modules") &&
  !file.startsWith("packages/property-testing/");

const literalValue = (node: Node): string | undefined => {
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
const bindingCounts = (program: Node): Map<string, number> => {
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
  const assertions = new Set<string>();
  const tests = new Set<string>();
  for (const statement of parsed.program.body) {
    if (statement.type !== "ImportDeclaration") {
      continue;
    }
    for (const binding of statement.specifiers) {
      if (binding.type !== "ImportSpecifier") {
        continue;
      }
      const name =
        binding.imported.type === "Identifier"
          ? binding.imported.name
          : binding.imported.value;
      if (
        statement.source.value === "@stll/property-testing" &&
        name === "assertProperty"
      ) {
        assertions.add(binding.local.name);
      }
      if (
        statement.source.value === "bun:test" &&
        (name === "test" || name === "it")
      ) {
        tests.add(binding.local.name);
      }
    }
  }
  // A title or id may name a module-level `const` string, shared by both,
  // when no other binding anywhere in the file reuses that name.
  const counts = bindingCounts(parsed.program);
  const constants = new Map<string, string>();
  for (const statement of parsed.program.body) {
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
  const stringValue = (node: Node): string | undefined =>
    node.type === "Identifier" ? constants.get(node.name) : literalValue(node);

  const ids = new Set<string>();
  const violations: string[] = [];

  const checkAssertion = (argument: Node | undefined, title?: string): void => {
    const id = argument === undefined ? undefined : stringValue(argument);
    if (id === undefined) {
      violations.push(
        title === undefined
          ? "property id must be a string constant inside a test with a constant title"
          : `property id must be the string constant ${quote(title)} (its enclosing test title)`,
      );
      return;
    }
    if (title === undefined) {
      violations.push(
        `property id ${quote(id)} has no enclosing test with a constant title`,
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

  const visit = (node: Node, title?: string): void => {
    if (node.type === "CallExpression") {
      const callee = node.callee;
      const argument = node.arguments.at(0);
      if (callee.type === "Identifier" && assertions.has(callee.name)) {
        checkAssertion(argument, title);
      }
      // `test.each(table)(title, callback)`: the title is the table's, with
      // its placeholders, and every case shares the property's one id.
      let eachTable: Node | undefined =
        callee.type === "CallExpression" &&
        callee.callee.type === "MemberExpression" &&
        !callee.callee.computed &&
        callee.callee.property.type === "Identifier" &&
        callee.callee.property.name === "each"
          ? callee.callee.object
          : undefined;
      // `test.skip.each`, `test.only.each`: the modifiers sit between.
      while (eachTable?.type === "MemberExpression" && !eachTable.computed) {
        eachTable = eachTable.object;
      }
      const testCallee =
        eachTable ??
        (callee.type === "MemberExpression" && !callee.computed
          ? callee.object
          : callee);
      if (testCallee.type === "Identifier" && tests.has(testCallee.name)) {
        const callback = node.arguments.at(1);
        if (
          callback !== undefined &&
          (callback.type === "ArrowFunctionExpression" ||
            callback.type === "FunctionExpression") &&
          callback.body !== null
        ) {
          visit(
            callback.body,
            argument === undefined ? undefined : stringValue(argument),
          );
          return;
        }
      }
    }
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
 * files outside the checked set and files that never call `assertProperty`.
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
    if (!source.includes("assertProperty")) {
      continue;
    }
    const result = readPropertyIds(file, source);
    if (result.isErr()) {
      errors.push(result.error);
    }
  }
  return errors;
};
