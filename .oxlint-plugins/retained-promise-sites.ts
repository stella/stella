// Where a promise outlives the call that made it, and where that fails lint.
//
// One detector and one scope, read by the `no-retained-promise` rule (which
// fails a hit inside the scope) and by the `retained-promise` ratchet metric
// (which holds the count outside it and lets it only shrink), so the two can
// never disagree about what a hit is or where it is enforced.

/**
 * The public read path, where a request must never await another request's
 * pending promise: every kept promise here fails lint. A `!` entry takes a
 * module back out: ingestion and the offline projection build run as jobs,
 * not requests. Outside these modules (ingestion, process jobs, agent
 * harnesses) a kept promise is often correct, and the ratchet holds the count.
 */
export const PUBLIC_READ_PATH_MODULES = [
  "apps/api/src/handlers/case-law/**",
  "!apps/api/src/handlers/case-law/ingestion/**",
  "apps/api/src/handlers/legislation/**",
  "apps/api/src/handlers/public-knowledge/**",
  "apps/api/src/handlers/sanctions/**",
  "apps/api/src/handlers/soft-law/**",
  "apps/api/src/lib/case-law/**",
  "apps/api/src/lib/case-law-public-read-db.ts",
  "apps/api/src/lib/legal-search/**",
  "!apps/api/src/lib/legal-search/corpus-index-projection-offline-build.ts",
  "apps/api/src/lib/legislation-public-read-db.ts",
  "apps/api/src/lib/lists/sanctions/**",
  "apps/api/src/lib/public-law-*.ts",
  "apps/api/src/lib/rate-limit/**",
  "apps/api/src/mcp/case-law-*.ts",
  "apps/api/src/mcp/compat-law-tools.ts",
  "apps/api/src/mcp/legislation-*.ts",
  "apps/api/src/mcp/public-law-handlers.ts",
  "apps/api/src/mcp/public-read-request.ts",
  "apps/api/src/mcp/soft-law-tools.ts",
  "apps/api/src/mcp/statute-*.ts",
  "apps/api/src/mcp/stella-tools-case-law*.ts",
  "packages/concurrency/src/ttl-cache.ts",
] as const;

const EXCLUDED = "!";

// `**` spans directories, `*` stays within one path segment.
const globPattern = (glob: string): RegExp =>
  new RegExp(
    `^${glob
      .split("**")
      .map((part) =>
        part
          .split("*")
          .map((literal) => literal.replaceAll(/[.+?^${}()|[\]\\]/gu, "\\$&"))
          .join("[^/]*"),
      )
      .join(".*")}$`,
    "u",
  );

const INCLUDED_PATTERNS = PUBLIC_READ_PATH_MODULES.filter(
  (glob) => !glob.startsWith(EXCLUDED),
).map(globPattern);
const EXCLUDED_PATTERNS = PUBLIC_READ_PATH_MODULES.filter((glob) =>
  glob.startsWith(EXCLUDED),
).map((glob) => globPattern(glob.slice(EXCLUDED.length)));

// Tests, type tests, Tear models and fixtures await what they set up
// themselves; none of them serves a request.
const TEST_SOURCE =
  /\.(?:test|spec|type-test)\.[cm]?tsx?$|\.tear\.ts$|(?:^|\/)(?:__tests__|__fixtures__|tests?)\//u;

/** Whether a repository-relative path is a public read path module. */
export const isPublicReadPathModule = (file: string): boolean =>
  !TEST_SOURCE.test(file) &&
  INCLUDED_PATTERNS.some((pattern) => pattern.test(file)) &&
  !EXCLUDED_PATTERNS.some((pattern) => pattern.test(file));

/** An ESTree node, from an oxlint visitor or from `oxc-parser`. */
type SyntaxNode = { readonly type: string };

const isSyntaxNode = (value: unknown): value is SyntaxNode =>
  typeof value === "object" &&
  value !== null &&
  "type" in value &&
  typeof value.type === "string";

const field = (node: SyntaxNode, key: string): unknown =>
  Reflect.get(node, key);

