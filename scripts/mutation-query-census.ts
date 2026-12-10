import { toKebabCase } from "@better-auth/core/utils/string";
import { panic } from "better-result";
import { readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript6";

import { compareCodeUnit } from "@stll/collation";

import {
  API_CLIENT_CLIENT_MODULES,
  API_CLIENT_REQUEST_METHODS,
} from "../.oxlint-plugins/api-client-chain.ts";

const routeCallSegmentParts = (call: ts.CallExpression): string[] => {
  const argument = call.arguments.at(0);
  if (!argument || !ts.isObjectLiteralExpression(argument)) {
    return [":dynamic"];
  }
  return argument.properties.map(
    (item) =>
      `:${item.name ? (propertyName(item.name) ?? "dynamic") : "dynamic"}`,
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
type Environment = Map<ts.Node, Value>;
type Value = { node: ts.Node; env: Environment };
type ImportBinding = { module: string; imported: string };
/** The module a destructuring initializer exposes as a namespace: a
 *  namespace import (`const { a } = ns`) or a dynamic import
 *  (`const { a } = await import("m")`). */
const destructuredNamespaceModule = (
  initializer: ts.Expression,
  imports: ReadonlyMap<string, ImportBinding>,
): string | undefined => {
  if (ts.isIdentifier(initializer)) {
    const imported = imports.get(initializer.text);
    return imported?.imported === "*" ? imported.module : undefined;
  }
  if (
    !ts.isAwaitExpression(initializer) ||
    !ts.isCallExpression(initializer.expression) ||
    initializer.expression.expression.kind !== ts.SyntaxKind.ImportKeyword ||
    initializer.expression.arguments.length !== 1
  ) {
    return undefined;
  }
  const specifier = initializer.expression.arguments.at(0);
  return specifier && ts.isStringLiteral(specifier)
    ? specifier.text
    : undefined;
};
/** A name a destructuring pattern declares, scoped like any binding. It reads
 *  `imported` only when the element takes one export unchanged: a rest,
 *  default, nested pattern or computed key reads no single export. */
type DestructuredBinding = {
  name: string;
  scope: ts.Node;
  imported: ImportBinding | undefined;
};
const destructuredImport = (
  element: ts.BindingElement,
  module: string,
): ImportBinding | undefined => {
  if (
    element.dotDotDotToken ||
    element.initializer ||
    !ts.isIdentifier(element.name)
  ) {
    return undefined;
  }
  if (!element.propertyName) {
    return { module, imported: element.name.text };
  }
  const imported = ts.isComputedPropertyName(element.propertyName)
    ? undefined
    : propertyName(element.propertyName);
  return imported === undefined ? undefined : { module, imported };
};
const boundNames = (name: ts.BindingName): string[] =>
  ts.isIdentifier(name)
    ? [name.text]
    : name.elements.flatMap((element) =>
        ts.isOmittedExpression(element) ? [] : boundNames(element.name),
      );
type Binding = {
  name: string;
  node: ts.Node;
  value?: ts.Node | undefined;
  scope: ts.Node;
};
const constBindingValue = ({ node, value }: Binding): ts.Node | undefined =>
  ts.isVariableDeclaration(node) &&
  ts.isVariableDeclarationList(node.parent) &&
  node.parent.getFirstToken()?.kind === ts.SyntaxKind.ConstKeyword
    ? value
    : undefined;

const hasParameterEvaluation = (node: ts.Node): boolean =>
  ((ts.isParameter(node) || ts.isBindingElement(node)) &&
    (node.initializer !== undefined || node.dotDotDotToken !== undefined)) ||
  ts.forEachChild(node, hasParameterEvaluation) === true;

const isRouteSegmentCall = (node: ts.CallExpression): boolean => {
  const callee = unwrap(node.expression);
  return (
    ts.isPropertyAccessExpression(callee) ||
    (ts.isCallExpression(callee) && isRouteSegmentCall(callee)) ||
    (ts.isElementAccessExpression(callee) &&
      ts.isStringLiteral(callee.argumentExpression))
  );
};

const isApiRequestCall = (node: ts.CallExpression): boolean =>
  API_CLIENT_REQUEST_METHODS.has(callName(node.expression) ?? "");

type Module = {
  source: ts.SourceFile;
  file: string;
  bindings: Binding[];
  destructured: DestructuredBinding[];
  imports: Map<string, ImportBinding>;
  exports: Map<string, ts.Node>;
  reexports: Map<string, ImportBinding>;
  exportStars: string[];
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

const normalize = (node: ts.Node) =>
  node.getText().replace(/\s+/gu, " ").trim();
const unwrap = (node: ts.Node): ts.Node => {
  if (
    ts.isParenthesizedExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isSatisfiesExpression(node) ||
    ts.isNonNullExpression(node) ||
    ts.isTypeAssertionExpression(node)
  ) {
    return unwrap(node.expression);
  }
  return node;
};
const functionNode = (
  node: ts.Node,
): node is
  | ts.FunctionDeclaration
  | ts.FunctionExpression
  | ts.ArrowFunction
  | ts.MethodDeclaration =>
  ts.isFunctionDeclaration(node) ||
  ts.isFunctionExpression(node) ||
  ts.isArrowFunction(node) ||
  ts.isMethodDeclaration(node);
const propertyName = (node: ts.Node): string | undefined => {
  if (
    ts.isIdentifier(node) ||
    ts.isStringLiteral(node) ||
    ts.isNumericLiteral(node)
  ) {
    return node.text;
  }
  if (ts.isComputedPropertyName(node)) {
    return propertyName(node.expression);
  }
  return undefined;
};
const callName = (node: ts.Node): string | undefined => {
  const value = unwrap(node);
  if (ts.isIdentifier(value)) {
    return value.text;
  }
  if (ts.isPropertyAccessExpression(value)) {
    return value.name.text;
  }
  if (ts.isElementAccessExpression(value)) {
    return propertyName(value.argumentExpression);
  }
  return undefined;
};
const readerOptionsIndex = (primitive: string | undefined): number =>
  ROUTE_READER_HELPERS.has(primitive ?? "") ? 1 : 0;
const nearestScope = (node: ts.Node): ts.Node => {
  let scope = node.parent;
  while (
    !ts.isBlock(scope) &&
    !ts.isSourceFile(scope) &&
    !functionNode(scope)
  ) {
    scope = scope.parent;
  }
  return scope;
};
const ancestors = (node: ts.Node) => {
  const result: ts.Node[] = [];
  for (let current = node; ; current = current.parent) {
    result.push(current);
    if (ts.isSourceFile(current)) {
      break;
    }
  }
  return result;
};
const indexModule = ({ file, text }: SourceInput): Module => {
  // parse-memo intentionally shares equal text across filenames; this graph needs file identity.
  const source = ts.createSourceFile(
    file,
    text,
    ts.ScriptTarget.Latest,
    true,
    /\.[jt]sx$/u.test(file) ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const bindings: Binding[] = [];
  const destructured: DestructuredBinding[] = [];
  const imports = new Map<string, ImportBinding>();
  const exports = new Map<string, ts.Node>();
  const reexports = new Map<string, ImportBinding>();
  const exportStars: string[] = [];
  const visitImport = (node: ts.Node) => {
    if (
      ts.isImportDeclaration(node) &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      const clause = node.importClause;
      const module = node.moduleSpecifier.text;
      if (clause?.name) {
        imports.set(clause.name.text, { module, imported: "default" });
      }
      const named = clause?.namedBindings;
      if (named && ts.isNamedImports(named)) {
        for (const item of named.elements) {
          imports.set(item.name.text, {
            module,
            imported: (item.propertyName ?? item.name).text,
          });
        }
      }
      if (named && ts.isNamespaceImport(named)) {
        imports.set(named.name.text, { module, imported: "*" });
      }
    }
  };
  const visitDestructuring = (
    node: ts.VariableDeclaration | ts.ParameterDeclaration,
    pattern: ts.BindingPattern,
  ) => {
    const initializer = ts.isVariableDeclaration(node)
      ? node.initializer
      : undefined;
    const namespaceModule =
      initializer && ts.isObjectBindingPattern(pattern)
        ? destructuredNamespaceModule(initializer, imports)
        : undefined;
    const scope = ts.isParameter(node) ? node.parent : nearestScope(node);
    for (const element of pattern.elements) {
      if (ts.isOmittedExpression(element)) {
        continue;
      }
      const imported =
        namespaceModule === undefined
          ? undefined
          : destructuredImport(element, namespaceModule);
      for (const name of boundNames(element.name)) {
        destructured.push({ name, scope, imported });
      }
      if (
        imported &&
        initializer &&
        ts.isIdentifier(initializer) &&
        ts.isIdentifier(element.name)
      ) {
        imports.set(element.name.text, imported);
      }
    }
  };
  const visit = (node: ts.Node) => {
    visitImport(node);
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
      bindings.push({
        name: node.name.text,
        node,
        value: node.initializer,
        scope: nearestScope(node),
      });
      if (nearestScope(node) === source && node.initializer) {
        exports.set(node.name.text, node.initializer);
      }
    }
    if (
      (ts.isVariableDeclaration(node) || ts.isParameter(node)) &&
      !ts.isIdentifier(node.name)
    ) {
      visitDestructuring(node, node.name);
    }
    if (ts.isFunctionExpression(node) && node.name) {
      bindings.push({
        name: node.name.text,
        node,
        value: node,
        scope: node,
      });
    }
    if (ts.isFunctionDeclaration(node) && node.name) {
      bindings.push({
        name: node.name.text,
        node,
        value: node,
        scope: nearestScope(node),
      });
      if (nearestScope(node) === source) {
        exports.set(node.name.text, node);
      }
    }
    if (ts.isParameter(node) && ts.isIdentifier(node.name)) {
      bindings.push({ name: node.name.text, node, scope: node.parent });
    }
    if (ts.isExportAssignment(node)) {
      exports.set("default", node.expression);
    }
    if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      const module = node.moduleSpecifier.text;
      if (!node.exportClause) {
        exportStars.push(module);
      } else if (ts.isNamedExports(node.exportClause)) {
        for (const element of node.exportClause.elements) {
          reexports.set(element.name.text, {
            module,
            imported: (element.propertyName ?? element.name).text,
          });
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  for (const statement of source.statements) {
    if (
      !ts.isExportDeclaration(statement) ||
      statement.moduleSpecifier ||
      !statement.exportClause ||
      !ts.isNamedExports(statement.exportClause)
    ) {
      continue;
    }
    for (const element of statement.exportClause.elements) {
      const name = (element.propertyName ?? element.name).text;
      const local = exports.get(name);
      if (local) {
        exports.set(element.name.text, local);
      }
      const imported = imports.get(name);
      if (imported) {
        reexports.set(element.name.text, imported);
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
  };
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
  current: Value & { node: ts.CallExpression };
  depth: number;
  nextActive: Set<ts.Node>;
  intent: ScanIntent;
};

type ScanArgs = {
  value: Value;
  depth: number;
  active?: Set<ts.Node>;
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
  readonly optionsNodes = new Set<ts.Node>();
  readonly returnedFunctionValues = new Set<ts.Node>();
  deduplicate = <T>(items: T[]) =>
    items.filter((item) => {
      const key = JSON.stringify(item);
      if (this.visited.has(key)) {
        return false;
      }
      this.visited.add(key);
      return true;
    });
  unknown = (reason: string, node: ts.Node) =>
    this.unresolved.push({
      reason,
      file: node.getSourceFile().fileName,
      expression: normalize(node),
    });
  scanEvaluation = ({
    value,
    depth,
    active = new Set<ts.Node>(),
  }: ScanArgs) => {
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
    if (ts.isFunctionLike(node)) {
      if (node.name && ts.isComputedPropertyName(node.name)) {
        this.scanEvaluation({
          value: { node: node.name.expression, env },
          depth,
          active,
        });
      }
      return;
    }
    if (ts.isCallExpression(node)) {
      this.scan({ value, depth, active, intent: "evaluate" });
      return;
    }
    const nextActive = new Set(active).add(node);
    ts.forEachChild(node, (child) =>
      this.scanEvaluation({
        value: { node: child, env },
        depth,
        active: nextActive,
      }),
    );
  };
  scanCall = ({ current, depth, nextActive, intent }: ScanCallArgs) => {
    const node = current.node;
    this.scanEvaluation({
      value: { node: node.expression, env: current.env },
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
      const argument = node.arguments.at(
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
      const argument = node.arguments.at(0);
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
        file: node.getSourceFile().fileName,
        key: key ? this.analyzer.keyOf(key) : null,
        expression: normalize(node),
      });
      if (!key) {
        this.unknown("cache-effect-without-static-key", node);
      }
    }
    if (MUTATIONS.has(name ?? "")) {
      this.wrapperOf.add(this.analyzer.location(node).id);
      const argument = node.arguments.at(0);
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
    for (const argument of node.arguments) {
      this.scan({
        value: { node: argument, env: current.env },
        depth,
        active: nextActive,
      });
    }
    return;
  };
  invocationBody = (
    call: ts.CallExpression,
    env: Environment,
  ): Value | undefined => {
    const target = this.analyzer.resolve({ node: call.expression, env });
    const reachable =
      this.analyzer.effectFunctions.has(target.node) ||
      (this.mode === "outside-mutations" &&
        this.analyzer.resourceMutationFunctions.has(target.node));
    return reachable ? this.analyzer.invocation(call, env) : undefined;
  };
  scanInvocationBody = ({
    value,
    depth,
    active = new Set<ts.Node>(),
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
    active = new Set<ts.Node>(),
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
      const options = node.arguments.at(0);
      if (options) {
        this.scanFactoryOptions({
          value: { node: options, env: current.env },
          depth: depth + 1,
          active: nextActive,
        });
      }
      for (const argument of node.arguments.slice(1)) {
        this.scan({
          value: { node: argument, env: current.env },
          depth,
          active: nextActive,
        });
      }
      return true;
    }
    const owner = this.analyzer.resourceMutationValue({
      node: node.expression,
      env: current.env,
    });
    if (!owner) {
      return false;
    }
    this.scanResourceMutation(owner, depth + 1);
    // Callee evaluation already ran; invocation arguments also remain outside the owner.
    for (const argument of node.arguments) {
      this.scan({
        value: { node: argument, env: current.env },
        depth,
        active: nextActive,
      });
    }
    return true;
  };
  scanOwnedMutationFunction = (
    value: Value & { node: ts.PropertyAssignment },
    depth: number,
    active: Set<ts.Node>,
  ): boolean => {
    if (
      this.mode !== "outside-mutations" ||
      propertyName(value.node.name) !== "mutationFn"
    ) {
      return false;
    }
    const callback = { node: value.node.initializer, env: value.env };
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
    if (!ts.isCallExpression(owner.node)) {
      return;
    }
    const options = owner.node.arguments.at(0);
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
    if (!ts.isObjectLiteralExpression(options.node)) {
      this.scan({ value: options, depth, active });
      return;
    }
    const nextActive = new Set(active).add(options.node);
    for (const property of options.node.properties) {
      if (ts.isSpreadAssignment(property)) {
        this.scanFactoryOptions({
          value: { node: property.expression, env: options.env },
          depth: depth + 1,
          active: nextActive,
        });
        continue;
      }
      if (
        ts.isPropertyAssignment(property) &&
        propertyName(property.name) === "mutationFn" &&
        functionNode(
          this.analyzer.resolve({
            node: property.initializer,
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
  scan = ({
    value,
    depth,
    active = new Set<ts.Node>(),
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
    const signature = `${intent}:${node.getSourceFile().fileName}:${String(node.kind)}:${String(node.pos)}:${String(node.end)}:${[...current.env.entries()].map(([parameter, argument]) => `${parameter.getSourceFile().fileName}:${String(parameter.pos)}=${argument.node.getSourceFile().fileName}:${String(argument.node.pos)}`).join(";")}`;
    if (this.scanned.has(signature)) {
      return;
    }
    this.scanned.add(signature);
    const nextActive = new Set(active).add(node);
    if (ts.isCallExpression(node)) {
      this.scanCall({
        current: { node, env: current.env },
        depth,
        nextActive,
        intent,
      });
      return;
    }
    if (ts.isSpreadAssignment(node)) {
      const spreadValue = { node: node.expression, env: current.env };
      const spread = this.optionsNodes.has(node.parent)
        ? this.analyzer.transparentOptions(spreadValue)
        : this.analyzer.resolve(spreadValue);
      // Factory arguments and bodies still execute before the returned options are spread.
      if (
        spread.node !== node.expression ||
        ts.isCallExpression(unwrap(node.expression))
      ) {
        this.scan({ value: spreadValue, depth: depth + 1, active: nextActive });
      }
      if (
        !ts.isObjectLiteralExpression(spread.node) &&
        this.optionsNodes.has(node.parent)
      ) {
        this.unknown("dynamic-options-spread", node.expression);
      } else {
        this.scan({ value: spread, depth: depth + 1, active: nextActive });
      }
      return;
    }
    if (
      ts.isPropertyAssignment(node) &&
      [
        "mutationFn",
        "queryFn",
        "onSuccess",
        "onSettled",
        "onMutate",
        "onError",
      ].includes(propertyName(node.name) ?? "")
    ) {
      if (
        this.scanOwnedMutationFunction(
          { node, env: current.env },
          depth,
          nextActive,
        )
      ) {
        return;
      }
      const fn = this.analyzer.resolve({
        node: node.initializer,
        env: current.env,
      });
      if (
        !functionNode(fn.node) &&
        ["mutationFn", "queryFn"].includes(propertyName(node.name) ?? "")
      ) {
        this.unknown("dynamic-operation-function", node.initializer);
      }
      this.scan({
        value: {
          node: functionNode(fn.node) && fn.node.body ? fn.node.body : fn.node,
          env: fn.env,
        },
        depth: depth + 1,
        active: nextActive,
      });
      return;
    }
    if (ts.isVariableStatement(node)) {
      for (const declaration of node.declarationList.declarations) {
        if (
          declaration.initializer &&
          !functionNode(unwrap(declaration.initializer))
        ) {
          this.scan({
            value: { node: declaration.initializer, env: current.env },
            depth,
            active: nextActive,
          });
        }
      }
      return;
    }
    if (ts.isFunctionDeclaration(node)) {
      return;
    }
    if (this.scanReturnedFunction({ value: current, depth, active, intent })) {
      return;
    }
    // Function arguments and lifecycle callbacks can execute; uncalled local declarations cannot.
    if (functionNode(node) && node.body) {
      this.scan({
        value: { node: node.body, env: current.env },
        depth,
        active: nextActive,
      });
      return;
    }
    ts.forEachChild(node, (child) =>
      this.scan({
        value: { node: child, env: current.env },
        depth,
        active: nextActive,
      }),
    );
  };
}

type MutationOwnershipArgs = {
  call: ts.CallExpression;
  writes: CensusRoute[];
  unresolved: CensusUnresolved[];
};

class CensusAnalyzer {
  readonly modules;
  readonly packageExports;
  readonly calls: ts.CallExpression[] = [];
  readonly mutationFunctions = new Set<ts.Node>();
  readonly readerFunctions = new Set<ts.Node>();
  readonly effectFunctions = new Set<ts.Node>();
  readonly resourceMutationFunctions = new Set<ts.Node>();
  readonly authPluginRoutes;
  readonly mutations: MutationCensusEntry[] = [];
  readonly readers: QueryReaderCensusEntry[] = [];
  targets = new Map<ts.CallExpression, ts.Node>();
  primitiveNames = new Map<ts.CallExpression, string | undefined>();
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
        const node = unwrap(entry);
        if (!ts.isObjectLiteralExpression(node)) {
          continue;
        }
        const fields = new Map(
          node.properties
            .filter(ts.isPropertyAssignment)
            .map((property) => [
              propertyName(property.name),
              unwrap(property.initializer),
            ]),
        );
        const type = fields.get("type");
        const method = fields.get("method");
        const route = fields.get("route");
        if (
          type &&
          ts.isStringLiteral(type) &&
          (type.text === "auth-plugin-endpoint" ||
            type.text === "auth-core-endpoint") &&
          method &&
          ts.isStringLiteral(method) &&
          route &&
          ts.isStringLiteral(route)
        ) {
          const normalized = method.text.toLowerCase();
          routes.set(
            route.text,
            routes.has(route.text) && routes.get(route.text) !== normalized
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
  contractWriteLists = (): ts.ArrayLiteralExpression[] => {
    const objectProperties = (source: { file: string; name: string }) => {
      const declared = this.modules.get(source.file)?.exports.get(source.name);
      if (declared === undefined) {
        return undefined;
      }
      const value = unwrap(declared);
      return ts.isObjectLiteralExpression(value)
        ? value.properties.filter(ts.isPropertyAssignment)
        : [];
    };
    const registry = objectProperties(RESOURCE_MUTATION_WRITES);
    const lists =
      registry === undefined
        ? (objectProperties(EMBEDDED_MUTATION_WRITES) ?? []).map(
            (contract) =>
              this.property(
                { node: contract.initializer, env: new Map() },
                "writes",
              )?.node,
          )
        : registry.map((contract) => contract.initializer);
    return lists
      .map((list) => (list === undefined ? undefined : unwrap(list)))
      .filter(
        (list): list is ts.ArrayLiteralExpression =>
          list !== undefined && ts.isArrayLiteralExpression(list),
      );
  };
  authClientOperation = (call: ts.CallExpression) => {
    const parts: string[] = [];
    let node = unwrap(call.expression);
    let shape: "static" | "dynamic" = "static";
    while (
      ts.isPropertyAccessExpression(node) ||
      ts.isElementAccessExpression(node) ||
      ts.isCallExpression(node)
    ) {
      if (ts.isPropertyAccessExpression(node)) {
        parts.unshift(node.name.text);
      } else if (ts.isElementAccessExpression(node)) {
        if (ts.isStringLiteral(node.argumentExpression)) {
          parts.unshift(node.argumentExpression.text);
        } else {
          shape = "dynamic";
        }
      } else {
        shape = "dynamic";
      }
      node = unwrap(node.expression);
    }
    if (!ts.isIdentifier(node)) {
      return undefined;
    }
    const module = this.moduleFor(node);
    const local = this.localDeclarationFor(node);
    const imported =
      local === undefined ? module?.imports.get(node.text) : local.imported;
    const from =
      module && imported
        ? this.moduleBase(module.file, imported.module)
        : undefined;
    const canonical = from === "apps/web/src/lib/auth-client";
    const named = imported?.imported === "authClient";
    const namespace =
      imported?.imported === "*" && canonical && parts.shift() === "authClient";
    if (!named && !namespace && !canonical && node.text !== "authClient") {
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
  moduleFor = (node: ts.Node) =>
    this.modules.get(node.getSourceFile().fileName);
  /** The nearest declaration of `identifier` inside its module: a plain
   *  binding, or a destructured one with the export it reads, if any. */
  localDeclarationFor = (identifier: ts.Identifier) => {
    const module = this.moduleFor(identifier);
    if (!module) {
      return undefined;
    }
    for (const scope of ancestors(identifier)) {
      if (
        module.bindings.some(
          (candidate) =>
            candidate.name === identifier.text && candidate.scope === scope,
        )
      ) {
        return { type: "plain", imported: undefined } as const;
      }
      const destructured = module.destructured.findLast(
        (candidate) =>
          candidate.name === identifier.text && candidate.scope === scope,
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
  isResourceMutationFactory = (call: ts.CallExpression) => {
    const module = this.moduleFor(call);
    if (!module) {
      return false;
    }
    const expression = unwrap(call.expression);
    if (ts.isIdentifier(expression)) {
      const imported = module.imports.get(expression.text);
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
    if (ts.isPropertyAccessExpression(expression)) {
      const owner = unwrap(expression.expression);
      if (!ts.isIdentifier(owner)) {
        return false;
      }
      const imported = module.imports.get(owner.text);
      const target = imported
        ? this.resolveModule(module.file, imported.module)
        : undefined;
      return (
        this.bindingFor(owner) === undefined &&
        imported?.imported === "*" &&
        expression.name.text === "resourceMutation" &&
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
    seen = new Set<ts.Node>(),
  ): Value | undefined => {
    const node = unwrap(value.node);
    if (seen.has(node) || seen.size > 12) {
      return undefined;
    }
    const nextSeen = new Set(seen).add(node);
    if (ts.isIdentifier(node)) {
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
    if (!ts.isCallExpression(node)) {
      return undefined;
    }
    if (this.isResourceMutationFactory(node)) {
      return { node, env: value.env };
    }
    const target = this.resolve({ node: node.expression, env: value.env });
    if (this.stableOptionsFunction(node.expression) !== target.node) {
      return undefined;
    }
    if (
      (!ts.isArrowFunction(target.node) &&
        !ts.isFunctionExpression(target.node)) ||
      target.node.asteriskToken ||
      target.node.modifiers?.some(
        ({ kind }) => kind === ts.SyntaxKind.AsyncKeyword,
      )
    ) {
      return undefined;
    }
    // A factory may bind parameters, but optional/default/rest evaluation is not transparent.
    if (target.node.parameters.some(hasParameterEvaluation)) {
      return undefined;
    }
    const body = this.invocation(node, value.env);
    if (
      !body ||
      (ts.isBlock(body.node) &&
        (body.node.statements.length !== 1 ||
          body.node.statements.at(0)?.kind !== ts.SyntaxKind.ReturnStatement))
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
  bindingFor = (identifier: ts.Identifier) => {
    const module = this.moduleFor(identifier);
    if (!module) {
      return undefined;
    }
    for (const scope of ancestors(identifier)) {
      const binding = module.bindings.findLast(
        (candidate) =>
          candidate.name === identifier.text && candidate.scope === scope,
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
  }: ExportedFromArgs): ts.Node | undefined => {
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
  resolve = (value: Value, seen = new Set<ts.Node>()): Value => {
    const node = unwrap(value.node);
    if (seen.has(node)) {
      return { node, env: value.env };
    }
    seen.add(node);
    if (ts.isCallExpression(node) && this.isResourceMutationFactory(node)) {
      const options = node.arguments.at(0);
      const callback =
        options &&
        this.property({ node: options, env: value.env }, "mutationFn");
      if (callback) {
        // This canonical owner returns a callable that forwards its arguments unchanged.
        return this.resolve(callback, seen);
      }
    }
    if (ts.isIdentifier(node)) {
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
      const imported = this.moduleFor(node)?.imports.get(node.text);
      if (imported) {
        const exported = this.exportedFrom({
          module: this.resolveModule(
            node.getSourceFile().fileName,
            imported.module,
          ),
          name: imported.imported,
        });
        if (exported) {
          return this.resolve({ node: exported, env: value.env }, seen);
        }
      }
    }
    if (
      ts.isPropertyAccessExpression(node) ||
      ts.isElementAccessExpression(node)
    ) {
      const name = ts.isPropertyAccessExpression(node)
        ? node.name.text
        : propertyName(node.argumentExpression);
      const owner = this.resolve(
        { node: node.expression, env: value.env },
        seen,
      );
      if (name && ts.isObjectLiteralExpression(owner.node)) {
        const foundProperty = owner.node.properties.find(
          (candidate) =>
            candidate.name && propertyName(candidate.name) === name,
        );
        if (foundProperty && ts.isPropertyAssignment(foundProperty)) {
          return this.resolve(
            { node: foundProperty.initializer, env: owner.env },
            seen,
          );
        }
        if (foundProperty && ts.isMethodDeclaration(foundProperty)) {
          return { node: foundProperty, env: owner.env };
        }
      }
      if (name && ts.isIdentifier(node.expression)) {
        const imported = this.moduleFor(node)?.imports.get(
          node.expression.text,
        );
        if (imported?.imported === "*") {
          const exported = this.exportedFrom({
            module: this.resolveModule(
              node.getSourceFile().fileName,
              imported.module,
            ),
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
  invocation = (
    call: ts.CallExpression,
    env: Environment,
  ): Value | undefined => {
    const target = this.resolve({ node: call.expression, env });
    if (!functionNode(target.node) || !target.node.body) {
      return undefined;
    }
    const next = new Map(target.env);
    for (const [index, parameter] of target.node.parameters.entries()) {
      const argument = call.arguments.at(index) ?? parameter.initializer;
      if (argument) {
        next.set(parameter, { node: argument, env });
      }
    }
    return { node: target.node.body, env: next };
  };
  primitiveName = (call: ts.CallExpression): string | undefined => {
    const name = callName(call.expression);
    if (!name) {
      return undefined;
    }
    if (ts.isIdentifier(call.expression)) {
      const canonical = this.resolve({
        node: call.expression,
        env: new Map(),
      }).node;
      if (ts.isIdentifier(canonical)) {
        const imported = this.moduleFor(canonical)?.imports.get(canonical.text);
        const primitive =
          imported &&
          this.importedPrimitive({
            from: canonical.getSourceFile().fileName,
            imported,
          });
        if (primitive) {
          return primitive;
        }
      }
      const binding = this.bindingFor(call.expression);
      if (binding?.value && ts.isIdentifier(unwrap(binding.value))) {
        const fake = unwrap(binding.value);
        if (ts.isIdentifier(fake)) {
          const imported = this.moduleFor(fake)?.imports.get(fake.text);
          const primitive =
            imported &&
            this.importedPrimitive({
              from: fake.getSourceFile().fileName,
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
          from: call.getSourceFile().fileName,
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
    if (!ts.isBlock(value.node)) {
      return value;
    }
    const statement = value.node.statements.find(ts.isReturnStatement);
    return statement?.expression
      ? { node: statement.expression, env: value.env }
      : undefined;
  };
  optionsOf = (value: Value, depth = 0): Value => {
    const current = this.resolve(value);
    if (!ts.isCallExpression(current.node) || depth > 12) {
      return current;
    }
    const primitive = this.primitiveName(current.node);
    if (READERS.has(primitive ?? "") || MUTATIONS.has(primitive ?? "")) {
      const argument = current.node.arguments.at(0);
      return argument
        ? this.optionsOf({ node: argument, env: current.env }, depth + 1)
        : current;
    }
    const body = this.invocation(current.node, current.env);
    const result = body && this.returned(body);
    return result ? this.optionsOf(result, depth + 1) : current;
  };
  optionsFactoryPrimitive = (call: ts.CallExpression): string | undefined => {
    let node = unwrap(call.expression);
    const seen = new Set<ts.Node>();
    while (ts.isIdentifier(node) && !seen.has(node)) {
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
      const imported = this.moduleFor(node)?.imports.get(node.text);
      return imported
        ? this.importedPrimitive({
            from: node.getSourceFile().fileName,
            imported,
          })
        : undefined;
    }
    return undefined;
  };
  stableOptionsFunction = (
    expression: ts.Node,
    seen = new Set<ts.Node>(),
  ): ts.Node | undefined => {
    const node = unwrap(expression);
    if (seen.has(node)) {
      return undefined;
    }
    seen.add(node);
    if (
      ts.isVariableDeclaration(node.parent) &&
      (!ts.isVariableDeclarationList(node.parent.parent) ||
        node.parent.parent.getFirstToken()?.kind !== ts.SyntaxKind.ConstKeyword)
    ) {
      return undefined;
    }
    if (!ts.isIdentifier(node)) {
      return functionNode(node) ? node : undefined;
    }
    const binding = this.bindingFor(node);
    if (binding) {
      const initializer = constBindingValue(binding);
      return initializer
        ? this.stableOptionsFunction(initializer, seen)
        : undefined;
    }
    const imported = this.moduleFor(node)?.imports.get(node.text);
    const exported =
      imported &&
      this.exportedFrom({
        module: this.resolveModule(
          node.getSourceFile().fileName,
          imported.module,
        ),
        name: imported.imported,
      });
    return exported ? this.stableOptionsFunction(exported, seen) : undefined;
  };
  transparentOptions = (value: Value, seen = new Set<ts.Node>()): Value => {
    const current = this.resolve(value);
    if (
      !ts.isCallExpression(current.node) ||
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
      const argument = current.node.arguments.at(0);
      return argument
        ? this.transparentOptions({ node: argument, env: current.env }, seen)
        : current;
    }
    const target = this.stableOptionsFunction(current.node.expression);
    if (!target) {
      return current;
    }
    const declaration = target.parent;
    if (
      !functionNode(target) ||
      target.modifiers?.some(
        (modifier) => modifier.kind === ts.SyntaxKind.AsyncKeyword,
      ) ||
      (ts.isFunctionExpression(target) && target.asteriskToken !== undefined) ||
      target.parameters.some(
        (parameter) =>
          parameter.initializer !== undefined ||
          !ts.isIdentifier(parameter.name),
      ) ||
      !ts.isVariableDeclaration(declaration) ||
      !ts.isVariableDeclarationList(declaration.parent) ||
      declaration.parent.getFirstToken()?.kind !== ts.SyntaxKind.ConstKeyword
    ) {
      return current;
    }
    const body = this.invocation(current.node, current.env);
    if (!body) {
      return current;
    }
    if (!ts.isBlock(body.node)) {
      return this.transparentOptions(body, seen);
    }
    const statement =
      body.node.statements.length === 1 ? body.node.statements[0] : undefined;
    return statement && ts.isReturnStatement(statement) && statement.expression
      ? this.transparentOptions(
          { node: statement.expression, env: body.env },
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
    if (ts.isCallExpression(current.node)) {
      const body = this.invocation(current.node, current.env);
      const result = body && this.returned(body);
      const key = result && this.keyOf(result, depth + 1);
      return {
        expression,
        factory: normalize(current.node.expression),
        staticPrefix: key?.staticPrefix ?? [],
        unresolved: key?.unresolved ?? true,
      };
    }
    if (ts.isArrayLiteralExpression(current.node)) {
      const staticPrefix: string[] = [];
      let unresolved = false;
      for (const element of current.node.elements) {
        if (ts.isSpreadElement(element)) {
          const key = this.keyOf(
            { node: element.expression, env: current.env },
            depth + 1,
          );
          staticPrefix.push(...key.staticPrefix);
          if (key.unresolved) {
            unresolved = true;
            break;
          }
          continue;
        }
        const part = this.resolve({ node: element, env: current.env }).node;
        if (
          ts.isStringLiteral(part) ||
          ts.isNumericLiteral(part) ||
          ts.isNoSubstitutionTemplateLiteral(part)
        ) {
          staticPrefix.push(part.text);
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
    if (!ts.isObjectLiteralExpression(current.node)) {
      return undefined;
    }
    for (const item of current.node.properties.toReversed()) {
      if (ts.isSpreadAssignment(item)) {
        const found = this.property(
          { node: item.expression, env: current.env },
          name,
        );
        if (found) {
          return found;
        }
      }
      if (!item.name || propertyName(item.name) !== name) {
        continue;
      }
      if (ts.isPropertyAssignment(item)) {
        return { node: item.initializer, env: current.env };
      }
      if (ts.isShorthandPropertyAssignment(item)) {
        return { node: item.name, env: current.env };
      }
      if (ts.isMethodDeclaration(item)) {
        return { node: item, env: current.env };
      }
    }
    return undefined;
  };
  inlineRouteHelperBody = (
    call: ts.CallExpression,
  ): ts.Expression | undefined => {
    const callee = unwrap(call.expression);
    if (!ts.isIdentifier(callee)) {
      return undefined;
    }
    const binding = this.bindingFor(callee);
    const initializer =
      binding && !isOwnedApiRoot(this.moduleFor(callee), binding)
        ? constBindingValue(binding)
        : undefined;
    const fn = initializer && unwrap(initializer);
    return fn && ts.isArrowFunction(fn) && !ts.isBlock(fn.body)
      ? fn.body
      : undefined;
  };
  routeOf = (call: ts.CallExpression): CensusRoute | undefined => {
    const auth = this.authClientOperation(call);
    if (auth) {
      const method =
        auth.type === "proven"
          ? this.authPluginRoutes.get(auth.route)
          : undefined;
      return auth.type === "proven" && method
        ? {
            file: call.getSourceFile().fileName,
            route: auth.route,
            method,
            expression: normalize(call),
          }
        : undefined;
    }
    const method = callName(call.expression);
    if (
      !method ||
      !METHODS.has(method) ||
      !ts.isPropertyAccessExpression(call.expression)
    ) {
      return undefined;
    }
    const parts: string[] = [];
    let node: ts.Node = call.expression.expression;
    const seen = new Set<ts.Node>();
    while (true) {
      node = unwrap(node);
      if (seen.has(node)) {
        return undefined;
      }
      seen.add(node);
      if (ts.isPropertyAccessExpression(node)) {
        parts.unshift(node.name.text);
        node = node.expression;
        continue;
      }
      if (ts.isElementAccessExpression(node)) {
        parts.unshift(
          ts.isStringLiteral(node.argumentExpression)
            ? node.argumentExpression.text
            : ":dynamic",
        );
        node = node.expression;
        continue;
      }
      if (ts.isCallExpression(node)) {
        if (isApiRequestCall(node)) {
          return undefined;
        }
        const helperBody = this.inlineRouteHelperBody(node);
        if (helperBody) {
          node = helperBody;
          continue;
        }
        parts.unshift(...routeCallSegmentParts(node));
        node = node.expression;
        continue;
      }
      if (!ts.isIdentifier(node)) {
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
          ts.isCallExpression(expression) &&
          !isRouteSegmentCall(expression)
        ) {
          return undefined;
        }
        node = initializer;
        continue;
      }
      const imported = this.moduleFor(node)?.imports.get(node.text);
      if (
        !/(?:^api$|apiClient|^client$)/u.test(node.text) &&
        imported?.imported !== "api"
      ) {
        return undefined;
      }
      return {
        file: call.getSourceFile().fileName,
        route: `/${parts.join("/")}`,
        method,
        expression: normalize(call),
      };
    }
  };
  location = (call: ts.CallExpression): CensusLocation => {
    const names: string[] = [];
    for (const node of ancestors(call).toReversed()) {
      if (ts.isFunctionDeclaration(node) && node.name) {
        names.push(node.name.text);
      }
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
        names.push(node.name.text);
      }
      if (ts.isMethodDeclaration(node)) {
        names.push(propertyName(node.name) ?? "computed");
      }
      if (
        ts.isPropertyAssignment(node) &&
        (ts.isArrowFunction(node.initializer) ||
          ts.isFunctionExpression(node.initializer))
      ) {
        names.push(propertyName(node.name) ?? "computed");
      }
    }
    const { line, character } = call
      .getSourceFile()
      .getLineAndCharacterOfPosition(call.getStart());
    const file = call.getSourceFile().fileName;
    const callee = normalize(call.expression);
    return {
      id: `${file}:${names.join("/") || "module"}:${callee}`,
      file,
      line: line + 1,
      column: character + 1,
      callee,
    };
  };
  collisions = new Map<string, number>();
  uniqueLocation = (call: ts.CallExpression) => {
    const entry = this.location(call);
    const count = (this.collisions.get(entry.id) ?? 0) + 1;
    this.collisions.set(entry.id, count);
    return count === 1 ? entry : { ...entry, id: `${entry.id}#${count}` };
  };
  collectCalls = () => {
    for (const module of this.modules.values()) {
      const visit = (node: ts.Node) => {
        if (ts.isCallExpression(node)) {
          this.calls.push(node);
        }
        ts.forEachChild(node, visit);
      };
      visit(module.source);
    }
    // Fixed point: imported aliases and arbitrarily nested local wrappers retain their callers.
    const containingFunction = (node: ts.Node) =>
      ancestors(node).find(functionNode);
    this.targets = new Map(
      this.calls.map((call) => [
        call,
        this.resolve({ node: call.expression, env: new Map() }).node,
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
  isExecutingReader = (call: ts.CallExpression) => {
    const primitive = this.primitiveNames.get(call) ?? "";
    return (
      READERS.has(primitive) &&
      !READER_FACTORIES.has(primitive) &&
      this.readerDisposition(call) !== "excluded"
    );
  };
  /** Reachability makes opaque owned callbacks inspectable; it grants no
   * execution or contract credit and never affects the transitive census. */
  propagateResourceMutationFunctions = (call: ts.CallExpression): boolean => {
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
  propagateReaderFunctions = (call: ts.CallExpression) => {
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
  classifyCall = (call: ts.CallExpression) => {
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
      ? call.arguments.at(0)
      : undefined;
    const body = argument
      ? { node: argument, env: new Map<ts.Node, Value>() }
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
  analyzeCall = (call: ts.CallExpression) => {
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
      unknown("unresolved-query-client-receiver", call.expression);
    }
    const argument = call.arguments.at(readerOptionsIndex(primitive));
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
        !ts.isObjectLiteralExpression(options.node) &&
        !ts.isCallExpression(options.node)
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
    call: ts.CallExpression,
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
    const expression = unwrap(call.expression);
    if (
      !ts.isPropertyAccessExpression(expression) &&
      !ts.isElementAccessExpression(expression)
    ) {
      return unresolvedDisposition;
    }
    const receiver = this.resolve({
      node: expression.expression,
      env: new Map(),
    }).node;
    if (
      ts.isCallExpression(receiver) &&
      this.primitiveName(receiver) === "useQueryClient"
    ) {
      return "known";
    }
    if (
      !ts.isNewExpression(receiver) ||
      !ts.isIdentifier(receiver.expression)
    ) {
      return unresolvedDisposition;
    }
    const imported = this.moduleFor(receiver)?.imports.get(
      receiver.expression.text,
    );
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
            resourceToScopes:
              realtimeModule.exports
                .get("RESOURCE_REALTIME_QUERY_POLICY")
                ?.getText() ?? null,
            scopeToKeys:
              realtimeModule.exports
                .get("getResourceQueryScopeKeys")
                ?.getText() ?? null,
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
