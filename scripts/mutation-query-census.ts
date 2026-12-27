import { toKebabCase } from "@better-auth/core/utils/string";
import { panic } from "better-result";
import { readFileSync } from "node:fs";
import path from "node:path";
import { visitorKeys } from "oxc-parser";

import { compareCodeUnit } from "@stll/collation";
import { pushEach } from "@stll/collections";

import {
  API_CLIENT_CLIENT_MODULES,
  API_CLIENT_REQUEST_METHODS,
} from "../.oxlint-plugins/api-client-chain.ts";
import {
  listCommitBlobs,
  readBlobs,
} from "../packages/scripts/src/git-objects";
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
import { AUTH_ROUTE_EFFECTS } from "./auth-client-routes";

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
/** A call, or the construction of a reader such as `new QueryObserver`. */
type CallNode = CallExpression | Extract<Node, { type: "NewExpression" }>;
const calleeOf = (node: CallNode): Node => bare(node.callee);
const argumentsOf = (node: CallNode): Node[] =>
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
const RESOURCE_MUTATION_FACTORY = "resourceMutation";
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
/**
 * How a function or class takes the options it reads with: as one argument, as
 * the `queries` of its argument, or as a list of its own.
 */
export type ReaderInput = {
  argument: 0 | 1;
  shape: "options" | "queries" | "list";
};
const OPTIONS = { argument: 0, shape: "options" } as const;
const CLIENT_OPTIONS = { argument: 1, shape: "options" } as const;
const QUERIES = { argument: 0, shape: "queries" } as const;
const CLIENT_LIST = { argument: 1, shape: "list" } as const;
const LIST = { argument: 0, shape: "list" } as const;
/** Reads nothing by itself. */
const NO_READER = null;

/** Every value `@tanstack/react-query` exports. */
const QUERY_LIBRARY_EXPORTS = {
  CancelledError: NO_READER,
  HydrationBoundary: NO_READER,
  InfiniteQueryObserver: CLIENT_OPTIONS,
  IsRestoringProvider: NO_READER,
  Mutation: NO_READER,
  MutationCache: NO_READER,
  MutationObserver: NO_READER,
  QueriesObserver: CLIENT_LIST,
  Query: NO_READER,
  QueryCache: NO_READER,
  QueryClient: NO_READER,
  QueryClientContext: NO_READER,
  QueryClientProvider: NO_READER,
  QueryErrorResetBoundary: NO_READER,
  QueryObserver: CLIENT_OPTIONS,
  dataTagErrorSymbol: NO_READER,
  dataTagSymbol: NO_READER,
  defaultScheduler: NO_READER,
  defaultShouldDehydrateMutation: NO_READER,
  defaultShouldDehydrateQuery: NO_READER,
  dehydrate: NO_READER,
  dehydrateQuery: NO_READER,
  environmentManager: NO_READER,
  experimental_streamedQuery: NO_READER,
  focusManager: NO_READER,
  hashKey: NO_READER,
  hydrate: NO_READER,
  infiniteQueryOptions: OPTIONS,
  isCancelledError: NO_READER,
  isServer: NO_READER,
  keepPreviousData: NO_READER,
  matchMutation: NO_READER,
  matchQuery: NO_READER,
  mutationOptions: NO_READER,
  noop: NO_READER,
  notifyManager: NO_READER,
  onlineManager: NO_READER,
  partialMatchKey: NO_READER,
  queryOptions: OPTIONS,
  replaceEqualDeep: NO_READER,
  shouldThrowError: NO_READER,
  skipToken: NO_READER,
  subscribeToSnapshot: NO_READER,
  timeoutManager: NO_READER,
  unsetMarker: NO_READER,
  useInfiniteQuery: OPTIONS,
  useIsFetching: NO_READER,
  useIsMutating: NO_READER,
  useIsRestoring: NO_READER,
  useMutation: NO_READER,
  useMutationState: NO_READER,
  usePrefetchInfiniteQuery: OPTIONS,
  usePrefetchQuery: OPTIONS,
  useQueries: QUERIES,
  useQuery: OPTIONS,
  useQueryClient: NO_READER,
  useQueryErrorResetBoundary: NO_READER,
  useSuspenseInfiniteQuery: OPTIONS,
  useSuspenseQueries: QUERIES,
  useSuspenseQuery: OPTIONS,
} as const satisfies Record<string, ReaderInput | null>;