/** The name `node` spells when it is an identifier, else null. */
const identifierName = (node: unknown): string | null => {
  if (!isSyntaxNode(node) || node.type !== "Identifier") {
    return null;
  }
  const name = field(node, "name");
  return typeof name === "string" ? name : null;
};

const PROMISE_TYPES = new Set(["Promise", "PromiseLike"]);
const CONTAINERS = new Set(["Map", "WeakMap", "Set", "WeakSet"]);

// Type nodes whose promise belongs to one call rather than to stored state.
const CALL_SCOPED_TYPES = new Set([
  "TSFunctionType",
  "TSConstructorType",
  "TSMethodSignature",
  "TSCallSignatureDeclaration",
  "TSConstructSignatureDeclaration",
]);

// Not searched for a promise: a call-scoped type, and an object type literal,
// whose own members are judged once each as property signatures.
const UNSEARCHED_TYPES = new Set([...CALL_SCOPED_TYPES, "TSTypeLiteral"]);

const FUNCTION_TYPES = new Set([
  "ArrowFunctionExpression",
  "FunctionDeclaration",
  "FunctionExpression",
  "TSDeclareFunction",
]);

/** What a file declares that a promise can hide behind, read once per file. */
type FileFacts = {
  /** Top-level type aliases that resolve to a promise. */
  promiseAliases: ReadonlySet<string>;
  /** Top-level async functions, async class methods and async arrows. */
  asyncFunctions: ReadonlySet<string>;
  /** Untyped container bindings whose `.set`/`.add` receives a promise. */
  promiseFedContainers: () => ReadonlySet<string>;
};

const NO_FACTS: FileFacts = {
  promiseAliases: new Set(),
  asyncFunctions: new Set(),
  promiseFedContainers: () => new Set(),
};

const factsByProgram = new WeakMap<SyntaxNode, FileFacts>();

const childEntries = (node: SyntaxNode): { node: SyntaxNode; key: string }[] =>
  Object.entries(node).flatMap(([key, child]) =>
    key === "parent"
      ? []
      : (Array.isArray(child) ? child : [child])
          .filter(isSyntaxNode)
          .map((item) => ({ node: item, key })),
  );

const childNodes = (node: SyntaxNode): SyntaxNode[] =>
  Object.entries(node).flatMap(([key, child]) =>
    key === "parent"
      ? []
      : (Array.isArray(child) ? child : [child]).filter(isSyntaxNode),
  );

/** Every node under `root`, with the key that holds it in its parent. */
const descendants = function* (
  root: SyntaxNode,
): Generator<{ node: SyntaxNode; parent: SyntaxNode; key: string }> {
  for (const [key, child] of Object.entries(root)) {
    if (key === "parent") {
      continue;
    }
    for (const item of Array.isArray(child) ? child : [child]) {
      if (isSyntaxNode(item)) {
        yield { node: item, parent: root, key };
        yield* descendants(item);
      }
    }
  }
};

/** Top-level statements, with an export's declaration in its place. */
const topLevelDeclarations = (program: SyntaxNode): SyntaxNode[] => {
  const body = field(program, "body");
  return (Array.isArray(body) ? body : []).flatMap((statement: unknown) => {
    if (!isSyntaxNode(statement)) {
      return [];
    }
    if (
      statement.type === "ExportNamedDeclaration" ||
      statement.type === "ExportDefaultDeclaration"
    ) {
      const declaration = field(statement, "declaration");
      return isSyntaxNode(declaration) ? [declaration] : [];
    }
    return [statement];
  });
};

const isAsyncFunction = (node: unknown): boolean =>
  isSyntaxNode(node) &&
  FUNCTION_TYPES.has(node.type) &&
  field(node, "async") === true;

const memberName = (node: unknown): string | null => {
  if (!isSyntaxNode(node)) {
    return null;
  }
  if (node.type === "PrivateIdentifier") {
    const name = field(node, "name");
    return typeof name === "string" ? name : null;
  }
  return identifierName(node);
};

