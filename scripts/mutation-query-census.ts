import { toKebabCase } from "@better-auth/core/utils/string";
import { panic } from "better-result";
import { readFileSync } from "node:fs";
import path from "node:path";
import { visitorKeys } from "oxc-parser";

import { compareCodeUnit } from "@stll/collation";

import {
  API_CLIENT_CLIENT_MODULES,
  API_CLIENT_REQUEST_METHODS,
} from "../.oxlint-plugins/api-client-chain.ts";
import {
  type ArrayExpression,
  type CallExpression,
  locator,
  type Node,
  type ObjectExpression,
  type ObjectProperty,
  parseSource,
  type Program,
  walk,
} from "../packages/scripts/src/syntax-tree";

// The census reads the TypeScript compiler's view of a module: an optional
// chain is no node of its own, a method is one node, and a parameter is the
// node a call binds. The helpers below give oxc's tree that shape.

/** Each node's parent across every indexed module. */
const parents = new WeakMap<Node, Node>();
/** Each indexed module by its program. */
const programs = new WeakMap<Node, { file: string; text: string }>();

const isNode = (value: unknown): value is Node =>
  typeof value === "object" &&
  value !== null &&
  typeof Reflect.get(value, "type") === "string";

/** An optional chain is the expression it wraps. */
const bare = (node: Node): Node =>
  node.type === "ChainExpression" ? bare(node.expression) : node;
const bareOrUndefined = (node: Node | null | undefined): Node | undefined =>
  node ? bare(node) : undefined;

/** A class or object method, accessor or constructor: one node with its function. */
const isMethodLike = (node: Node | undefined): boolean =>
  node?.type === "MethodDefinition" ||
  node?.type === "TSAbstractMethodDefinition" ||
  (node?.type === "Property" && (node.method || node.kind !== "init"));

/** Nodes the compiler's tree has no counterpart for, between a node and its parent. */
const isTransparent = (node: Node, parent: Node | undefined): boolean =>
  node.type === "ChainExpression" ||
  ((node.type === "FunctionExpression" ||
    node.type === "TSEmptyBodyFunctionExpression") &&
    isMethodLike(parent) &&
    Reflect.get(parent ?? {}, "value") === node) ||
  (node.type === "AssignmentPattern" && parent?.type === "TSParameterProperty");

const rawParent = (node: Node): Node | undefined => parents.get(node);

const parentOf = (node: Node): Node | undefined => {
  let parent = rawParent(node);
  while (parent && isTransparent(parent, rawParent(parent))) {
    parent = rawParent(parent);
  }
  return parent;
};

const programOf = (node: Node): Node => {
  let current = node;
  for (let parent = rawParent(current); parent; parent = rawParent(current)) {
    current = parent;
  }
  return current;
};
const sourceOf = (node: Node) =>
  programs.get(programOf(node)) ??
  panic("A census node lies outside every indexed module");
const fileOf = (node: Node): string => sourceOf(node).file;

/** The compiler's start: an exported declaration starts at `export`. */
const tsStart = (node: Node): number => {
  const parent = rawParent(node);
  return (parent?.type === "ExportNamedDeclaration" ||
    parent?.type === "ExportDefaultDeclaration") &&
    Reflect.get(parent, "declaration") === node &&
    (node.type === "FunctionDeclaration" ||
      node.type === "TSDeclareFunction" ||
      node.type === "VariableDeclaration" ||
      node.type === "ClassDeclaration")
    ? parent.start
    : node.start;
};
const textOf = (node: Node): string =>
  sourceOf(node).text.slice(tsStart(node), node.end);

const methodValue = (node: Node): Node | undefined => {
  if (
    (node.type === "MethodDefinition" ||
      node.type === "TSAbstractMethodDefinition" ||
      node.type === "Property") &&
    isMethodLike(node)
  ) {
    return node.value;
  }
  return undefined;
};

/** The children the compiler visits, in its order. */
const childrenOf = (node: Node): Node[] => {
  const children: Node[] = [];
  const add = (child: unknown) => {
    if (Array.isArray(child)) {
      for (const item of child) {
        add(item);
      }
    } else if (isNode(child)) {
      if (
        child.type === "AssignmentPattern" &&
        node.type === "TSParameterProperty"
      ) {
        add(child.left);
        add(child.right);
      } else {
        children.push(bare(child));
      }
    }
  };
  const value = methodValue(node);
  for (const key of visitorKeys[node.type] ?? []) {
    if (value && key === "value") {
      for (const inner of visitorKeys[value.type] ?? []) {
        if (inner !== "id") {
          add(Reflect.get(value, inner));
        }
      }
    } else {
      add(Reflect.get(node, key));
    }
  }
  return children;
};

const isTsMethod = (node: Node): boolean =>
  ((node.type === "MethodDefinition" ||
    node.type === "TSAbstractMethodDefinition") &&
    node.kind === "method") ||
  (node.type === "Property" && node.method && node.kind === "init");
const isFunctionDeclaration = (node: Node): boolean =>
  node.type === "FunctionDeclaration" || node.type === "TSDeclareFunction";
const isFunctionExpression = (node: Node): boolean =>
  node.type === "FunctionExpression" && !isTransparent(node, rawParent(node));
const functionNode = (node: Node): boolean =>
  isFunctionDeclaration(node) ||
  isFunctionExpression(node) ||
  node.type === "ArrowFunctionExpression" ||
  isTsMethod(node);
/** Every function-like node the compiler knows, signatures included. */
const isFunctionLike = (node: Node): boolean =>
  functionNode(node) ||
  isMethodLike(node) ||
  node.type === "TSMethodSignature" ||
  node.type === "TSCallSignatureDeclaration" ||
  node.type === "TSConstructSignatureDeclaration" ||
  node.type === "TSIndexSignature" ||
  node.type === "TSFunctionType" ||
  node.type === "TSConstructorType";
const functionParts = (node: Node) => {
  const fn = methodValue(node) ?? node;
  if (
    fn.type === "FunctionDeclaration" ||
    fn.type === "FunctionExpression" ||
    fn.type === "TSDeclareFunction" ||
    fn.type === "TSEmptyBodyFunctionExpression"
  ) {
    return {
      params: fn.params,
      body: fn.body ?? undefined,
      async: fn.async,
      generator: fn.generator,
    };
  }
  if (fn.type === "ArrowFunctionExpression") {
    return {
      params: fn.params,
      body: bare(fn.body),
      async: fn.async,
      generator: false,
    };
  }
  if (
    fn.type === "TSMethodSignature" ||
    fn.type === "TSCallSignatureDeclaration" ||
    fn.type === "TSConstructSignatureDeclaration" ||
    fn.type === "TSFunctionType" ||
    fn.type === "TSConstructorType"
  ) {
    return {
      params: fn.params,
      body: undefined,
      async: false,
      generator: false,
    };
  }
  return undefined;
};
const functionBody = (node: Node): Node | undefined =>
  functionParts(node)?.body;
const functionParameters = (node: Node): readonly Node[] =>
  functionParts(node)?.params ?? [];

/** A parameter of a function or a signature: what a call binds. */
const isParameter = (node: Node): boolean => {
  const parent = parentOf(node);
  return (
    parent !== undefined &&
    parent.type !== "TSIndexSignature" &&
    functionParameters(parent).includes(node)
  );
};
/** A parameter's or a pattern element's name, initializer and rest marker. */
const elementName = (node: Node): Node => {
  if (node.type === "AssignmentPattern") {
    return node.left;
  }
  if (node.type === "RestElement") {
    return node.argument;
  }
  if (node.type === "TSParameterProperty") {
    return elementName(node.parameter);
  }
  return node;
};
const elementInitializer = (node: Node): Node | undefined => {
  if (node.type === "AssignmentPattern") {
    return bare(node.right);
  }
  if (node.type === "TSParameterProperty") {
    return elementInitializer(node.parameter);
  }
  return undefined;
};

const isCatchParameter = (node: Node): boolean => {
  const parent = rawParent(node);
  return parent?.type === "CatchClause" && parent.param === node;
};
/** A variable declaration, a catch clause's included. */
const isVariableDeclaration = (node: Node | undefined): node is Node =>
  node !== undefined &&
  (node.type === "VariableDeclarator" || isCatchParameter(node));
const declarationName = (node: Node): Node =>
  node.type === "VariableDeclarator" ? node.id : node;
const declarationInitializer = (node: Node): Node | undefined =>
  node.type === "VariableDeclarator" ? bareOrUndefined(node.init) : undefined;
const isConstDeclaration = (node: Node): boolean => {
  const list = rawParent(node);
  return (
    node.type === "VariableDeclarator" &&
    list?.type === "VariableDeclaration" &&
    list.kind === "const"
  );
};
/** A variable statement: a declaration list outside a loop head. */
const isVariableStatement = (node: Node): boolean => {
  if (node.type !== "VariableDeclaration") {
    return false;
  }
  const parent = rawParent(node);
  return !(
    (parent?.type === "ForStatement" && parent.init === node) ||
    ((parent?.type === "ForInStatement" || parent?.type === "ForOfStatement") &&
      parent.left === node)
  );
};

/** A pattern a destructuring assignment writes, not one a declaration binds. */
const isAssignmentTarget = (node: Node): boolean => {
  let child = node;
  for (let parent = rawParent(child); parent; parent = rawParent(child)) {
    if (
      parent.type === "AssignmentExpression" ||
      parent.type === "ForInStatement" ||
      parent.type === "ForOfStatement"
    ) {
      return parent.left === child;
    }
    if (
      (parent.type === "Property" && parent.value !== child) ||
      (parent.type === "AssignmentPattern" && parent.left !== child)
    ) {
      return false;
    }
    if (
      parent.type !== "ObjectPattern" &&
      parent.type !== "ArrayPattern" &&
      parent.type !== "RestElement" &&
      parent.type !== "Property" &&
      parent.type !== "AssignmentPattern"
    ) {
      return false;
    }
    child = parent;
  }
  return false;
};
const isLiteralMember = (node: Node): boolean => {
  const parent = rawParent(node);
  return (
    parent?.type === "ObjectExpression" ||
    (parent?.type === "ObjectPattern" && isAssignmentTarget(parent))
  );
};
/** `key: value` in an object literal or a destructuring assignment. */
const isPropertyAssignment = (node: Node): boolean =>
  node.type === "Property" &&
  node.kind === "init" &&
  !node.method &&
  !node.shorthand &&
  isLiteralMember(node);
/** `...value` in an object literal or a destructuring assignment. */
const isSpreadAssignment = (node: Node): boolean =>
  (node.type === "SpreadElement" &&
    rawParent(node)?.type === "ObjectExpression") ||
  (node.type === "RestElement" && isLiteralMember(node));
const spreadExpression = (node: Node): Node =>
  bare(
    node.type === "SpreadElement" || node.type === "RestElement"
      ? node.argument
      : node,
  );

const isStringLiteral = (node: Node | undefined): node is Node =>
  node?.type === "Literal" && typeof node.value === "string";
const isNumericLiteral = (node: Node | undefined): node is Node =>
  node?.type === "Literal" && typeof node.value === "number";
const isNoSubstitutionTemplate = (node: Node | undefined): node is Node =>
  node?.type === "TemplateLiteral" && node.expressions.length === 0;
const literalText = (node: Node): string => {
  if (node.type === "TemplateLiteral") {
    const [quasi] = node.quasis;
    return quasi?.value.cooked ?? quasi?.value.raw ?? "";
  }
  return node.type === "Literal" ? String(node.value) : "";
};
const isBlock = (node: Node): boolean =>
  node.type === "BlockStatement" || node.type === "StaticBlock";
