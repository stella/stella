import { panic } from "better-result";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import { pushEach } from "@stll/collections";
import {
  type Expression,
  identifierKeyName,
  type ModuleExportName,
  type Node,
  type ObjectExpression,
  type ObjectProperty,
  type ObjectPropertyKind,
  type ParsedSource,
  parseSource,
  walk,
} from "@stll/scripts/src/syntax-tree";

import { canonicalModuleId } from "../../../../.oxlint-plugins/module-id.ts";
import { VERIFICATION_MODEL_TASK } from "../../src/lib/lists/verification/model-call";
import { REPO_ROOT } from "./enumerate-safe-handlers";

type ConditionalOperation = {
  file: string;
  line: number;
  checker: NonNullable<ReturnType<typeof checkerName>>;
  metering: unknown;
};

const checkerName = (value: string) => {
  switch (value) {
    case "authorizeHandlerUsage":
    case "authorizeHandlerUsageLane":
    case "authorizeHandlerRunSize":
      return value;
    default:
      return undefined;
  }
};

const CHECKER_MODULE = "apps/api/src/lib/api-handlers";

/** Gives back the metering it was handed, or null when nothing can be spent. */
const METERING_WRAPPER = "ownedActionMetering";

type ResolveCheckerModuleExportOptions = {
  moduleId: string;
  exportedName: string;
  sources: Map<string, ParsedSource | undefined>;
  visited?: Set<string>;
};

const moduleExportName = (name: ModuleExportName) =>
  name.type === "Literal" ? name.value : name.name;

/** The name the checker module exports this under, followed through re-exports. */
const resolveCheckerModuleExport = ({
  moduleId,
  exportedName,
  sources,
  visited = new Set<string>(),
}: ResolveCheckerModuleExportOptions): string | undefined => {
  if (moduleId === CHECKER_MODULE) {
    return exportedName;
  }
  const visitKey = `${moduleId}:${exportedName}`;
  if (visited.has(visitKey)) {
    return undefined;
  }
  visited.add(visitKey);
  const moduleFile = `${moduleId}.ts`;
  if (!sources.has(moduleFile)) {
    const absoluteModuleFile = path.join(REPO_ROOT, moduleFile);
    sources.set(
      moduleFile,
      existsSync(absoluteModuleFile)
        ? parseSource(moduleFile, readFileSync(absoluteModuleFile, "utf-8"))
        : undefined,
    );
  }
  const source = sources.get(moduleFile);
  if (source === undefined) {
    return undefined;
  }
  for (const statement of source.program.body) {
    if (
      statement.type !== "ExportNamedDeclaration" ||
      statement.source === null
    ) {
      continue;
    }
    for (const element of statement.specifiers) {
      if (moduleExportName(element.exported) !== exportedName) {
        continue;
      }
      return resolveCheckerModuleExport({
        moduleId: canonicalModuleId(statement.source.value, moduleFile),
        exportedName: moduleExportName(element.local),
        sources,
        visited,
      });
    }
  }
  return undefined;
};

// A `name: value` entry; shorthand, method, accessor and spread entries are not.
const isPropertyAssignment = (
  property: ObjectPropertyKind,
): property is ObjectProperty =>
  property.type === "Property" &&
  property.kind === "init" &&
  !property.method &&
  !property.shorthand;

const propertyNameText = (text: string, property: ObjectProperty) => {
  const name = text.slice(property.key.start, property.key.end);
  return property.computed ? `[${name}]` : name;
};

/** What a scope declares outside its statements. */
const scopeHead = (scope: Node): Node[] => {
  if (
    scope.type === "FunctionDeclaration" ||
    scope.type === "FunctionExpression" ||
    scope.type === "ArrowFunctionExpression"
  ) {
    return scope.params;
  }
  if (scope.type === "CatchClause") {
    return scope.param === null ? [] : [scope.param];
  }
  if (scope.type === "ForStatement") {
    return scope.init === null ? [] : [scope.init];
  }
  return scope.type === "ForInStatement" || scope.type === "ForOfStatement"
    ? [scope.left]
    : [];
};

