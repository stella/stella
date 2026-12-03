import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript6";

import { RESOURCE_MUTATION_ID_HEADER } from "@stll/api-contract";
import { compareCodeUnit } from "@stll/collation";
import {
  SOURCE_TREE_SCAN_TIMEOUT_MS,
  sourceFileIndex,
} from "@stll/scripts/src/source-file-index";

import { capabilityRequest } from "@/lib/capabilities/capability-request";
import type { CapabilityRequest } from "@/lib/capabilities/capability-request";
import { REPLAY_CAPABLE_ROUTES } from "@/lib/idempotency/replay-routes.gen";

import {
  createRouteInventory,
  liveCreateRouteRows,
} from "../../tests/helpers/idempotent-create-route-census";

const sourceRoot = path.resolve(import.meta.dirname, "..");
type ParseOptions = { file: string; text: string };
const parse = ({ file, text }: ParseOptions) =>
  ts.createSourceFile(
    file,
    text,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
const walk = (node: ts.Node, visit: (node: ts.Node) => void) => {
  visit(node);
  ts.forEachChild(node, (child) => walk(child, visit));
};
// Parsed nodes have parents up to the SourceFile; its typed parent is not
// optional even though it is absent at runtime.
const ancestorsOf = (node: ts.Node) => {
  const ancestors = [node];
  let ancestor = node;
  while (!ts.isSourceFile(ancestor)) {
    ancestor = ancestor.parent;
    ancestors.push(ancestor);
  }
  return ancestors;
};

type ClientEnvironment = {
  declarations: Map<string, ts.Expression>;
  roots: ReadonlyMap<string, readonly string[]>;
};

type ClientPathOptions = {
  node: ts.Expression;
  environment: ClientEnvironment;
  seen?: Set<string>;
};
const clientPath = ({
  node,
  environment,
  seen = new Set<string>(),
}: ClientPathOptions): readonly string[] | undefined => {
  if (
    ts.isParenthesizedExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isSatisfiesExpression(node)
  ) {
    return clientPath({ node: node.expression, environment, seen });
  }
  if (ts.isIdentifier(node)) {
    if (seen.has(node.text)) {
      return undefined;
    }
    const declaration = environment.declarations.get(node.text);
    if (declaration) {
      seen.add(node.text);
      return clientPath({ node: declaration, environment, seen });
    }
    return environment.roots.get(node.text);
  }
  if (ts.isArrowFunction(node)) {
    if (!ts.isBlock(node.body)) {
      return clientPath({ node: node.body, environment, seen });
    }
    const returned = node.body.statements.find(
      ts.isReturnStatement,
    )?.expression;
    return returned
      ? clientPath({ node: returned, environment, seen })
      : undefined;
  }
  if (ts.isPropertyAccessExpression(node)) {
    const parent = clientPath({ node: node.expression, environment, seen });
    return parent ? [...parent, node.name.text] : undefined;
  }
  if (ts.isElementAccessExpression(node)) {
    const parent = clientPath({ node: node.expression, environment, seen });
    return parent
      ? [
          ...parent,
          ts.isStringLiteral(node.argumentExpression)
            ? node.argumentExpression.text
            : "*",
        ]
      : undefined;
  }
  if (!ts.isCallExpression(node)) {
    return undefined;
  }
  if (
    ts.isIdentifier(node.expression) &&
    node.expression.text === "createApiClient"
  ) {
    return [];
  }
  const parent = clientPath({ node: node.expression, environment, seen });
  if (!parent) {
    return undefined;
  }
  if (
    ts.isIdentifier(node.expression) &&
    environment.declarations.get(node.expression.text)?.kind ===
      ts.SyntaxKind.ArrowFunction
  ) {
    return parent;
  }
  let args = node.arguments.at(0);
  const argumentAliases = new Set<string>();
  while (args) {
    if (
      ts.isParenthesizedExpression(args) ||
      ts.isAsExpression(args) ||
      ts.isSatisfiesExpression(args)
    ) {
      args = args.expression;
      continue;
    }
    if (!ts.isIdentifier(args)) {
      break;
    }
    if (argumentAliases.has(args.text)) {
      return undefined;
    }
    argumentAliases.add(args.text);
    args = environment.declarations.get(args.text);
  }
  if (!args || !ts.isObjectLiteralExpression(args)) {
    return undefined;
  }
  return [...parent, ...args.properties.map(() => "*")];
};

const declarationsIn = (tree: ts.SourceFile) => {
  const declarations = new Map<string, ts.Expression>();
  walk(tree, (node) => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer
    ) {
      declarations.set(node.name.text, node.initializer);
    }
  });
  return declarations;
};

// Client entry paths come from the same native client exports used by the UI.
const clientRoots = () => {
  const tree = parse({
    file: "api.ts",
    text: readFileSync(path.join(sourceRoot, "lib/api.ts"), "utf-8"),
  });
  const declarations = declarationsIn(tree);
  const roots = new Map<string, readonly string[]>();
  for (const [name, expression] of declarations) {
    const route = clientPath({
      node: expression,
      environment: { declarations, roots: new Map() },
    });
    if (route) {
      roots.set(name, route.at(0) === "v1" ? route.slice(1) : route);
    }
  }
  return roots;
};

type ReplayHeaderLineage = "owned" | "absent" | "untrusted";
type HeaderProjection = {
  keys: Map<string, ReplayHeaderLineage>;
  provenance: "known" | "untrusted";
};
type RequestHeaderLineage = {
  headers?: ReplayHeaderLineage;
  fetch?: ReplayHeaderLineage;
};
const capabilityLineage = {
  headers: new Headers(capabilityRequest("client-invoices.create").headers).has(
    "Idempotency-Key",
  )
    ? "untrusted"
    : "absent",
} as const satisfies Record<keyof CapabilityRequest, ReplayHeaderLineage>;
// Header-name constants a call may use as a computed key. Their values come
// from the contract itself, so a computed key resolves to the name it sends.
const CONTRACT_HEADER_NAMES: ReadonlyMap<string, string> = new Map([
  ["RESOURCE_MUTATION_ID_HEADER", RESOURCE_MUTATION_ID_HEADER],
]);
const CONTRACT_MODULE = "@stll/api-contract";