const blockStatements = (node: Node): readonly Node[] =>
  node.type === "BlockStatement" || node.type === "StaticBlock"
    ? node.body
    : [];
/** `export default <expression>` and `export = <expression>`. */
const exportAssignmentExpression = (node: Node): Node | undefined => {
  if (node.type === "TSExportAssignment") {
    return bare(node.expression);
  }
  if (
    node.type === "ExportDefaultDeclaration" &&
    node.declaration.type !== "FunctionDeclaration" &&
    node.declaration.type !== "TSDeclareFunction" &&
    node.declaration.type !== "ClassDeclaration" &&
    node.declaration.type !== "TSInterfaceDeclaration"
  ) {
    return bare(node.declaration);
  }
  return undefined;
};
/** A member read by name (`a.b`, `a.#b`); the compiler's property access. */
const isPropertyAccess = (node: Node): boolean =>
  node.type === "MemberExpression" && !node.computed;
/** A member read by expression (`a[b]`); the compiler's element access. */
const isElementAccess = (node: Node): boolean =>
  node.type === "MemberExpression" && node.computed;
const accessName = (node: Node): string => {
  if (node.type !== "MemberExpression" || node.computed) {
    return "";
  }
  return node.property.type === "PrivateIdentifier"
    ? `#${node.property.name}`
    : node.property.name;
};
const accessObject = (node: Node): Node =>
  node.type === "MemberExpression" ? bare(node.object) : node;
const accessArgument = (node: Node): Node =>
  node.type === "MemberExpression" ? bare(node.property) : node;
const calleeOf = (node: CallExpression): Node => bare(node.callee);
const argumentsOf = (node: CallExpression): Node[] =>
  node.arguments.map((argument) => bare(argument));
/** A dynamic import, which the compiler reads as a call. */
const isImportCall = (node: Node): boolean => node.type === "ImportExpression";
const isCallLike = (node: Node): boolean =>
  node.type === "CallExpression" || isImportCall(node);

const routeCallSegmentParts = (call: CallExpression): string[] => {
  const argument = argumentsOf(call).at(0);
  if (!argument || argument.type !== "ObjectExpression") {
    return [":dynamic"];
  }
  return argument.properties.map(
    (item) =>
      `:${item.type === "Property" ? (keyName(item) ?? "dynamic") : "dynamic"}`,
  );
};

const MUTATIONS = new Set(["useMutation", "mutationOptions"]);
// The retry-stable mutation hook runs its caller's mutationFn once per
// submission, as useMutation does, so its options are read in place. Only
// that module's export qualifies; a same-named local stays a wrapper.
const IDEMPOTENT_MUTATION = {
  file: "apps/web/src/lib/idempotency/use-idempotent-mutation.ts",
  name: "useIdempotentMutation",
} as const;
const RESOURCE_MUTATION_HOOK = {
  file: "apps/web/src/lib/workspace-realtime.ts",
  name: "useResourceMutation",
} as const;
/** The routes each resource mutation writes, keyed by its contract. */
export const RESOURCE_MUTATION_WRITES = {
  file: "apps/web/src/lib/workspaces/realtime-mutation-writes.ts",
  name: "RESOURCE_MUTATION_WRITES",
} as const;
/**
 * Where revisions before that registry held each contract's writes: a
 * `writes` member of its entry here. The baseline check builds the census of
 * its base revision, which may predate the registry.
 */
const EMBEDDED_MUTATION_WRITES = {
  file: "apps/web/src/lib/workspace-realtime.ts",
  name: "RESOURCE_MUTATION_CONTRACTS",
} as const;
const RESOURCE_QUERY_HOOK = {
  file: "apps/web/src/lib/workspace-realtime.ts",
  name: "useResourceQuery",
} as const;
/** Reader helpers that take the query client first and the query options
 *  second (`apps/web/src/lib/react-query.ts`). The census and the
 *  invalidation check both read options from this one list. */
export const ROUTE_READER_HELPERS: ReadonlySet<string> = new Set([
  "ensureRouteQueryData",
  "ensureRouteInfiniteQueryData",
  "prefetchRouteQuery",
  "prefetchNonCriticalQuery",
  "prefetchNonCriticalInfiniteQuery",
]);
const READERS = new Set([
  ...ROUTE_READER_HELPERS,
  "queryOptions",
  "infiniteQueryOptions",
  "useQuery",
  "useSuspenseQuery",
  "useInfiniteQuery",
  "useSuspenseInfiniteQuery",
  "fetchQuery",
  "prefetchQuery",
  "ensureQueryData",
  "fetchInfiniteQuery",
  "prefetchInfiniteQuery",
  "query",
  "infiniteQuery",
  "ensureInfiniteQueryData",
]);
const AMBIGUOUS_READER_NAMES = new Set(["query", "infiniteQuery"]);
const READER_FACTORIES = new Set(["queryOptions", "infiniteQueryOptions"]);
const CACHE_EFFECTS = new Set([
  "invalidateQueries",
  "setQueryData",
  "setQueriesData",
  "resetQueries",
  "removeQueries",
]);
const METHODS = new Set(["get", "post", "put", "patch", "delete", "head"]);
/** Auth client routes that change no cached resource, so a mutation reaching
 *  them owes no contract write. Any other auth client call stays unresolved
 *  until a contract declares it. `/get-session` may extend the session's
 *  expiry, which no query reads. */
const AUTH_CLIENT_READ_ROUTES: ReadonlySet<string> = new Set(["/get-session"]);
const EXCLUDED_DIRECTORIES = new Set([
  "__tests__",
  "__fixtures__",
  "fixtures",
  "test-fixtures",
  "e2e",
]);

export const isMutationQueryCensusSource = (file: string) => {
  const filename = path.posix.basename(file);
  if (
    filename.endsWith(".d.ts") ||
    /\.(?:test|spec|type-test|test-fixtures|fixtures?)\.[cm]?[jt]sx?$/u.test(
      filename,
    )
  ) {
    return false;
  }
  const stem = filename.replace(/\.[cm]?[jt]sx?$/u, "");
  if (
    stem !== filename &&
    stem.endsWith("-test-fixtures") &&
    !/\s/u.test(filename)
  ) {
    return false;
  }
  return !file
    .split("/")
    .slice(1, -1)
    .some((segment) => EXCLUDED_DIRECTORIES.has(segment));
};

type SourceInput = { file: string; text: string };
type Environment = Map<Node, Value>;
type Value = { node: Node; env: Environment };
type ImportBinding = { module: string; imported: string };
/** The module a destructuring initializer exposes as a namespace: a
 *  namespace import (`const { a } = ns`) or a dynamic import
 *  (`const { a } = await import("m")`). */
const destructuredNamespaceModule = (
  initializer: Node,
  imports: ReadonlyMap<string, ImportBinding>,
): string | undefined => {
  if (initializer.type === "Identifier") {
    const imported = imports.get(initializer.name);
    return imported?.imported === "*" ? imported.module : undefined;
  }
  if (
    initializer.type !== "AwaitExpression" ||
    bare(initializer.argument).type !== "ImportExpression"
  ) {
    return undefined;
  }
  const call = bare(initializer.argument);
  if (call.type !== "ImportExpression" || call.options !== null) {
    return undefined;
  }
  const specifier = bare(call.source);
  return isStringLiteral(specifier) ? literalText(specifier) : undefined;
};
/** A name a destructuring pattern declares, scoped like any binding. It reads
 *  `imported` only when the element takes one export unchanged: a rest,
 *  default, nested pattern or computed key reads no single export. */
type DestructuredBinding = {
  name: string;
  scope: Node;
  imported: ImportBinding | undefined;
};
/** The elements of a destructuring pattern; holes are left out. */
const patternElements = (pattern: Node): Node[] => {
  if (pattern.type === "ObjectPattern") {
    return pattern.properties;
  }
  return pattern.type === "ArrayPattern"
    ? pattern.elements.filter((element) => element !== null)
    : [];
};
/** An object pattern element's binding: its value, or a rest's argument. */
const patternElementBinding = (element: Node): Node =>
  element.type === "Property" ? element.value : element;
const destructuredImport = (
  element: Node,
  module: string,
): ImportBinding | undefined => {
  const binding = patternElementBinding(element);
  if (element.type !== "Property" || binding.type !== "Identifier") {
    return undefined;
  }
  if (element.shorthand) {
    return { module, imported: binding.name };
  }
  const imported = element.computed ? undefined : keyName(element);
  return imported === undefined ? undefined : { module, imported };
};
const boundNames = (name: Node): string[] => {
  if (name.type === "Identifier") {
    return [name.name];
  }
  if (name.type === "ObjectPattern" || name.type === "ArrayPattern") {
    return patternElements(name).flatMap((element) =>
      boundNames(elementName(patternElementBinding(element))),
    );
  }
  if (
    name.type === "AssignmentPattern" ||
    name.type === "RestElement" ||
    name.type === "TSParameterProperty"
  ) {
    return boundNames(elementName(name));
  }
  return [];
};
type Binding = {
  name: string;
  node: Node;
  value?: Node | undefined;
  scope: Node;
};
const constBindingValue = ({ node, value }: Binding): Node | undefined =>
  isConstDeclaration(node) ? value : undefined;

/** Whether a parameter evaluates a default or collects a rest anywhere in it. */
const hasParameterEvaluation = (node: Node): boolean => {
  let found = false;
  walk(node, (child) => {
    if (found) {
      return "skip-children";
    }
    if (child.type === "AssignmentPattern" || child.type === "RestElement") {
      found = true;
    }
    return undefined;
  });
  return found;
};

const isRouteSegmentCall = (node: CallExpression): boolean => {
  const callee = unwrap(node.callee);
  return (
    isPropertyAccess(callee) ||
    (callee.type === "CallExpression" && isRouteSegmentCall(callee)) ||
    (isElementAccess(callee) && isStringLiteral(accessArgument(callee)))
  );
};

const isApiRequestCall = (node: CallExpression): boolean =>
  API_CLIENT_REQUEST_METHODS.has(callName(node.callee) ?? "");

type Module = {
  source: Program;
  file: string;
  bindings: Binding[];
  destructured: DestructuredBinding[];
  imports: Map<string, ImportBinding>;
  exports: Map<string, Node>;
  reexports: Map<string, ImportBinding>;
  exportStars: string[];
  locate: ReturnType<typeof locator>;
};

/** The API owner's top-level roots remain roots inside its transport helpers. */
const isOwnedApiRoot = (
  module: Module | undefined,
  binding: Binding,
): boolean =>
  module !== undefined &&
  API_CLIENT_CLIENT_MODULES.some((owner) => module.file === `${owner}.ts`) &&
  binding.scope === module.source &&
  (binding.name === "api" || binding.name === "apiClient") &&
  constBindingValue(binding) !== undefined;

