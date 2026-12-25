import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

import { RESOURCE_MUTATION_ID_HEADER } from "@stll/api-contract";
import { compareCodeUnit } from "@stll/collation";
import {
  SOURCE_TREE_SCAN_TIMEOUT_MS,
  sourceFileIndex,
} from "@stll/scripts/src/source-file-index";
import {
  ancestorsOf,
  type ArrowFunctionExpression,
  type Expression,
  type Function as FunctionNode,
  identifierKeyName,
  isKeyValueProperty,
  isTypeSyntax,
  type MemberExpression,
  type ModuleExportName,
  type Node,
  type ObjectProperty,
  type ParamPattern,
  parentMap,
  parseSource,
  type Program,
  type PropertyKey,
  templateElementText,
  type TSType,
  walk,
} from "@stll/scripts/src/syntax-tree";

import { capabilityRequest } from "@/lib/capabilities/capability-request";
import type { CapabilityRequest } from "@/lib/capabilities/capability-request";
import { REPLAY_CAPABLE_ROUTES } from "@/lib/idempotency/replay-routes.gen";

import {
  createRouteInventory,
  liveCreateRouteRows,
} from "../../tests/helpers/idempotent-create-route-census";

const sourceRoot = path.resolve(import.meta.dirname, "..");
/** The node itself, then its ancestors up to the program. */
const selfAndAncestors = function* (
  node: Node,
  parents: ReadonlyMap<Node, Node>,
): Generator<Node> {
  yield node;
  yield* ancestorsOf(node, parents);
};
/** An optional chain's outermost link, read as the call or access it wraps. */
const unchain = (node: Node): Node =>
  node.type === "ChainExpression" ? node.expression : node;
/** A dotted member's name; a private name keeps its `#`. */
const memberName = (node: MemberExpression): string | undefined => {
  if (node.computed) {
    return undefined;
  }
  return node.property.type === "PrivateIdentifier"
    ? `#${node.property.name}`
    : node.property.name;
};
const stringLiteralText = (node: Node | undefined): string | undefined => {
  if (node?.type === "Literal" && typeof node.value === "string") {
    return node.value;
  }
  if (node?.type === "TemplateLiteral" && node.expressions.length === 0) {
    const quasi = node.quasis.at(0);
    return quasi === undefined ? undefined : templateElementText(quasi);
  }
  return undefined;
};
/** Top-level statements, with an exported declaration read as itself. */
const topLevelStatements = (program: Program): Node[] =>
  program.body.map((statement): Node =>
    statement.type === "ExportNamedDeclaration" && statement.declaration
      ? statement.declaration
      : statement,
  );
const importedName = (imported: ModuleExportName) =>
  imported.type === "Literal" ? imported.value : imported.name;

/** A file that sends a create, or sends through one of the submit owners. */
const REQUEST_SENDS =
  /\.(?:put|post)\b|use(?:Idempotent(?:Submit|Mutation)|CategoryOps)\b/u;

/** The submit owner's methods, by whether they send or only prepare headers. */
const SUBMIT_METHODS = {
  send: ["run", "runDated"],
  prepare: ["prepare"],
} as const;

type PlainFunction = ArrowFunctionExpression | FunctionNode;
/**
 * Arrow functions, function expressions and function declarations; the
 * function value of a method, accessor or constructor is not one.
 */
const isPlainFunction = (
  node: Node,
  parents: ReadonlyMap<Node, Node>,
): node is PlainFunction => {
  if (
    node.type === "ArrowFunctionExpression" ||
    node.type === "FunctionDeclaration" ||
    node.type === "TSDeclareFunction"
  ) {
    return true;
  }
  if (node.type !== "FunctionExpression") {
    return false;
  }
  const parent = parents.get(node);
  return !(
    parent?.type === "MethodDefinition" ||
    parent?.type === "TSAbstractMethodDefinition" ||
    (parent?.type === "Property" &&
      parent.value === node &&
      (parent.method || parent.kind !== "init"))
  );
};
const isFunctionDeclaration = (node: Node) =>
  node.type === "FunctionDeclaration" || node.type === "TSDeclareFunction";