/** Local names bound to a known contract header constant by this file's imports. */
const contractHeaderImports = (tree: ts.SourceFile) => {
  const imported = new Map<string, string>();
  for (const statement of tree.statements) {
    if (
      !ts.isImportDeclaration(statement) ||
      !ts.isStringLiteral(statement.moduleSpecifier) ||
      statement.moduleSpecifier.text !== CONTRACT_MODULE
    ) {
      continue;
    }
    const bindings = statement.importClause?.namedBindings;
    if (bindings === undefined || !ts.isNamedImports(bindings)) {
      continue;
    }
    for (const element of bindings.elements) {
      const value = CONTRACT_HEADER_NAMES.get(
        (element.propertyName ?? element.name).text,
      );
      if (value !== undefined) {
        imported.set(element.name.text, value);
      }
    }
  }
  return imported;
};

const propertyName = (
  name: ts.PropertyName,
  contractHeaders: ReadonlyMap<string, string> = new Map(),
): string | undefined => {
  if (
    ts.isIdentifier(name) ||
    ts.isStringLiteralLike(name) ||
    ts.isNumericLiteral(name)
  ) {
    return name.text;
  }
  if (!ts.isComputedPropertyName(name)) {
    return undefined;
  }
  if (ts.isStringLiteralLike(name.expression)) {
    return name.expression.text;
  }
  return ts.isIdentifier(name.expression)
    ? contractHeaders.get(name.expression.text)
    : undefined;
};