/** Every method of its `QueryClient`. */
const QUERY_CLIENT_METHODS = {
  cancelQueries: NO_READER,
  clear: NO_READER,
  defaultMutationOptions: NO_READER,
  defaultQueryOptions: NO_READER,
  ensureInfiniteQueryData: OPTIONS,
  ensureQueryData: OPTIONS,
  fetchInfiniteQuery: OPTIONS,
  fetchQuery: OPTIONS,
  getDefaultOptions: NO_READER,
  getMutationCache: NO_READER,
  getMutationDefaults: NO_READER,
  getQueriesData: NO_READER,
  getQueryCache: NO_READER,
  getQueryData: NO_READER,
  getQueryDefaults: NO_READER,
  getQueryState: NO_READER,
  infiniteQuery: OPTIONS,
  invalidateQueries: NO_READER,
  isFetching: NO_READER,
  isMutating: NO_READER,
  mount: NO_READER,
  prefetchInfiniteQuery: OPTIONS,
  prefetchQuery: OPTIONS,
  query: OPTIONS,
  refetchQueries: NO_READER,
  removeQueries: NO_READER,
  resetQueries: NO_READER,
  resumePausedMutations: NO_READER,
  setDefaultOptions: NO_READER,
  setMutationDefaults: NO_READER,
  setQueriesData: NO_READER,
  setQueryData: NO_READER,
  setQueryDefaults: NO_READER,
  unmount: NO_READER,
} as const satisfies Record<string, ReaderInput | null>;

/** Every method of its query observers, which take new options once made. */
const QUERY_OBSERVER_METHODS = {
  bindMethods: NO_READER,
  createResult: NO_READER,
  destroy: NO_READER,
  fetch: NO_READER,
  fetchNextPage: NO_READER,
  fetchOptimistic: OPTIONS,
  fetchPreviousPage: NO_READER,
  getCurrentQuery: NO_READER,
  getCurrentResult: NO_READER,
  getObservers: NO_READER,
  // Answers from the cache.
  getOptimisticResult: NO_READER,
  getQueries: NO_READER,
  onQueryUpdate: NO_READER,
  onSubscribe: NO_READER,
  onUnsubscribe: NO_READER,
  refetch: NO_READER,
  setOptions: OPTIONS,
  setQueries: LIST,
  shouldFetchOnReconnect: NO_READER,
  shouldFetchOnWindowFocus: NO_READER,
  trackProp: NO_READER,
  trackResult: NO_READER,
  updateResult: NO_READER,
} as const satisfies Record<string, ReaderInput | null>;
const QUERY_OBSERVERS = [
  "InfiniteQueryObserver",
  "QueriesObserver",
  "QueryObserver",
] as const satisfies (keyof typeof QUERY_LIBRARY_EXPORTS)[];
/** Other libraries have methods of these names; the receiver tells them apart. */
const OBSERVER_READER_METHODS: ReadonlySet<string> = new Set(
  Object.entries(QUERY_OBSERVER_METHODS).flatMap(([name, input]) =>
    input === null ? [] : [name],
  ),
);

/** The web app's own readers (`apps/web/src/lib/react-query.ts`). */
const ROUTE_READER_HELPERS = {
  ensureRouteQueryData: CLIENT_OPTIONS,
  ensureRouteInfiniteQueryData: CLIENT_OPTIONS,
  fetchRouteQuery: CLIENT_OPTIONS,
  prefetchRouteQuery: CLIENT_OPTIONS,
  prefetchRouteInfiniteQuery: CLIENT_OPTIONS,
  prefetchNonCriticalQuery: CLIENT_OPTIONS,
  prefetchNonCriticalInfiniteQuery: CLIENT_OPTIONS,
} as const satisfies Record<string, ReaderInput>;

/** What each reader reads with. The census and the invalidation check both
 *  take the options of a call from here. */
export const READER_INPUTS: ReadonlyMap<string, ReaderInput> = new Map(
  Object.entries({
    ...QUERY_LIBRARY_EXPORTS,
    ...QUERY_CLIENT_METHODS,
    ...QUERY_OBSERVER_METHODS,
    ...ROUTE_READER_HELPERS,
  }).flatMap(([name, input]) => (input === null ? [] : [[name, input]])),
);

const differences = (
  owner: string,
  actual: readonly string[],
  classified: Readonly<Record<string, unknown>>,
): string[] => [
  ...actual
    .filter((name) => !Object.hasOwn(classified, name))
    .map((name) => `${owner} ${name} is not classified as a reader or not`),
  ...Object.keys(classified)
    .filter((name) => !actual.includes(name))
    .map((name) => `${owner} ${name} no longer exists`),
];

