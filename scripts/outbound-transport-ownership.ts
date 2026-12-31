import { Result } from "better-result";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

import { pushEach } from "@stll/collections";

import { canonicalModuleId } from "../.oxlint-plugins/module-id.ts";
import {
  type Expression,
  type IdentifierName,
  type ImportDeclaration,
  isSideEffectImport,
  type MemberExpression,
  type ModuleExportName,
  type NewExpression,
  type Node,
  type ParsedSource,
  type PrivateIdentifier,
  walk as walkSyntax,
} from "../packages/scripts/src/syntax-tree.ts";
import {
  OUTBOUND_PERMIT_GRANT_OWNERS,
  OUTBOUND_TRANSPORT_CENSUS,
  OUTBOUND_TRANSPORT_CLASSES,
  type OutboundTransportCensusEntry,
  WEB_SESSION_SENDER,
} from "./outbound-transport-census.ts";
import { parseSyntax } from "./parse-memo.ts";

// Directory walks discover source modules, manifests and tsconfigs only.
export const CI_MARKDOWN_READER_INPUTS_READDIR_OUTBOUND_TRANSPORT_OWNERSHIP =
  [];

const INDIRECT_TRANSPORT = "indirect:transport";
const LOCAL_MODULE_LOADER_OWNER =
  "packages/start-runtime/src/local-module-loader.ts";
export const LOCAL_MODULE_CAPABILITIES: ReadonlySet<string> = new Set([
  "local:module-import",
  "local:module-loader",
]);

const GLOBAL_ROOTS = new Set(["globalThis", "self", "window", "global", "Bun"]);
const GLOBAL_TRANSPORT_NAMES = new Set([
  "fetch",
  "WebSocket",
  "EventSource",
  "XMLHttpRequest",
]);
const NETWORK_MODULES = new Set([
  "@stll/fetch",
  WEB_SESSION_SENDER,
  "bun",
  "undici",
  "http",
  "https",
  "node:http",
  "node:https",
  "http2",
  "node:http2",
  "net",
  "node:net",
  "tls",
  "node:tls",
  "dgram",
  "node:dgram",
  "dns",
  "node:dns",
  "dns/promises",
  "node:dns/promises",
  "axios",
  "ky",
  "got",
  "node-fetch",
  "cross-fetch",
  "superagent",
  "request",
  "ws",
  "nodemailer",
  "posthog-node",
  "bullmq",
  "mailauth",
  "@smithy/fetch-http-handler",
  "@opentelemetry/exporter-logs-otlp-http",
  "@opentelemetry/exporter-trace-otlp-http",
  "@opentelemetry/exporter-metrics-otlp-http",
]);
// These exact Better Auth primitives perform in-process API, cookie, and adapter work.
const LOCAL_BETTER_AUTH_MODULES = new Set([
  "better-auth/api",
  "better-auth/cookies",
  "better-auth/adapters/drizzle",
]);

const NETWORK_PACKAGE_PREFIXES = [
  "@aws-sdk/client-",
  "@openrouter/sdk",
  "@anthropic-ai/sdk",
  "@mistralai/mistralai",
  "@ai-sdk/",
  "@tanstack/ai-openai",
  "@tanstack/ai-openrouter",
  "@tanstack/ai-anthropic",
  "@tanstack/ai-bedrock",
  "@tanstack/ai-gemini",
  "@tanstack/ai-mistral",
  "@tanstack/ai-mcp",
  "@modelcontextprotocol/client",
  "@modelcontextprotocol/sdk/client",
  "@stll/boe",
  "@stll/infosoud",
  "@google/genai",
  "@better-auth/cimd",
  "@better-auth/oauth-provider/resource-client",
  "better-auth",
  "google-auth-library",
  "openid-client",
  "oauth4webapi",
  "openai",
  "jose",
];
/**
 * Workspace packages whose subpaths are read one by one: a subpath counts as
 * a transport only when its module graph inside the package reaches a file
 * the census lists for the package, or a transport the graph acquires itself.
 * A subpath that cannot be resolved or read counts as a transport.
 */
const GRAPH_CLASSIFIED_PACKAGES = [
  {
    name: "@stll/business-registries",
    directory: "packages/business-registries",
  },
] as const;
const PERMIT_MODULE = "apps/api/src/lib/auth/third-party-outbound-permit";
const PERMIT_GRANT = "grantThirdPartyOutboundPermit";
const CLASSES = new Set<string>(OUTBOUND_TRANSPORT_CLASSES);

// oxc wraps an optional chain (`a?.b`) as a whole, where the compiler API
// reads the chain's outermost member or call directly.
const unwrap = (node: Node): Node => {
  if (
    node.type === "ParenthesizedExpression" ||
    node.type === "ChainExpression" ||
    node.type === "TSAsExpression" ||
    node.type === "TSTypeAssertion" ||
    node.type === "TSSatisfiesExpression" ||
    node.type === "TSNonNullExpression"
  ) {
    return unwrap(node.expression);
  }
  return node;
};

// A string literal or a template without substitutions.
const literalText = (node: Node): string | undefined => {
  if (node.type === "Literal" && typeof node.value === "string") {
    return node.value;
  }
  if (node.type === "TemplateLiteral" && node.expressions.length === 0) {
    return node.quasis.at(0)?.value.cooked ?? undefined;
  }
  return undefined;
};

const exportName = (node: ModuleExportName) =>
  node.type === "Identifier" ? node.name : node.value;

const identifierText = (node: IdentifierName | PrivateIdentifier) =>
  node.type === "PrivateIdentifier" ? `#${node.name}` : node.name;

const memberName = (node: MemberExpression): string | undefined =>
  node.computed
    ? literalText(unwrap(node.property))
    : identifierText(node.property);

// The member a destructuring entry names: `{ fetch }`, `{ "fetch": f }` and
// `{ ["fetch"]: f }` alike; a rest entry or a dynamic key names none.
const destructuredMemberName = (element: Node) => {
  if (element.type !== "Property") {
    return undefined;
  }
  const { key } = element;
  if (element.computed) {
    return literalText(unwrap(key));
  }
  if (key.type === "Identifier") {
    return key.name;
  }
  return key.type === "Literal" && typeof key.value === "string"
    ? key.value
    : undefined;
};

const bindingNames = (pattern: Node): string[] => {
  if (pattern.type === "Identifier") {
    return [pattern.name];
  }
  if (pattern.type === "AssignmentPattern") {
    return bindingNames(pattern.left);
  }
  if (pattern.type === "RestElement") {
    return bindingNames(pattern.argument);
  }
  if (pattern.type === "TSParameterProperty") {
    return bindingNames(pattern.parameter);
  }
  if (pattern.type === "ObjectPattern") {
    return pattern.properties.flatMap((element) =>
      bindingNames(element.type === "Property" ? element.value : element),
    );
  }
  if (pattern.type === "ArrayPattern") {
    return pattern.elements.flatMap((element) =>
      element === null ? [] : bindingNames(element),
    );
  }
  return [];
};

// The parameters of a function or signature; undefined for any other node.
const parametersOf = (node: Node): readonly Node[] | undefined => {
  if (
    node.type === "FunctionDeclaration" ||
    node.type === "FunctionExpression" ||
    node.type === "TSDeclareFunction" ||
    node.type === "TSEmptyBodyFunctionExpression" ||
    node.type === "ArrowFunctionExpression" ||
    node.type === "TSFunctionType" ||
    node.type === "TSConstructorType" ||
    node.type === "TSMethodSignature" ||
    node.type === "TSCallSignatureDeclaration" ||
    node.type === "TSConstructSignatureDeclaration"
  ) {
    return node.params;
  }
  return node.type === "TSIndexSignature" ? node.parameters : undefined;
};