const readFileFacts = (program: SyntaxNode): FileFacts => {
  const declarations = topLevelDeclarations(program);
  const aliases = new Map<string, unknown>();
  const asyncFunctions = new Set<string>();
  for (const declaration of declarations) {
    switch (declaration.type) {
      case "TSTypeAliasDeclaration": {
        const name = identifierName(field(declaration, "id"));
        if (name !== null) {
          aliases.set(name, field(declaration, "typeAnnotation"));
        }
        break;
      }
      case "FunctionDeclaration": {
        const name = identifierName(field(declaration, "id"));
        if (name !== null && isAsyncFunction(declaration)) {
          asyncFunctions.add(name);
        }
        break;
      }
      case "VariableDeclaration": {
        const declarators = field(declaration, "declarations");
        for (const declarator of Array.isArray(declarators)
          ? declarators
          : []) {
          const name = isSyntaxNode(declarator)
            ? identifierName(field(declarator, "id"))
            : null;
          if (name !== null && isAsyncFunction(field(declarator, "init"))) {
            asyncFunctions.add(name);
          }
        }
        break;
      }
      case "ClassDeclaration":
        for (const { node } of descendants(declaration)) {
          const name = memberName(field(node, "key"));
          if (
            node.type === "MethodDefinition" &&
            name !== null &&
            isAsyncFunction(field(node, "value"))
          ) {
            asyncFunctions.add(name);
          }
        }
        break;
      default:
        break;
    }
  }
  // An alias resolves to a promise through other aliases too: grow the set
  // until no alias joins it.
  const promiseAliases = new Set<string>();
  let grew = true;
  while (grew) {
    grew = false;
    for (const [name, annotation] of aliases) {
      if (
        !promiseAliases.has(name) &&
        holdsPromise(annotation, { ...NO_FACTS, promiseAliases })
      ) {
        promiseAliases.add(name);
        grew = true;
      }
    }
  }
  let fed: ReadonlySet<string> | undefined;
  const facts: FileFacts = {
    promiseAliases,
    asyncFunctions,
    promiseFedContainers: () => (fed ??= readFedContainers(program, facts)),
  };
  return facts;
};

const fileFacts = (ancestors: readonly SyntaxNode[]): FileFacts => {
  const program = ancestors.at(0);
  if (program?.type !== "Program") {
    return NO_FACTS;
  }
  const known = factsByProgram.get(program);
  if (known !== undefined) {
    return known;
  }
  const facts = readFileFacts(program);
  factsByProgram.set(program, facts);
  return facts;
};

const PROMISE_CHAIN_METHODS = new Set(["then", "catch", "finally"]);
const TRANSPARENT_EXPRESSIONS = new Set([
  "ChainExpression",
  "ParenthesizedExpression",
  "TSAsExpression",
  "TSNonNullExpression",
  "TSSatisfiesExpression",
]);

/**
 * Whether `node` evaluates to a promise, read from syntax alone: a promise
 * constructor or static, a `then`/`catch`/`finally` chain, `fetch`, a call of
 * an async function this file declares, or a name bound to one of those.
 */
const producesPromise = (
  node: unknown,
  facts: FileFacts,
  promiseNames: ReadonlySet<string>,
): boolean => {
  if (!isSyntaxNode(node)) {
    return false;
  }
  if (TRANSPARENT_EXPRESSIONS.has(node.type)) {
    return producesPromise(field(node, "expression"), facts, promiseNames);
  }
  switch (node.type) {
    case "Identifier":
      return promiseNames.has(identifierName(node) ?? "");
    case "NewExpression":
      return identifierName(field(node, "callee")) === "Promise";
    case "ConditionalExpression":
      return (
        producesPromise(field(node, "consequent"), facts, promiseNames) ||
        producesPromise(field(node, "alternate"), facts, promiseNames)
      );
    case "LogicalExpression":
      return (
        producesPromise(field(node, "left"), facts, promiseNames) ||
        producesPromise(field(node, "right"), facts, promiseNames)
      );
    case "CallExpression": {
      const callee = field(node, "callee");
      if (!isSyntaxNode(callee)) {
        return false;
      }
      if (isAsyncFunction(callee)) {
        return true;
      }
      if (callee.type === "MemberExpression") {
        const method = memberName(field(callee, "property"));
        return (
          identifierName(field(callee, "object")) === "Promise" ||
          (method !== null &&
            (PROMISE_CHAIN_METHODS.has(method) ||
              facts.asyncFunctions.has(method)))
        );
      }
      const name = identifierName(callee);
      return (
        name !== null && (name === "fetch" || facts.asyncFunctions.has(name))
      );
    }
    default:
      return false;
  }
};