const scopeStatements = (scope: Node): Node[] => {
  if (scope.type === "Program" || scope.type === "BlockStatement") {
    return scope.body;
  }
  return scope.type === "SwitchStatement"
    ? scope.cases.flatMap(({ consequent }) => consequent)
    : [];
};

const mentions = (root: Node, name: string) => {
  let found = false;
  walk(root, (node) => {
    found ||= node.type === "Identifier" && node.name === name;
  });
  return found;
};

type ResolvedConstant = { value: Expression; ancestors: readonly Node[] };

/**
 * The value of the plain `const` a name stands for, with the scopes that value
 * is written in. The nearest declaration decides: a parameter, a `let` or a
 * destructured binding has no value to read here.
 */
const resolveConstant = (
  name: string,
  ancestors: readonly Node[],
): ResolvedConstant | undefined => {
  for (const [index, scope] of [...ancestors.entries()].toReversed()) {
    for (const statement of scopeStatements(scope)) {
      if (statement.type !== "VariableDeclaration") {
        continue;
      }
      const declaration = statement.declarations.find(({ id }) =>
        mentions(id, name),
      );
      if (declaration === undefined) {
        continue;
      }
      return statement.kind === "const" &&
        declaration.id.type === "Identifier" &&
        declaration.init !== null
        ? { value: declaration.init, ancestors: ancestors.slice(0, index + 1) }
        : undefined;
    }
    if (scopeHead(scope).some((node) => mentions(node, name))) {
      return undefined;
    }
  }
  return undefined;
};

type MeteringReaderOptions = {
  file: string;
  text: string;
  calledExport: (callee: Expression) => string | undefined;
};

/** Reads the metering a checked call is handed; one it cannot read is refused. */
const meteringReader = ({
  file,
  text,
  calledExport,
}: MeteringReaderOptions) => {
  const readField = (
    input: ObjectExpression,
    ancestors: readonly Node[],
  ): unknown => {
    // Shorthand names a binding, so its value is read like a written-out one.
    const metering = input.properties.find(
      (property): property is ObjectProperty =>
        property.type === "Property" &&
        property.kind === "init" &&
        !property.method &&
        identifierKeyName(property) === "metering",
    );
    if (metering === undefined) {
      return panic(`Admission census lacks metering at ${file}`);
    }
    return readValue(metering.value, ancestors);
  };

  const readValue = (node: Expression, ancestors: readonly Node[]): unknown => {
    if (
      node.type === "Literal" &&
      (typeof node.value === "string" || typeof node.value === "boolean")
    ) {
      return node.value;
    }
    // `satisfies` checks the value and leaves it as written.
    if (node.type === "TSSatisfiesExpression") {
      return readValue(node.expression, ancestors);
    }
    if (node.type === "ConditionalExpression") {
      return readValue(node.consequent, ancestors);
    }
    if (node.type === "ObjectExpression") {
      return Object.fromEntries(
        node.properties.map((property) => {
          if (!isPropertyAssignment(property)) {
            return panic("Admission census requires explicit metering fields");
          }
          return [
            propertyNameText(text, property),
            readValue(property.value, ancestors),
          ];
        }),
      );
    }
    if (node.type === "Identifier") {
      if (node.name === "VERIFICATION_MODEL_TASK") {
        return VERIFICATION_MODEL_TASK;
      }
      const constant = resolveConstant(node.name, ancestors);
      if (constant !== undefined) {
        return readValue(constant.value, constant.ancestors);
      }
    }
    if (
      node.type === "CallExpression" &&
      calledExport(node.callee) === METERING_WRAPPER
    ) {
      const input = node.arguments.at(0);
      if (input?.type === "ObjectExpression") {
        return readField(input, ancestors);
      }
    }
    return panic(
      `Admission census cannot resolve ${text.slice(node.start, node.end)}`,
    );
  };

  return readField;
};