const isScope = (node: Node): boolean =>
  node.type === "Program" ||
  node.type === "BlockStatement" ||
  node.type === "StaticBlock" ||
  parametersOf(node) !== undefined ||
  node.type === "CatchClause" ||
  node.type === "ForStatement" ||
  node.type === "ForOfStatement" ||
  node.type === "ForInStatement";

const scopeOf = (scopes: BindingScopes, node: Node): Node => {
  let scope = scopes.parents.get(node);
  while (scope !== undefined && !isScope(scope)) {
    scope = scopes.parents.get(scope);
  }
  return scope ?? node;
};

const dynamicLoadNames = (
  scopes: BindingScopes,
  node: Node,
): string[] | null => {
  let expression = node;
  let parent = scopes.parents.get(expression);
  while (
    parent?.type === "AwaitExpression" ||
    parent?.type === "ParenthesizedExpression" ||
    parent?.type === "ChainExpression"
  ) {
    expression = parent;
    parent = scopes.parents.get(expression);
  }
  if (
    parent?.type === "VariableDeclarator" &&
    parent.id.type === "ObjectPattern"
  ) {
    if (
      parent.id.properties.some((element) => element.type === "RestElement")
    ) {
      return null;
    }
    const names = parent.id.properties.map(destructuredMemberName);
    return names.some((name) => name === undefined)
      ? null
      : names.filter((name) => name !== undefined);
  }
  if (parent?.type === "MemberExpression") {
    const name = memberName(parent);
    return name === undefined ? null : [name];
  }
  return null;
};

type OutboundTransportReferencesOptions = {
  file: string;
  text: string;
  /**
   * The subpaths of the graph-classified packages that reach no transport.
   * Defaults to this repository's; any other subpath of such a package is a
   * transport.
   */
  transportFreeSubpaths?: ReadonlySet<string>;
  /**
   * Workspace package names by directory, which name a relative path into a
   * package by its package specifier. Defaults to this repository's.
   */
  workspaceDirectories?: ReadonlyMap<string, string>;
};
type BindingScopes = {
  // oxc nodes carry no parent links.
  readonly parents: ReadonlyMap<Node, Node>;
  readonly bindings: Map<Node, Map<string, Expression | null>>;
};
type ModuleRegistration = (
  specifier: string,
  names: readonly string[] | null,
) => void;

type BindNameOptions = {
  scopes: BindingScopes;
  node: Node;
  name: string;
  initializer?: Expression | null;
  own?: boolean;
};

// Binds `name` in the scope around `node`, or in `node` itself when it is the
// scope (a function for its parameters, a catch clause for its binding).
const bindName = ({
  scopes,
  node,
  name,
  initializer = null,
  own = false,
}: BindNameOptions): void => {
  const scope = own ? node : scopeOf(scopes, node);
  const bindings =
    scopes.bindings.get(scope) ?? new Map<string, Expression | null>();
  bindings.set(name, initializer);
  scopes.bindings.set(scope, bindings);
};

const collectBindings = (source: ParsedSource): BindingScopes => {
  const parents = new Map<Node, Node>();
  const scopes: BindingScopes = { parents, bindings: new Map() };
  walkSyntax(source.program, (node, ancestors) => {
    const parent = ancestors.at(-1);
    if (parent !== undefined) {
      parents.set(node, parent);
    }
    if (node.type === "VariableDeclarator") {
      const initializer = node.id.type === "Identifier" ? node.init : null;
      for (const name of bindingNames(node.id)) {
        bindName({ scopes, node, name, initializer });
      }
    }
    if (node.type === "CatchClause" && node.param !== null) {
      for (const name of bindingNames(node.param)) {
        bindName({ scopes, node, name, own: true });
      }
    }
    for (const parameter of parametersOf(node) ?? []) {
      for (const name of bindingNames(parameter)) {
        bindName({ scopes, node, name, own: true });
      }
    }
    if (
      (node.type === "FunctionDeclaration" ||
        node.type === "TSDeclareFunction" ||
        node.type === "ClassDeclaration") &&
      node.id
    ) {
      bindName({ scopes, node, name: node.id.name });
    }
    if (
      node.type === "ImportDefaultSpecifier" ||
      node.type === "ImportSpecifier" ||
      node.type === "ImportNamespaceSpecifier"
    ) {
      bindName({ scopes, node, name: node.local.name });
    }
  });
  return scopes;
};

type LookupBindingOptions = {
  scopes: BindingScopes;
  node: Node;
  name: string;
};

const lookupBinding = ({
  scopes,
  node,
  name,
}: LookupBindingOptions): Expression | null | undefined => {
  for (
    let scope: Node | undefined = node;
    scope !== undefined;
    scope = scopes.parents.get(scope)
  ) {
    const bindings = scopes.bindings.get(scope);
    if (bindings?.has(name)) {
      return bindings.get(name);
    }
  }
  return undefined;
};

type ReflectedGlobalMemberOptions = {
  scopes: BindingScopes;
  node: Node;
};

const reflectedGlobalMember = ({
  scopes,
  node,
}: ReflectedGlobalMemberOptions) => {
  const value = unwrap(node);
  if (value.type !== "CallExpression") {
    return undefined;
  }
  const callee = unwrap(value.callee);
  if (callee.type !== "MemberExpression" || memberName(callee) !== "get") {
    return undefined;
  }
  const receiver = unwrap(callee.object);
  if (
    receiver.type !== "Identifier" ||
    receiver.name !== "Reflect" ||
    lookupBinding({ scopes, node: receiver, name: receiver.name }) !== undefined
  ) {
    return undefined;
  }
  const target = value.arguments.at(0);
  if (!target) {
    return undefined;
  }
  const key = value.arguments.at(1);
  const member = key && unwrap(key);
  return {
    target,
    name: member && literalText(member),
  };
};

type GlobalObjectNameOptions = {
  scopes: BindingScopes;
  node: Node;
  seen?: Set<Node>;
};

const globalObjectName = ({
  scopes,
  node,
  seen = new Set<Node>(),
}: GlobalObjectNameOptions): string | undefined => {
  const value = unwrap(node);
  if (seen.has(value)) {
    return undefined;
  }
  seen.add(value);
  const reflected = reflectedGlobalMember({ scopes, node: value });
  if (reflected) {
    const root = globalObjectName({ scopes, node: reflected.target, seen });
    if (!root) {
      return undefined;
    }
    // An unknown reflected member may return another global root.
    if (reflected.name === undefined) {
      return root;
    }
    return GLOBAL_ROOTS.has(reflected.name) ? reflected.name : undefined;
  }
  if (value.type === "MemberExpression") {
    const root = globalObjectName({ scopes, node: value.object, seen });
    const name = memberName(value);
    return root && name && GLOBAL_ROOTS.has(name) ? name : undefined;
  }
  if (value.type !== "Identifier") {
    return undefined;
  }
  const initializer = lookupBinding({ scopes, node: value, name: value.name });
  if (initializer === undefined) {
    return GLOBAL_ROOTS.has(value.name) ? value.name : undefined;
  }
  if (initializer === null) {
    return undefined;
  }
  return globalObjectName({ scopes, node: initializer, seen });
};

type ObjectIdentityOptions = {
  scopes: BindingScopes;
  node: Node;
  seen?: Set<Node>;
};

const isReflectObject = ({
  scopes,
  node,
  seen = new Set<Node>(),
}: ObjectIdentityOptions): boolean => {
  const value = unwrap(node);
  if (seen.has(value)) {
    return false;
  }
  seen.add(value);
  if (value.type === "Identifier") {
    const initializer = lookupBinding({
      scopes,
      node: value,
      name: value.name,
    });
    if (initializer === undefined) {
      return value.name === "Reflect";
    }
    return (
      initializer !== null &&
      isReflectObject({ scopes, node: initializer, seen })
    );
  }
  if (value.type === "MemberExpression") {
    return (
      globalObjectName({ scopes, node: value.object }) !== undefined &&
      memberName(value) === "Reflect"
    );
  }
  return false;
};