type CreateMutationViolationsOptions = {
  file: string;
  text: string;
  creates: ReadonlySet<string>;
  allCreates?: ReadonlySet<string>;
  roots?: ReadonlyMap<string, readonly string[]>;
};
const createMutationViolations = ({
  file,
  text,
  creates,
  allCreates = creates,
  roots = new Map([["api", []]]),
}: CreateMutationViolationsOptions) => {
  const tree = parse({ file, text });
  const contractHeaders = contractHeaderImports(tree);
  const environment = {
    declarations: declarationsIn(tree),
    roots: new Map(roots),
  };
  const scopedDeclarations = new Map<ts.Node, Map<string, ts.Expression>>();
  walk(tree, (node) => {
    if (
      !ts.isVariableDeclaration(node) ||
      !ts.isIdentifier(node.name) ||
      !node.initializer
    ) {
      return;
    }
    let scope: ts.Node = node;
    while (!ts.isBlock(scope) && !ts.isSourceFile(scope)) {
      scope = scope.parent;
    }
    let declarations = scopedDeclarations.get(scope);
    if (!declarations) {
      declarations = new Map();
      scopedDeclarations.set(scope, declarations);
    }
    declarations.set(node.name.text, node.initializer);
  });
  const declarationsAt = (node: ts.Node) => {
    const scopes: Map<string, ts.Expression>[] = [];
    for (const ancestor of ancestorsOf(node)) {
      const declarations = scopedDeclarations.get(ancestor);
      if (declarations) {
        scopes.push(declarations);
      }
    }
    const declarations = new Map<string, ts.Expression>();
    for (const scope of scopes.toReversed()) {
      for (const [name, initializer] of scope) {
        declarations.set(name, initializer);
      }
    }
    return declarations;
  };
  const factories = new Map<
    string,
    "submit" | "mutation" | "intent" | "category"
  >();
  const requestTypes = new Set<string>();
  const capabilityInvokers = new Set<string>();
  const derivedRequests = new Set<string>();
  const typeAliases = new Map<string, ts.TypeNode>();
  type ModuleOwnerOptions = { module: string; owner: string };
  const isModule = ({ module, owner }: ModuleOwnerOptions) => {
    if (module.startsWith("@/")) {
      return (
        path.resolve(sourceRoot, module.slice(2)) ===
        path.resolve(sourceRoot, owner)
      );
    }
    if (module.startsWith(".")) {
      return (
        path.resolve(sourceRoot, path.dirname(file), module) ===
        path.resolve(sourceRoot, owner)
      );
    }
    return false;
  };
  for (const statement of tree.statements) {
    if (ts.isTypeAliasDeclaration(statement)) {
      typeAliases.set(statement.name.text, statement.type);
    }
    if (
      !ts.isImportDeclaration(statement) ||
      !ts.isStringLiteral(statement.moduleSpecifier)
    ) {
      continue;
    }
    const bindings = statement.importClause?.namedBindings;
    if (!bindings || !ts.isNamedImports(bindings)) {
      continue;
    }
    const module = statement.moduleSpecifier.text;
    for (const binding of bindings.elements) {
      const name = (binding.propertyName ?? binding.name).text;
      if (
        isModule({ module, owner: "lib/capabilities/capability-request" }) &&
        name === "invokeCapability"
      ) {
        capabilityInvokers.add(binding.name.text);
      }

      if (
        isModule({
          module,
          owner: "routes/knowledge/-components/category-sidebar",
        }) &&
        name === "useCategoryOps"
      ) {
        factories.set(binding.name.text, "category");
      }
      if (
        isModule({ module, owner: "lib/idempotency/idempotent-subrequest" }) &&
        name === "deriveIdempotentRequest"
      ) {
        derivedRequests.add(binding.name.text);
      }
      const root = roots.get(name);
      if (isModule({ module, owner: "lib/api" }) && root) {
        environment.roots.set(binding.name.text, root);
      }
      if (
        isModule({
          module,
          owner: "lib/idempotency/idempotent-submit.logic",
        }) &&
        name === "createSubmitIntent"
      ) {
        factories.set(binding.name.text, "intent");
      }
      if (
        isModule({ module, owner: "lib/idempotency/use-idempotent-submit" })
      ) {
        if (name === "useIdempotentSubmit") {
          factories.set(binding.name.text, "submit");
        }
        if (name === "IdempotentRequest") {
          requestTypes.add(binding.name.text);
        }
      }
      if (
        (isModule({
          module,
          owner: "lib/idempotency/use-idempotent-mutation",
        }) &&
          name === "useIdempotentMutation") ||
        (isModule({
          module,
          owner:
            "routes/_protected.settings/organization/-hooks/use-settings-mutation",
        }) &&
          name === "useSettingsMutation") ||
        (isModule({
          module,
          owner: "lib/capabilities/use-capability-mutation",
        }) &&
          name === "useCapabilityMutation")
      ) {
        factories.set(binding.name.text, "mutation");
      }
    }
  }
  const parameterBindingType = (
    parameter: ts.ParameterDeclaration,
    name: string,
  ) => {
    if (ts.isIdentifier(parameter.name)) {
      return parameter.name.text === name ? parameter.type : undefined;
    }
    if (!ts.isObjectBindingPattern(parameter.name) || !parameter.type) {
      return undefined;
    }
    const binding = parameter.name.elements.find(
      (entry) => ts.isIdentifier(entry.name) && entry.name.text === name,
    );
    if (!binding) {
      return undefined;
    }
    const type =
      ts.isTypeReferenceNode(parameter.type) &&
      ts.isIdentifier(parameter.type.typeName)
        ? typeAliases.get(parameter.type.typeName.text)
        : parameter.type;
    if (!type || !ts.isTypeLiteralNode(type)) {
      return undefined;
    }
    const key = (binding.propertyName ?? binding.name).getText(tree);
    return type.members.find(
      (entry): entry is ts.PropertySignature =>
        ts.isPropertySignature(entry) &&
        ts.isIdentifier(entry.name) &&
        entry.name.text === key,
    )?.type;
  };
  const ownedSubmitCall = (
    node: ts.Node,
    method: "run" | "prepare" = "run",
  ): boolean => {
    if (
      !ts.isCallExpression(node) ||
      !ts.isPropertyAccessExpression(node.expression) ||
      node.expression.name.text !== method ||
      !ts.isIdentifier(node.expression.expression)
    ) {
      return false;
    }
    const name = node.expression.expression.text;
    for (const ancestor of ancestorsOf(node)) {
      const receiver = scopedDeclarations.get(ancestor)?.get(name);
      if (receiver) {
        return (
          ts.isCallExpression(receiver) &&
          ts.isIdentifier(receiver.expression) &&
          factories.get(receiver.expression.text) === "submit"
        );
      }
      if (
        ts.isArrowFunction(ancestor) ||
        ts.isFunctionExpression(ancestor) ||
        ts.isFunctionDeclaration(ancestor)
      ) {
        for (const parameter of ancestor.parameters) {
          const shadowsOwner = ts.isIdentifier(parameter.name)
            ? parameter.name.text === name
            : ts.isObjectBindingPattern(parameter.name) &&
              parameter.name.elements.some(
                (binding) =>
                  ts.isIdentifier(binding.name) && binding.name.text === name,
              );
          if (!shadowsOwner) {
            continue;
          }
          const type = parameterBindingType(parameter, name);
          if (
            !type ||
            !ts.isTypeReferenceNode(type) ||
            !ts.isIdentifier(type.typeName) ||
            type.typeName.text !== "ReturnType"
          ) {
            return false;
          }
          const query = type.typeArguments?.at(0);
          if (
            query &&
            ts.isTypeQueryNode(query) &&
            ts.isIdentifier(query.exprName) &&
            factories.get(query.exprName.text) === "submit"
          ) {
            return true;
          }
          return false;
        }
      }
    }
    return false;
  };
  const ownedCallback = (
    node: ts.ArrowFunction | ts.FunctionExpression,
  ): boolean => {
    const assignment = node.parent;
    if (
      !ts.isPropertyAssignment(assignment) ||
      !ts.isIdentifier(assignment.name) ||
      !ts.isObjectLiteralExpression(assignment.parent)
    ) {
      return false;
    }
    const call = assignment.parent.parent;
    if (!ts.isCallExpression(call)) {
      return false;
    }
    if (assignment.name.text === "send") {
      return ownedSubmitCall(call);
    }
    if (!ts.isIdentifier(call.expression)) {
      return false;
    }
    const factory = factories.get(call.expression.text);
    return (
      (assignment.name.text === "mutationFn" && factory === "mutation") ||
      (assignment.name.text === "create" && factory === "category")
    );
  };
  const requestType = (type: ts.TypeNode | undefined): boolean =>
    type !== undefined &&
    ts.isTypeReferenceNode(type) &&
    ts.isIdentifier(type.typeName) &&
    requestTypes.has(type.typeName.text);
  const parameterOwns = (
    parameter: ts.ParameterDeclaration,
    name: string,
  ): boolean => requestType(parameterBindingType(parameter, name));
  const requestIdentifier = (name: string, node: ts.Node): boolean => {
    for (const ancestor of ancestorsOf(node)) {
      const initializer = scopedDeclarations.get(ancestor)?.get(name);
      if (initializer) {
        if (ownedSubmitCall(initializer, "prepare")) {
          return true;
        }
        if (
          !ts.isCallExpression(initializer) ||
          !ts.isPropertyAccessExpression(initializer.expression) ||
          initializer.expression.name.text !== "request" ||
          !ts.isIdentifier(initializer.expression.expression)
        ) {
          return false;
        }
        const intent = declarationsAt(initializer).get(
          initializer.expression.expression.text,
        );
        return (
          intent !== undefined &&
          ts.isCallExpression(intent) &&
          ts.isIdentifier(intent.expression) &&
          factories.get(intent.expression.text) === "intent"
        );
      }
      if (
        ts.isArrowFunction(ancestor) ||
        ts.isFunctionExpression(ancestor) ||
        ts.isFunctionDeclaration(ancestor)
      ) {
        const parameter = ancestor.parameters.find((entry) =>
          ts.isIdentifier(entry.name)
            ? entry.name.text === name
            : ts.isObjectBindingPattern(entry.name) &&
              entry.name.elements.some(
                (binding) =>
                  ts.isIdentifier(binding.name) && binding.name.text === name,
              ),
        );
        if (parameter) {
          if (parameterOwns(parameter, name)) {
            return true;
          }
          return (
            ancestor.parameters.at(1) === parameter &&
            !ts.isFunctionDeclaration(ancestor) &&
            ownedCallback(ancestor)
          );
        }
      }
    }
    return false;
  };
  const capabilityIdentifier = (name: string, node: ts.Node): boolean => {
    for (const ancestor of ancestorsOf(node)) {
      if (scopedDeclarations.get(ancestor)?.has(name)) {
        return false;
      }
      if (
        !ts.isArrowFunction(ancestor) &&
        !ts.isFunctionExpression(ancestor) &&
        !ts.isFunctionDeclaration(ancestor)
      ) {
        continue;
      }
      const parameter = ancestor.parameters.find(
        (entry) => ts.isIdentifier(entry.name) && entry.name.text === name,
      );
      if (parameter === undefined) {
        continue;
      }
      const call = ancestor.parent;
      return (
        ancestor.parameters.at(0) === parameter &&
        ts.isCallExpression(call) &&
        call.arguments.at(1) === ancestor &&
        ts.isIdentifier(call.expression) &&
        capabilityInvokers.has(call.expression.text)
      );
    }
    return false;
  };
  const headerValueLineage = (
    node: ts.Expression,
    at: ts.Node,
  ): ReplayHeaderLineage => {
    if (
      !ts.isElementAccessExpression(node) ||
      !ts.isStringLiteralLike(node.argumentExpression) ||
      node.argumentExpression.text !== "Idempotency-Key" ||
      !ts.isPropertyAccessExpression(node.expression) ||
      node.expression.name.text !== "headers"
    ) {
      return "untrusted";
    }
    const projection = projectHeaders(node.expression, at);
    return projection.provenance === "known" &&
      projection.keys.get("Idempotency-Key") === "owned"
      ? "owned"
      : "untrusted";
  };
  const projectHeaders = (
    node: ts.Expression,
    at: ts.Node,
  ): HeaderProjection => {
    if (
      ts.isPropertyAccessExpression(node) &&
      node.name.text === "headers" &&
      ownedSubmitCall(node.expression, "prepare")
    ) {
      return {
        keys: new Map([["Idempotency-Key", "owned"]]),
        provenance: "known",
      };
    }
    if (
      ts.isPropertyAccessExpression(node) &&
      node.name.text === "headers" &&
      ts.isIdentifier(node.expression)
    ) {
      if (requestIdentifier(node.expression.text, at)) {
        return {
          keys: new Map([["Idempotency-Key", "owned"]]),
          provenance: "known",
        };
      }
      if (
        capabilityIdentifier(node.expression.text, at) &&
        capabilityLineage.headers === "absent"
      ) {
        return { keys: new Map(), provenance: "known" };
      }
    }
    if (!ts.isObjectLiteralExpression(node)) {
      return { keys: new Map(), provenance: "untrusted" };
    }
    // Headers ignore case; object spreads preserve exact key insertion order,
    // including when a duplicate property updates an earlier key in place.
    const keys = new Map<string, ReplayHeaderLineage>();
    let unknownSpread = false;
    for (const entry of node.properties) {
      if (ts.isSpreadAssignment(entry)) {
        const spread = projectHeaders(entry.expression, at);
        if (spread.provenance === "untrusted") {
          unknownSpread = true;
        }
        for (const [name, value] of spread.keys) {
          keys.set(name, value);
        }
        continue;
      }
      const name = propertyName(entry.name, contractHeaders);
      if (name === undefined) {
        unknownSpread = true;
      } else if (name.toLowerCase() === "idempotency-key") {
        keys.set(
          name,
          ts.isPropertyAssignment(entry)
            ? headerValueLineage(entry.initializer, at)
            : "untrusted",
        );
      }
    }
    return { keys, provenance: unknownSpread ? "untrusted" : "known" };
  };
  const headersLineage = (
    node: ts.Expression,
    at: ts.Node,
  ): ReplayHeaderLineage => {
    const projection = projectHeaders(node, at);
    return projection.provenance === "untrusted"
      ? "untrusted"
      : ([...projection.keys.values()].at(-1) ?? "absent");
  };
  const optionsLineage = (
    node: ts.Expression | undefined,
    at: ts.Node,
  ): RequestHeaderLineage => {
    if (node === undefined) {
      return {};
    }
    if (
      ts.isAwaitExpression(node) ||
      ts.isParenthesizedExpression(node) ||
      ts.isAsExpression(node) ||
      ts.isSatisfiesExpression(node)
    ) {
      return optionsLineage(node.expression, at);
    }
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      derivedRequests.has(node.expression.text)
    ) {
      return optionsLineage(node.arguments.at(0), at);
    }
    if (ts.isIdentifier(node)) {
      if (requestIdentifier(node.text, at)) {
        return { headers: "owned" };
      }
      if (capabilityIdentifier(node.text, at)) {
        return capabilityLineage;
      }
      return { headers: "untrusted", fetch: "untrusted" };
    }
    if (!ts.isObjectLiteralExpression(node)) {
      return { headers: "untrusted", fetch: "untrusted" };
    }
    const lineage: RequestHeaderLineage = {};
    for (const entry of node.properties) {
      if (ts.isSpreadAssignment(entry)) {
        const spread = optionsLineage(entry.expression, at);
        if (spread.headers !== undefined) {
          lineage.headers = spread.headers;
        }
        if (spread.fetch !== undefined) {
          lineage.fetch = spread.fetch;
        }
        continue;
      }
      const name = propertyName(entry.name, contractHeaders);
      if (name === undefined) {
        lineage.headers = "untrusted";
        lineage.fetch = "untrusted";
        continue;
      }
      if (name === "headers") {
        lineage.headers = ts.isPropertyAssignment(entry)
          ? headersLineage(entry.initializer, at)
          : "untrusted";
      }
      if (name === "fetch") {
        lineage.fetch = ts.isPropertyAssignment(entry)
          ? (optionsLineage(entry.initializer, at).headers ?? "absent")
          : "untrusted";
      }
    }
    return lineage;
  };
  const requestOptions = (
    node: ts.Expression | undefined,
    at: ts.Node,
  ): boolean => {
    const lineage = optionsLineage(node, at);
    // The native API client applies outer headers after fetch.headers.
    return (
      (lineage.headers === undefined || lineage.headers === "absent"
        ? lineage.fetch
        : lineage.headers) === "owned"
    );
  };
  const violations: string[] = [];
  let createCalls = 0;
  walk(tree, (node) => {
    if (
      !ts.isPropertyAccessExpression(node) ||
      (node.name.text !== "put" && node.name.text !== "post")
    ) {
      return;
    }
    for (const ancestor of ancestorsOf(node.parent)) {
      if (ts.isTypeNode(ancestor)) {
        return;
      }
    }
    const route = clientPath({
      node: node.expression,
      environment: {
        declarations: declarationsAt(node),
        roots: environment.roots,
      },
    });
    if (!route || !allCreates.has(`${node.name.text}:${route.join("/")}`)) {
      return;
    }
    createCalls += 1;
    if (!creates.has(`${node.name.text}:${route.join("/")}`)) {
      return;
    }
    const call = node.parent;
    let protectedCall =
      ts.isCallExpression(call) &&
      call.expression === node &&
      requestOptions(call.arguments.at(1), node);
    if (
      ts.isPropertyAssignment(call) &&
      ts.isIdentifier(call.name) &&
      call.name.text === "send" &&
      ts.isObjectLiteralExpression(call.parent)
    ) {
      protectedCall = ownedSubmitCall(call.parent.parent);
      // The server fingerprints the path with the body, so one operation
      // shared by every path would replay a key minted for another target.
      const operation = call.parent.properties.find(
        (entry): entry is ts.PropertyAssignment =>
          ts.isPropertyAssignment(entry) &&
          ts.isIdentifier(entry.name) &&
          entry.name.text === "operation",
      )?.initializer;
      if (
        protectedCall &&
        route.includes("*") &&
        operation !== undefined &&
        ts.isStringLiteralLike(operation)
      ) {
        const position = tree.getLineAndCharacterOfPosition(
          node.getStart(tree),
        );
        violations.push(
          `${file}:${position.line + 1}: ${node.name.text}:${route.join("/")} needs an operation that names its path parameters`,
        );
      }
    }
    if (!protectedCall) {
      const position = tree.getLineAndCharacterOfPosition(node.getStart(tree));
      violations.push(
        `${file}:${position.line + 1}: ${node.name.text}:${route.join("/")} needs submit-intent headers`,
      );
    }
  });
  return { createCalls, violations };
};