/** What the installed query library offers that is not classified above, or no
 *  longer offers: an unknown reader would otherwise go unseen. */
export const queryLibraryGaps = (library: {
  exports: readonly string[];
  clientMethods: readonly string[];
  observerMethods: readonly string[];
}): string[] => [
  ...differences(
    "@tanstack/react-query",
    library.exports,
    QUERY_LIBRARY_EXPORTS,
  ),
  ...differences("QueryClient", library.clientMethods, QUERY_CLIENT_METHODS),
  ...differences(
    "A query observer's",
    library.observerMethods,
    QUERY_OBSERVER_METHODS,
  ),
];
/** What the installed query library offers, as the web app resolves it. */
export const installedQueryLibrary = async (root: string) => {
  const library: unknown = await import(
    Bun.resolveSync("@tanstack/react-query", path.join(root, "apps/web"))
  );
  if (typeof library !== "object" || library === null) {
    return panic("Cannot read the installed query library");
  }
  const methodsOf = (name: string): string[] => {
    const owner: unknown = Reflect.get(library, name);
    return typeof owner === "function"
      ? Object.getOwnPropertyNames(owner.prototype).filter(
          (method) => method !== "constructor",
        )
      : panic(`The installed query library has no ${name}`);
  };
  return {
    exports: Object.keys(library),
    clientMethods: methodsOf("QueryClient"),
    observerMethods: [...new Set(QUERY_OBSERVERS.flatMap(methodsOf))],
  };
};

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
/** Auth client routes that only read, so a mutation reaching them owes no
 *  contract write. Any other auth client call stays unresolved until a
 *  contract declares it. */