export type CensusKey = {
  expression: string;
  factory: string | null;
  staticPrefix: string[];
  unresolved: boolean;
};
export type CensusRoute = {
  file: string;
  route: string;
  method: string;
  expression: string;
};
export type CensusUnresolved = {
  reason: string;
  expression: string;
  file: string;
};
export type CensusCacheEffect = {
  operation: string;
  file: string;
  key: CensusKey | null;
  expression: string;
};
type CensusLocation = {
  id: string;
  file: string;
  line: number;
  column: number;
  callee: string;
};
type ResourceMutationBoundary = CensusLocation & {
  writes: CensusRoute[];
  unresolved: CensusUnresolved[];
};
export type MutationCensusEntry = CensusLocation & {
  kind: "useMutation" | "mutationOptions" | "wrapper";
  wrapperOf: string[];
  writes: CensusRoute[];
  ownWrites: CensusRoute[];
  cacheEffects: CensusCacheEffect[];
  readerIds: string[];
  unresolved: CensusUnresolved[];
  ownUnresolved: CensusUnresolved[];
  resourceMutations?: ResourceMutationBoundary[];
};
export type QueryReaderCensusEntry = CensusLocation & {
  kind: string;
  wrapperOf: string[];
  key: CensusKey | null;
  routes: CensusRoute[];
  unresolved: CensusUnresolved[];
};

const normalize = (node: Node) => textOf(node).replace(/\s+/gu, " ").trim();
const unwrap = (node: Node): Node => {
  if (
    node.type === "ParenthesizedExpression" ||
    node.type === "TSAsExpression" ||
    node.type === "TSSatisfiesExpression" ||
    node.type === "TSNonNullExpression" ||
    node.type === "TSTypeAssertion" ||
    node.type === "ChainExpression"
  ) {
    return unwrap(node.expression);
  }
  return node;
};
const propertyName = (node: Node): string | undefined => {
  if (node.type === "Identifier") {
    return node.name;
  }
  return isStringLiteral(node) || isNumericLiteral(node)
    ? literalText(node)
    : undefined;
};
/** A property's, method's or member's static name; a computed key reads its expression. */
const keyName = (node: Node): string | undefined => {
  const key: unknown = Reflect.get(node, "key");
  if (!isNode(key)) {
    return undefined;
  }
  if (Reflect.get(node, "computed") === true) {
    return propertyName(bare(key));
  }
  return key.type === "PrivateIdentifier" ? undefined : propertyName(key);
};
const callName = (node: Node): string | undefined => {
  const value = unwrap(node);
  if (value.type === "Identifier") {
    return value.name;
  }
  if (isPropertyAccess(value)) {
    return accessName(value);
  }
  if (isElementAccess(value)) {
    return propertyName(accessArgument(value));
  }
  return undefined;
};
const readerOptionsIndex = (primitive: string | undefined): number =>
  ROUTE_READER_HELPERS.has(primitive ?? "") ? 1 : 0;
const nearestScope = (node: Node): Node => {
  let scope = parentOf(node);
  while (
    scope !== undefined &&
    !isBlock(scope) &&
    scope.type !== "Program" &&
    !functionNode(scope)
  ) {
    scope = parentOf(scope);
  }
  return scope ?? panic("A census node lies outside its module");
};
const ancestors = (node: Node) => {
  const result: Node[] = [];
  for (
    let current: Node | undefined = node;
    current;
    current = parentOf(current)
  ) {
    result.push(current);
  }
  return result;
};
const indexModule = ({ file, text }: SourceInput): Module => {
  // The compiler read `.jsx`/`.tsx` as TSX and everything else as TypeScript.
  const parsed = parseSource(
    /\.[jt]sx$/u.test(file)
      ? file.replace(/\.jsx$/u, ".tsx")
      : file.replace(/\.(?:[cm]?js|[cm]ts)$/u, ".ts"),
    text,
  );
  const source = parsed.program;
  programs.set(source, { file, text });
  walk(source, (node, lineage) => {
    const parent = lineage.at(-1);
    if (parent) {
      parents.set(node, parent);
    }
  });
  const bindings: Binding[] = [];
  const destructured: DestructuredBinding[] = [];
  const imports = new Map<string, ImportBinding>();
  const exports = new Map<string, Node>();
  const reexports = new Map<string, ImportBinding>();
  const exportStars: string[] = [];
  const visitImport = (node: Node) => {
    if (node.type !== "ImportDeclaration") {
      return;
    }
    const module = node.source.value;
    for (const item of node.specifiers) {
      if (item.type === "ImportDefaultSpecifier") {
        imports.set(item.local.name, { module, imported: "default" });
      }
    }
    for (const item of node.specifiers) {
      if (item.type === "ImportSpecifier") {
        imports.set(item.local.name, {
          module,
          imported:
            item.imported.type === "Identifier"
              ? item.imported.name
              : item.imported.value,
        });
      }
    }
    for (const item of node.specifiers) {
      if (item.type === "ImportNamespaceSpecifier") {
        imports.set(item.local.name, { module, imported: "*" });
      }
    }
  };
  const visitDestructuring = (node: Node, pattern: Node) => {
    const initializer = isVariableDeclaration(node)
      ? declarationInitializer(node)
      : undefined;
    const namespaceModule =
      initializer && pattern.type === "ObjectPattern"
        ? destructuredNamespaceModule(initializer, imports)
        : undefined;
    const scope = isParameter(node)
      ? (parentOf(node) ?? source)
      : nearestScope(node);
    for (const element of patternElements(pattern)) {
      const imported =
        namespaceModule === undefined
          ? undefined
          : destructuredImport(element, namespaceModule);
      const name = elementName(patternElementBinding(element));
      for (const bound of boundNames(name)) {
        destructured.push({ name: bound, scope, imported });
      }
      if (
        imported &&
        initializer?.type === "Identifier" &&
        name.type === "Identifier" &&
        patternElementBinding(element).type === "Identifier"
      ) {
        imports.set(name.name, imported);
      }
    }
  };
  const exportedName = (node: Node): string =>
    node.type === "Identifier" ? node.name : literalText(node);
  walk(source, (node) => {
    visitImport(node);
    if (isVariableDeclaration(node)) {
      const name = declarationName(node);
      const value = declarationInitializer(node);
      if (name.type === "Identifier") {
        bindings.push({
          name: name.name,
          node,
          value,
          scope: nearestScope(node),
        });
        if (nearestScope(node) === source && value) {
          exports.set(name.name, value);
        }
      } else {
        visitDestructuring(node, name);
      }
    }
    const parameter = isParameter(node);
    if (parameter && elementName(node).type !== "Identifier") {
      visitDestructuring(node, elementName(node));
    }
    if (
      isFunctionExpression(node) &&
      node.type === "FunctionExpression" &&
      node.id
    ) {
      bindings.push({
        name: node.id.name,
        node,
        value: node,
        scope: node,
      });
    }
    if (
      (node.type === "FunctionDeclaration" ||
        node.type === "TSDeclareFunction") &&
      node.id
    ) {
      bindings.push({
        name: node.id.name,
        node,
        value: node,
        scope: nearestScope(node),
      });
      if (nearestScope(node) === source) {
        exports.set(node.id.name, node);
      }
    }
    const parameterName = parameter ? elementName(node) : undefined;
    if (parameterName?.type === "Identifier") {
      bindings.push({
        name: parameterName.name,
        node,
        scope: parentOf(node) ?? source,
      });
    }
    const assigned = exportAssignmentExpression(node);
    if (assigned) {
      exports.set("default", assigned);
    }
    if (node.type === "ExportAllDeclaration" && node.exported === null) {
      exportStars.push(node.source.value);
    }
    if (node.type === "ExportNamedDeclaration" && node.source) {
      const module = node.source.value;
      for (const element of node.specifiers) {
        reexports.set(exportedName(element.exported), {
          module,
          imported: exportedName(element.local),
        });
      }
    }
    return undefined;
  });
  for (const statement of source.body) {
    if (
      statement.type !== "ExportNamedDeclaration" ||
      statement.source ||
      statement.declaration
    ) {
      continue;
    }
    for (const element of statement.specifiers) {
      const name = exportedName(element.local);
      const local = exports.get(name);
      if (local) {
        exports.set(exportedName(element.exported), local);
      }
      const imported = imports.get(name);
      if (imported) {
        reexports.set(exportedName(element.exported), imported);
      }
    }
  }
  return {
    source,
    file,
    bindings,
    destructured,
    imports,
    exports,
    reexports,
    exportStars,
    locate: locator(text),
  };
};

type IdentifierNode = Extract<Node, { type: "Identifier" }>;
/** The `key: value` entries of an object literal. */
const propertyAssignments = (node: ObjectExpression): ObjectProperty[] =>
  node.properties.filter(
    (property): property is ObjectProperty =>
      property.type === "Property" && isPropertyAssignment(property),
  );
const exportText = (module: Module, name: string): string | null => {
  const exported = module.exports.get(name);
  return exported ? textOf(exported) : null;
};

const mutationKind = (
  primitive: string | undefined,
): MutationCensusEntry["kind"] => {
  switch (primitive) {
    case "useMutation":
      return "useMutation";
    case "mutationOptions":
      return "mutationOptions";
    case undefined:
      return "wrapper";
    default:
      return "wrapper";
  }
};

type ExportedFromArgs = {
  module: Module | undefined;
  name: string;
  seen?: Set<string>;
};
type ImportedPrimitiveArgs = {
  from: string;
  imported: ImportBinding;
  seen?: Set<string>;
};

type ScanIntent = "inspect" | "evaluate";

type ScanCallArgs = {
  current: Value & { node: CallExpression };
  depth: number;
  nextActive: Set<Node>;
  intent: ScanIntent;
};

type ScanArgs = {
  value: Value;
  depth: number;
  active?: Set<Node>;
  intent?: ScanIntent;
};

type CallScanMode = "transitive" | "outside-mutations";