// timeout: Parsing the full server and browser source inventories is CPU-bound.
test(
  "every web call to a registered JSON create route carries submit-intent headers",
  () => {
    const liveRoutes = liveCreateRouteRows();
    const { all, replay: creates, excluded } = createRouteInventory(liveRoutes);
    const replayRoutes = liveRoutes
      .filter(({ replay }) => replay)
      .map(({ method, path: routePath }) => ({ method, path: routePath }));
    const routeIdentity = ({
      method,
      path: routePath,
    }: {
      method: string;
      path: string;
    }) => `${method} ${routePath}`;
    expect(replayRoutes.length).toBeGreaterThan(0);
    expect(
      replayRoutes.toSorted((left, right) =>
        compareCodeUnit(routeIdentity(left), routeIdentity(right)),
      ),
    ).toEqual(
      REPLAY_CAPABLE_ROUTES.toSorted((left, right) =>
        compareCodeUnit(routeIdentity(left), routeIdentity(right)),
      ),
    );
    expect(new Set(REPLAY_CAPABLE_ROUTES.map(routeIdentity)).size).toBe(
      REPLAY_CAPABLE_ROUTES.length,
    );
    const replayIdentities = new Set(REPLAY_CAPABLE_ROUTES.map(routeIdentity));
    expect(
      liveRoutes
        .filter(({ replay }) => !replay)
        .filter((route) => replayIdentities.has(routeIdentity(route))),
    ).toEqual([]);
    expect(all.size).toBeGreaterThan(75);
    expect(creates.size + excluded.size).toBe(all.size);
    expect([...creates].filter((route) => excluded.has(route))).toEqual([]);
    const violations: string[] = [];
    const roots = clientRoots();
    let createCalls = 0;
    for (const { relativePath: file, sourceText: text } of sourceFileIndex(
      sourceRoot,
    )) {
      if (/\.(?:test|type-test)\./u.test(file)) {
        continue;
      }
      if (!/\.(?:put|post)\b/u.test(text)) {
        continue;
      }
      const result = createMutationViolations({
        file,
        text,
        creates,
        allCreates: all,
        roots,
      });
      createCalls += result.createCalls;
      violations.push(...result.violations);
    }
    expect(createCalls).toBeGreaterThan(50);
    expect(violations).toEqual([]);
  },
  SOURCE_TREE_SCAN_TIMEOUT_MS,
);