type RegisterGlobalOptions = {
  capabilities: Set<string>;
  object: string | undefined;
  name: string | undefined;
};

const registerGlobal = ({
  capabilities,
  object,
  name,
}: RegisterGlobalOptions): void => {
  if (!object) {
    return;
  }
  if (name === undefined) {
    capabilities.add(INDIRECT_TRANSPORT);
    return;
  }
  if (
    object === "Bun" &&
    ["fetch", "S3Client", "SQL", "RedisClient", "connect"].includes(name)
  ) {
    capabilities.add(`global:Bun.${name}`);
    return;
  }
  if (GLOBAL_TRANSPORT_NAMES.has(name)) {
    capabilities.add(`global:${name}`);
  }
};

// A relative path into another workspace package's source, named by the
// package specifier it skips, so the package rules apply to it as well.
// Undefined when the package has no name to read.
const workspaceSpecifier = (
  module: string,
  { file, specifier, workspaceDirectories }: RegisterModuleOptions,
): string | undefined => {
  const match = /^(?<directory>packages\/[^/]+)(?<rest>\/.+)?$/u.exec(module);
  const { directory, rest = "" } = match?.groups ?? {};
  if (
    !/^\.{1,2}\//u.test(specifier) ||
    directory === undefined ||
    file.startsWith(`${directory}/`)
  ) {
    return module;
  }
  const name = workspaceDirectories.get(directory);
  return name === undefined ? undefined : `${name}${rest}`;
};

type RegisterModuleOptions = {
  capabilities: Set<string>;
  file: string;
  specifier: string;
  names: readonly string[] | null;
  transportFreeSubpaths: ReadonlySet<string>;
  workspaceDirectories: ReadonlyMap<string, string>;
};

const registerModule = (options: RegisterModuleOptions): void => {
  const { capabilities, file, specifier, names, transportFreeSubpaths } =
    options;
  const resolved = canonicalModuleId(specifier, file);
  if (
    resolved === PERMIT_MODULE &&
    (names === null || names.includes(PERMIT_GRANT))
  ) {
    capabilities.add("permit:grant");
  }
  if (
    resolved === "@stll/start-runtime/local-module-loader" ||
    resolved === canonicalModuleId(LOCAL_MODULE_LOADER_OWNER, file) ||
    resolved.endsWith(`/${canonicalModuleId(LOCAL_MODULE_LOADER_OWNER, file)}`)
  ) {
    capabilities.add("local:module-loader");
    return;
  }
  const module = workspaceSpecifier(resolved, options);
  if (module === undefined) {
    capabilities.add(INDIRECT_TRANSPORT);
    return;
  }
  const bunClientNames = ["S3Client", "SQL", "RedisClient", "connect", "fetch"];
  if (
    module === "bun" &&
    names !== null &&
    !names.some((name) => bunClientNames.includes(name))
  ) {
    return;
  }
  const netUtilityNames = ["BlockList", "isIP", "isIPv4", "isIPv6"];
  if (
    (module === "net" || module === "node:net") &&
    names?.every((name) => netUtilityNames.includes(name))
  ) {
    return;
  }
  const bullmqUtilityNames = ["DelayedError", "UnrecoverableError"];
  if (
    module === "bullmq" &&
    names?.every((name) => bullmqUtilityNames.includes(name))
  ) {
    return;
  }
  if (
    module === "jose" &&
    names !== null &&
    !names.includes("createRemoteJWKSet")
  ) {
    return;
  }
  if (LOCAL_BETTER_AUTH_MODULES.has(module)) {
    return;
  }
  if (
    GRAPH_CLASSIFIED_PACKAGES.some(
      ({ name }) => module === name || module.startsWith(`${name}/`),
    )
  ) {
    if (!transportFreeSubpaths.has(module)) {
      capabilities.add(`module:${module}`);
    }
    return;
  }
  const isNetworkModule = NETWORK_MODULES.has(module);
  const isNetworkPackage = NETWORK_PACKAGE_PREFIXES.some((prefix) => {
    const packagePrefix =
      prefix.endsWith("-") || prefix.endsWith("/") ? prefix : `${prefix}/`;
    return module === prefix || module.startsWith(packagePrefix);
  });
  if (isNetworkModule || isNetworkPackage) {
    capabilities.add(`module:${module}`);
  }
};

// The nodes the compiler API calls type nodes, including heritage clauses
// (`implements X`) and instantiation expressions (`f<T>`).
const TYPE_NODES: ReadonlySet<string> = new Set([
  "TSAnyKeyword",
  "TSBigIntKeyword",
  "TSBooleanKeyword",
  "TSIntrinsicKeyword",
  "TSNeverKeyword",
  "TSNullKeyword",
  "TSNumberKeyword",
  "TSObjectKeyword",
  "TSStringKeyword",
  "TSSymbolKeyword",
  "TSUndefinedKeyword",
  "TSUnknownKeyword",
  "TSVoidKeyword",
  "TSArrayType",
  "TSConditionalType",
  "TSConstructorType",
  "TSFunctionType",
  "TSImportType",
  "TSIndexedAccessType",
  "TSInferType",
  "TSIntersectionType",
  "TSLiteralType",
  "TSMappedType",
  "TSNamedTupleMember",
  "TSOptionalType",
  "TSRestType",
  "TSTemplateLiteralType",
  "TSThisType",
  "TSTupleType",
  "TSTypeLiteral",
  "TSTypeOperator",
  "TSTypePredicate",
  "TSTypeQuery",
  "TSTypeReference",
  "TSUnionType",
  "TSParenthesizedType",
  "JSDocNullableType",
  "JSDocNonNullableType",
  "JSDocUnknownType",
  "TSTypeAnnotation",
  "TSTypeParameterInstantiation",
  "TSInstantiationExpression",
  "TSInterfaceHeritage",
  "TSClassImplements",
]);

const isTypeNode = (node: Node): boolean => TYPE_NODES.has(node.type);

const isInsideType = (scopes: BindingScopes, node: Node): boolean => {
  for (
    let ancestor = scopes.parents.get(node);
    ancestor !== undefined &&
    !ancestor.type.endsWith("Statement") &&
    !ancestor.type.endsWith("Declaration");
    ancestor = scopes.parents.get(ancestor)
  ) {
    if (isTypeNode(ancestor)) {
      return true;
    }
  }
  return false;
};

// Null for a side-effect, default or namespace import.
const moduleNamesFromImport = (
  node: ImportDeclaration,
  source: ParsedSource,
): readonly string[] | null => {
  // `import "x"` has no clause, where `import {} from "x"` names nothing.
  if (
    isSideEffectImport(node, source) ||
    node.specifiers.some((specifier) => specifier.type !== "ImportSpecifier")
  ) {
    return null;
  }
  return node.specifiers.flatMap((specifier) =>
    specifier.type === "ImportSpecifier" && specifier.importKind !== "type"
      ? [exportName(specifier.imported)]
      : [],
  );
};

// `createRequire(...)` or `module.createRequire(...)`: a require of its own.
const isCreateRequireCall = (node: Node): boolean => {
  if (node.type !== "CallExpression") {
    return false;
  }
  const callee = unwrap(node.callee);
  return (
    (callee.type === "Identifier" && callee.name === "createRequire") ||
    (callee.type === "MemberExpression" &&
      memberName(callee) === "createRequire")
  );
};

// The global `require`, a `createRequire(...)` result, or a binding to one.
const isRequireCallee = (scopes: BindingScopes, callee: Node): boolean => {
  if (isCreateRequireCall(callee)) {
    return true;
  }
  if (callee.type !== "Identifier") {
    return false;
  }
  const initializer = lookupBinding({
    scopes,
    node: callee,
    name: callee.name,
  });
  if (initializer === undefined) {
    return callee.name === "require";
  }
  return initializer !== null && isCreateRequireCall(unwrap(initializer));
};