class CallScanner {
  readonly analyzer;
  readonly mode;
  constructor(analyzer: CensusAnalyzer, mode: CallScanMode) {
    this.analyzer = analyzer;
    this.mode = mode;
  }
  readonly routes: CensusRoute[] = [];
  readonly resourceMutations: ResourceMutationBoundary[] = [];
  readonly effects: CensusCacheEffect[] = [];
  readonly unresolved: CensusUnresolved[] = [];
  readonly wrapperOf = new Set<string>();
  readonly readerOf = new Set<string>();
  readonly readerOptions: Value[] = [];
  readonly visited = new Set<string>();
  readonly scanned = new Set<string>();
  readonly optionsNodes = new Set<Node>();
  readonly returnedFunctionValues = new Set<Node>();
  deduplicate = <T>(items: T[]) =>
    items.filter((item) => {
      const key = JSON.stringify(item);
      if (this.visited.has(key)) {
        return false;
      }
      this.visited.add(key);
      return true;
    });
  unknown = (reason: string, node: Node) =>
    this.unresolved.push({
      reason,
      file: fileOf(node),
      expression: normalize(node),
    });
  scanEvaluation = ({ value, depth, active = new Set<Node>() }: ScanArgs) => {
    const { node, env } = value;
    if (active.has(node)) {
      return;
    }
    if (depth > 12) {
      this.unknown("helper-depth-limit", node);
      return;
    }
    // Evaluating a function value does not invoke its body. Calls bind their
    // own arguments; operation options and callback arguments use scan().
    if (isFunctionLike(node)) {
      const key: unknown = Reflect.get(node, "key");
      if (Reflect.get(node, "computed") === true && isNode(key)) {
        this.scanEvaluation({
          value: { node: bare(key), env },
          depth,
          active,
        });
      }
      return;
    }
    if (isCallLike(node)) {
      this.scan({ value, depth, active, intent: "evaluate" });
      return;
    }
    const nextActive = new Set(active).add(node);
    for (const child of childrenOf(node)) {
      this.scanEvaluation({
        value: { node: child, env },
        depth,
        active: nextActive,
      });
    }
  };
  scanCall = ({ current, depth, nextActive, intent }: ScanCallArgs) => {
    const node = current.node;
    this.scanEvaluation({
      value: { node: calleeOf(node), env: current.env },
      depth,
      active: nextActive,
    });
    const name = this.analyzer.primitiveName(node);
    switch (this.mode) {
      case "transitive":
        break;
      case "outside-mutations":
        if (MUTATIONS.has(name ?? "")) {
          return;
        }
        break;
      default:
        this.mode satisfies never;
        panic("Unhandled mutation census scan mode");
    }
    if (this.scanOwnedMutation({ current, depth, nextActive })) {
      return;
    }
    const route = this.analyzer.routeOf(node);
    const auth = route ? undefined : this.analyzer.authClientOperation(node);
    if (
      auth &&
      !(auth.type === "proven" && AUTH_CLIENT_READ_ROUTES.has(auth.route))
    ) {
      this.unknown("unresolved-auth-plugin-endpoint", node);
    }
    if (this.analyzer.isExecutingReader(node)) {
      this.readerOf.add(this.analyzer.location(node).id);
      const argument = argumentsOf(node).at(
        ROUTE_READER_HELPERS.has(name ?? "") ? 1 : 0,
      );
      if (argument) {
        const options = this.analyzer.optionsOf({
          node: argument,
          env: current.env,
        });
        this.readerOptions.push(options);
        this.optionsNodes.add(options.node);
        this.scan({ value: options, depth: depth + 1, active: nextActive });
      } else {
        this.unknown("reader-options-missing", node);
      }
      return;
    }
    if (route) {
      this.routes.push(route);
    }
    if (CACHE_EFFECTS.has(name ?? "")) {
      const argument = argumentsOf(node).at(0);
      const key =
        argument &&
        (name === "setQueryData"
          ? { node: argument, env: current.env }
          : this.analyzer.property(
              { node: argument, env: current.env },
              "queryKey",
            ));
      this.effects.push({
        operation: name ?? "",
        file: fileOf(node),
        key: key ? this.analyzer.keyOf(key) : null,
        expression: normalize(node),
      });
      if (!key) {
        this.unknown("cache-effect-without-static-key", node);
      }
    }
    if (MUTATIONS.has(name ?? "")) {
      this.wrapperOf.add(this.analyzer.location(node).id);
      const argument = argumentsOf(node).at(0);
      if (argument) {
        const options = this.analyzer.optionsOf({
          node: argument,
          env: current.env,
        });
        this.optionsNodes.add(options.node);
        this.scan({ value: options, depth: depth + 1, active: nextActive });
      } else {
        this.unknown("mutation-options-missing", node);
      }
      return;
    }
    if (!route && !CACHE_EFFECTS.has(name ?? "")) {
      const body = this.invocationBody(node, current.env);
      if (body) {
        this.scanInvocationBody({
          value: body,
          depth: depth + 1,
          active: nextActive,
          intent,
        });
      }
    }
    for (const argument of argumentsOf(node)) {
      this.scan({
        value: { node: argument, env: current.env },
        depth,
        active: nextActive,
      });
    }
    return;
  };
  invocationBody = (
    call: CallExpression,
    env: Environment,
  ): Value | undefined => {
    const target = this.analyzer.resolve({ node: calleeOf(call), env });
    const reachable =
      this.analyzer.effectFunctions.has(target.node) ||
      (this.mode === "outside-mutations" &&
        this.analyzer.resourceMutationFunctions.has(target.node));
    return reachable ? this.analyzer.invocation(call, env) : undefined;
  };
  scanInvocationBody = ({
    value,
    depth,
    active = new Set<Node>(),
    intent = "inspect",
  }: ScanArgs) => {
    const returned = this.analyzer.returned(value);
    if (
      this.mode === "outside-mutations" &&
      returned &&
      functionNode(unwrap(returned.node))
    ) {
      this.returnedFunctionValues.add(unwrap(returned.node));
    }
    const scanBody = { evaluate: this.scanEvaluation, inspect: this.scan }[
      intent
    ];
    scanBody({ value, depth, active });
  };
  scanReturnedFunction = ({
    value,
    depth,
    active = new Set<Node>(),
    intent = "inspect",
  }: ScanArgs): boolean => {
    if (!this.returnedFunctionValues.has(value.node)) {
      return false;
    }
    // Only this returned value lacks execution credit. Eager work and nested
    // mutation primitives elsewhere in the helper retain their own boundaries.
    const scanner = new CallScanner(this.analyzer, "transitive");
    const scanBody = {
      evaluate: scanner.scanEvaluation,
      inspect: scanner.scan,
    }[intent];
    scanBody({ value, depth, active });
    this.routes.push(...scanner.routes);
    this.unresolved.push(...scanner.unresolved);
    return true;
  };
  scanOwnedMutation = ({
    current,
    depth,
    nextActive,
  }: Omit<ScanCallArgs, "intent">): boolean => {
    if (this.mode !== "outside-mutations") {
      return false;
    }
    const node = current.node;
    if (this.analyzer.isResourceMutationFactory(node)) {
      const options = argumentsOf(node).at(0);
      if (options) {
        this.scanFactoryOptions({
          value: { node: options, env: current.env },
          depth: depth + 1,
          active: nextActive,
        });
      }
      for (const argument of argumentsOf(node).slice(1)) {
        this.scan({
          value: { node: argument, env: current.env },
          depth,
          active: nextActive,
        });
      }
      return true;
    }
    const owner = this.analyzer.resourceMutationValue({
      node: calleeOf(node),
      env: current.env,
    });
    if (!owner) {
      return false;
    }
    this.scanResourceMutation(owner, depth + 1);
    // Callee evaluation already ran; invocation arguments also remain outside the owner.
    for (const argument of argumentsOf(node)) {
      this.scan({
        value: { node: argument, env: current.env },
        depth,
        active: nextActive,
      });
    }
    return true;
  };
  scanOwnedMutationFunction = (
    value: Value,
    depth: number,
    active: Set<Node>,
  ): boolean => {
    if (
      this.mode !== "outside-mutations" ||
      value.node.type !== "Property" ||
      keyName(value.node) !== "mutationFn"
    ) {
      return false;
    }
    const callback = { node: bare(value.node.value), env: value.env };
    const owner = this.analyzer.resourceMutationValue(callback);
    if (!owner) {
      return false;
    }
    // Creating the effective callback can itself perform unowned work.
    this.scanEvaluation({ value: callback, depth, active });
    this.scanResourceMutation(owner, depth + 1);
    return true;
  };
  scanResourceMutation = (owner: Value, depth: number) => {
    if (owner.node.type !== "CallExpression") {
      return;
    }
    const options = argumentsOf(owner.node).at(0);
    if (!options) {
      this.unknown("resource-mutation-options-missing", owner.node);
      return;
    }
    this.scanFactoryOptions({
      value: { node: options, env: owner.env },
      depth,
    });
    const callback = this.analyzer.property(
      { node: options, env: owner.env },
      "mutationFn",
    );
    const scanner = new CallScanner(this.analyzer, "transitive");
    const resolved = callback && this.analyzer.resolve(callback);
    if (resolved && functionNode(resolved.node)) {
      scanner.scan({ value: resolved, depth: 0 });
    } else {
      scanner.unknown(
        "dynamic-operation-function",
        callback?.node ?? owner.node,
      );
    }
    this.resourceMutations.push({
      ...this.analyzer.location(owner.node),
      writes: scanner.deduplicate(
        scanner.routes.filter(
          ({ method }) => method !== "get" && method !== "head",
        ),
      ),
      unresolved: scanner.deduplicate(scanner.unresolved),
    });
  };
  scanFactoryOptions = ({ value, depth, active = new Set() }: ScanArgs) => {
    if (depth > 12) {
      this.unknown("helper-depth-limit", value.node);
      return;
    }
    if (active.has(value.node)) {
      this.unknown("dynamic-options-spread", value.node);
      return;
    }
    const options = this.analyzer.resolve(value);
    if (options.node.type !== "ObjectExpression") {
      this.scan({ value: options, depth, active });
      return;
    }
    const nextActive = new Set(active).add(options.node);
    for (const property of options.node.properties) {
      if (isSpreadAssignment(property)) {
        this.scanFactoryOptions({
          value: { node: spreadExpression(property), env: options.env },
          depth: depth + 1,
          active: nextActive,
        });
        continue;
      }
      if (
        property.type === "Property" &&
        isPropertyAssignment(property) &&
        keyName(property) === "mutationFn" &&
        functionNode(
          this.analyzer.resolve({
            node: bare(property.value),
            env: options.env,
          }).node,
        )
      ) {
        continue;
      }
      this.scan({
        value: { node: property, env: options.env },
        depth,
        active: nextActive,
      });
    }
  };
  scanSpread = (current: Value, depth: number, nextActive: Set<Node>) => {
    const node = current.node;
    const expression = spreadExpression(node);
    const parent = parentOf(node);
    const spreadValue = { node: expression, env: current.env };
    const spread =
      parent && this.optionsNodes.has(parent)
        ? this.analyzer.transparentOptions(spreadValue)
        : this.analyzer.resolve(spreadValue);
    // Factory arguments and bodies still execute before the returned options are spread.
    if (spread.node !== expression || isCallLike(unwrap(expression))) {
      this.scan({ value: spreadValue, depth: depth + 1, active: nextActive });
    }
    if (
      spread.node.type !== "ObjectExpression" &&
      parent &&
      this.optionsNodes.has(parent)
    ) {
      this.unknown("dynamic-options-spread", expression);
    } else {
      this.scan({ value: spread, depth: depth + 1, active: nextActive });
    }
  };
  scanOperationProperty = (
    current: Value & { node: Extract<Node, { type: "Property" }> },
    depth: number,
    nextActive: Set<Node>,
  ) => {
    const node = current.node;
    if (
      this.scanOwnedMutationFunction(
        { node, env: current.env },
        depth,
        nextActive,
      )
    ) {
      return;
    }
    const initializer = bare(node.value);
    const fn = this.analyzer.resolve({
      node: initializer,
      env: current.env,
    });
    if (
      !functionNode(fn.node) &&
      ["mutationFn", "queryFn"].includes(keyName(node) ?? "")
    ) {
      this.unknown("dynamic-operation-function", initializer);
    }
    const body = functionNode(fn.node) ? functionBody(fn.node) : undefined;
    this.scan({
      value: {
        node: body ?? fn.node,
        env: fn.env,
      },
      depth: depth + 1,
      active: nextActive,
    });
  };
  scan = ({
    value,
    depth,
    active = new Set<Node>(),
    intent = "inspect",
  }: ScanArgs) => {
    const current = value;
    const node = current.node;
    if (active.has(node)) {
      return;
    }
    if (depth > 12) {
      this.unknown("helper-depth-limit", node);
      return;
    }
    const signature = `${intent}:${fileOf(node)}:${node.type}:${String(node.start)}:${String(node.end)}:${[...current.env.entries()].map(([parameter, argument]) => `${fileOf(parameter)}:${String(parameter.start)}=${fileOf(argument.node)}:${String(argument.node.start)}`).join(";")}`;
    if (this.scanned.has(signature)) {
      return;
    }
    this.scanned.add(signature);
    const nextActive = new Set(active).add(node);
    if (node.type === "ImportExpression") {
      // The compiler reads a dynamic import as a call of the import keyword:
      // only its arguments are scanned.
      for (const argument of [node.source, node.options]) {
        if (argument) {
          this.scan({
            value: { node: bare(argument), env: current.env },
            depth,
            active: nextActive,
          });
        }
      }
      return;
    }
    if (node.type === "CallExpression") {
      this.scanCall({
        current: { node, env: current.env },
        depth,
        nextActive,
        intent,
      });
      return;
    }
    if (isSpreadAssignment(node)) {
      this.scanSpread(current, depth, nextActive);
      return;
    }
    if (
      node.type === "Property" &&
      isPropertyAssignment(node) &&
      [
        "mutationFn",
        "queryFn",
        "onSuccess",
        "onSettled",
        "onMutate",
        "onError",
      ].includes(keyName(node) ?? "")
    ) {
      this.scanOperationProperty({ node, env: current.env }, depth, nextActive);
      return;
    }
    if (node.type === "VariableDeclaration" && isVariableStatement(node)) {
      for (const declaration of node.declarations) {
        const initializer = bareOrUndefined(declaration.init);
        if (initializer && !functionNode(unwrap(initializer))) {
          this.scan({
            value: { node: initializer, env: current.env },
            depth,
            active: nextActive,
          });
        }
      }
      return;
    }
    if (isFunctionDeclaration(node)) {
      return;
    }
    if (this.scanReturnedFunction({ value: current, depth, active, intent })) {
      return;
    }
    // Function arguments and lifecycle callbacks can execute; uncalled local declarations cannot.
    const body = functionNode(node) ? functionBody(node) : undefined;
    if (body) {
      this.scan({
        value: { node: body, env: current.env },
        depth,
        active: nextActive,
      });
      return;
    }
    for (const child of childrenOf(node)) {
      this.scan({
        value: { node: child, env: current.env },
        depth,
        active: nextActive,
      });
    }
  };
}