test("create census rejects unrelated options and includes unnamed component actions", () => {
  const routes = new Set(["post:things/*/items", "put:things"]);
  const source = `
    import { useIdempotentSubmit } from "@/lib/idempotency/use-idempotent-submit";
    const onSave = () => api.things({ id }).items.post(body, { fetch: { signal } });
    const onCreate = () => api.things.put(body, {});
    const submit = useIdempotentSubmit();
    submit.run({ body, operation: "create", send: (body, request) => api.things.put(body, request) });
  `;
  expect(
    createMutationViolations({
      file: "component.tsx",
      text: source,
      creates: routes,
    }),
  ).toEqual({
    createCalls: 3,
    violations: expect.arrayContaining([
      expect.stringContaining("post:things/*/items"),
      expect.stringContaining("put:things"),
    ]),
  });
  expect(
    createMutationViolations({
      file: "component.tsx",
      text: source,
      creates: routes,
    }).violations,
  ).toHaveLength(2);
});

test("create census counts excluded calls while requiring keys only for replay-capable owners", () => {
  const result = createMutationViolations({
    file: "component.tsx",
    text: "api.views.put(body); api.memories.post(body);",
    allCreates: new Set(["put:views", "post:memories"]),
    creates: new Set(["post:memories"]),
  });
  expect(result.createCalls).toBe(2);
  expect(result.violations).toHaveLength(1);
  expect(result.violations.at(0)).toContain(
    "post:memories needs submit-intent headers",
  );
});