const isImportMetaUrl = (node: Node): boolean =>
  node.type === "MemberExpression" &&
  memberName(node) === "url" &&
  node.object.type === "MetaProperty" &&
  node.object.meta.name === "import";

const URL_PATH_MEMBERS: ReadonlySet<string> = new Set(["href", "pathname"]);

// The entry a worker starts from: `new Worker(new URL(entry, import.meta.url))`
// or an absolute `new URL(entry)`, read through `.href`, `.pathname` and one
// binding.
const workerEntryUrl = (
  scopes: BindingScopes,
  node: NewExpression,
): Node | undefined => {
  const callee = unwrap(node.callee);
  const url = node.arguments.at(0);
  if (
    !(
      (callee.type === "Identifier" && callee.name === "Worker") ||
      (callee.type === "MemberExpression" && memberName(callee) === "Worker")
    ) ||
    url === undefined
  ) {
    return undefined;
  }
  let target = unwrap(url);
  if (
    target.type === "MemberExpression" &&
    URL_PATH_MEMBERS.has(memberName(target) ?? "")
  ) {
    target = unwrap(target.object);
  }
  if (target.type === "Identifier") {
    const initializer = lookupBinding({
      scopes,
      node: target,
      name: target.name,
    });
    if (initializer !== null && initializer !== undefined) {
      target = unwrap(initializer);
    }
  }
  if (target.type !== "NewExpression") {
    return undefined;
  }
  const constructor = unwrap(target.callee);
  const [entry, base] = target.arguments;
  if (
    constructor.type !== "Identifier" ||
    constructor.name !== "URL" ||
    entry === undefined
  ) {
    return undefined;
  }
  return base === undefined || isImportMetaUrl(unwrap(base))
    ? entry
    : undefined;
};

type VisitModuleLoadOptions = {
  node: Node;
  scopes: BindingScopes;
  register: ModuleRegistration;
  file: string;
  source: ParsedSource;
  capabilities: Set<string>;
};