type MutationOwnershipArgs = {
  call: CallExpression;
  writes: CensusRoute[];
  unresolved: CensusUnresolved[];
};

class CensusAnalyzer {
  readonly modules;
  readonly packageExports;
  readonly calls: CallExpression[] = [];
  readonly mutationFunctions = new Set<Node>();
  readonly readerFunctions = new Set<Node>();
  readonly effectFunctions = new Set<Node>();
  readonly resourceMutationFunctions = new Set<Node>();
  readonly authPluginRoutes;
  readonly mutations: MutationCensusEntry[] = [];
  readonly readers: QueryReaderCensusEntry[] = [];
  targets = new Map<CallExpression, Node>();
  primitiveNames = new Map<CallExpression, string | undefined>();
  constructor(
    inputs: readonly SourceInput[],
    packageExports: ReadonlyMap<string, string>,
  ) {
    this.packageExports = packageExports;
    this.modules = new Map(
      inputs.map((input) => [input.file, indexModule(input)]),
    );
    const routes = new Map<string, string | undefined>();
    for (const entries of this.contractWriteLists()) {
      for (const entry of entries.elements) {
        const node = entry ? unwrap(entry) : undefined;
        if (node?.type !== "ObjectExpression") {
          continue;
        }
        const fields = new Map(
          propertyAssignments(node).map((property) => [
            keyName(property),
            unwrap(property.value),
          ]),
        );
        const type = fields.get("type");
        const method = fields.get("method");
        const route = fields.get("route");
        if (
          type &&
          isStringLiteral(type) &&
          (literalText(type) === "auth-plugin-endpoint" ||
            literalText(type) === "auth-core-endpoint") &&
          method &&
          isStringLiteral(method) &&
          route &&
          isStringLiteral(route)
        ) {
          const normalized = literalText(method).toLowerCase();
          const routeText = literalText(route);
          routes.set(
            routeText,
            routes.has(routeText) && routes.get(routeText) !== normalized
              ? undefined
              : normalized,
          );
        }
      }
    }
    this.authPluginRoutes = routes;
  }
  /**
   * Each contract's list of writes, from the registry module, or from the
   * contracts themselves in a revision that predates it.
   */
  contractWriteLists = (): ArrayExpression[] => {
    const objectProperties = (source: { file: string; name: string }) => {
      const declared = this.modules.get(source.file)?.exports.get(source.name);
      if (declared === undefined) {
        return undefined;
      }
      const value = unwrap(declared);
      return value.type === "ObjectExpression"
        ? propertyAssignments(value)
        : [];
    };
    const registry = objectProperties(RESOURCE_MUTATION_WRITES);
    const lists =
      registry === undefined
        ? (objectProperties(EMBEDDED_MUTATION_WRITES) ?? []).map(
            (contract) =>
              this.property(
                { node: bare(contract.value), env: new Map() },
                "writes",
              )?.node,
          )
        : registry.map((contract) => bare(contract.value));
    return lists
      .map((list) => (list === undefined ? undefined : unwrap(list)))
      .filter(
        (list): list is ArrayExpression => list?.type === "ArrayExpression",
      );
  };
  authClientOperation = (call: CallExpression) => {
    const parts: string[] = [];
    let node = unwrap(call.callee);
    let shape: "static" | "dynamic" = "static";
    while (node.type === "MemberExpression" || node.type === "CallExpression") {
      if (isPropertyAccess(node)) {
        parts.unshift(accessName(node));
      } else if (isElementAccess(node)) {
        const argument = accessArgument(node);
        if (isStringLiteral(argument)) {
          parts.unshift(literalText(argument));
        } else {
          shape = "dynamic";
        }
      } else {
        shape = "dynamic";
      }
      node = unwrap(
        node.type === "MemberExpression" ? node.object : node.callee,
      );
    }
    if (node.type !== "Identifier") {
      return undefined;
    }
    const module = this.moduleFor(node);
    const local = this.localDeclarationFor(node);
    const imported =
      local === undefined ? module?.imports.get(node.name) : local.imported;
    const from =
      module && imported
        ? this.moduleBase(module.file, imported.module)
        : undefined;
    const canonical = from === "apps/web/src/lib/auth-client";
    const named = imported?.imported === "authClient";
    const namespace =
      imported?.imported === "*" && canonical && parts.shift() === "authClient";
    if (!named && !namespace && !canonical && node.name !== "authClient") {
      return undefined;
    }
    if (
      !canonical ||
      (!named && !namespace) ||
      local?.type === "plain" ||
      shape === "dynamic"
    ) {
      return { type: "unproven" } as const;
    }
    return {
      type: "proven",
      route: `/${parts.map(toKebabCase).join("/")}`,
    } as const;
  };
  moduleFor = (node: Node) => this.modules.get(fileOf(node));
  /** The nearest declaration of `identifier` inside its module: a plain
   *  binding, or a destructured one with the export it reads, if any. */
  localDeclarationFor = (identifier: IdentifierNode) => {
    const module = this.moduleFor(identifier);
    if (!module) {
      return undefined;
    }
    for (const scope of ancestors(identifier)) {
      if (
        module.bindings.some(
          (candidate) =>
            candidate.name === identifier.name && candidate.scope === scope,
        )
      ) {
        return { type: "plain", imported: undefined } as const;
      }
      const destructured = module.destructured.findLast(
        (candidate) =>
          candidate.name === identifier.name && candidate.scope === scope,
      );
      if (destructured) {
        return {
          type: "destructured",
          imported: destructured.imported,
        } as const;
      }
    }
    return undefined;
  };
  isResourceMutationFactory = (call: CallExpression) => {
    const module = this.moduleFor(call);
    if (!module) {
      return false;
    }
    const expression = unwrap(call.callee);
    if (expression.type === "Identifier") {
      const imported = module.imports.get(expression.name);
      const target = imported
        ? this.resolveModule(module.file, imported.module)
        : undefined;
      return (
        this.bindingFor(expression) === undefined &&
        imported?.imported === "resourceMutation" &&
        target?.file === "apps/web/src/lib/workspace-realtime.ts" &&
        this.exportedFrom({ module: target, name: "resourceMutation" }) !==
          undefined
      );
    }
    if (isPropertyAccess(expression)) {
      const owner = unwrap(accessObject(expression));
      if (owner.type !== "Identifier") {
        return false;
      }
      const imported = module.imports.get(owner.name);
      const target = imported
        ? this.resolveModule(module.file, imported.module)
        : undefined;
      return (
        this.bindingFor(owner) === undefined &&
        imported?.imported === "*" &&
        accessName(expression) === "resourceMutation" &&
        target?.file === "apps/web/src/lib/workspace-realtime.ts" &&
        this.exportedFrom({ module: target, name: "resourceMutation" }) !==
          undefined
      );
    }
    return false;
  };
  /** Follow only stable values and direct-return factories; merely creating a
   * callable never proves its callback executed. */
  resourceMutationValue = (
    value: Value,
    seen = new Set<Node>(),
  ): Value | undefined => {
    const node = unwrap(value.node);
    if (seen.has(node) || seen.size > 12) {
      return undefined;
    }
    const nextSeen = new Set(seen).add(node);
    if (node.type === "Identifier") {
      const binding = this.bindingFor(node);
      if (binding) {
        const argument = value.env.get(binding.node);
        const initializer = constBindingValue(binding);
        if (argument) {
          return this.resourceMutationValue(argument, nextSeen);
        }
        return initializer
          ? this.resourceMutationValue(
              { node: initializer, env: value.env },
              nextSeen,
            )
          : undefined;
      }
      const resolved = this.resolve(value);
      return resolved.node === node
        ? undefined
        : this.resourceMutationValue(resolved, nextSeen);
    }
    if (node.type !== "CallExpression") {
      return undefined;
    }
    if (this.isResourceMutationFactory(node)) {
      return { node, env: value.env };
    }
    const target = this.resolve({ node: calleeOf(node), env: value.env });
    if (this.stableOptionsFunction(calleeOf(node)) !== target.node) {
      return undefined;
    }
    const parts = functionParts(target.node);
    if (
      (target.node.type !== "ArrowFunctionExpression" &&
        !isFunctionExpression(target.node)) ||
      !parts ||
      parts.generator ||
      parts.async
    ) {
      return undefined;
    }
    // A factory may bind parameters, but optional/default/rest evaluation is not transparent.
    if (parts.params.some(hasParameterEvaluation)) {
      return undefined;
    }
    const body = this.invocation(node, value.env);
    if (
      !body ||
      (isBlock(body.node) &&
        (blockStatements(body.node).length !== 1 ||
          blockStatements(body.node).at(0)?.type !== "ReturnStatement"))
    ) {
      return undefined;
    }
    const returned = this.returned(body);
    return returned
      ? this.resourceMutationValue(returned, nextSeen)
      : undefined;
  };
  moduleBase = (from: string, specifier: string) => {
    const exported = this.packageExports.get(specifier);
    if (exported !== undefined) {
      return exported;
    }
    if (specifier.startsWith("@/")) {
      return `apps/web/src/${specifier.slice(2)}`;
    }
    if (specifier.startsWith(".")) {
      return path.posix.normalize(
        path.posix.join(path.posix.dirname(from), specifier),
      );
    }
    if (specifier.startsWith("@stll/")) {
      const segments = specifier.slice(6).split("/");
      return `packages/${String(segments.at(0))}/src/${segments.slice(1).join("/") || "index"}`;
    }
    return undefined;
  };
  resolveModule = (from: string, specifier: string) => {
    const base = this.moduleBase(from, specifier);
    if (!base) {
      return undefined;
    }
    return [
      base,
      `${base}.ts`,
      `${base}.tsx`,
      `${base}/index.ts`,
      `${base}/index.tsx`,
    ]
      .map((candidate) => this.modules.get(candidate))
      .find((candidate) => candidate !== undefined);
  };
  bindingFor = (identifier: IdentifierNode) => {
    const module = this.moduleFor(identifier);
    if (!module) {
      return undefined;
    }
    for (const scope of ancestors(identifier)) {
      const binding = module.bindings.findLast(
        (candidate) =>
          candidate.name === identifier.name && candidate.scope === scope,
      );
      if (binding) {
        return binding;
      }
    }
    return undefined;
  };
  exportedFrom = ({
    module,
    name,
    seen = new Set<string>(),
  }: ExportedFromArgs): Node | undefined => {
    if (!module || seen.has(`${module.file}:${name}`)) {
      return undefined;
    }
    seen.add(`${module.file}:${name}`);
    const direct = module.exports.get(name);
    if (direct) {
      return direct;
    }
    const reexport = module.reexports.get(name);
    if (reexport) {
      return this.exportedFrom({
        module: this.resolveModule(module.file, reexport.module),
        name: reexport.imported,
        seen,
      });
    }
    for (const specifier of module.exportStars) {
      const found = this.exportedFrom({
        module: this.resolveModule(module.file, specifier),
        name,
        seen,
      });
      if (found) {
        return found;
      }
    }
    return undefined;
  };
  importedPrimitive = ({
    from,
    imported,
    seen = new Set<string>(),
  }: ImportedPrimitiveArgs): string | undefined => {
    if (imported.module.startsWith("@tanstack/")) {
      return imported.imported;
    }
    const module = this.resolveModule(from, imported.module);
    if (!module || seen.has(`${module.file}:${imported.imported}`)) {
      return undefined;
    }
    if (
      (module.file === IDEMPOTENT_MUTATION.file &&
        imported.imported === IDEMPOTENT_MUTATION.name) ||
      (module.file === RESOURCE_MUTATION_HOOK.file &&
        imported.imported === RESOURCE_MUTATION_HOOK.name)
    ) {
      return "useMutation";
    }
    if (
      module.file === RESOURCE_QUERY_HOOK.file &&
      imported.imported === RESOURCE_QUERY_HOOK.name
    ) {
      return "useQuery";
    }
    seen.add(`${module.file}:${imported.imported}`);
    const reexport = module.reexports.get(imported.imported);
    if (reexport) {
      return this.importedPrimitive({
        from: module.file,
        imported: reexport,
        seen,
      });
    }
    for (const specifier of module.exportStars) {
      const found = this.importedPrimitive({
        from: module.file,
        imported: { module: specifier, imported: imported.imported },
        seen,
      });
      if (found) {
        return found;
      }
    }
    return undefined;
  };
  resolve = (value: Value, seen = new Set<Node>()): Value => {
    const node = unwrap(value.node);
    if (seen.has(node)) {
      return { node, env: value.env };
    }
    seen.add(node);
    if (
      node.type === "CallExpression" &&
      this.isResourceMutationFactory(node)
    ) {
      const options = argumentsOf(node).at(0);
      const callback =
        options &&
        this.property({ node: options, env: value.env }, "mutationFn");
      if (callback) {
        // This canonical owner returns a callable that forwards its arguments unchanged.
        return this.resolve(callback, seen);
      }
    }
    if (node.type === "Identifier") {
      const binding = this.bindingFor(node);
      if (binding) {
        const argument = value.env.get(binding.node);
        if (argument) {
          return this.resolve(argument, seen);
        }
        if (binding.value && binding.value !== node) {
          return this.resolve({ node: binding.value, env: value.env }, seen);
        }
        return { node, env: value.env };
      }
      const imported = this.moduleFor(node)?.imports.get(node.name);
      if (imported) {
        const exported = this.exportedFrom({
          module: this.resolveModule(fileOf(node), imported.module),
          name: imported.imported,
        });
        if (exported) {
          return this.resolve({ node: exported, env: value.env }, seen);
        }
      }
    }
    if (node.type === "MemberExpression") {
      const name = isPropertyAccess(node)
        ? accessName(node)
        : propertyName(accessArgument(node));
      const owner = this.resolve(
        { node: accessObject(node), env: value.env },
        seen,
      );
      if (name && owner.node.type === "ObjectExpression") {
        const foundProperty = owner.node.properties.find(
          (candidate) =>
            candidate.type === "Property" && keyName(candidate) === name,
        );
        if (
          foundProperty?.type === "Property" &&
          isPropertyAssignment(foundProperty)
        ) {
          return this.resolve(
            { node: bare(foundProperty.value), env: owner.env },
            seen,
          );
        }
        if (foundProperty && isTsMethod(foundProperty)) {
          return { node: foundProperty, env: owner.env };
        }
      }
      const object = accessObject(node);
      if (name && object.type === "Identifier") {
        const imported = this.moduleFor(node)?.imports.get(object.name);
        if (imported?.imported === "*") {
          const exported = this.exportedFrom({
            module: this.resolveModule(fileOf(node), imported.module),
            name,
          });
          if (exported) {
            return this.resolve({ node: exported, env: value.env }, seen);
          }
        }
      }
    }
    return { node, env: value.env };
  };
  invocation = (call: CallExpression, env: Environment): Value | undefined => {
    const target = this.resolve({ node: calleeOf(call), env });
    const body = functionNode(target.node)
      ? functionBody(target.node)
      : undefined;
    if (!body) {
      return undefined;
    }
    const next = new Map(target.env);
    const callArguments = argumentsOf(call);
    for (const [index, parameter] of functionParameters(
      target.node,
    ).entries()) {
      const argument = callArguments.at(index) ?? elementInitializer(parameter);
      if (argument) {
        next.set(parameter, { node: argument, env });
      }
    }
    return { node: body, env: next };
  };
  primitiveName = (call: CallExpression): string | undefined => {
    const callee = calleeOf(call);
    const name = callName(callee);
    if (!name) {
      return undefined;
    }
    if (callee.type === "Identifier") {
      const canonical = this.resolve({
        node: callee,
        env: new Map(),
      }).node;
      if (canonical.type === "Identifier") {
        const imported = this.moduleFor(canonical)?.imports.get(canonical.name);
        const primitive =
          imported &&
          this.importedPrimitive({
            from: fileOf(canonical),
            imported,
          });
        if (primitive) {
          return primitive;
        }
      }
      const binding = this.bindingFor(callee);
      if (binding?.value && unwrap(binding.value).type === "Identifier") {
        const fake = unwrap(binding.value);
        if (fake.type === "Identifier") {
          const imported = this.moduleFor(fake)?.imports.get(fake.name);
          const primitive =
            imported &&
            this.importedPrimitive({
              from: fileOf(fake),
              imported,
            });
          if (primitive) {
            return primitive;
          }
        }
      }
      const imported = this.moduleFor(call)?.imports.get(name);
      const primitive =
        imported &&
        this.importedPrimitive({
          from: fileOf(call),
          imported,
        });
      if (primitive) {
        return primitive;
      }
    }
    // Preserve unfamiliar spellings as census members rather than losing a new shape.
    return name;
  };
  returned = (value: Value): Value | undefined => {
    if (!isBlock(value.node)) {
      return value;
    }
    const statement = blockStatements(value.node).find(
      (item) => item.type === "ReturnStatement",
    );
    return statement?.type === "ReturnStatement" && statement.argument
      ? { node: bare(statement.argument), env: value.env }
      : undefined;
  };
  optionsOf = (value: Value, depth = 0): Value => {
    const current = this.resolve(value);
    if (current.node.type !== "CallExpression" || depth > 12) {
      return current;
    }
    const primitive = this.primitiveName(current.node);
    if (READERS.has(primitive ?? "") || MUTATIONS.has(primitive ?? "")) {
      const argument = argumentsOf(current.node).at(0);
      return argument
        ? this.optionsOf({ node: argument, env: current.env }, depth + 1)
        : current;
    }
    const body = this.invocation(current.node, current.env);
    const result = body && this.returned(body);
    return result ? this.optionsOf(result, depth + 1) : current;
  };
  optionsFactoryPrimitive = (call: CallExpression): string | undefined => {
    let node = unwrap(call.callee);
    const seen = new Set<Node>();
    while (node.type === "Identifier" && !seen.has(node)) {
      seen.add(node);
      const binding = this.bindingFor(node);
      if (binding) {
        const initializer = constBindingValue(binding);
        if (!initializer) {
          return undefined;
        }
        node = unwrap(initializer);
        continue;
      }
      const imported = this.moduleFor(node)?.imports.get(node.name);
      return imported
        ? this.importedPrimitive({
            from: fileOf(node),
            imported,
          })
        : undefined;
    }
    return undefined;
  };
  stableOptionsFunction = (
    expression: Node,
    seen = new Set<Node>(),
  ): Node | undefined => {
    const node = unwrap(expression);
    if (seen.has(node)) {
      return undefined;
    }
    seen.add(node);
    const parent = parentOf(node);
    if (isVariableDeclaration(parent) && !isConstDeclaration(parent)) {
      return undefined;
    }
    if (node.type !== "Identifier") {
      return functionNode(node) ? node : undefined;
    }
    const binding = this.bindingFor(node);
    if (binding) {
      const initializer = constBindingValue(binding);
      return initializer
        ? this.stableOptionsFunction(initializer, seen)
        : undefined;
    }
    const imported = this.moduleFor(node)?.imports.get(node.name);
    const exported =
      imported &&
      this.exportedFrom({
        module: this.resolveModule(fileOf(node), imported.module),
        name: imported.imported,
      });
    return exported ? this.stableOptionsFunction(exported, seen) : undefined;
  };
  transparentOptions = (value: Value, seen = new Set<Node>()): Value => {
    const current = this.resolve(value);
    if (
      current.node.type !== "CallExpression" ||
      seen.has(current.node) ||
      seen.size > 12
    ) {
      return current;
    }
    seen.add(current.node);
    const primitive = this.optionsFactoryPrimitive(current.node);
    if (
      READER_FACTORIES.has(primitive ?? "") ||
      primitive === "mutationOptions"
    ) {
      const argument = argumentsOf(current.node).at(0);
      return argument
        ? this.transparentOptions({ node: argument, env: current.env }, seen)
        : current;
    }
    const target = this.stableOptionsFunction(calleeOf(current.node));
    if (!target) {
      return current;
    }
    const declaration = parentOf(target);
    const parts = functionParts(target);
    if (
      !functionNode(target) ||
      !parts ||
      parts.async ||
      (isFunctionExpression(target) && parts.generator) ||
      parts.params.some(
        (parameter) =>
          elementInitializer(parameter) !== undefined ||
          elementName(parameter).type !== "Identifier",
      ) ||
      !isVariableDeclaration(declaration) ||
      !isConstDeclaration(declaration)
    ) {
      return current;
    }
    const body = this.invocation(current.node, current.env);
    if (!body) {
      return current;
    }
    if (!isBlock(body.node)) {
      return this.transparentOptions(body, seen);
    }
    const statements = blockStatements(body.node);
    const statement = statements.length === 1 ? statements[0] : undefined;
    return statement?.type === "ReturnStatement" && statement.argument
      ? this.transparentOptions(
          { node: bare(statement.argument), env: body.env },
          seen,
        )
      : current;
  };
  keyOf = (value: Value, depth = 0): CensusKey => {
    const expression = normalize(value.node);
    if (depth > 12) {
      return { expression, factory: null, staticPrefix: [], unresolved: true };
    }
    const current = this.resolve(value);
    if (current.node.type === "ImportExpression") {
      // The compiler reads a dynamic import as a call of `import`, which
      // invokes no function it can follow.
      return {
        expression,
        factory: "import",
        staticPrefix: [],
        unresolved: true,
      };
    }
    if (current.node.type === "CallExpression") {
      const body = this.invocation(current.node, current.env);
      const result = body && this.returned(body);
      const key = result && this.keyOf(result, depth + 1);
      return {
        expression,
        factory: normalize(calleeOf(current.node)),
        staticPrefix: key?.staticPrefix ?? [],
        unresolved: key?.unresolved ?? true,
      };
    }
    if (current.node.type === "ArrayExpression") {
      const staticPrefix: string[] = [];
      let unresolved = false;
      for (const element of current.node.elements) {
        if (element?.type === "SpreadElement") {
          const key = this.keyOf(
            { node: bare(element.argument), env: current.env },
            depth + 1,
          );
          staticPrefix.push(...key.staticPrefix);
          if (key.unresolved) {
            unresolved = true;
            break;
          }
          continue;
        }
        const part = element
          ? this.resolve({ node: bare(element), env: current.env }).node
          : undefined;
        if (
          part &&
          (isStringLiteral(part) ||
            isNumericLiteral(part) ||
            isNoSubstitutionTemplate(part))
        ) {
          staticPrefix.push(literalText(part));
          continue;
        }
        unresolved = true;
        break;
      }
      return {
        expression,
        factory: current.node === value.node ? null : expression,
        staticPrefix,
        unresolved,
      };
    }
    return { expression, factory: null, staticPrefix: [], unresolved: true };
  };
  property = (value: Value, name: string): Value | undefined => {
    const current = this.optionsOf(value);
    if (current.node.type !== "ObjectExpression") {
      return undefined;
    }
    for (const item of current.node.properties.toReversed()) {
      if (item.type === "SpreadElement") {
        const found = this.property(
          { node: bare(item.argument), env: current.env },
          name,
        );
        if (found) {
          return found;
        }
      }
      if (item.type !== "Property" || keyName(item) !== name) {
        continue;
      }
      if (isPropertyAssignment(item)) {
        return { node: bare(item.value), env: current.env };
      }
      if (item.shorthand) {
        return { node: item.value, env: current.env };
      }
      if (isTsMethod(item)) {
        return { node: item, env: current.env };
      }
    }
    return undefined;
  };
  inlineRouteHelperBody = (call: CallExpression): Node | undefined => {
    const callee = unwrap(call.callee);
    if (callee.type !== "Identifier") {
      return undefined;
    }
    const binding = this.bindingFor(callee);
    const initializer =
      binding && !isOwnedApiRoot(this.moduleFor(callee), binding)
        ? constBindingValue(binding)
        : undefined;
    const fn = initializer && unwrap(initializer);
    return fn?.type === "ArrowFunctionExpression" && !isBlock(fn.body)
      ? bare(fn.body)
      : undefined;
  };
  routeOf = (call: CallExpression): CensusRoute | undefined => {
    const auth = this.authClientOperation(call);
    if (auth) {
      const method =
        auth.type === "proven"
          ? this.authPluginRoutes.get(auth.route)
          : undefined;
      return auth.type === "proven" && method
        ? {
            file: fileOf(call),
            route: auth.route,
            method,
            expression: normalize(call),
          }
        : undefined;
    }
    const callee = calleeOf(call);
    const method = callName(callee);
    if (!method || !METHODS.has(method) || !isPropertyAccess(callee)) {
      return undefined;
    }
    const parts: string[] = [];
    let node: Node = accessObject(callee);
    const seen = new Set<Node>();
    while (true) {
      node = unwrap(node);
      if (seen.has(node)) {
        return undefined;
      }
      seen.add(node);
      if (isPropertyAccess(node)) {
        parts.unshift(accessName(node));
        node = accessObject(node);
        continue;
      }
      if (isElementAccess(node)) {
        const argument = accessArgument(node);
        parts.unshift(
          isStringLiteral(argument) ? literalText(argument) : ":dynamic",
        );
        node = accessObject(node);
        continue;
      }
      if (node.type === "CallExpression") {
        if (isApiRequestCall(node)) {
          return undefined;
        }
        const helperBody = this.inlineRouteHelperBody(node);
        if (helperBody) {
          node = helperBody;
          continue;
        }
        parts.unshift(...routeCallSegmentParts(node));
        node = calleeOf(node);
        continue;
      }
      if (node.type !== "Identifier") {
        return undefined;
      }
      const binding = this.bindingFor(node);
      if (binding && !isOwnedApiRoot(this.moduleFor(node), binding)) {
        const initializer = constBindingValue(binding);
        if (!initializer) {
          return undefined;
        }
        const expression = unwrap(initializer);
        if (
          expression.type === "CallExpression" &&
          !isRouteSegmentCall(expression)
        ) {
          return undefined;
        }
        node = initializer;
        continue;
      }
      const imported = this.moduleFor(node)?.imports.get(node.name);
      if (
        !/(?:^api$|apiClient|^client$)/u.test(node.name) &&
        imported?.imported !== "api"
      ) {
        return undefined;
      }
      return {
        file: fileOf(call),
        route: `/${parts.join("/")}`,
        method,
        expression: normalize(call),
      };
    }
  };
  location = (call: CallExpression): CensusLocation => {
    const names: string[] = [];
    for (const node of ancestors(call).toReversed()) {
      if (
        (node.type === "FunctionDeclaration" ||
          node.type === "TSDeclareFunction") &&
        node.id
      ) {
        names.push(node.id.name);
      }
      if (isVariableDeclaration(node)) {
        const name = declarationName(node);
        if (name.type === "Identifier") {
          names.push(name.name);
        }
      }
      if (isTsMethod(node)) {
        names.push(keyName(node) ?? "computed");
      }
      if (node.type === "Property" && isPropertyAssignment(node)) {
        const initializer = bare(node.value);
        if (
          initializer.type === "ArrowFunctionExpression" ||
          isFunctionExpression(initializer)
        ) {
          names.push(keyName(node) ?? "computed");
        }
      }
    }
    const file = fileOf(call);
    const { line, column } =
      this.modules.get(file)?.locate(call.start) ??
      panic(`${file} is not an indexed module`);
    const callee = normalize(calleeOf(call));
    return {
      id: `${file}:${names.join("/") || "module"}:${callee}`,
      file,
      line,
      column,
      callee,
    };
  };
  collisions = new Map<string, number>();
  uniqueLocation = (call: CallExpression) => {
    const entry = this.location(call);
    const count = (this.collisions.get(entry.id) ?? 0) + 1;
    this.collisions.set(entry.id, count);
    return count === 1 ? entry : { ...entry, id: `${entry.id}#${count}` };
  };
  collectCalls = () => {
    for (const module of this.modules.values()) {
      const visit = (node: Node) => {
        if (node.type === "CallExpression") {
          this.calls.push(node);
        }
        for (const child of childrenOf(node)) {
          visit(child);
        }
      };
      visit(module.source);
    }
    // Fixed point: imported aliases and arbitrarily nested local wrappers retain their callers.
    const containingFunction = (node: Node) =>
      ancestors(node).find(functionNode);
    this.targets = new Map(
      this.calls.map((call) => [
        call,
        this.resolve({ node: calleeOf(call), env: new Map() }).node,
      ]),
    );
    this.primitiveNames = new Map(
      this.calls.map((call) => [call, this.primitiveName(call)]),
    );
    for (const call of this.calls) {
      if (
        !this.routeOf(call) &&
        !this.authClientOperation(call) &&
        !CACHE_EFFECTS.has(this.primitiveNames.get(call) ?? "") &&
        !MUTATIONS.has(this.primitiveNames.get(call) ?? "") &&
        !this.isExecutingReader(call)
      ) {
        continue;
      }
      for (const owner of ancestors(call).filter(functionNode)) {
        this.effectFunctions.add(owner);
      }
    }
    let changed = true;
    while (changed) {
      changed = false;
      for (const call of this.calls) {
        if (this.propagateResourceMutationFunctions(call)) {
          changed = true;
        }
        if (this.propagateReaderFunctions(call)) {
          changed = true;
        }
        const primitive = this.primitiveNames.get(call);
        const target = this.targets.get(call);
        if (target && this.effectFunctions.has(target)) {
          for (const owner of ancestors(call).filter(functionNode)) {
            if (!this.effectFunctions.has(owner)) {
              this.effectFunctions.add(owner);
              changed = true;
            }
          }
        }
        if (
          !MUTATIONS.has(primitive ?? "") &&
          !(target && this.mutationFunctions.has(target))
        ) {
          continue;
        }
        const owner = containingFunction(call);
        if (owner && !this.mutationFunctions.has(owner)) {
          this.mutationFunctions.add(owner);
          changed = true;
        }
      }
    }
  };
  isExecutingReader = (call: CallExpression) => {
    const primitive = this.primitiveNames.get(call) ?? "";
    return (
      READERS.has(primitive) &&
      !READER_FACTORIES.has(primitive) &&
      this.readerDisposition(call) !== "excluded"
    );
  };
  /** Reachability makes opaque owned callbacks inspectable; it grants no
   * execution or contract credit and never affects the transitive census. */
  propagateResourceMutationFunctions = (call: CallExpression): boolean => {
    const target = this.targets.get(call);
    if (
      !this.isResourceMutationFactory(call) &&
      !(target && this.resourceMutationFunctions.has(target))
    ) {
      return false;
    }
    let changed = false;
    for (const owner of ancestors(call).filter(functionNode)) {
      if (!this.resourceMutationFunctions.has(owner)) {
        this.resourceMutationFunctions.add(owner);
        changed = true;
      }
    }
    return changed;
  };
  propagateReaderFunctions = (call: CallExpression) => {
    const target = this.targets.get(call);
    if (
      !this.isExecutingReader(call) &&
      !(target && this.readerFunctions.has(target))
    ) {
      return false;
    }
    let changed = false;
    for (const owner of ancestors(call).filter(functionNode)) {
      if (!this.readerFunctions.has(owner)) {
        this.readerFunctions.add(owner);
        changed = true;
      }
    }
    return changed;
  };
  classifyCall = (call: CallExpression) => {
    const primitive = this.primitiveNames.get(call);
    const target = this.targets.get(call);
    const mutation =
      MUTATIONS.has(primitive ?? "") ||
      (target !== undefined && this.mutationFunctions.has(target));
    const readerDisposition = this.readerDisposition(call);
    const readerWrapper =
      target !== undefined && this.readerFunctions.has(target);
    const reader =
      (READERS.has(primitive ?? "") && readerDisposition !== "excluded") ||
      readerWrapper;
    return { primitive, mutation, readerDisposition, readerWrapper, reader };
  };
  mutationOwnership = ({ call, writes, unresolved }: MutationOwnershipArgs) => {
    const scanner = new CallScanner(this, "outside-mutations");
    const argument = MUTATIONS.has(this.primitiveName(call) ?? "")
      ? argumentsOf(call).at(0)
      : undefined;
    const body = argument
      ? { node: argument, env: new Map<Node, Value>() }
      : this.invocation(call, new Map());
    if (body) {
      scanner.scan({ value: body, depth: 0 });
    } else {
      scanner.unknown("unresolved-mutation-wrapper", call);
    }
    if (
      MUTATIONS.has(this.primitiveName(call) ?? "") &&
      scanner.resourceMutations.length === 0
    ) {
      return { ownWrites: writes, ownUnresolved: unresolved };
    }
    return {
      ownWrites: scanner.deduplicate(
        scanner.routes.filter(
          ({ method }) => method !== "get" && method !== "head",
        ),
      ),
      ownUnresolved: scanner.deduplicate(scanner.unresolved),
      ...(scanner.resourceMutations.length > 0
        ? { resourceMutations: scanner.deduplicate(scanner.resourceMutations) }
        : {}),
    };
  };
  analyzeCall = (call: CallExpression) => {
    const { primitive, mutation, readerDisposition, readerWrapper, reader } =
      this.classifyCall(call);
    if (!mutation && !reader) {
      return;
    }
    const {
      routes,
      effects,
      unresolved,
      wrapperOf,
      readerOf,
      readerOptions,
      deduplicate,
      optionsNodes,
      unknown,
      scan,
    } = new CallScanner(this, "transitive");
    if (reader && !readerWrapper && readerDisposition === "ambiguous") {
      unknown("unresolved-query-client-receiver", calleeOf(call));
    }
    const argument = argumentsOf(call).at(readerOptionsIndex(primitive));
    const env: Environment = new Map();
    if ((mutation && !MUTATIONS.has(primitive ?? "")) || readerWrapper) {
      const body = this.invocation(call, env);
      if (body) {
        scan({ value: body, depth: 0 });
      } else {
        unknown(
          mutation
            ? "unresolved-mutation-wrapper"
            : "unresolved-reader-wrapper",
          call,
        );
      }
    } else if (argument) {
      const options = this.resolve({ node: argument, env });
      optionsNodes.add(options.node);
      if (
        options.node.type !== "ObjectExpression" &&
        !isCallLike(options.node)
      ) {
        unknown("dynamic-options", argument);
      }
      scan({ value: options, depth: 0 });
    } else {
      unknown("options-missing", call);
    }
    const callLocation = this.uniqueLocation(call);
    if (mutation) {
      const writes = deduplicate(
        routes.filter(({ method }) => method !== "get" && method !== "head"),
      );
      if (writes.length === 0) {
        unknown("no-static-write-route", call);
      }
      const allUnresolved = deduplicate(unresolved);
      this.mutations.push({
        ...callLocation,
        kind: mutationKind(primitive),
        wrapperOf: [...wrapperOf].toSorted(),
        writes,
        ...this.mutationOwnership({ call, writes, unresolved: allUnresolved }),
        cacheEffects: deduplicate(effects),
        readerIds: [],
        unresolved: allUnresolved,
      });
    }
    if (reader) {
      let options = argument && this.optionsOf({ node: argument, env });
      if (readerWrapper) {
        options = readerOptions.length === 1 ? readerOptions.at(0) : undefined;
      }
      const key = options && this.property(options, "queryKey");
      if (readerWrapper && readerOptions.length !== 1) {
        unknown("reader-wrapper-option-count-unresolved", call);
      }
      if (!key) {
        unknown("reader-key-unresolved", call);
      }
      this.readers.push({
        ...callLocation,
        kind: readerWrapper ? "wrapper" : (primitive ?? "unknown"),
        wrapperOf: [...readerOf].toSorted(),
        key: key ? this.keyOf(key) : null,
        routes: deduplicate(routes),
        unresolved: deduplicate(unresolved),
      });
    }
  };
  readerDisposition = (
    call: CallExpression,
  ): "known" | "ambiguous" | "excluded" => {
    const primitive = this.primitiveNames.get(call);
    if (!AMBIGUOUS_READER_NAMES.has(primitive ?? "")) {
      return "known";
    }
    const target = this.targets.get(call);
    if (target && functionNode(target)) {
      return "excluded";
    }
    // QueryClient requires options; a zero-argument query on an unknown
    // receiver belongs to another API, such as the browser's LockManager.
    const unresolvedDisposition =
      call.arguments.length === 0 ? "excluded" : "ambiguous";
    const expression = unwrap(call.callee);
    if (expression.type !== "MemberExpression") {
      return unresolvedDisposition;
    }
    const receiver = this.resolve({
      node: accessObject(expression),
      env: new Map(),
    }).node;
    if (
      receiver.type === "CallExpression" &&
      this.primitiveName(receiver) === "useQueryClient"
    ) {
      return "known";
    }
    const constructor =
      receiver.type === "NewExpression" ? bare(receiver.callee) : undefined;
    if (constructor?.type !== "Identifier") {
      return unresolvedDisposition;
    }
    const imported = this.moduleFor(receiver)?.imports.get(constructor.name);
    return imported?.module.startsWith("@tanstack/") &&
      imported.imported === "QueryClient"
      ? "known"
      : unresolvedDisposition;
  };
  analyze = () => {
    this.collectCalls();
    for (const call of this.calls) {
      this.analyzeCall(call);
    }
    const family = (route: string) =>
      route.split("/").find((part) => part && !part.startsWith(":"));
    for (const mutation of this.mutations) {
      const families = new Set(
        mutation.writes.map(({ route }) => family(route)),
      );
      mutation.readerIds = this.readers
        .filter((reader) =>
          reader.routes.some(({ route }) => families.has(family(route))),
        )
        .map(({ id }) => id)
        .toSorted();
    }
    const realtimeModule = this.modules.get(
      "apps/web/src/lib/workspace-realtime.ts",
    );
    const realtime = realtimeModule && [...realtimeModule.exports.entries()];
    return {
      schemaVersion: 2,
      baselineSnapshot: true,
      analysis:
        "TypeScript syntax; route-family reader links are candidates, not proof of entity equivalence; unknown dynamic values are explicit.",
      scope: { files: [...this.modules.keys()].toSorted() },
      mutations: this.mutations.toSorted((a, b) => compareCodeUnit(a.id, b.id)),
      readers: this.readers.toSorted((a, b) => compareCodeUnit(a.id, b.id)),
      realtimePolicy: realtime
        ? {
            file: realtimeModule.file,
            resourceToScopes: exportText(
              realtimeModule,
              "RESOURCE_REALTIME_QUERY_POLICY",
            ),
            scopeToKeys: exportText(
              realtimeModule,
              "getResourceQueryScopeKeys",
            ),
            note: "Existing realtime owner; policy metadata does not prove an API route emits an event or shares a resource type.",
          }
        : null,
    };
  };
}
/** Syntax analysis deliberately reports unknowns; it never executes application modules. */
export const inspectMutationQuerySources = (
  inputs: readonly SourceInput[],
  packageExports: ReadonlyMap<string, string> = new Map(),
) => new CensusAnalyzer(inputs, packageExports).analyze();