// The argument a container write stores: a map's value, a set's member.
const CONTAINER_WRITES = new Map([
  ["set", 1],
  ["add", 0],
]);

/** The binding a written container is reached by: `name` or `this.name`. */
const writtenContainer = (node: unknown): string | null => {
  if (!isSyntaxNode(node)) {
    return null;
  }
  return node.type === "MemberExpression"
    ? memberName(field(node, "property"))
    : identifierName(node);
};

const readFedContainers = (
  program: SyntaxNode,
  facts: FileFacts,
): ReadonlySet<string> => {
  const promiseNames = new Set<string>();
  const nodes = [...descendants(program)].map(({ node }) => node);
  for (const node of nodes) {
    if (node.type !== "VariableDeclarator") {
      continue;
    }
    const id = field(node, "id");
    const name = identifierName(id);
    if (
      name !== null &&
      isSyntaxNode(id) &&
      (holdsPromise(field(id, "typeAnnotation"), facts) ||
        producesPromise(field(node, "init"), facts, promiseNames))
    ) {
      promiseNames.add(name);
    }
  }
  const fed = new Set<string>();
  for (const node of nodes) {
    const callee = field(node, "callee");
    if (node.type !== "CallExpression" || !isSyntaxNode(callee)) {
      continue;
    }
    const method =
      callee.type === "MemberExpression"
        ? memberName(field(callee, "property"))
        : null;
    const index = method === null ? undefined : CONTAINER_WRITES.get(method);
    const args = field(node, "arguments");
    const container = writtenContainer(field(callee, "object"));
    if (
      index !== undefined &&
      container !== null &&
      Array.isArray(args) &&
      producesPromise(args.at(index), facts, promiseNames)
    ) {
      fed.add(container);
    }
  }
  return fed;
};

/** The name an untyped container is bound to where it is made, if any. */
const containerBinding = (ancestors: readonly SyntaxNode[]): string | null => {
  const parent = ancestors.at(-1);
  if (parent === undefined) {
    return null;
  }
  switch (parent.type) {
    case "VariableDeclarator":
      return identifierName(field(parent, "id"));
    case "PropertyDefinition":
      return memberName(field(parent, "key"));
    case "AssignmentExpression":
      return writtenContainer(field(parent, "left"));
    default:
      return null;
  }
};

const mentions = (root: SyntaxNode, name: string): boolean =>
  [...descendants(root)].some(
    ({ node, parent, key }) =>
      identifierName(node) === name &&
      !(key === "property" && field(parent, "computed") !== true) &&
      !(key === "key" && parent.type === "Property"),
  );

const CALLS = new Set(["CallExpression", "NewExpression"]);

/**
 * Whether a function nested in `root` that can run after the declaring call
 * returns mentions `name`. A function handed to a call as an argument is
 * taken to run within it (a `map` callback, a reader handed its loader); one
 * returned, stored or assigned is taken to outlive it.
 */
const escapingFunctionMentions = (root: SyntaxNode, name: string): boolean =>
  childEntries(root).some(({ node, key }) => {
    if (CALLS.has(root.type) && key === "arguments") {
      return false;
    }
    if (FUNCTION_TYPES.has(node.type)) {
      return mentions(node, name);
    }
    return escapingFunctionMentions(node, name);
  });