test("create census follows client aliases, dynamic IDs and owned method references", () => {
  const routes = new Set([
    "post:things/*/items",
    "post:signals/*/assignments",
    "post:memories",
  ]);
  const source = `
    import { useIdempotentSubmit as useSubmit } from "@/lib/idempotency/use-idempotent-submit";
    import type { IdempotentRequest } from "@/lib/idempotency/use-idempotent-submit";
    const submit = useSubmit();
    const listApi = api.things({ matterId: dynamicId });
    const signalClient = (id: string) => api.signals({ signalId: id });
    submit.run({ body, operation: \`item:\${dynamicId}\`, send: listApi.items.post });
    submit.run({ body, operation: "signal", send: (body, request) => signalClient(dynamicId).assignments.post(body, { headers: request.headers }) });
    const createMemory = (body: unknown, request: IdempotentRequest) => memoriesApi.post(body, request);
  `;
  expect(
    createMutationViolations({
      file: "component.tsx",
      text: source,
      creates: routes,
      roots: new Map([
        ["api", []],
        ["memoriesApi", ["memories"]],
      ]),
    }),
  ).toEqual({ createCalls: 3, violations: [] });
});

test("create census rejects bogus request names, static keys and unowned method references", () => {
  const source = `
    import { useIdempotentSubmit } from "@/lib/idempotency/use-idempotent-submit";
    api.things.put(body, request);
    api.things.put(body, { headers: { "Idempotency-Key": "constant" } });
    const arbitrary = { send: api.things.put };
    unrelated.run({ send: api.things.put });
  `;
  const result = createMutationViolations({
    file: "fixture.ts",
    text: source,
    creates: new Set(["put:things"]),
  });
  expect(result.createCalls).toBe(4);
  expect(result.violations).toHaveLength(4);
});

test("create census recognizes owned fetch headers beside capability options", () => {
  const source = `
    import type { IdempotentRequest } from "@/lib/idempotency/use-idempotent-submit";
    import { invokeCapability } from "@/lib/capabilities/capability-request";
    invokeCapability("things.create", (capability) => {
    const create = (body: unknown, intent: IdempotentRequest) =>
      api.things.put(body, { ...capability, fetch: { headers: intent.headers } });
    const unowned = () =>
      api.things.put(body, { ...capability, fetch: { headers: request.headers } });
    });
  `;
  const result = createMutationViolations({
    file: "fixture.ts",
    text: source,
    creates: new Set(["put:things"]),
  });
  expect(result.createCalls).toBe(2);
  expect(result.violations).toHaveLength(1);
  expect(result.violations.at(0)).toContain("fixture.ts:8:");
});

test.each([
  '{ ...capability, headers: { "Idempotency-Key": replayRequest.headers["Idempotency-Key"], ...capability.headers } }',
  "{ ...capability, headers: { ...capability.headers, ...replayRequest.headers } }",
  "{ ...capability, headers: { ...replayRequest.headers, ...capability.headers } }",
])(
  "create census follows composed submit and capability headers: %s",
  (options) => {
    const text = `
    import { useIdempotentSubmit } from "@/lib/idempotency/use-idempotent-submit";
    import { invokeCapability } from "@/lib/capabilities/capability-request";
    const submit = useIdempotentSubmit();
    submit.run({ body, operation: "things.create", send: (body, replayRequest) =>
      invokeCapability("things.create", (capability) => api.things.put(body, ${options})) });
  `;
    expect(
      createMutationViolations({
        file: "fixture.ts",
        text,
        creates: new Set(["put:things"]),
      }),
    ).toEqual({ createCalls: 1, violations: [] });
  },
);

test.each([
  '{ ...replayRequest, headers: { "Idempotency-Key": "fixed" } }',
  "{ headers: replayRequest.headers, ...unowned }",
  '{ headers: { ...replayRequest.headers, "Idempotency-Key": "fixed" } }',
  "{ headers: { ...replayRequest.headers, ...unowned.headers } }",
  '{ headers: { "Idempotency-Key": unowned.headers["Idempotency-Key"], ...capability.headers } }',
  '{ headers: { ...replayRequest.headers, "idempotency-key": "fixed" } }',
  '{ fetch: { headers: replayRequest.headers }, headers: { "Idempotency-Key": "fixed" } }',
  '{ headers: { "idempotency-key": replayRequest.headers["Idempotency-Key"], "IDEMPOTENCY-KEY": "fixed", ...{ "idempotency-key": replayRequest.headers["Idempotency-Key"] } } }',
])("create census rejects overridden or unowned replay keys: %s", (options) => {
  const text = `
    import { useIdempotentSubmit } from "@/lib/idempotency/use-idempotent-submit";
    import { invokeCapability } from "@/lib/capabilities/capability-request";
    const submit = useIdempotentSubmit();
    submit.run({ body, operation: "things.create", send: (body, replayRequest) =>
      invokeCapability("things.create", (capability) => api.things.put(body, ${options})) });
  `;
  const result = createMutationViolations({
    file: "fixture.ts",
    text,
    creates: new Set(["put:things"]),
  });
  expect(result.createCalls).toBe(1);
  expect(result.violations).toHaveLength(1);
  expect(result.violations.at(0)).toContain("needs submit-intent headers");
});

test("create census resolves contract header constants used as computed keys", () => {
  const violations = (binding: string) =>
    createMutationViolations({
      file: "fixture.ts",
      text: `
    import { useIdempotentMutation } from "@/lib/idempotency/use-idempotent-mutation";
    ${binding}
    useIdempotentMutation({ mutationFn: (body, request) =>
      api.things.put(body, { headers: { ...request.headers, [RESOURCE_MUTATION_ID_HEADER]: mutationId } }) });
  `,
      creates: new Set(["put:things"]),
    }).violations;
  expect(
    violations(
      'import { RESOURCE_MUTATION_ID_HEADER } from "@stll/api-contract";',
    ),
  ).toEqual([]);
  // A same-named local or foreign binding could name the replay header itself.
  expect(
    violations('const RESOURCE_MUTATION_ID_HEADER = "Idempotency-Key";'),
  ).toHaveLength(1);
  expect(
    violations('import { RESOURCE_MUTATION_ID_HEADER } from "./headers";'),
  ).toHaveLength(1);
});