export type MutationQueryCensus = ReturnType<
  typeof inspectMutationQuerySources
>;

/** The files a census reads: the working tree, or the tree of one commit. */
export type CensusTree = {
  /** Repository-relative files matching a glob. */
  glob: (pattern: string) => string[];
  read: (file: string) => string;
};

export const workingTree = (root: string): CensusTree => ({
  glob: (pattern) => [...new Bun.Glob(pattern).scanSync({ cwd: root })],
  read: (file) => readFileSync(path.join(root, file), "utf-8"),
});

const CENSUS_TREE_PREFIXES = ["apps/web/", "packages/"];

/**
 * The census's files as one commit holds them, read in a single
 * `git cat-file --batch` so a whole tree costs two processes.
 */
export const revisionTree = (root: string, revision: string): CensusTree => {
  const listing = Bun.spawnSync(
    [
      "git",
      "ls-tree",
      "-r",
      "-z",
      "--name-only",
      revision,
      "--",
      "apps/web",
      "packages",
    ],
    { cwd: root },
  );
  if (listing.exitCode !== 0) {
    return panic(`Cannot list the files of ${revision}`);
  }
  const files = listing.stdout
    .toString()
    .split("\0")
    .filter(
      (file) =>
        file !== "" &&
        CENSUS_TREE_PREFIXES.some((prefix) => file.startsWith(prefix)) &&
        /\.(?:[cm]?[jt]sx?|json)$/u.test(file) &&
        !file.includes("/node_modules/"),
    );
  const batch = Bun.spawnSync(["git", "cat-file", "--batch"], {
    cwd: root,
    stdin: Buffer.from(files.map((file) => `${revision}:${file}\n`).join("")),
  });
  if (batch.exitCode !== 0) {
    return panic(`Cannot read the files of ${revision}`);
  }
  const output = batch.stdout;
  const texts = new Map<string, string>();
  let offset = 0;
  for (const file of files) {
    const headerEnd = output.indexOf(0x0a, offset);
    const header = output.subarray(offset, headerEnd).toString();
    const size = Number(header.split(" ").at(2));
    if (!header.includes(" blob ") || !Number.isInteger(size)) {
      return panic(`Unexpected cat-file header for ${file}: ${header}`);
    }
    const start = headerEnd + 1;
    texts.set(file, output.subarray(start, start + size).toString("utf-8"));
    offset = start + size + 1;
  }
  return {
    glob: (pattern) => {
      const glob = new Bun.Glob(pattern);
      return [...texts.keys()].filter((file) => glob.match(file));
    },
    read: (file) =>
      texts.get(file) ??
      panic(`${file} is not in the census tree of ${revision}`),
  };
};