/**
 * Whether a variable declared under `ancestors` (nearest last) is read or
 * written by a function nested in the one that declares it, which can run
 * after the declaring call returns.
 */
const capturedByNestedFunction = (
  name: string,
  ancestors: readonly SyntaxNode[],
): boolean => {
  const scope = ancestors.findLast((ancestor) =>
    FUNCTION_TYPES.has(ancestor.type),
  );
  const body = scope === undefined ? undefined : field(scope, "body");
  return isSyntaxNode(body) && escapingFunctionMentions(body, name);
};

/**
 * Whether a promise is written in `node` outside any function type and any
 * nested object type literal.
 */
const holdsPromise = (node: unknown, facts: FileFacts): boolean => {
  if (Array.isArray(node)) {
    return node.some((item) => holdsPromise(item, facts));
  }
  if (!isSyntaxNode(node) || UNSEARCHED_TYPES.has(node.type)) {
    return false;
  }
  if (node.type === "TSTypeReference") {
    const name = identifierName(field(node, "typeName"));
    if (
      name !== null &&
      (PROMISE_TYPES.has(name) || facts.promiseAliases.has(name))
    ) {
      return true;
    }
  }
  return childNodes(node).some((child) => holdsPromise(child, facts));
};

/**
 * Whether a node under `ancestors` (nearest last) sits in a function's
 * parameters or return type, or anywhere in a function type, where a promise
 * lives no longer than the call.
 */
const inCallSignature = (
  node: SyntaxNode,
  ancestors: readonly SyntaxNode[],
): boolean => {
  let child = node;
  for (const parent of ancestors.toReversed()) {
    if (CALL_SCOPED_TYPES.has(parent.type)) {
      return true;
    }
    if (FUNCTION_TYPES.has(parent.type)) {
      return child !== field(parent, "body");
    }
    child = parent;
  }
  return false;
};

/** Whether a declarator under `ancestors` (nearest last) is module state. */
const atModuleScope = (ancestors: readonly SyntaxNode[]): boolean => {
  const scope = ancestors.at(-2);
  return (
    scope?.type === "Program" ||
    (scope?.type === "ExportNamedDeclaration" &&
      ancestors.at(-3)?.type === "Program")
  );
};

/**
 * Whether `node`, under `ancestors` (nearest last), keeps a promise beyond
 * the call that made it: a promise-holding container, a module-scope
 * variable, a variable a nested function captures, a class field, or a
 * property or index signature of an object type. A type alias in the same
 * file that resolves to a promise counts as one, and so does an untyped
 * container whose `.set`/`.add` receives a promise.
 */
export const retainsPromise = (
  node: SyntaxNode,
  ancestors: readonly SyntaxNode[],
): boolean => {
  switch (node.type) {
    case "TSPropertySignature":
    case "TSIndexSignature":
      return (
        !inCallSignature(node, ancestors) &&
        holdsPromise(field(node, "typeAnnotation"), fileFacts(ancestors))
      );
    case "PropertyDefinition":
      return holdsPromise(field(node, "typeAnnotation"), fileFacts(ancestors));
    case "NewExpression": {
      const callee = identifierName(field(node, "callee"));
      if (callee === null || !CONTAINERS.has(callee)) {
        return false;
      }
      const typeArguments = field(node, "typeArguments");
      if (isSyntaxNode(typeArguments)) {
        return holdsPromise(typeArguments, fileFacts(ancestors));
      }
      const binding = containerBinding(ancestors);
      return (
        binding !== null &&
        fileFacts(ancestors).promiseFedContainers().has(binding)
      );
    }
    case "VariableDeclarator": {
      const id = field(node, "id");
      if (
        !isSyntaxNode(id) ||
        !holdsPromise(field(id, "typeAnnotation"), fileFacts(ancestors))
      ) {
        return false;
      }
      const name = identifierName(id);
      return (
        atModuleScope(ancestors) ||
        (name !== null && capturedByNestedFunction(name, ancestors))
      );
    }
    default:
      return false;
  }
};