test("create census follows prepared submit headers and rejects unrelated prepare methods", () => {
  const source = `
    import { useIdempotentSubmit } from "@/lib/idempotency/use-idempotent-submit";
    const submit = useIdempotentSubmit();
    const unrelated = otherFactory();
    const prepared = submit.prepare({ body, operation: "create" });
    api.things.put(body, { headers: prepared.headers });
    api.things.put(body, {
      headers: { "Idempotency-Key": submit.prepare({ body, operation: "create" }).headers["Idempotency-Key"] },
    });
    api.things.put(body, { headers: unrelated.prepare({ body }).headers });
    function shadowed(submit: unknown) {
      api.things.put(body, { headers: submit.prepare({ body }).headers });
    }
  `;
  const result = createMutationViolations({
    file: "prepared.tsx",
    text: source,
    creates: new Set(["put:things"]),
    roots: clientRoots(),
  });
  expect(result.createCalls).toBe(4);
  expect(result.violations).toHaveLength(2);
});

test("create census recognizes the plain submit-intent owner and aliased client imports", () => {
  const source = `
    import { api as client } from "@/lib/api";
    import { createSubmitIntent } from "@/lib/idempotency/idempotent-submit.logic";
    const intent = createSubmitIntent(createUuid);
    const request = intent.request();
    client.things.put(body, request);
  `;
  expect(
    createMutationViolations({
      file: "fixture.ts",
      text: source,
      creates: new Set(["put:things"]),
    }),
  ).toEqual({ createCalls: 1, violations: [] });
});

test("create census keeps request-owner aliases inside their lexical scope", () => {
  const source = `
    import { useIdempotentSubmit } from "@/lib/idempotency/use-idempotent-submit";
    function unowned() {
      const submit = unrelated();
      submit.run({ send: api.things.put });
    }
    function owned() {
      const submit = useIdempotentSubmit();
      submit.run({ send: api.things.put });
    }
  `;
  const result = createMutationViolations({
    file: "fixture.ts",
    text: source,
    creates: new Set(["put:things"]),
  });
  expect(result.createCalls).toBe(2);
  expect(result.violations).toHaveLength(1);
});

test("create census refuses a request parameter that shadows an owned request", () => {
  const source = `
    import { useIdempotentSubmit } from "@/lib/idempotency/use-idempotent-submit";
    const submit = useIdempotentSubmit();
    submit.run({ send: (body, request) => {
      const unowned = (request: unknown) => api.things.put(body, request);
      return api.things.put(body, request);
    } });
  `;
  const result = createMutationViolations({
    file: "fixture.ts",
    text: source,
    creates: new Set(["put:things"]),
  });
  expect(result.createCalls).toBe(2);
  expect(result.violations).toHaveLength(1);
});

test("create census recognizes a helper parameter typed by the submit owner", () => {
  const source = `
    import { useIdempotentSubmit } from "@/lib/idempotency/use-idempotent-submit";
    type Args = { submit: ReturnType<typeof useIdempotentSubmit> };
    const create = ({ submit }: Args) => submit.run({ body, send: api.things.put });
  `;
  expect(
    createMutationViolations({
      file: "fixture.ts",
      text: source,
      creates: new Set(["put:things"]),
    }),
  ).toEqual({ createCalls: 1, violations: [] });
});

test("create census follows the owned subrequest derivation and rejects an unowned parent", () => {
  const source = `
    import { deriveIdempotentRequest } from "@/lib/idempotency/idempotent-subrequest";
    import type { IdempotentRequest } from "@/lib/idempotency/use-idempotent-submit";
    const protectedCreate = async (request: IdempotentRequest) => api.things.put(body, await deriveIdempotentRequest(request, "child"));
    const unownedCreate = async () => api.things.put(body, await deriveIdempotentRequest(request, "child"));
  `;
  const result = createMutationViolations({
    file: "fixture.ts",
    text: source,
    creates: new Set(["put:things"]),
  });
  expect(result.createCalls).toBe(2);
  expect(result.violations).toHaveLength(1);
});

test("create census trusts owning mutation wrappers and refuses unrelated matching names", () => {
  const source = `
    import { useCapabilityMutation } from "@/lib/capabilities/use-capability-mutation";
    import { useSettingsMutation } from "@/routes/_protected.settings/organization/-hooks/use-settings-mutation";
    import { useIdempotentMutation } from "@/unrelated/use-idempotent-mutation";
    useCapabilityMutation({ mutationFn: (body, request) => api.things.put(body, request) });
    useSettingsMutation({ mutationFn: (body, request) => api.things.put(body, request) });
    useIdempotentMutation({ mutationFn: (body, request) => api.things.put(body, request) });
  `;
  const result = createMutationViolations({
    file: "fixture.ts",
    text: source,
    creates: new Set(["put:things"]),
  });
  expect(result.createCalls).toBe(3);
  expect(result.violations).toHaveLength(1);
});

test("create census recognizes only the category callback supplied by its owning hook", () => {
  const source = `
    import { useCategoryOps as useCategories } from "./category-sidebar";
    import { useCategoryOps } from "@/unrelated/category-sidebar";
    useCategories({ create: (name, request) => api.things.put({ name }, request) });
    useCategoryOps({ create: (name, request) => api.things.put({ name }, request) });
  `;
  const result = createMutationViolations({
    file: "routes/knowledge/-components/fixture.tsx",
    text: source,
    creates: new Set(["put:things"]),
  });
  expect(result.createCalls).toBe(2);
  expect(result.violations).toHaveLength(1);
});