/** A parameter's binding (a name or a pattern) and its declared type. */
const parameterParts = (
  parameter: ParamPattern,
): { name: Node | undefined; type: TSType | undefined } => {
  if (parameter.type === "TSParameterProperty") {
    return { name: undefined, type: undefined };
  }
  if (parameter.type === "RestElement") {
    return {
      name: parameter.argument,
      type: parameter.typeAnnotation?.typeAnnotation,
    };
  }
  const name =
    parameter.type === "AssignmentPattern" ? parameter.left : parameter;
  return {
    name,
    type:
      name.type === "AssignmentPattern"
        ? undefined
        : name.typeAnnotation?.typeAnnotation,
  };
};
/** The bindings an object pattern names, each with the key it reads. */
const objectPatternBindings = (
  pattern: Node | undefined,
  sourceText: string,
): { name: Node; key: string | undefined }[] | undefined => {
  if (pattern?.type !== "ObjectPattern") {
    return undefined;
  }
  return pattern.properties.map((entry) => {
    if (entry.type === "RestElement") {
      return {
        name: entry.argument,
        key: sourceText.slice(entry.argument.start, entry.argument.end),
      };
    }
    return {
      name:
        entry.value.type === "AssignmentPattern"
          ? entry.value.left
          : entry.value,
      key: entry.computed
        ? undefined
        : sourceText.slice(entry.key.start, entry.key.end),
    };
  });
};
const bindsName = (binding: Node | undefined, name: string) =>
  binding?.type === "Identifier" && binding.name === name;
const parameterBindsName = (
  parameter: ParamPattern,
  name: string,
  sourceText: string,
) => {
  const binding = parameterParts(parameter).name;
  return (
    bindsName(binding, name) ||
    (objectPatternBindings(binding, sourceText)?.some((entry) =>
      bindsName(entry.name, name),
    ) ??
      false)
  );
};

type ClientEnvironment = {
  declarations: Map<string, Expression>;
  roots: ReadonlyMap<string, readonly string[]>;
};

type ClientPathOptions = {
  node: Node;
  environment: ClientEnvironment;
  seen?: Set<string>;
};
const clientPath = ({
  node: written,
  environment,
  seen = new Set<string>(),
}: ClientPathOptions): readonly string[] | undefined => {
  const node = unchain(written);
  if (
    node.type === "ParenthesizedExpression" ||
    node.type === "TSAsExpression" ||
    node.type === "TSSatisfiesExpression"
  ) {
    return clientPath({ node: node.expression, environment, seen });
  }
  // A JSX tag can name a client method too (`<api.things.post />`).
  if (node.type === "Identifier" || node.type === "JSXIdentifier") {
    if (seen.has(node.name)) {
      return undefined;
    }
    const declaration = environment.declarations.get(node.name);
    if (declaration) {
      seen.add(node.name);
      return clientPath({ node: declaration, environment, seen });
    }
    return environment.roots.get(node.name);
  }
  if (node.type === "ArrowFunctionExpression") {
    if (node.body.type !== "BlockStatement") {
      return clientPath({ node: node.body, environment, seen });
    }
    const returned = node.body.body.find(
      (statement) => statement.type === "ReturnStatement",
    );
    return returned?.type === "ReturnStatement" && returned.argument
      ? clientPath({ node: returned.argument, environment, seen })
      : undefined;
  }
  if (node.type === "JSXMemberExpression") {
    const parent = clientPath({ node: node.object, environment, seen });
    return parent ? [...parent, node.property.name] : undefined;
  }
  if (node.type === "MemberExpression") {
    const parent = clientPath({ node: node.object, environment, seen });
    if (!parent) {
      return undefined;
    }
    const name =
      memberName(node) ??
      (node.property.type === "Literal" &&
      typeof node.property.value === "string"
        ? node.property.value
        : "*");
    return [...parent, name];
  }
  if (node.type !== "CallExpression") {
    return undefined;
  }
  if (
    node.callee.type === "Identifier" &&
    node.callee.name === "createApiClient"
  ) {
    return [];
  }
  const parent = clientPath({ node: node.callee, environment, seen });
  if (!parent) {
    return undefined;
  }
  if (
    node.callee.type === "Identifier" &&
    environment.declarations.get(node.callee.name)?.type ===
      "ArrowFunctionExpression"
  ) {
    return parent;
  }
  let args: Node | undefined = node.arguments.at(0);
  const argumentAliases = new Set<string>();
  while (args) {
    if (
      args.type === "ParenthesizedExpression" ||
      args.type === "TSAsExpression" ||
      args.type === "TSSatisfiesExpression"
    ) {
      args = args.expression;
      continue;
    }
    if (args.type !== "Identifier") {
      break;
    }
    if (argumentAliases.has(args.name)) {
      return undefined;
    }
    argumentAliases.add(args.name);
    args = environment.declarations.get(args.name);
  }
  if (args?.type !== "ObjectExpression") {
    return undefined;
  }
  return [...parent, ...args.properties.map(() => "*")];
};