type EnumerateConditionalOperationsOptions = { file: string; text: string };

export const enumerateConditionalOperations = ({
  file,
  text,
}: EnumerateConditionalOperationsOptions): ConditionalOperation[] =>
  enumerateWithSources({ file, text, sources: new Map() });

type EnumerateWithSourcesOptions = EnumerateConditionalOperationsOptions & {
  sources: Map<string, ParsedSource | undefined>;
};

const enumerateWithSources = ({
  file,
  text,
  sources,
}: EnumerateWithSourcesOptions): ConditionalOperation[] => {
  const operations: ConditionalOperation[] = [];
  const source = parseSource(file, text);
  // Local names of the checker module's exports.
  const aliases = new Map<string, string>();
  const namespaces = new Map<string, string>();
  for (const statement of source.program.body) {
    if (statement.type !== "ImportDeclaration") {
      continue;
    }
    const moduleId = canonicalModuleId(statement.source.value, file);
    for (const binding of statement.specifiers) {
      if (binding.type === "ImportNamespaceSpecifier") {
        namespaces.set(binding.local.name, moduleId);
      }
      if (binding.type === "ImportSpecifier") {
        const exported = resolveCheckerModuleExport({
          moduleId,
          exportedName: moduleExportName(binding.imported),
          sources,
        });
        if (exported !== undefined) {
          aliases.set(binding.local.name, exported);
        }
      }
    }
  }
  // Handler factories retain the real checker as an injectable default.
  walk(source.program, (node, ancestors) => {
    const parent = ancestors.at(-1);
    if (
      node.type === "AssignmentPattern" &&
      // A destructured binding's default, not a parameter's.
      (parent?.type === "ArrayPattern" ||
        (parent?.type === "Property" &&
          ancestors.at(-2)?.type === "ObjectPattern")) &&
      node.left.type === "Identifier" &&
      node.right.type === "Identifier"
    ) {
      const exported = aliases.get(node.right.name);
      if (exported !== undefined) {
        aliases.set(node.left.name, exported);
      }
    }
  });
  const calledExport = (callee: Expression) => {
    if (callee.type === "Identifier") {
      return aliases.get(callee.name);
    }
    if (
      callee.type !== "MemberExpression" ||
      callee.computed ||
      callee.object.type !== "Identifier" ||
      callee.property.type !== "Identifier"
    ) {
      return undefined;
    }
    const moduleId = namespaces.get(callee.object.name);
    return moduleId === undefined
      ? undefined
      : resolveCheckerModuleExport({
          moduleId,
          exportedName: callee.property.name,
          sources,
        });
  };
  const readMetering = meteringReader({ file, text, calledExport });
  walk(source.program, (node, ancestors) => {
    if (node.type !== "CallExpression") {
      return;
    }
    const exported = calledExport(node.callee);
    const checker = exported === undefined ? undefined : checkerName(exported);
    if (checker === undefined) {
      return;
    }
    const input = node.arguments.at(0);
    if (input?.type !== "ObjectExpression") {
      panic(`Admission census requires an explicit input at ${file}`);
    }
    operations.push({
      file,
      line: source.locate(node.start).line,
      checker,
      metering: readMetering(input, ancestors),
    });
  });
  return operations;
};

export const discoverConditionalOperations = async (): Promise<
  ConditionalOperation[]
> => {
  const operations: ConditionalOperation[] = [];
  // Imported modules recur across symbols and owners. Cache only their parsed
  // syntax for this census; resolution and operation collection still run anew.
  const sources = new Map<string, ParsedSource | undefined>();
  for await (const file of new Bun.Glob("apps/api/src/**/*.ts").scan({
    cwd: REPO_ROOT,
  })) {
    if (file.includes("/tests/") || file.endsWith(".test.ts")) {
      continue;
    }
    const text = await Bun.file(path.join(REPO_ROOT, file)).text();
    pushEach(operations, enumerateWithSources({ file, text, sources }));
  }
  return operations;
};