const AUTH_CLIENT_READ_ROUTES: ReadonlySet<string> = new Set(
  Object.entries(AUTH_ROUTE_EFFECTS)
    .filter(([, { declares }]) => declares === "read")
    .map(([route]) => route),
);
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
type CensusLocation = {
  id: string;
  file: string;
  line: number;
  column: number;
  callee: string;
};
type DeclaredMutationOwner = "resourceMutation" | "useResourceMutation";
/** A declared resource mutation and the writes it executes. */
export type DeclaredMutationCensusEntry = CensusLocation & {
  owner: DeclaredMutationOwner;
  writes: CensusRoute[];
  unresolved: CensusUnresolved[];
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
const readerArgument = (
  call: CallNode,
  primitive: string | undefined,
): Node | undefined =>
  argumentsOf(call).at(READER_INPUTS.get(primitive ?? "")?.argument ?? 0);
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
  current: Value & { node: CallNode };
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

class CallScanner {
  readonly analyzer;
  constructor(analyzer: CensusAnalyzer) {
    this.analyzer = analyzer;
  }
  readonly routes: CensusRoute[] = [];
  readonly unresolved: CensusUnresolved[] = [];
  readonly readerOf = new Set<string>();
  readonly readerOptions: Value[] = [];
  readonly visited = new Set<string>();
  readonly scanned = new Set<string>();
  readonly optionsNodes = new Set<Node>();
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
    if (isCallLike(node) || this.analyzer.isReaderConstruction(node)) {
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
      const argument = readerArgument(node, name);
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
        (name === "setQueryData" ||
          this.analyzer.property(
            { node: argument, env: current.env },
            "queryKey",
          ));
      if (!key) {
        this.unknown("cache-effect-without-static-key", node);
      }
    }
    if (MUTATIONS.has(name ?? "")) {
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
        const scanBody = { evaluate: this.scanEvaluation, inspect: this.scan }[
          intent
        ];
        scanBody({ value: body, depth: depth + 1, active: nextActive });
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
  invocationBody = (call: CallNode, env: Environment): Value | undefined => {
    const target = this.analyzer.resolve({ node: calleeOf(call), env });
    return this.analyzer.effectFunctions.has(target.node)
      ? this.analyzer.invocation(call, env)
      : undefined;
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
    if (
      node.type === "CallExpression" ||
      this.analyzer.isReaderConstruction(node)
    ) {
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

class CensusAnalyzer {
  readonly modules;
  readonly packageExports;
  readonly calls: CallNode[] = [];
  readonly readerFunctions = new Set<Node>();
  readonly effectFunctions = new Set<Node>();
  readonly authPluginRoutes;
  readonly declaredMutations: DeclaredMutationCensusEntry[] = [];
  readonly readers: QueryReaderCensusEntry[] = [];
  targets = new Map<CallNode, Node>();
  primitiveNames = new Map<CallNode, string | undefined>();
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
  authClientOperation = (call: CallNode) => {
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
  /** The canonical owner a call names, imported by name or as a namespace. */
  declaredMutationOwner = (
    call: CallNode,
  ): DeclaredMutationOwner | undefined => {
    const module = this.moduleFor(call);
    const callee = unwrap(call.callee);
    const base = unwrap(
      isPropertyAccess(callee) ? accessObject(callee) : callee,
    );
    if (!module || base.type !== "Identifier" || this.bindingFor(base)) {
      return undefined;
    }
    const imported = module.imports.get(base.name);
    const target = imported && this.resolveModule(module.file, imported.module);
    if (target?.file !== RESOURCE_MUTATION_HOOK.file) {
      return undefined;
    }
    let name = imported?.imported;
    if (base !== callee) {
      name = name === "*" ? accessName(callee) : undefined;
    }
    return name === RESOURCE_MUTATION_FACTORY ||
      name === RESOURCE_MUTATION_HOOK.name
      ? name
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
      this.declaredMutationOwner(node) === RESOURCE_MUTATION_FACTORY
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
  invocation = (call: CallNode, env: Environment): Value | undefined => {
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
  primitiveName = (call: CallNode): string | undefined => {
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
    if (READER_INPUTS.has(primitive ?? "") || MUTATIONS.has(primitive ?? "")) {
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
          pushEach(staticPrefix, key.staticPrefix);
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
  routeOf = (call: CallNode): CensusRoute | undefined => {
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
        for (const part of routeCallSegmentParts(node).toReversed()) {
          parts.unshift(part);
        }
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
  location = (call: CallNode): CensusLocation => {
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
  uniqueLocation = (call: CallNode) => {
    const entry = this.location(call);
    const count = (this.collisions.get(entry.id) ?? 0) + 1;
    this.collisions.set(entry.id, count);
    return count === 1 ? entry : { ...entry, id: `${entry.id}#${count}` };
  };
  collectCalls = () => {
    for (const module of this.modules.values()) {
      const visit = (node: Node) => {
        if (node.type === "CallExpression" || node.type === "NewExpression") {
          this.calls.push(node);
        }
        for (const child of childrenOf(node)) {
          visit(child);
        }
      };
      visit(module.source);
    }
    // Fixed point: imported aliases and arbitrarily nested local wrappers retain their callers.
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
        if (this.propagateReaderFunctions(call)) {
          changed = true;
        }
        const target = this.targets.get(call);
        if (target && this.effectFunctions.has(target)) {
          for (const owner of ancestors(call).filter(functionNode)) {
            if (!this.effectFunctions.has(owner)) {
              this.effectFunctions.add(owner);
              changed = true;
            }
          }
        }
      }
    }
  };
  isExecutingReader = (call: CallNode) => {
    const primitive = this.primitiveNames.get(call) ?? "";
    return (
      READER_INPUTS.has(primitive) &&
      !READER_FACTORIES.has(primitive) &&
      this.readerDisposition(call) !== "excluded"
    );
  };
  isReaderConstruction = (
    node: Node,
  ): node is Extract<Node, { type: "NewExpression" }> =>
    node.type === "NewExpression" && this.isExecutingReader(node);
  propagateReaderFunctions = (call: CallNode) => {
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
  /**
   * What a declared mutation executes: every write its options reach for the
   * hook, and its `mutationFn` for the factory, whose other options run nothing.
   */
  analyzeDeclaredMutation = (call: CallNode, owner: DeclaredMutationOwner) => {
    const scanner = new CallScanner(this);
    const argument = argumentsOf(call).at(0);
    const options =
      argument && this.resolve({ node: argument, env: new Map() });
    if (!options) {
      scanner.unknown("options-missing", call);
    } else if (owner === RESOURCE_MUTATION_FACTORY) {
      const callback = this.property(options, "mutationFn");
      const resolved = callback && this.resolve(callback);
      if (resolved && functionNode(resolved.node)) {
        scanner.scan({ value: resolved, depth: 0 });
      } else {
        scanner.unknown("dynamic-operation-function", callback?.node ?? call);
      }
    } else {
      scanner.optionsNodes.add(options.node);
      if (options.node.type !== "ObjectExpression") {
        scanner.unknown("dynamic-options", options.node);
      }
      scanner.scan({ value: options, depth: 0 });
    }
    const writes = scanner.deduplicate(
      scanner.routes.filter(
        ({ method }) => method !== "get" && method !== "head",
      ),
    );
    if (writes.length === 0) {
      scanner.unknown("no-static-write-route", call);
    }
    this.declaredMutations.push({
      ...this.uniqueLocation(call),
      owner,
      writes,
      unresolved: scanner.deduplicate(scanner.unresolved),
    });
  };
  analyzeReader = (call: CallNode) => {
    const primitive = this.primitiveNames.get(call);
    const target = this.targets.get(call);
    const readerDisposition = this.readerDisposition(call);
    const readerWrapper =
      target !== undefined && this.readerFunctions.has(target);
    if (
      !readerWrapper &&
      (!READER_INPUTS.has(primitive ?? "") || readerDisposition === "excluded")
    ) {
      return;
    }
    const {
      routes,
      unresolved,
      readerOf,
      readerOptions,
      deduplicate,
      optionsNodes,
      unknown,
      scan,
    } = new CallScanner(this);
    if (!readerWrapper && readerDisposition === "ambiguous") {
      unknown("unresolved-query-client-receiver", calleeOf(call));
    }
    const argument = readerArgument(call, primitive);
    const env: Environment = new Map();
    if (readerWrapper) {
      const body = this.invocation(call, env);
      if (body) {
        scan({ value: body, depth: 0 });
      } else {
        unknown("unresolved-reader-wrapper", call);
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
      ...this.uniqueLocation(call),
      kind: readerWrapper ? "wrapper" : (primitive ?? "unknown"),
      wrapperOf: [...readerOf].toSorted(),
      key: key ? this.keyOf(key) : null,
      routes: deduplicate(routes),
      unresolved: deduplicate(unresolved),
    });
  };
  /** Whether a constant holds what a package other than the query library
   *  made, such as an editor. Any other receiver may be a query observer. */
  isFromAnotherPackage = (receiver: Node): boolean => {
    const node = unwrap(receiver);
    if (node.type === "Identifier") {
      const binding = this.bindingFor(node);
      const value = binding && constBindingValue(binding);
      return value !== undefined && this.isFromAnotherPackage(value);
    }
    const maker =
      node.type === "CallExpression" || node.type === "NewExpression"
        ? unwrap(calleeOf(node))
        : undefined;
    if (maker?.type !== "Identifier" || this.bindingFor(maker)) {
      return false;
    }
    const imported = this.moduleFor(maker)?.imports.get(maker.name);
    return (
      imported !== undefined &&
      !imported.module.startsWith("@tanstack/") &&
      !/^(?:\.|@\/|@stll\/)/u.test(imported.module)
    );
  };
  readerDisposition = (call: CallNode): "known" | "ambiguous" | "excluded" => {
    const primitive = this.primitiveNames.get(call);
    if (OBSERVER_READER_METHODS.has(primitive ?? "")) {
      const callee = unwrap(call.callee);
      return callee.type !== "MemberExpression" ||
        this.isFromAnotherPackage(accessObject(callee))
        ? "excluded"
        : "known";
    }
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
      const owner = this.declaredMutationOwner(call);
      if (owner !== undefined) {
        this.analyzeDeclaredMutation(call, owner);
      }
      this.analyzeReader(call);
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
      declaredMutations: this.declaredMutations.toSorted((a, b) =>
        compareCodeUnit(a.id, b.id),
      ),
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

const CENSUS_TREE_PATHS = ["apps/web", "packages"];

/** The census's files as one commit holds them. */
export const revisionTree = (root: string, revision: string): CensusTree => {
  const listing = listCommitBlobs({
    repository: root,
    revision,
    paths: CENSUS_TREE_PATHS,
  });
  if (listing.type === "failed") {
    return panic(`Cannot list the files of ${revision}: ${listing.detail}`);
  }
  const read = readBlobs(
    listing.blobs.filter(
      ({ file }) =>
        /\.(?:[cm]?[jt]sx?|json)$/u.test(file) &&
        !file.includes("/node_modules/"),
    ),
    root,
  );
  if (read.type === "failed") {
    return panic(`Cannot read the files of ${revision}: ${read.detail}`);
  }
  // Like a UTF-8 file read, keep a leading byte order mark.
  const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
  const texts = new Map(
    [...read.contents].map(([file, bytes]) => [file, decoder.decode(bytes)]),
  );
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