export const generateMutationQueryCensus = (
  root: string,
  tree: CensusTree = workingTree(root),
) => {
  const packageDirectories = tree.glob("packages/*/package.json").toSorted();
  const manifests = new Map(
    packageDirectories.map((file) => {
      const manifest = JSON.parse(tree.read(file));
      return [manifest.name, { directory: path.posix.dirname(file), manifest }];
    }),
  );
  const packages = new Set<string>();
  const packageExports = new Map<string, string>();
  for (const [name, { directory, manifest }] of manifests) {
    if (!manifest.exports || typeof manifest.exports !== "object") {
      continue;
    }
    for (const [specifier, target] of Object.entries(manifest.exports)) {
      if (
        typeof target !== "string" ||
        !target.startsWith("./src/") ||
        !specifier.startsWith(".")
      ) {
        continue;
      }
      packageExports.set(
        specifier === "." ? name : `${String(name)}/${specifier.slice(2)}`,
        path.posix.join(directory, target),
      );
    }
  }
  const visitDependencies = (manifest: {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  }) => {
    for (const name of Object.keys({
      ...manifest.dependencies,
      ...manifest.devDependencies,
    }).toSorted()) {
      const dependency = manifests.get(name);
      if (!dependency || packages.has(dependency.directory)) {
        continue;
      }
      packages.add(dependency.directory);
      visitDependencies(dependency.manifest);
    }
  };
  visitDependencies(JSON.parse(tree.read("apps/web/package.json")));
  const files: string[] = [];
  for (const directory of ["apps/web", ...[...packages].toSorted()]) {
    for (const file of tree.glob(
      `${directory}/src/**/*.{ts,tsx,js,jsx,mts,cts}`,
    )) {
      if (isMutationQueryCensusSource(file)) {
        files.push(file);
      }
    }
  }
  const census = inspectMutationQuerySources(
    files.toSorted().map((file) => ({ file, text: tree.read(file) })),
    packageExports,
  );
  return {
    ...census,
    scope: {
      ...census.scope,
      packages: [...packages].toSorted(),
      selection:
        "All production src files in web and its transitive workspace dependencies (including dev dependencies); conservative package-level superset.",
    },
  };
};

// The census is derived on demand (the invalidation guard builds it in
// memory); this prints it for inspection and is never committed.
if (import.meta.main) {
  if (process.argv.length > 2) {
    process.stderr.write("Usage: bun scripts/mutation-query-census.ts\n");
    process.exit(1);
  }
  const root = path.resolve(import.meta.dir, "..");
  process.stdout.write(
    `${JSON.stringify(generateMutationQueryCensus(root), null, 2)}\n`,
  );
}