const declarationsIn = (program: Program) => {
  const declarations = new Map<string, Expression>();
  walk(program, (node) => {
    if (
      node.type === "VariableDeclarator" &&
      node.id.type === "Identifier" &&
      node.init
    ) {
      declarations.set(node.id.name, node.init);
    }
  });
  return declarations;
};

// Client entry paths come from the same native client exports used by the UI.
const clientRoots = () => {
  const { program } = parseSource(
    "api.ts",
    readFileSync(path.join(sourceRoot, "lib/api.ts"), "utf-8"),
  );
  const declarations = declarationsIn(program);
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
const contractHeaderImports = (program: Program) => {
  const imported = new Map<string, string>();
  for (const statement of program.body) {
    if (
      statement.type !== "ImportDeclaration" ||
      statement.source.value !== CONTRACT_MODULE
    ) {
      continue;
    }
    for (const element of statement.specifiers) {
      if (element.type !== "ImportSpecifier") {
        continue;
      }
      const value = CONTRACT_HEADER_NAMES.get(importedName(element.imported));
      if (value !== undefined) {
        imported.set(element.local.name, value);
      }
    }
  }
  return imported;
};

const propertyName = (
  { computed, key }: { computed: boolean; key: PropertyKey },
  contractHeaders: ReadonlyMap<string, string> = new Map(),
): string | undefined => {
  if (!computed) {
    if (key.type === "Identifier") {
      return key.name;
    }
    if (key.type === "Literal" && typeof key.value === "number") {
      return String(key.value);
    }
    return stringLiteralText(key);
  }
  const text = stringLiteralText(key);
  if (text !== undefined) {
    return text;
  }
  return key.type === "Identifier" ? contractHeaders.get(key.name) : undefined;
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
  const { program, locate } = parseSource(file, text);
  const parents = parentMap(program);
  const contractHeaders = contractHeaderImports(program);
  const environment = {
    declarations: declarationsIn(program),
    roots: new Map(roots),
  };
  const scopedDeclarations = new Map<Node, Map<string, Expression>>();
  walk(program, (node) => {
    if (
      node.type !== "VariableDeclarator" ||
      node.id.type !== "Identifier" ||
      !node.init
    ) {
      return;
    }
    let scope: Node = node;
    for (const ancestor of ancestorsOf(node, parents)) {
      scope = ancestor;
      if (
        ancestor.type === "BlockStatement" ||
        ancestor.type === "StaticBlock"
      ) {
        break;
      }
    }
    let declarations = scopedDeclarations.get(scope);
    if (!declarations) {
      declarations = new Map();
      scopedDeclarations.set(scope, declarations);
    }
    declarations.set(node.id.name, node.init);
  });
  const declarationsAt = (node: Node) => {
    const scopes: Map<string, Expression>[] = [];
    for (const ancestor of selfAndAncestors(node, parents)) {
      const declarations = scopedDeclarations.get(ancestor);
      if (declarations) {
        scopes.push(declarations);
      }
    }
    const declarations = new Map<string, Expression>();
    for (const scope of scopes.toReversed()) {
      for (const [name, initializer] of scope) {
        declarations.set(name, initializer);
      }
    }
    return declarations;
  };
  const factories = new Map<
    string,
    "submit" | "mutation" | "wrapped-mutation" | "intent" | "category"
  >();
  const requestTypes = new Set<string>();
  const capabilityInvokers = new Set<string>();
  const derivedRequests = new Set<string>();
  const typeAliases = new Map<string, TSType>();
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
  for (const statement of topLevelStatements(program)) {
    if (statement.type === "TSTypeAliasDeclaration") {
      typeAliases.set(statement.id.name, statement.typeAnnotation);
    }
    if (statement.type !== "ImportDeclaration") {
      continue;
    }
    const module = statement.source.value;
    for (const binding of statement.specifiers) {
      if (binding.type !== "ImportSpecifier") {
        continue;
      }
      const name = importedName(binding.imported);
      const local = binding.local.name;
      if (
        isModule({ module, owner: "lib/capabilities/capability-request" }) &&
        name === "invokeCapability"
      ) {
        capabilityInvokers.add(local);
      }

      if (
        isModule({
          module,
          owner: "routes/knowledge/-components/category-sidebar",
        }) &&
        name === "useCategoryOps"
      ) {
        factories.set(local, "category");
      }
      if (
        isModule({ module, owner: "lib/idempotency/idempotent-subrequest" }) &&
        name === "deriveIdempotentRequest"
      ) {
        derivedRequests.add(local);
      }
      const root = roots.get(name);
      if (isModule({ module, owner: "lib/api" }) && root) {
        environment.roots.set(local, root);
      }
      if (
        isModule({
          module,
          owner: "lib/idempotency/idempotent-submit.logic",
        }) &&
        name === "createSubmitIntent"
      ) {
        factories.set(local, "intent");
      }
      if (
        isModule({ module, owner: "lib/idempotency/use-idempotent-submit" })
      ) {
        if (name === "useIdempotentSubmit") {
          factories.set(local, "submit");
        }
        if (name === "IdempotentRequest") {
          requestTypes.add(local);
        }
      }
      if (
        isModule({
          module,
          owner: "lib/idempotency/use-idempotent-mutation",
        }) &&
        name === "useIdempotentMutation"
      ) {
        factories.set(local, "mutation");
      }
      if (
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
        factories.set(local, "wrapped-mutation");
      }
    }
  }
  const parameterBindingType = (parameter: ParamPattern, name: string) => {
    const { name: binding, type: written } = parameterParts(parameter);
    if (binding?.type === "Identifier") {
      return binding.name === name ? written : undefined;
    }
    if (binding?.type !== "ObjectPattern" || !written) {
      return undefined;
    }
    const entry = objectPatternBindings(binding, text)?.find((candidate) =>
      bindsName(candidate.name, name),
    );
    if (!entry) {
      return undefined;
    }
    const type =
      written.type === "TSTypeReference" &&
      written.typeName.type === "Identifier"
        ? typeAliases.get(written.typeName.name)
        : written;
    if (type?.type !== "TSTypeLiteral") {
      return undefined;
    }
    for (const member of type.members) {
      if (
        member.type === "TSPropertySignature" &&
        !member.computed &&
        member.key.type === "Identifier" &&
        member.key.name === entry.key
      ) {
        return member.typeAnnotation?.typeAnnotation;
      }
    }
    return undefined;
  };
  const ownedSubmitCall = (
    written: Node,
    use: keyof typeof SUBMIT_METHODS = "send",
  ): boolean => {
    const node = unchain(written);
    if (
      node.type !== "CallExpression" ||
      node.callee.type !== "MemberExpression" ||
      node.callee.object.type !== "Identifier"
    ) {
      return false;
    }
    const called = memberName(node.callee);
    if (!SUBMIT_METHODS[use].some((method) => method === called)) {
      return false;
    }
    const name = node.callee.object.name;
    for (const ancestor of selfAndAncestors(node, parents)) {
      const receiver = scopedDeclarations.get(ancestor)?.get(name);
      if (receiver) {
        const call = unchain(receiver);
        return (
          call.type === "CallExpression" &&
          call.callee.type === "Identifier" &&
          factories.get(call.callee.name) === "submit"
        );
      }
      if (isPlainFunction(ancestor, parents)) {
        for (const parameter of ancestor.params) {
          if (!parameterBindsName(parameter, name, text)) {
            continue;
          }
          const type = parameterBindingType(parameter, name);
          if (
            type?.type !== "TSTypeReference" ||
            type.typeName.type !== "Identifier" ||
            type.typeName.name !== "ReturnType"
          ) {
            return false;
          }
          const query = type.typeArguments?.params.at(0);
          return (
            query?.type === "TSTypeQuery" &&
            query.exprName.type === "Identifier" &&
            factories.get(query.exprName.name) === "submit"
          );
        }
      }
    }
    return false;
  };
  type OwnedCallback = "send" | "wrapped-send";
  const ownedCallback = (node: PlainFunction): OwnedCallback | undefined => {
    const assignment = parents.get(node);
    const object = assignment && parents.get(assignment);
    if (
      !assignment ||
      !isKeyValueProperty(assignment, object) ||
      assignment.value !== node
    ) {
      return undefined;
    }
    const key = identifierKeyName(assignment);
    const call = object && parents.get(object);
    if (key === undefined || call?.type !== "CallExpression") {
      return undefined;
    }
    if (key === "send") {
      return ownedSubmitCall(call) ? "send" : undefined;
    }
    if (call.callee.type !== "Identifier") {
      return undefined;
    }
    const factory = factories.get(call.callee.name);
    if (key === "mutationFn" && factory === "wrapped-mutation") {
      return "wrapped-send";
    }
    return (key === "mutationFn" && factory === "mutation") ||
      (key === "create" && factory === "category")
      ? "send"
      : undefined;
  };
  const requestType = (type: TSType | undefined): boolean =>
    type?.type === "TSTypeReference" &&
    type.typeName.type === "Identifier" &&
    requestTypes.has(type.typeName.name);
  const parameterOwns = (parameter: ParamPattern, name: string): boolean =>
    requestType(parameterBindingType(parameter, name));
  const requestIdentifier = (name: string, node: Node): boolean => {
    for (const ancestor of selfAndAncestors(node, parents)) {
      const written = scopedDeclarations.get(ancestor)?.get(name);
      if (written) {
        if (ownedSubmitCall(written, "prepare")) {
          return true;
        }
        const initializer = unchain(written);
        if (
          initializer.type !== "CallExpression" ||
          initializer.callee.type !== "MemberExpression" ||
          memberName(initializer.callee) !== "request" ||
          initializer.callee.object.type !== "Identifier"
        ) {
          return false;
        }
        const declared = declarationsAt(initializer).get(
          initializer.callee.object.name,
        );
        const intent = declared && unchain(declared);
        return (
          intent?.type === "CallExpression" &&
          intent.callee.type === "Identifier" &&
          factories.get(intent.callee.name) === "intent"
        );
      }
      if (isPlainFunction(ancestor, parents)) {
        const parameter = ancestor.params.find((entry) =>
          parameterBindsName(entry, name, text),
        );
        if (parameter) {
          if (parameterOwns(parameter, name)) {
            return true;
          }
          return (
            ancestor.params.at(1) === parameter &&
            !isFunctionDeclaration(ancestor) &&
            ownedCallback(ancestor) !== undefined
          );
        }
      }
    }
    return false;
  };
  const capabilityIdentifier = (name: string, node: Node): boolean => {
    for (const ancestor of selfAndAncestors(node, parents)) {
      if (scopedDeclarations.get(ancestor)?.has(name)) {
        return false;
      }
      if (!isPlainFunction(ancestor, parents)) {
        continue;
      }
      const parameter = ancestor.params.find((entry) =>
        bindsName(parameterParts(entry).name, name),
      );
      if (parameter === undefined) {
        continue;
      }
      const call = parents.get(ancestor);
      return (
        ancestor.params.at(0) === parameter &&
        call?.type === "CallExpression" &&
        call.arguments.at(1) === ancestor &&
        call.callee.type === "Identifier" &&
        capabilityInvokers.has(call.callee.name)
      );
    }
    return false;
  };
  const headerValueLineage = (written: Node, at: Node): ReplayHeaderLineage => {
    const node = unchain(written);
    if (
      node.type !== "MemberExpression" ||
      !node.computed ||
      stringLiteralText(node.property) !== "Idempotency-Key" ||
      node.object.type !== "MemberExpression" ||
      memberName(node.object) !== "headers"
    ) {
      return "untrusted";
    }
    const projection = projectHeaders(node.object, at);
    return projection.provenance === "known" &&
      projection.keys.get("Idempotency-Key") === "owned"
      ? "owned"
      : "untrusted";
  };
  const projectHeaders = (written: Node, at: Node): HeaderProjection => {
    const node = unchain(written);
    if (
      node.type === "MemberExpression" &&
      memberName(node) === "headers" &&
      ownedSubmitCall(node.object, "prepare")
    ) {
      return {
        keys: new Map([["Idempotency-Key", "owned"]]),
        provenance: "known",
      };
    }
    if (
      node.type === "MemberExpression" &&
      memberName(node) === "headers" &&
      node.object.type === "Identifier"
    ) {
      if (requestIdentifier(node.object.name, at)) {
        return {
          keys: new Map([["Idempotency-Key", "owned"]]),
          provenance: "known",
        };
      }
      if (
        capabilityIdentifier(node.object.name, at) &&
        capabilityLineage.headers === "absent"
      ) {
        return { keys: new Map(), provenance: "known" };
      }
    }
    if (node.type !== "ObjectExpression") {
      return { keys: new Map(), provenance: "untrusted" };
    }
    // Headers ignore case; object spreads preserve exact key insertion order,
    // including when a duplicate property updates an earlier key in place.
    const keys = new Map<string, ReplayHeaderLineage>();
    let unknownSpread = false;
    for (const entry of node.properties) {
      if (entry.type === "SpreadElement") {
        const spread = projectHeaders(entry.argument, at);
        if (spread.provenance === "untrusted") {
          unknownSpread = true;
        }
        for (const [name, value] of spread.keys) {
          keys.set(name, value);
        }
        continue;
      }
      const name = propertyName(entry, contractHeaders);
      if (name === undefined) {
        unknownSpread = true;
      } else if (name.toLowerCase() === "idempotency-key") {
        keys.set(
          name,
          isKeyValueProperty(entry, node)
            ? headerValueLineage(entry.value, at)
            : "untrusted",
        );
      }
    }
    return { keys, provenance: unknownSpread ? "untrusted" : "known" };
  };
  const headersLineage = (node: Node, at: Node): ReplayHeaderLineage => {
    const projection = projectHeaders(node, at);
    return projection.provenance === "untrusted"
      ? "untrusted"
      : ([...projection.keys.values()].at(-1) ?? "absent");
  };
  const optionsLineage = (
    written: Node | undefined,
    at: Node,
  ): RequestHeaderLineage => {
    if (written === undefined) {
      return {};
    }
    const node = unchain(written);
    if (node.type === "AwaitExpression") {
      return optionsLineage(node.argument, at);
    }
    if (
      node.type === "ParenthesizedExpression" ||
      node.type === "TSAsExpression" ||
      node.type === "TSSatisfiesExpression"
    ) {
      return optionsLineage(node.expression, at);
    }
    if (
      node.type === "CallExpression" &&
      node.callee.type === "Identifier" &&
      derivedRequests.has(node.callee.name)
    ) {
      return optionsLineage(node.arguments.at(0), at);
    }
    if (node.type === "Identifier") {
      if (requestIdentifier(node.name, at)) {
        return { headers: "owned" };
      }
      if (capabilityIdentifier(node.name, at)) {
        return capabilityLineage;
      }
      return { headers: "untrusted", fetch: "untrusted" };
    }
    if (node.type !== "ObjectExpression") {
      return { headers: "untrusted", fetch: "untrusted" };
    }
    const lineage: RequestHeaderLineage = {};
    for (const entry of node.properties) {
      if (entry.type === "SpreadElement") {
        const spread = optionsLineage(entry.argument, at);
        if (spread.headers !== undefined) {
          lineage.headers = spread.headers;
        }
        if (spread.fetch !== undefined) {
          lineage.fetch = spread.fetch;
        }
        continue;
      }
      const name = propertyName(entry, contractHeaders);
      if (name === undefined) {
        lineage.headers = "untrusted";
        lineage.fetch = "untrusted";
        continue;
      }
      if (name === "headers") {
        lineage.headers = isKeyValueProperty(entry, node)
          ? headersLineage(entry.value, at)
          : "untrusted";
      }
      if (name === "fetch") {
        lineage.fetch = isKeyValueProperty(entry, node)
          ? (optionsLineage(entry.value, at).headers ?? "absent")
          : "untrusted";
      }
    }
    return lineage;
  };
  const requestOptions = (node: Node | undefined, at: Node): boolean => {
    const lineage = optionsLineage(node, at);
    // The native API client applies outer headers after fetch.headers.
    return (
      (lineage.headers === undefined || lineage.headers === "absent"
        ? lineage.fetch
        : lineage.headers) === "owned"
    );
  };
  // TypeScript reads a class's `extends` expression and an instantiation
  // expression (`f<T>`) as type syntax.
  const isTypeAncestor = (node: Node) =>
    node.type === "TSInstantiationExpression" ||
    isTypeSyntax(node, parents.get(node));
  const violations: string[] = [];
  let createCalls = 0;
  /** Whether the function reads what its second parameter binds. */
  const readsRequest = (callback: PlainFunction) => {
    const parameter = callback.params.at(1);
    const { body } = callback;
    if (parameter === undefined || !body) {
      return false;
    }
    let reads = false;
    walk(body, (node) => {
      const parent = parents.get(node);
      const isKey =
        (parent?.type === "MemberExpression" &&
          parent.property === node &&
          !parent.computed) ||
        (parent?.type === "Property" &&
          parent.key === node &&
          !parent.shorthand &&
          !parent.computed);
      if (
        node.type === "Identifier" &&
        !isKey &&
        parameterBindsName(parameter, node.name, text)
      ) {
        reads = true;
      }
    });
    return reads;
  };
  // A send that ignores its request keeps a key the server never sees. Not
  // seen here: a send named by reference, which its type covers, and the
  // settings and capability wrappers, whose writes store a state.
  walk(program, (node) => {
    if (
      isPlainFunction(node, parents) &&
      ownedCallback(node) === "send" &&
      !readsRequest(node)
    ) {
      violations.push(
        `${file}:${locate(node.start).line}: a repeat-safe send ignores its request`,
      );
    }
  });
  walk(program, (node) => {
    if (
      node.type !== "MemberExpression" &&
      node.type !== "JSXMemberExpression"
    ) {
      return;
    }
    const method =
      node.type === "MemberExpression" ? memberName(node) : node.property.name;
    if (method !== "put" && method !== "post" && method !== "patch") {
      return;
    }
    for (const ancestor of selfAndAncestors(node, parents)) {
      if (isTypeAncestor(ancestor)) {
        return;
      }
    }
    const route = clientPath({
      node: node.object,
      environment: {
        declarations: declarationsAt(node),
        roots: environment.roots,
      },
    });
    if (!route || !allCreates.has(`${method}:${route.join("/")}`)) {
      return;
    }
    createCalls += 1;
    if (!creates.has(`${method}:${route.join("/")}`)) {
      return;
    }
    // An optional chain's outermost link sits inside the chain node.
    const chain = parents.get(node);
    const written = chain?.type === "ChainExpression" ? chain : node;
    const call = parents.get(written);
    let protectedCall =
      call?.type === "CallExpression" &&
      call.callee === written &&
      requestOptions(call.arguments.at(1), node);
    const object = call && parents.get(call);
    if (
      call &&
      isKeyValueProperty(call, object) &&
      call.value === written &&
      identifierKeyName(call) === "send" &&
      object?.type === "ObjectExpression"
    ) {
      const owner = parents.get(object);
      protectedCall = owner !== undefined && ownedSubmitCall(owner);
      // The server fingerprints the path with the body, so one operation
      // shared by every path would replay a key minted for another target.
      const operation = object.properties.find(
        (entry): entry is ObjectProperty =>
          isKeyValueProperty(entry, object) &&
          identifierKeyName(entry) === "operation",
      )?.value;
      if (
        protectedCall &&
        route.includes("*") &&
        operation !== undefined &&
        stringLiteralText(operation) !== undefined
      ) {
        violations.push(
          `${file}:${locate(node.start).line}: ${method}:${route.join("/")} needs an operation that names its path parameters`,
        );
      }
    }
    if (!protectedCall) {
      violations.push(
        `${file}:${locate(node.start).line}: ${method}:${route.join("/")} needs submit-intent headers`,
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
      if (!REQUEST_SENDS.test(text)) {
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

test("create census rejects a repeat-safe send that ignores its request", () => {
  const sends = (call: string) =>
    createMutationViolations({
      file: "component.tsx",
      text: `
        import { useIdempotentMutation } from "@/lib/idempotency/use-idempotent-mutation";
        import { useIdempotentSubmit } from "@/lib/idempotency/use-idempotent-submit";
        const submit = useIdempotentSubmit();
        ${call}
      `,
      creates: new Set(),
    }).violations;
  for (const ignoring of [
    'submit.run({ body, operation: "create", send: (values) => api.things.post(values) });',
    'submit.run({ body, operation: "create", send: () => createThing() });',
    'submit.run({ body, operation: "create", send: (values, _request) => createThing(values) });',
    'submit.run({ body, operation: "create", send: (values, request) => createThing({ request: values }) });',
    'submit.run({ body, operation: "create", send: (values) => invokeCapability("things.create", (request) => createThing(values, request)) });',
    'submit.runDated({ body, day, operation: "create", send: (values) => createThing(values) });',
    "useIdempotentMutation({ mutationFn: (values) => createThing(values) });",
  ]) {
    expect(sends(ignoring)).toEqual([
      expect.stringContaining("a repeat-safe send ignores its request"),
    ]);
  }
  for (const forwarding of [
    'submit.run({ body, operation: "create", send: (values, request) => createThing(values, request) });',
    'submit.run({ body, operation: "create", send: (values, { headers }) => createThing(values, { headers }) });',
    'submit.run({ body, operation: "create", send: (values, request) => createThing({ ...values, id: request.headers["Idempotency-Key"] }) });',
    'submit.run({ body, operation: "create", send: createThing });',
    "useIdempotentMutation({ mutationFn: (values, request) => createThing(values, request) });",
    'other.run({ body, operation: "create", send: (values) => createThing(values) });',
  ]) {
    expect(sends(forwarding)).toEqual([]);
  }
});

test("create census follows a dated submit of the owner and no other", () => {
  const result = createMutationViolations({
    file: "component.tsx",
    text: `
    import { useIdempotentSubmit } from "@/lib/idempotency/use-idempotent-submit";
    const submit = useIdempotentSubmit();
    submit.runDated({ body, day, operation: "create", send: (body, replay) =>
      api.things.put({ ...body, date: replay.day }, { headers: replay.headers }) });
    unrelated.runDated({ body, day, operation: "create", send: (body, replay) =>
      api.things.put({ ...body, date: replay.day }, { headers: replay.headers }) });
  `,
    creates: new Set(["put:things"]),
  });
  expect(result.createCalls).toBe(2);
  expect(result.violations).toHaveLength(1);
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
  expect(
    result.violations.filter((violation) =>
      violation.includes("needs submit-intent headers"),
    ),
  ).toHaveLength(1);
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
  const { program } = parseSource("api.ts", text);
  const statements = topLevelStatements(program);
  const generated = statements.find(
    (statement) =>
      statement.type === "ImportDeclaration" &&
      statement.source.value === "@/lib/idempotency/replay-routes.gen",
  );
  const replayImport =
    generated?.type === "ImportDeclaration"
      ? generated.specifiers.find(
          (binding) =>
            binding.type === "ImportSpecifier" &&
            importedName(binding.imported) === "REPLAY_CAPABLE_ROUTES",
        )?.local.name
      : undefined;
  if (replayImport === undefined) {
    return false;
  }
  const declarations = statements.flatMap((statement) =>
    statement.type === "VariableDeclaration" ? statement.declarations : [],
  );
  const options = declarations.find(
    (declaration) =>
      declaration.id.type === "Identifier" &&
      declaration.id.name === "webApiClientOptions",
  );
  let value: Node | undefined = options?.init ?? undefined;
  while (
    value &&
    (value.type === "TSSatisfiesExpression" ||
      value.type === "TSAsExpression" ||
      value.type === "ParenthesizedExpression")
  ) {
    value = value.expression;
  }
  if (
    value?.type !== "ObjectExpression" ||
    value.properties.some((property) => property.type === "SpreadElement")
  ) {
    return false;
  }
  const object = value;
  const policies = object.properties.filter(
    (property) =>
      isKeyValueProperty(property, object) &&
      !property.computed &&
      text.slice(property.key.start, property.key.end) ===
        "requestReplayRoutes",
  );
  const policy = policies.at(0);
  if (
    policies.length !== 1 ||
    !policy ||
    !isKeyValueProperty(policy, object) ||
    policy.value.type !== "Identifier" ||
    policy.value.name !== replayImport
  ) {
    return false;
  }
  const declared = declarations.find(
    (declaration) =>
      declaration.id.type === "Identifier" &&
      declaration.id.name === "apiClient",
  )?.init;
  const client = declared ? unchain(declared) : undefined;
  const clientOptions =
    client?.type === "CallExpression" ? client.arguments.at(1) : undefined;
  return (
    client?.type === "CallExpression" &&
    client.callee.type === "Identifier" &&
    client.callee.name === "createApiClient" &&
    clientOptions !== undefined &&
    text.slice(clientOptions.start, clientOptions.end) === "webApiClientOptions"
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