const visitModuleLoad = ({
  node,
  scopes,
  register,
  file,
  source,
  capabilities,
}: VisitModuleLoadOptions): void => {
  if (node.type === "ImportDeclaration") {
    if (node.importKind === "type") {
      return;
    }
    const names = moduleNamesFromImport(node, source);
    if (names === null || names.length > 0) {
      register(node.source.value, names);
    }
    return;
  }
  if (node.type === "ExportAllDeclaration" && node.exportKind !== "type") {
    register(node.source.value, null);
    return;
  }
  if (
    node.type === "ExportNamedDeclaration" &&
    node.exportKind !== "type" &&
    node.source
  ) {
    const names = node.specifiers.flatMap((specifier) =>
      specifier.exportKind === "type" ? [] : [exportName(specifier.local)],
    );
    if (names.length > 0) {
      register(node.source.value, names);
    }
    return;
  }
  if (
    node.type === "TSImportEqualsDeclaration" &&
    node.importKind !== "type" &&
    node.moduleReference.type === "TSExternalModuleReference"
  ) {
    const specifier = literalText(unwrap(node.moduleReference.expression));
    if (specifier !== undefined) {
      register(specifier, null);
    }
    return;
  }
  let specifier: Node | undefined;
  if (node.type === "ImportExpression") {
    specifier = node.source;
  } else if (node.type === "CallExpression") {
    if (!isRequireCallee(scopes, unwrap(node.callee))) {
      return;
    }
    specifier = node.arguments.at(0);
  } else if (node.type === "NewExpression") {
    const entry = workerEntryUrl(scopes, node);
    if (entry === undefined) {
      return;
    }
    const value = literalText(unwrap(entry));
    // A computed, absolute or other-scheme entry names no module in the tree.
    if (value === undefined || value.startsWith("/") || value.includes(":")) {
      capabilities.add(INDIRECT_TRANSPORT);
      return;
    }
    // A URL resolves a bare path against the importer's directory.
    register(/^\.{1,2}\//u.test(value) ? value : `./${value}`, null);
    return;
  } else {
    return;
  }
  const value = specifier && literalText(unwrap(specifier));
  if (value !== undefined) {
    register(value, dynamicLoadNames(scopes, node));
    return;
  }
  if (node.type === "ImportExpression" && file === LOCAL_MODULE_LOADER_OWNER) {
    capabilities.add("local:module-import");
    return;
  }
  capabilities.add(INDIRECT_TRANSPORT);
};

// Whether `node` names a member, a declared property or an import/export
// binding rather than reading a value.
const isGlobalNamePosition = (scopes: BindingScopes, node: Node): boolean => {
  const parent = scopes.parents.get(node);
  if (parent === undefined) {
    return false;
  }
  if (parent.type === "MemberExpression") {
    return !parent.computed && parent.property === node;
  }
  // Object literal entries and methods, and the member a destructuring
  // entry names (`{ fetch: local }`); a shorthand entry reads its binding.
  if (parent.type === "Property") {
    return (
      parent.key === node &&
      !parent.computed &&
      !parent.shorthand &&
      parent.kind === "init"
    );
  }
  if (
    parent.type === "MethodDefinition" ||
    parent.type === "TSAbstractMethodDefinition"
  ) {
    return parent.key === node && !parent.computed && parent.kind === "method";
  }
  if (
    parent.type === "PropertyDefinition" ||
    parent.type === "TSAbstractPropertyDefinition" ||
    parent.type === "AccessorProperty" ||
    parent.type === "TSAbstractAccessorProperty" ||
    parent.type === "TSPropertySignature"
  ) {
    return parent.key === node && !parent.computed;
  }
  if (parent.type === "TSMethodSignature") {
    return parent.key === node && !parent.computed && parent.kind === "method";
  }
  return parent.type === "ImportSpecifier" || parent.type === "ExportSpecifier";
};

type VisitGlobalReferenceOptions = {
  node: Node;
  scopes: BindingScopes;
  capabilities: Set<string>;
};

type DestructuredMember = { member: string | undefined; isRest: boolean };
type GlobalDestructuring = {
  members: DestructuredMember[];
  value: Expression;
  isAssignment: boolean;
};

const destructuredMembers = (
  pattern: Extract<Node, { type: "ObjectPattern" }>,
): DestructuredMember[] =>
  pattern.properties.map((element) => ({
    member: destructuredMemberName(element),
    isRest: element.type === "RestElement",
  }));

const globalDestructuring = (node: Node): GlobalDestructuring | undefined => {
  if (
    node.type === "VariableDeclarator" &&
    node.id.type === "ObjectPattern" &&
    node.init
  ) {
    return {
      members: destructuredMembers(node.id),
      value: node.init,
      isAssignment: false,
    };
  }
  if (
    node.type !== "AssignmentExpression" ||
    node.operator !== "=" ||
    node.left.type !== "ObjectPattern"
  ) {
    return undefined;
  }
  return {
    members: destructuredMembers(node.left),
    value: node.right,
    isAssignment: true,
  };
};

const visitGlobalDestructuring = ({
  node,
  scopes,
  capabilities,
}: VisitGlobalReferenceOptions): void => {
  const destructuring = globalDestructuring(node);
  if (!destructuring) {
    return;
  }
  const object = globalObjectName({ scopes, node: destructuring.value });
  if (object && destructuring.isAssignment) {
    capabilities.add(INDIRECT_TRANSPORT);
  }
  for (const { member, isRest } of destructuring.members) {
    if (
      object &&
      (isRest ||
        member === undefined ||
        member === "Reflect" ||
        GLOBAL_ROOTS.has(member))
    ) {
      capabilities.add(INDIRECT_TRANSPORT);
    }
    registerGlobal({ capabilities, object, name: member });
  }
};

const visitGlobalReference = ({
  node,
  scopes,
  capabilities,
}: VisitGlobalReferenceOptions): void => {
  if (node.type === "MemberExpression") {
    const object = globalObjectName({ scopes, node: node.object });
    const name = memberName(node);
    if (object && name === undefined) {
      capabilities.add(INDIRECT_TRANSPORT);
    }
    registerGlobal({
      capabilities,
      object,
      name,
    });
  }
  visitGlobalDestructuring({ node, scopes, capabilities });
  if (node.type === "CallExpression") {
    const callee = unwrap(node.callee);
    if (
      callee.type === "MemberExpression" &&
      isReflectObject({ scopes, node: callee.object })
    ) {
      const target = node.arguments.at(0);
      const object = target
        ? globalObjectName({ scopes, node: target })
        : undefined;
      if (object) {
        capabilities.add(INDIRECT_TRANSPORT);
        const key = node.arguments.at(1);
        registerGlobal({
          capabilities,
          object,
          name: key && literalText(unwrap(key)),
        });
      }
    }
  }
  if (
    node.type === "VariableDeclarator" &&
    node.id.type === "Identifier" &&
    node.init &&
    (globalObjectName({ scopes, node: node.init }) !== undefined ||
      isReflectObject({ scopes, node: node.init }))
  ) {
    capabilities.add(INDIRECT_TRANSPORT);
  }
  if (
    node.type === "AssignmentExpression" &&
    node.operator === "=" &&
    (globalObjectName({ scopes, node: node.right }) !== undefined ||
      isReflectObject({ scopes, node: node.right }))
  ) {
    capabilities.add(INDIRECT_TRANSPORT);
  }
  if (
    node.type === "Identifier" &&
    GLOBAL_TRANSPORT_NAMES.has(node.name) &&
    !isInsideType(scopes, node) &&
    lookupBinding({ scopes, node, name: node.name }) === undefined &&
    !isGlobalNamePosition(scopes, node)
  ) {
    capabilities.add(`global:${node.name}`);
  }
};

type VisitContext = {
  capabilities: Set<string>;
  file: string;
  scopes: BindingScopes;
  transportFreeSubpaths: ReadonlySet<string>;
  workspaceDirectories: ReadonlyMap<string, string>;
};

const visitSource = (source: ParsedSource, context: VisitContext): void => {
  const register: ModuleRegistration = (specifier, names) => {
    registerModule({
      capabilities: context.capabilities,
      file: context.file,
      specifier,
      names,
      transportFreeSubpaths: context.transportFreeSubpaths,
      workspaceDirectories: context.workspaceDirectories,
    });
  };
  // A class's `extends` expression is a heritage clause, a type position.
  const heritage = new Set<Node>();
  walkSyntax(source.program, (node) => {
    if (isTypeNode(node) || heritage.has(node)) {
      return "skip-children";
    }
    if (
      (node.type === "ClassDeclaration" || node.type === "ClassExpression") &&
      node.superClass
    ) {
      heritage.add(node.superClass);
    }
    visitModuleLoad({
      node,
      scopes: context.scopes,
      register,
      file: context.file,
      source,
      capabilities: context.capabilities,
    });
    visitGlobalReference({
      node,
      scopes: context.scopes,
      capabilities: context.capabilities,
    });
    return undefined;
  });
};

/** Enumerate transport capability acquisition, including captured functions. */
export const outboundTransportReferences = ({
  file,
  text,
  transportFreeSubpaths = repositoryTransportFreeSubpaths(),
  workspaceDirectories = repositoryWorkspaceDirectories(),
}: OutboundTransportReferencesOptions): string[] => {
  const source = parseSyntax({ fileName: file, text });
  const scopes = collectBindings(source);
  const capabilities = new Set<string>();
  visitSource(source, {
    capabilities,
    file,
    scopes,
    transportFreeSubpaths,
    workspaceDirectories,
  });
  return [...capabilities].toSorted();
};

/** Reads one tree: a file's text, and the entries of a directory. */
export type RepositoryReader = {
  /** A file's text, or undefined when there is none to read. */
  read: (file: string) => string | undefined;
  /** The entry names of a directory, or none when it is not there. */
  list: (directory: string) => readonly string[];
};

const NO_TRANSPORT_FREE_SUBPATHS: ReadonlySet<string> = new Set();
const NO_WORKSPACE_DIRECTORIES: ReadonlyMap<string, string> = new Map();

// Whether a file acquires a transport of its own: anything but the permit,
// the local module owner, or its own package, whose subpaths the graph
// follows instead.
const acquiresTransport = (file: string, text: string): boolean =>
  outboundTransportReferences({
    file,
    text,
    transportFreeSubpaths: NO_TRANSPORT_FREE_SUBPATHS,
    // The graph reads a relative path out of its package as a transport.
    workspaceDirectories: NO_WORKSPACE_DIRECTORIES,
  }).some(
    (capability) =>
      capability !== "permit:grant" &&
      !LOCAL_MODULE_CAPABILITIES.has(capability) &&
      // A graph-classified import is followed through its exports instead.
      !GRAPH_CLASSIFIED_PACKAGES.some(
        ({ name }) =>
          capability === `module:${name}` ||
          capability.startsWith(`module:${name}/`),
      ),
  );

// The specifiers a module loads at run time, or undefined when one of them
// is not a literal and so cannot be followed.
const loadedSpecifiers = (file: string, text: string): string[] | undefined => {
  const source = parseSyntax({ fileName: file, text });
  const scopes = collectBindings(source);
  const capabilities = new Set<string>();
  const specifiers: string[] = [];
  walkSyntax(source.program, (node) => {
    if (isTypeNode(node)) {
      return "skip-children";
    }
    visitModuleLoad({
      node,
      scopes,
      register: (specifier) => {
        specifiers.push(specifier);
      },
      file,
      source,
      capabilities,
    });
    return undefined;
  });
  return capabilities.has(INDIRECT_TRANSPORT) ? undefined : specifiers;
};

const RELATIVE_SOURCE_EXTENSIONS: readonly (readonly [string, string])[] = [
  [".js", ".ts"],
  [".js", ".tsx"],
  [".mjs", ".mts"],
  [".cjs", ".cts"],
];

// The file a relative path names, as the bundler resolves it.
const resolveSourceFile = (
  target: string,
  reader: RepositoryReader,
): string | undefined =>
  [
    target,
    ...RELATIVE_SOURCE_EXTENSIONS.flatMap(([emitted, source]) =>
      target.endsWith(emitted)
        ? [`${target.slice(0, -emitted.length)}${source}`]
        : [],
    ),
    `${target}.ts`,
    `${target}.tsx`,
    `${target}/index.ts`,
  ].find((candidate) => reader.read(candidate) !== undefined);

/**
 * Modules from outside the workspace that a walked graph may load without
 * counting as a transport, by exact specifier: a package's other entry
 * points may do I/O (`cheerio` fetches, `cheerio/slim` does not). Every
 * other bare module outside the workspace is a transport.
 */
const PURE_MODULE_SPECIFIERS: ReadonlyMap<string, string> = new Map([
  ["better-result", "Result types and combinators"],
  ["temporal-polyfill/full", "Date arithmetic in process"],
  // What `@stll/html` loads to parse and query markup.
  ["cheerio/slim", "Parses and queries HTML; only the package root fetches"],
  ["domhandler", "DOM node types and helpers"],
  ["parse5", "Parses HTML in process"],
  ["parse5-htmlparser2-tree-adapter", "Converts parsed trees in process"],
  ["saxes", "Parses XML in process"],
]);

/**
 * Packages from outside the workspace whose every entry point is pure: each
 * `@stll/stdnum` subpath validates and formats one identifier in process,
 * and the package declares no dependencies to load anything else.
 */
const PURE_MODULE_PACKAGES: ReadonlySet<string> = new Set(["@stll/stdnum"]);

const isPureModule = (specifier: string): boolean =>
  PURE_MODULE_SPECIFIERS.has(specifier) ||
  [...PURE_MODULE_PACKAGES].some((name) => specifier.startsWith(`${name}/`));

/**
 * Third-party tsconfig presets a tree config may extend that set no `paths`
 * or `baseUrl`. Any other preset outside the tree cannot be read, so a
 * config extending it may map a subpath anywhere.
 */
const PATHLESS_TSCONFIG_PRESETS: ReadonlySet<string> = new Set([
  "astro/tsconfigs/strict",
  "expo/tsconfig.base",
]);

/**
 * Where the API typecheck generator writes the configs its projects extend.
 * They are not committed, and their one writer
 * (`writeApiTypecheckArtifact`) writes file lists only, so a missing one
 * maps nothing.
 */
const GENERATED_FILE_LIST_CONFIGS = "apps/api/.cache/typecheck-declarations/";

// The bare package a specifier names: `@scope/name` or `name`.
const packageOfSpecifier = (specifier: string): string =>
  specifier
    .split("/")
    .slice(0, specifier.startsWith("@") ? 2 : 1)
    .join("/");

// Manifests are JSON and tsconfigs JSON with comments; one reader takes both.
// Text that does not parse reads as absent, so what it would have stated
// cannot be followed and counts as a transport; the scan goes on to report
// the file through whichever check owns it.
const readJson = (text: string | undefined): unknown =>
  text === undefined
    ? undefined
    : Result.try((): unknown => Bun.JSONC.parse(text)).unwrapOr(undefined);

const recordField = (value: unknown, key: string): unknown =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? Reflect.get(value, key)
    : undefined;

// Workspace package names, each with its directory.
const workspacePackages = (reader: RepositoryReader): Map<string, string> =>
  new Map(
    reader.list("packages").flatMap((entry) => {
      const name = recordField(
        readJson(reader.read(`packages/${entry}/package.json`)),
        "name",
      );
      return typeof name === "string" ? [[name, `packages/${entry}`]] : [];
    }),
  );

type WorkspacePackage = { readonly name: string; readonly directory: string };

// Each export of a package under the module id an importer's specifier
// canonicalises to, with the source file it names; undefined for an export
// that names no single file (a pattern, conditions) or that shares its id
// with another export.
const packageExports = (
  { name, directory }: WorkspacePackage,
  manifest: unknown,
): Map<string, string | undefined> => {
  const exports = recordField(manifest, "exports");
  let entries: [string, unknown][] = [];
  if (typeof exports === "string") {
    entries = [[".", exports]];
  } else if (typeof exports === "object" && exports !== null) {
    entries = Object.entries(exports);
  }
  const byId = new Map<string, string | undefined>();
  for (const [key, target] of entries) {
    const specifier =
      key === "." ? name : `${name}/${key.replace(/^\.\//u, "")}`;
    const id = canonicalModuleId(specifier, `${directory}/package.json`);
    const file =
      typeof target === "string" && !key.includes("*")
        ? path.posix.join(directory, target)
        : undefined;
    byId.set(id, byId.has(id) ? undefined : file);
  }
  return byId;
};

// A config's effective `paths`, with the directory its targets resolve
// from: the `baseUrl` nearest in the `extends` chain, else the directory of
// the config that states the `paths`.
type PathMapping = { readonly paths: object; readonly base: string };

// The file a tsconfig `paths` entry gives a specifier, when one does: an
// exact key first, else the longest `prefix*suffix` pattern that matches.
const pathMappedFile = (
  specifier: string,
  { paths, base }: PathMapping,
  reader: RepositoryReader,
): string | undefined => {
  const matches = Object.entries(paths).flatMap(([key, targets]) => {
    const [prefix = "", suffix = ""] = key.split("*");
    const exact = !key.includes("*") && key === specifier;
    const pattern =
      key.includes("*") &&
      specifier.startsWith(prefix) &&
      specifier.endsWith(suffix) &&
      specifier.length >= prefix.length + suffix.length;
    if (!exact && !pattern) {
      return [];
    }
    const star = exact
      ? ""
      : specifier.slice(prefix.length, specifier.length - suffix.length);
    return [
      {
        rank: exact ? Number.POSITIVE_INFINITY : prefix.length,
        targets: Array.isArray(targets) ? targets : [],
        star,
      },
    ];
  });
  const best = matches.toSorted((left, right) => right.rank - left.rank).at(0);
  return best?.targets
    .flatMap((target: unknown) =>
      typeof target === "string"
        ? [
            resolveSourceFile(
              path.posix.join(
                base,
                target.replace("*", () => best.star),
              ),
              reader,
            ),
          ]
        : [],
    )
    .find((file) => file !== undefined);
};

// The configs a tsconfig extends, nearest last as TypeScript applies them;
// undefined for one that cannot be read from the tree.
const extendedConfigs = (
  tsconfig: string,
  config: unknown,
  workspaces: ReadonlyMap<string, string>,
  reader: RepositoryReader,
): (string | undefined)[] => {
  const extended = recordField(config, "extends");
  let targets: unknown[] = [];
  if (typeof extended === "string") {
    targets = [extended];
  } else if (Array.isArray(extended)) {
    targets = extended;
  }
  return targets.flatMap((target): (string | undefined)[] => {
    if (typeof target !== "string") {
      return [undefined];
    }
    if (PATHLESS_TSCONFIG_PRESETS.has(target)) {
      return [];
    }
    let file: string | undefined;
    if (target.startsWith("./") || target.startsWith("../")) {
      file = path.posix.join(path.posix.dirname(tsconfig), target);
    } else {
      const name = packageOfSpecifier(target);
      const directory = workspaces.get(name);
      const rest = target.slice(name.length).replace(/^\//u, "");
      file =
        directory === undefined
          ? undefined
          : path.posix.join(directory, rest === "" ? "tsconfig.json" : rest);
    }
    if (file === undefined) {
      return [undefined];
    }
    const found = [file, `${file}.json`].find(
      (candidate) => reader.read(candidate) !== undefined,
    );
    if (found === undefined && file.startsWith(GENERATED_FILE_LIST_CONFIGS)) {
      return [];
    }
    return [found];
  });
};

// What a config's `extends` chain settles, nearest config winning: the
// `paths` with the directory of the config stating them, and the `baseUrl`
// as a directory. Undefined when a config in the chain cannot be read.
type ChainOptions = {
  readonly paths:
    { readonly paths: object; readonly directory: string } | undefined;
  readonly baseUrl: string | undefined;
};

const chainOptions = (
  tsconfig: string,
  workspaces: ReadonlyMap<string, string>,
  reader: RepositoryReader,
  visiting: ReadonlySet<string> = new Set(),
): ChainOptions | undefined => {
  const config = readJson(reader.read(tsconfig));
  if (config === undefined || visiting.has(tsconfig)) {
    return undefined;
  }
  let settled: ChainOptions = { paths: undefined, baseUrl: undefined };
  for (const parent of extendedConfigs(tsconfig, config, workspaces, reader)) {
    const options =
      parent === undefined
        ? undefined
        : chainOptions(
            parent,
            workspaces,
            reader,
            new Set([...visiting, tsconfig]),
          );
    if (options === undefined) {
      return undefined;
    }
    settled = {
      paths: options.paths ?? settled.paths,
      baseUrl: options.baseUrl ?? settled.baseUrl,
    };
  }
  const compilerOptions = recordField(config, "compilerOptions");
  const paths = recordField(compilerOptions, "paths");
  const baseUrl = recordField(compilerOptions, "baseUrl");
  const directory = path.posix.dirname(tsconfig);
  return {
    paths:
      typeof paths === "object" && paths !== null
        ? { paths, directory }
        : settled.paths,
    baseUrl:
      typeof baseUrl === "string"
        ? path.posix.join(directory, baseUrl)
        : settled.baseUrl,
  };
};

// A config's effective path mapping: null when it maps nothing, undefined
// when a config in its `extends` chain cannot be read.
const effectivePathMapping = (
  tsconfig: string,
  workspaces: ReadonlyMap<string, string>,
  reader: RepositoryReader,
): PathMapping | null | undefined => {
  const options = chainOptions(tsconfig, workspaces, reader);
  if (options === undefined) {
    return undefined;
  }
  if (options.paths === undefined) {
    return null;
  }
  return {
    paths: options.paths.paths,
    base: options.baseUrl ?? options.paths.directory,
  };
};

// The effective path mapping of every tsconfig of the root, an app or a
// package; undefined stands for one whose `extends` chain cannot be read.
const pathMappings = (
  workspaces: ReadonlyMap<string, string>,
  reader: RepositoryReader,
): (PathMapping | undefined)[] =>
  [
    "",
    ...["apps", "packages"].flatMap((root) =>
      reader.list(root).map((entry) => `${root}/${entry}`),
    ),
  ].flatMap((directory) =>
    reader
      .list(directory)
      .filter((file) => /^tsconfig[\w.-]*\.json$/u.test(file))
      .flatMap((file) => {
        const mapping = effectivePathMapping(
          directory === "" ? file : `${directory}/${file}`,
          workspaces,
          reader,
        );
        return mapping === null ? [] : [mapping];
      }),
  );

// Why a file cannot be followed or reaches a transport by itself, and the
// files it loads inside its package otherwise.
type FileEdges =
  | { readonly kind: "transport" }
  | { readonly kind: "follow"; readonly files: readonly string[] };

/**
 * The subpaths of each graph-classified package whose module graph reaches
 * no transport. The walk follows a workspace package the way it follows the
 * package itself, through the exports its manifest names, so a subpath is
 * free only when every workspace module it loads is free too. Only what the
 * tree itself states is read: its manifests and its tsconfig path maps. A
 * file that acquires a transport ends the walk; so does anything that cannot
 * be followed, which counts as a transport: a file or export that is not
 * there, a relative path out of its package, a module loaded by a computed
 * name, an alias, a module from outside the workspace that
 * PURE_MODULE_SPECIFIERS does not name, or an import a tsconfig maps to
 * another file than the export does.
 */
export const readTransportFreeSubpaths = (
  reader: RepositoryReader,
): ReadonlySet<string> => {
  const workspaces = workspacePackages(reader);
  const mappings = pathMappings(workspaces, reader);
  // A specifier some tsconfig maps to another file than the export names,
  // or that a config whose chain cannot be read may map anywhere.
  const mappedElsewhere = (specifier: string, file: string): boolean =>
    mappings.some((mapping) => {
      if (mapping === undefined) {
        return true;
      }
      const mapped = pathMappedFile(specifier, mapping, reader);
      return mapped !== undefined && mapped !== file;
    });
  const exportsByPackage = new Map<string, Map<string, string | undefined>>();
  const exportsOf = (name: string, directory: string) => {
    const known = exportsByPackage.get(name);
    if (known !== undefined) {
      return known;
    }
    const exports = packageExports(
      { name, directory },
      readJson(reader.read(`${directory}/package.json`)),
    );
    exportsByPackage.set(name, exports);
    return exports;
  };
  // The file a workspace specifier loads, inside the package that exports
  // it; undefined when the walk cannot follow it.
  const workspaceExport = (
    specifier: string,
    from: string,
  ): string | undefined => {
    const name = packageOfSpecifier(specifier);
    const directory = workspaces.get(name);
    if (directory === undefined) {
      return undefined;
    }
    const file = exportsOf(name, directory).get(
      canonicalModuleId(specifier, from),
    );
    return file === undefined ||
      !file.startsWith(`${directory}/`) ||
      mappedElsewhere(specifier, file)
      ? undefined
      : file;
  };
  const directories = [...workspaces.values()];
  const packageDirectoryOf = (file: string) =>
    directories.find((directory) => file.startsWith(`${directory}/`));
  const edges = new Map<string, FileEdges>();
  const edgesOf = (file: string): FileEdges => {
    const known = edges.get(file);
    if (known !== undefined) {
      return known;
    }
    const directory = packageDirectoryOf(file);
    const text = reader.read(file);
    const specifiers =
      text === undefined ? undefined : loadedSpecifiers(file, text);
    const files: string[] = [];
    const followed =
      directory !== undefined &&
      text !== undefined &&
      specifiers !== undefined &&
      !acquiresTransport(file, text) &&
      specifiers.every((specifier) => {
        let target: string | undefined;
        if (specifier.startsWith("./") || specifier.startsWith("../")) {
          target = resolveSourceFile(
            path.posix.join(path.posix.dirname(file), specifier),
            reader,
          );
          if (target !== undefined && !target.startsWith(`${directory}/`)) {
            return false;
          }
        } else if (workspaces.has(packageOfSpecifier(specifier))) {
          target = workspaceExport(specifier, file);
        } else {
          // An alias or an absolute path names no package to read.
          return !/^(?:[#/~]|@\/)/u.test(specifier) && isPureModule(specifier);
        }
        if (target === undefined) {
          return false;
        }
        files.push(target);
        return true;
      });
    const result: FileEdges = followed
      ? { kind: "follow", files }
      : { kind: "transport" };
    edges.set(file, result);
    return result;
  };
  // One walk per export with its own visited set, so a cycle, within a
  // package or across several, never stands for a file not read to the end.
  const reachesTransport = (start: string): boolean => {
    const seen = new Set<string>([start]);
    const pending = [start];
    for (let file = pending.pop(); file !== undefined; file = pending.pop()) {
      const next = edgesOf(file);
      if (next.kind === "transport") {
        return true;
      }
      for (const target of next.files) {
        if (!seen.has(target)) {
          seen.add(target);
          pending.push(target);
        }
      }
    }
    return false;
  };
  const free = new Set<string>();
  for (const { name, directory } of GRAPH_CLASSIFIED_PACKAGES) {
    for (const [id, file] of exportsOf(name, directory)) {
      if (
        file !== undefined &&
        !mappedElsewhere(id, file) &&
        !reachesTransport(file)
      ) {
        free.add(id);
      }
    }
  }
  return free;
};

/** Reads files and directories under `root`; a missing one reads as empty. */
export const repositoryReader = (root: string): RepositoryReader => ({
  read: (file) => {
    const absolute = path.join(root, file);
    return existsSync(absolute) && statSync(absolute).isFile()
      ? readFileSync(absolute, "utf-8")
      : undefined;
  },
  list: (directory) => {
    const absolute = path.join(root, directory);
    return existsSync(absolute) && statSync(absolute).isDirectory()
      ? readdirSync(absolute)
      : [];
  },
});

const REPOSITORY_ROOT = path.resolve(import.meta.dir, "..");
let repositoryFreeSubpaths: ReadonlySet<string> | undefined;

let repositoryDirectories: ReadonlyMap<string, string> | undefined;

/** This repository's workspace package names by directory, read once. */
const repositoryWorkspaceDirectories = (): ReadonlyMap<string, string> => {
  repositoryDirectories ??= new Map(
    [...workspacePackages(repositoryReader(REPOSITORY_ROOT))].map(
      ([name, directory]) => [directory, name],
    ),
  );
  return repositoryDirectories;
};

/** This repository's transport-free subpaths, read once per process. */
export const repositoryTransportFreeSubpaths = (): ReadonlySet<string> => {
  repositoryFreeSubpaths ??= readTransportFreeSubpaths(
    repositoryReader(REPOSITORY_ROOT),
  );
  return repositoryFreeSubpaths;
};

/** The problems one production source has with its own census entry. */
export const outboundTransportFileProblems = (
  file: string,
  references: readonly string[],
  entry: OutboundTransportCensusEntry | undefined,
): string[] => {
  const problems: string[] = [];
  if (references.includes(INDIRECT_TRANSPORT)) {
    problems.push(
      `${file}: indirect acquisition belongs to the bounded local module owner`,
    );
  }
  const transports = references.filter(
    (reference) => reference !== "permit:grant",
  );
  const declared = entry?.transports.toSorted() ?? [];
  if (JSON.stringify(transports) !== JSON.stringify(declared)) {
    const disposition =
      transports.length === 0 && entry !== undefined
        ? "stale transport entry"
        : "transport census differs";
    problems.push(
      `${file}: ${disposition} (observed ${transports.join(", ")}; declared ${declared.join(", ")})`,
    );
  }
  return problems;
};

type ValidateOutboundTransportCensusOptions = {
  sources: ReadonlyMap<string, string>;
  census: readonly OutboundTransportCensusEntry[];
  grantOwners: readonly { path: string; reason: string }[];
};

export const validateOutboundTransportCensus = ({
  sources,
  census,
  grantOwners,
}: ValidateOutboundTransportCensusOptions): string[] => {
  const problems: string[] = [];
  const entries = new Map(census.map((entry) => [entry.path, entry]));
  if (entries.size !== census.length) {
    problems.push("Transport census paths must be unique");
  }
  const grantPaths = new Set(grantOwners.map(({ path: owner }) => owner));
  if (grantPaths.size !== grantOwners.length) {
    problems.push("Permit grant owner paths must be unique");
  }
  const grantsSeen = new Set<string>();
  for (const { path: owner, reason } of grantOwners) {
    if (!reason.trim() || !sources.has(owner)) {
      problems.push(`${owner}: grant owner requires its source and reason`);
    }
  }
  for (const entry of census) {
    if (!CLASSES.has(entry.class)) {
      problems.push(`${entry.path}: unknown transport class ${entry.class}`);
    }
    if (
      !entry.reason.trim() ||
      entry.path.endsWith("/") ||
      !sources.has(entry.path)
    ) {
      problems.push(`${entry.path}: stale transport entry or empty reason`);
    }
    if (
      entry.transports.length === 0 ||
      new Set(entry.transports).size !== entry.transports.length
    ) {
      problems.push(
        `${entry.path}: transport entries must be nonempty and unique`,
      );
    }
  }
  for (const [file, text] of sources) {
    if (!isOutboundProductionModule(file)) {
      problems.push(`${file}: source belongs to a production transport module`);
      continue;
    }
    const references = outboundTransportReferences({ file, text });
    if (references.includes("permit:grant")) {
      grantsSeen.add(file);
      if (!grantPaths.has(file)) {
        problems.push(
          `${file}: permit creation belongs to a listed direct boundary`,
        );
      }
    }
    pushEach(
      problems,
      outboundTransportFileProblems(file, references, entries.get(file)),
    );
  }
  for (const owner of grantPaths) {
    if (!grantsSeen.has(owner)) {
      problems.push(`${owner}: stale permit grant owner`);
    }
  }
  return problems;
};

const EXCLUDED_DIRECTORIES = new Set([
  "node_modules",
  ".cache",
  "dist",
  "tests",
  "e2e",
  "__fixtures__",
  "contracts",
]);

export const isApiProductionModule = (
  file: string,
): file is OutboundTransportCensusEntry["path"] =>
  file.startsWith("apps/api/") &&
  /\.[cm]?[jt]sx?$/u.test(file) &&
  !/\.(?:test|type-test|spec|d)\.[cm]?[jt]sx?$/u.test(file) &&
  !file
    .split("/")
    .some(
      (segment) => EXCLUDED_DIRECTORIES.has(segment) || segment.startsWith("."),
    );

const ADDITIONAL_EXCLUDED_DIRECTORIES = new Set([
  ...EXCLUDED_DIRECTORIES,
  "test",
  "__tests__",
  "fixtures",
  "scripts",
]);

export const isOutboundProductionModule = (
  file: string,
): file is OutboundTransportCensusEntry["path"] =>
  isApiProductionModule(file) ||
  (/^(?:apps\/(?:collab|web)|packages\/[^/]+)\/src\//u.test(file) &&
    /\.[cm]?[jt]sx?$/u.test(file) &&
    !/\.(?:test|type-test|spec|d)\.[cm]?[jt]sx?$/u.test(file) &&
    !file
      .split("/")
      .slice(3)
      .some(
        (segment) =>
          ADDITIONAL_EXCLUDED_DIRECTORIES.has(segment) ||
          segment.startsWith("."),
      ));

const API_ROOT = "apps/api";

/** The API and the other places with production sources that exist. */
const outboundProductionRoots = (repoRoot: string): string[] => {
  const roots = [API_ROOT, "apps/collab/src", "apps/web/src"];
  const packagesRoot = path.join(repoRoot, "packages");
  if (existsSync(packagesRoot)) {
    for (const entry of readdirSync(packagesRoot, { withFileTypes: true })) {
      if (entry.isDirectory() && !entry.name.startsWith(".")) {
        roots.push(`packages/${entry.name}/src`);
      }
    }
  }
  return roots.filter((root) => existsSync(path.join(repoRoot, root)));
};

/** The production sources under `roots`, each of which has to exist. */
export const readOutboundProductionSources = (
  repoRoot: string,
  roots: readonly string[] = outboundProductionRoots(repoRoot),
): Map<string, string> => {
  const sources = new Map<string, string>();
  const walk = (relative: string): void => {
    for (const entry of readdirSync(path.join(repoRoot, relative), {
      withFileTypes: true,
    })) {
      const file = `${relative}/${entry.name}`;
      if (entry.isDirectory()) {
        if (
          !(
            file.startsWith("apps/api/")
              ? EXCLUDED_DIRECTORIES
              : ADDITIONAL_EXCLUDED_DIRECTORIES
          ).has(entry.name) &&
          !entry.name.startsWith(".")
        ) {
          walk(file);
        }
        continue;
      }
      if (isOutboundProductionModule(file)) {
        sources.set(file, readFileSync(path.join(repoRoot, file), "utf-8"));
      }
    }
  };
  for (const root of roots) {
    walk(root);
  }
  return sources;
};

/** The API's own sources: the scope the third-party permit guards read. */
export const readApiProductionSources = (
  repoRoot: string,
): Map<string, string> => readOutboundProductionSources(repoRoot, [API_ROOT]);

/** Local transport module identities must resolve to an inventoried source. */
export const validateOutboundTransportModulePaths = (
  sources: ReadonlyMap<string, string>,
  modules: Iterable<string> = NETWORK_MODULES,
): string[] => {
  const sourceModules = new Set(
    [...sources.keys()].map((file) => canonicalModuleId(file, file)),
  );
  const problems: string[] = [];
  for (const module of modules) {
    if (
      /^(?:apps|packages)\//u.test(module) &&
      !sourceModules.has(canonicalModuleId(module, module))
    ) {
      problems.push(`${module}: transport owner path does not exist in scope`);
    }
  }
  return problems;
};

if (import.meta.main) {
  if (process.argv.length !== 3 || process.argv.at(2) !== "--check") {
    console.error("Usage: bun scripts/outbound-transport-ownership.ts --check");
    process.exit(1);
  }
  const repoRoot = path.resolve(import.meta.dir, "..");
  const sources = readOutboundProductionSources(repoRoot);
  const problems = validateOutboundTransportModulePaths(sources);
  pushEach(
    problems,
    validateOutboundTransportCensus({
      sources,
      census: OUTBOUND_TRANSPORT_CENSUS,
      grantOwners: OUTBOUND_PERMIT_GRANT_OWNERS,
    }),
  );
  for (const problem of problems) {
    console.error(problem);
  }
  if (problems.length > 0) {
    process.exitCode = 1;
  } else {
    console.log(
      `Outbound transport ownership: ${OUTBOUND_TRANSPORT_CENSUS.length} classified owners`,
    );
  }
}