test("create census resolves lexically scoped parameter-object aliases", () => {
  const source = `
    import { useIdempotentSubmit } from "@/lib/idempotency/use-idempotent-submit";
    const submit = useIdempotentSubmit();
    function sample() {
      const scope = { workspaceId: dynamicId };
      const alias = scope;
      api.tasks(alias).put(body, {});
      api.lists(scope).put(body);
      submit.run({ body, operation: \`task:\${alias.workspaceId}\`, send: api.tasks(alias).put });
    }
    function nested() {
      const scope = { workspaceId: dynamicId, entityId: anotherId };
      api.tasks(scope).put(body);
    }
  `;
  const result = createMutationViolations({
    file: "fixture.ts",
    text: source,
    creates: new Set(["put:tasks/*", "put:lists/*", "put:tasks/*/*"]),
  });
  expect(result.createCalls).toBe(4);
  expect(result.violations).toHaveLength(3);
});

test("create census rejects one fixed operation shared by every path of a parameterized route", () => {
  const source = `
    import { useIdempotentSubmit } from "@/lib/idempotency/use-idempotent-submit";
    const submit = useIdempotentSubmit();
    submit.run({ body, operation: "marks.create", send: api.things({ id }).items.post });
    submit.run({ body, operation: \`marks.create:\${id}\`, send: api.things({ id }).items.post });
    submit.run({ body, operation: "things.create", send: api.things.put });
  `;
  const result = createMutationViolations({
    file: "fixture.ts",
    text: source,
    creates: new Set(["post:things/*/items", "put:things"]),
  });
  expect(result.createCalls).toBe(3);
  expect(result.violations).toEqual([
    "fixture.ts:4: post:things/*/items needs an operation that names its path parameters",
  ]);
});

test("create census projects mounted native routes into browser paths and replay policies", () => {
  const inventory = createRouteInventory([
    {
      method: "POST",
      path: "/v1/things/:thingId/items",
      file: "src/handlers/items/create.ts",
      replay: true,
    },
    {
      method: "PUT",
      path: "/v1/upload/:workspaceId",
      file: "src/handlers/upload/create.ts",
      replay: false,
    },
  ]);
  expect([...inventory.all].toSorted()).toEqual([
    "post:things/*/items",
    "put:upload/*",
  ]);
  expect([...inventory.replay]).toEqual(["post:things/*/items"]);
  expect([...inventory.excluded]).toEqual(["put:upload/*"]);
});

const usesGeneratedReplayPolicy = (text: string): boolean => {
  const tree = parse({ file: "api.ts", text });
  const imports = tree.statements.filter(ts.isImportDeclaration);
  const generated = imports.find(
    (statement) =>
      ts.isStringLiteral(statement.moduleSpecifier) &&
      statement.moduleSpecifier.text === "@/lib/idempotency/replay-routes.gen",
  );
  const bindings = generated?.importClause?.namedBindings;
  const replayImport =
    bindings && ts.isNamedImports(bindings)
      ? bindings.elements.find(
          (binding) =>
            (binding.propertyName ?? binding.name).text ===
            "REPLAY_CAPABLE_ROUTES",
        )?.name.text
      : undefined;
  if (replayImport === undefined) {
    return false;
  }
  const declarations = tree.statements
    .filter(ts.isVariableStatement)
    .flatMap((statement) => [...statement.declarationList.declarations]);
  const options = declarations.find(
    (declaration) =>
      ts.isIdentifier(declaration.name) &&
      declaration.name.text === "webApiClientOptions",
  );
  let value = options?.initializer;
  while (
    value &&
    (ts.isSatisfiesExpression(value) ||
      ts.isAsExpression(value) ||
      ts.isParenthesizedExpression(value))
  ) {
    value = value.expression;
  }
  if (
    !value ||
    !ts.isObjectLiteralExpression(value) ||
    value.properties.some(ts.isSpreadAssignment)
  ) {
    return false;
  }
  const policies = value.properties.filter(
    (property) =>
      ts.isPropertyAssignment(property) &&
      property.name.getText(tree) === "requestReplayRoutes",
  );
  const policy = policies.at(0);
  if (
    policies.length !== 1 ||
    !policy ||
    !ts.isPropertyAssignment(policy) ||
    !ts.isIdentifier(policy.initializer) ||
    policy.initializer.text !== replayImport
  ) {
    return false;
  }
  const client = declarations.find(
    (declaration) =>
      ts.isIdentifier(declaration.name) &&
      declaration.name.text === "apiClient",
  )?.initializer;
  return (
    client !== undefined &&
    ts.isCallExpression(client) &&
    ts.isIdentifier(client.expression) &&
    client.expression.text === "createApiClient" &&
    client.arguments.at(1)?.getText(tree) === "webApiClientOptions"
  );
};

test("the central browser client installs the generated mounted replay policy", () => {
  expect(
    usesGeneratedReplayPolicy(
      readFileSync(path.join(sourceRoot, "lib/api.ts"), "utf-8"),
    ),
  ).toBe(true);
});

test("replay policy census rejects missing, unrelated, overridden and uninstalled browser policies", () => {
  const source = `
    import { REPLAY_CAPABLE_ROUTES as replayRoutes } from "@/lib/idempotency/replay-routes.gen";
    export const webApiClientOptions = { requestReplayRoutes: replayRoutes } satisfies ApiClientOptions;
    export const apiClient = createApiClient<WebRoutes>(baseUrl, webApiClientOptions);
  `;
  expect(usesGeneratedReplayPolicy(source)).toBe(true);
  for (const mutation of [
    source.replace("requestReplayRoutes: replayRoutes", ""),
    source.replace(
      "requestReplayRoutes: replayRoutes",
      "requestReplayRoutes: unrelated",
    ),
    source.replace(
      "requestReplayRoutes: replayRoutes",
      "requestReplayRoutes: []",
    ),
    source.replace(
      "requestReplayRoutes: replayRoutes",
      "requestReplayRoutes: replayRoutes, ...unrelated",
    ),
    source.replace("baseUrl, webApiClientOptions", "baseUrl, unrelated"),
    source.replace("@/lib/idempotency/replay-routes.gen", "@/unrelated"),
  ]) {
    expect(usesGeneratedReplayPolicy(mutation)).toBe(false);
  }
});
