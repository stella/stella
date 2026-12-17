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
  "apps/api/src/handlers/soft-law/**",
  "apps/api/src/lib/case-law/**",
  "apps/api/src/lib/case-law-public-read-db.ts",
  "apps/api/src/lib/legal-search/**",
  "!apps/api/src/lib/legal-search/corpus-index-projection-offline-build.ts",
  "apps/api/src/lib/legislation-public-read-db.ts",
  "apps/api/src/lib/lists/sanctions/matcher-pool-core.ts",
  "apps/api/src/lib/lists/sanctions/public-screening.ts",
  "apps/api/src/lib/public-law-*.ts",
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

/**
 * Whether a promise is written in `node` outside any function type and any
 * nested object type literal.
 */
const holdsPromise = (node: unknown): boolean => {
  if (Array.isArray(node)) {
    return node.some(holdsPromise);
  }
  if (!isSyntaxNode(node) || UNSEARCHED_TYPES.has(node.type)) {
    return false;
  }
  if (node.type === "TSTypeReference") {
    const name = identifierName(field(node, "typeName"));
    if (name !== null && PROMISE_TYPES.has(name)) {
      return true;
    }
  }
  return Object.entries(node).some(
    ([key, child]) => key !== "parent" && holdsPromise(child),
  );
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
 * variable, a class field, or a property of an object type.
 */
export const retainsPromise = (
  node: SyntaxNode,
  ancestors: readonly SyntaxNode[],
): boolean => {
  switch (node.type) {
    case "TSPropertySignature":
      return (
        !inCallSignature(node, ancestors) &&
        holdsPromise(field(node, "typeAnnotation"))
      );
    case "PropertyDefinition":
      return holdsPromise(field(node, "typeAnnotation"));
    case "NewExpression": {
      const callee = identifierName(field(node, "callee"));
      return (
        callee !== null &&
        CONTAINERS.has(callee) &&
        holdsPromise(field(node, "typeArguments"))
      );
    }
    case "VariableDeclarator": {
      const id = field(node, "id");
      return (
        isSyntaxNode(id) &&
        atModuleScope(ancestors) &&
        holdsPromise(field(id, "typeAnnotation"))
      );
    }
    default:
      return false;
  }
};
