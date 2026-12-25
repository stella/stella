import { panic } from "better-result";

/**
 * stella modules that look up schema keys through an indirection the strict
 * lookup in `env:check` does not follow: a configuration passed in as a
 * parameter or returned by a bound reader, or a key taken from a map. Each
 * entry cites the declarations that perform the lookup, and `env:check`
 * proves from their syntax that every key it covers is looked up there.
 */
import { pushEach } from "@stll/collections";

import {
  type Node,
  parseSource,
  type Program,
  staticPropertyName,
  type TSSignature,
  walk,
} from "../packages/scripts/src/syntax-tree.ts";
import {
  bindingScope,
  envObjects,
  type EnvReceiver,
  functionNode,
  importCandidates,
  type KeyResolver,
  keyResolver,
  lookupsIn,
} from "./env-lookup-keys";

/**
 * The keys an entry covers: derived from a schema declared in `file` (an
 * object literal, `v.object({ ... })` or a type literal, with same-file
 * spreads), so they cannot drift from the parser; or listed by name.
 */
export type SourceEnvReaderKeys =
  | { readonly type: "schema"; readonly file: string; readonly symbol: string }
  | { readonly type: "named"; readonly names: readonly string[] };

/** Paths are relative to the repository root; symbols are top-level in `file`. */
export type SourceEnvReader =
  | {
      /**
       * Each key is looked up inside `symbols`: `<expr>.KEY`, `<expr>[KEY]`,
       * `<expr>.get(KEY)` or a destructured `KEY`, where `KEY` is the literal
       * or a constant holding it.
       */
      readonly type: "lookup";
      readonly file: string;
      readonly symbols: readonly [string, ...string[]];
      readonly keys: SourceEnvReaderKeys;
    }
  | {
      /**
       * `symbol` reads the environment at a key taken from `map` (declared
       * in `file` or imported by name): `env[MAP[kind].field]`, or a `field`
       * destructured from `MAP[kind]`, where `kind` varies. The keys are the
       * map's values there.
       */
      readonly type: "routed";
      readonly file: string;
      readonly symbol: string;
      readonly map: string;
    }
  | {
      /**
       * `file` hands `binding` (imported by name), at its reader parameter
       * `(key: keyType) => ...`, a function that looks up its parameter;
       * `binding` calls that reader, or stores it for an exported function
       * that calls it with a `keyType`. The keys are those of `record`,
       * declared `satisfies Record<keyType, ...>`.
       */
      readonly type: "typed";
      readonly file: string;
      readonly binding: string;
      readonly keyType: string;
      readonly record: { readonly file: string; readonly symbol: string };
    };

const API = "apps/api/src";

const schemaOf = (file: string, symbol: string) =>
  ({ type: "schema", file, symbol }) as const;

export const SOURCE_ENV_READERS = {
  "provider settings": {
    type: "lookup",
    file: `${API}/env-provider-key.ts`,
    symbols: ["providerKeyViolation"],
    keys: schemaOf(`${API}/env-provider-key.ts`, "providerKeySchema"),
  },
  "rate-limit budgets": {
    type: "lookup",
    file: `${API}/lib/rate-limit/budget-config.ts`,
    symbols: [
      "createAuthBudgets",
      "createApiBudgets",
      "createAdditionalBudgets",
    ],
    keys: schemaOf(
      `${API}/lib/rate-limit/budget-config-schema.ts`,
      "rateLimitBudgetEnvSchema",
    ),
  },
  "public-corpus limits": {
    type: "lookup",
    file: `${API}/lib/limits.ts`,
    symbols: ["getPublicCorpusLimits"],
    keys: schemaOf(
      `${API}/env-public-corpus-schema.ts`,
      "envPublicCorpusServerSchema",
    ),
  },
  "Redis connection": {
    type: "lookup",
    file: "packages/redis-config/src/connection.ts",
    symbols: ["redisConnectionConfig"],
    keys: schemaOf(
      "packages/redis-config/src/connection.ts",
      "redisSettingsSchema",
    ),
  },
  "action size limits": {
    type: "lookup",
    file: `${API}/lib/rate-limit/action-size-limits.ts`,
    symbols: ["deployedConfiguration"],
    keys: schemaOf(
      `${API}/lib/rate-limit/action-size-settings.ts`,
      "ActionSizeLimitSettings",
    ),
  },
  "online index and database admission": {
    type: "lookup",
    file: `${API}/env-online-index.ts`,
    symbols: ["readOnlineIndexConfig", "readLoadGateHealth"],
    keys: schemaOf(`${API}/env-online-index.ts`, "envOnlineIndexServerSchema"),
  },
  "database password secret": {
    type: "lookup",
    file: `${API}/db-url.ts`,
    symbols: ["resolveDatabasePasswordSecret"],
    keys: { type: "named", names: ["DB_PASSWORD_SECRET_ARN"] },
  },
  "database URL components": {
    type: "lookup",
    file: `${API}/db-url.ts`,
    symbols: ["resolveDatabaseUrl"],
    keys: {
      type: "named",
      names: [
        "DB_HOST",
        "DB_NAME",
        "DB_PASSWORD",
        "DB_PORT",
        "DB_SSLMODE",
        "DB_USER",
      ],
    },
  },
  "storage load signal": {
    type: "lookup",
    file: `${API}/lib/db/ebs-signal-reader.ts`,
    symbols: ["resolveEbsConfiguration"],
    keys: schemaOf(`${API}/lib/db/ebs-signal-reader.ts`, "EbsEnvironment"),
  },
  "push credentials": {
    type: "lookup",
    file: `${API}/lib/push/apns-config.ts`,
    symbols: ["readApnsCredentials"],
    keys: schemaOf(`${API}/lib/push/apns-config.ts`, "ApnsSettings"),
  },
  "web session timing": {
    type: "lookup",
    file: `${API}/env-session.ts`,
    symbols: ["webSessionPolicy"],
    keys: schemaOf(`${API}/env-session.ts`, "webSessionSchema"),
  },
  "Apple sign-in": {
    type: "lookup",
    file: `${API}/env-apple-sign-in.ts`,
    symbols: ["resolveAppleSignIn"],
    keys: schemaOf(`${API}/env-apple-sign-in.ts`, "AppleSignInInput"),
  },
  "inbound mail": {
    type: "lookup",
    file: `${API}/lib/email/inbound/receiving-config.ts`,
    symbols: ["resolveInboundMailReceiving"],
    keys: schemaOf(
      `${API}/lib/email/inbound/receiving-config.ts`,
      "InboundMailReceivingInput",
    ),
  },
  "mail delivery events": {
    type: "lookup",
    file: `${API}/lib/email/deliverability-config.ts`,
    symbols: ["resolveEmailEvents"],
    keys: schemaOf(
      `${API}/lib/email/deliverability-config.ts`,
      "EmailEventsInput",
    ),
  },
  "case-law adapter activation": {
    type: "lookup",
    file: "packages/case-law-ingestion-core/src/adapter-manifest.ts",
    symbols: ["readAdapterActivation"],
    keys: { type: "named", names: ["DISABLED_ADAPTERS", "OPT_IN_ADAPTERS"] },
  },
  "corpus storage invariant": {
    type: "lookup",
    file: `${API}/env-base-schema.ts`,
    symbols: ["storageAndIndexInvariantViolation"],
    keys: { type: "named", names: ["CORPUS_PROJECTION_OWNER"] },
  },
  "web render admission": {
    type: "lookup",
    file: "apps/web/src/ssr-admission.ts",
    symbols: ["readSsrAdmissionLimits"],
    keys: { type: "named", names: ["STELLA_WEB_SSR_MAX_IN_FLIGHT"] },
  },
  "model-run caps": {
    type: "routed",
    file: `${API}/lib/usage/model-run-caps/caps.ts`,
    symbol: "getModelRunCaps",
    map: "MODEL_RUN_CAP_ENV",
  },
  "corpus-index ingest topology": {
    type: "routed",
    file: `${API}/lib/legal-search/corpus-index-client.ts`,
    symbol: "ingestTopology",
    map: "CORPUS_INDEX_CLUSTER_CONFIG",
  },
  "corpus-index endpoints": {
    type: "routed",
    file: `${API}/lib/legal-search/corpus-index-client.ts`,
    symbol: "readCorpusIndexSearchBaseUrl",
    map: "CORPUS_INDEX_CLUSTER_CONFIG",
  },
  "deployment features": {
    type: "typed",
    file: `${API}/env.ts`,
    binding: "bindDeploymentFlagReader",
    keyType: "DeploymentFeatureFlag",
    record: {
      file: `${API}/lib/deployment-feature.ts`,
      symbol: "LOCAL_DEV_ACCESS_BY_FLAG",
    },
  },
} as const satisfies Record<string, SourceEnvReader>;

type Declarations = ReadonlyMap<string, Node>;

/** Top-level declarations by name: a variable's initializer, else the node. */
const topLevelDeclarations = (file: string, text: string): Declarations => {
  const declarations = new Map<string, Node>();
  for (const statement of parseSource(file, text).program.body) {
    const declaration =
      statement.type === "ExportNamedDeclaration"
        ? statement.declaration
        : statement;
    if (declaration?.type === "VariableDeclaration") {
      for (const declarator of declaration.declarations) {
        if (declarator.id.type === "Identifier") {
          declarations.set(declarator.id.name, declarator.init ?? declarator);
        }
      }
    } else if (
      (declaration?.type === "FunctionDeclaration" ||
        declaration?.type === "ClassDeclaration" ||
        declaration?.type === "TSInterfaceDeclaration" ||
        declaration?.type === "TSTypeAliasDeclaration") &&
      declaration.id !== null
    ) {
      declarations.set(declaration.id.name, declaration);
    }
  }
  return declarations;
};

type SchemaKeys =
  | { readonly type: "keys"; readonly keys: readonly string[] }
  | { readonly type: "unreadable"; readonly reason: string };

const unreadable = (reason: string): SchemaKeys => ({
  type: "unreadable",
  reason,
});

const isValibotObject = (node: Node) =>
  node.type === "CallExpression" &&
  node.callee.type === "MemberExpression" &&
  !node.callee.computed &&
  node.callee.property.type === "Identifier" &&
  node.callee.property.name === "object";

/** The property names of a type literal or interface body. */
const memberKeys = (members: readonly TSSignature[]): SchemaKeys => {
  const keys: string[] = [];
  for (const member of members) {
    const name =
      member.type === "TSPropertySignature"
        ? staticPropertyName(member)
        : undefined;
    if (name === undefined) {
      return unreadable("a member other than a named property");
    }
    keys.push(name);
  }
  return { type: "keys", keys };
};

/** The keys a schema node names, following spreads of same-file schemas. */
const schemaKeys = (
  node: Node,
  declarations: Declarations,
  seen: ReadonlySet<string>,
): SchemaKeys => {
  if (
    node.type === "TSAsExpression" ||
    node.type === "TSSatisfiesExpression" ||
    node.type === "ParenthesizedExpression"
  ) {
    return schemaKeys(node.expression, declarations, seen);
  }
  if (node.type === "TSTypeAliasDeclaration") {
    return schemaKeys(node.typeAnnotation, declarations, seen);
  }
  if (node.type === "TSInterfaceDeclaration") {
    return memberKeys(node.body.body);
  }
  if (node.type === "TSTypeLiteral") {
    return memberKeys(node.members);
  }
  if (node.type === "CallExpression") {
    const shape = node.arguments.at(0);
    return isValibotObject(node) && shape?.type === "ObjectExpression"
      ? schemaKeys(shape, declarations, seen)
      : unreadable("a call other than v.object({ ... })");
  }
  if (node.type !== "ObjectExpression") {
    return unreadable(`a ${node.type}`);
  }
  const keys: string[] = [];
  for (const property of node.properties) {
    if (property.type === "SpreadElement") {
      const { argument } = property;
      const spread =
        argument.type === "Identifier" && !seen.has(argument.name)
          ? declarations.get(argument.name)
          : undefined;
      if (argument.type !== "Identifier" || spread === undefined) {
        return unreadable("a spread of something not declared in the file");
      }
      const inner = schemaKeys(
        spread,
        declarations,
        new Set([...seen, argument.name]),
      );
      if (inner.type === "unreadable") {
        return inner;
      }
      pushEach(keys, inner.keys);
      continue;
    }
    const name = staticPropertyName(property);
    if (name === undefined) {
      return unreadable("a computed key");
    }
    keys.push(name);
  }
  return { type: "keys", keys };
};

type Source = {
  readonly program: Program;
  readonly declarations: Declarations;
  readonly resolveKey: KeyResolver;
  /** Whether an expression is the environment (see {@link envObjects}). */
  readonly isEnv: EnvReceiver;
  /** Bindings imported by name, mapped to the file that declares them. */
  readonly imports: ReadonlyMap<string, string>;
};

type Failed = { readonly type: "failed"; readonly problem: string };

type SourceRead = { readonly type: "read"; readonly source: Source } | Failed;

type Covered =
  { readonly type: "keys"; readonly keys: readonly string[] } | Failed;

const failed = (problem: string): Failed => ({ type: "failed", problem });

const SCRIPT_SOURCE_PATTERN = /\.[cm]?[jt]sx?$/u;

const UNREADABLE_SCHEMA_FIX =
  "make it an object literal, v.object({ ... }) or a type literal, or list the keys by name";

type ImportedFilesOptions = {
  file: string;
  program: Program;
  sources: ReadonlyMap<string, string>;
};

const importedFiles = ({ file, program, sources }: ImportedFilesOptions) => {
  const imports = new Map<string, string>();
  for (const statement of program.body) {
    if (statement.type !== "ImportDeclaration") {
      continue;
    }
    const target = importCandidates(file, statement.source.value).find(
      (candidate) => sources.has(candidate),
    );
    for (const specifier of statement.specifiers) {
      if (
        target !== undefined &&
        specifier.type === "ImportSpecifier" &&
        specifier.imported.type === "Identifier" &&
        specifier.imported.name === specifier.local.name
      ) {
        imports.set(specifier.local.name, target);
      }
    }
  }
  return imports;
};

const lookedUpKeys = (root: Node, resolveKey: KeyResolver) =>
  new Set(
    lookupsIn({ root, resolveKey }).flatMap(({ key }) =>
      key === undefined ? [] : [key],
    ),
  );

const unwrap = (node: Node): Node =>
  node.type === "TSAsExpression" ||
  node.type === "TSSatisfiesExpression" ||
  node.type === "ParenthesizedExpression"
    ? unwrap(node.expression)
    : node;

/** The property `name` of an object literal, after `as` and `satisfies`. */
const objectProperty = (node: Node, name: string) => {
  const object = unwrap(node);
  if (object.type !== "ObjectExpression") {
    return undefined;
  }
  for (const property of object.properties) {
    if (property.type === "Property" && staticPropertyName(property) === name) {
      return property.value;
    }
  }
  return undefined;
};

/** The value at `route` inside a map entry. */
const routedValue = (entry: Node, route: readonly string[]) => {
  let node: Node | undefined = entry;
  for (const field of route) {
    node = node === undefined ? undefined : objectProperty(node, field);
  }
  return node;
};

type RouteOptions = { body: Node; map: string; source: Source };

/** Whether `iterated` is `Object.keys(map)` or `Object.entries(map)`, and which. */
const mapIteration = (iterated: Node, map: string) => {
  const argument =
    iterated.type === "CallExpression" ? iterated.arguments.at(0) : undefined;
  if (
    iterated.type !== "CallExpression" ||
    iterated.callee.type !== "MemberExpression" ||
    iterated.callee.computed ||
    iterated.callee.object.type !== "Identifier" ||
    iterated.callee.object.name !== "Object" ||
    iterated.callee.property.type !== "Identifier" ||
    argument?.type !== "Identifier" ||
    argument.name !== map
  ) {
    return undefined;
  }
  const { name } = iterated.callee.property;
  return name === "keys" || name === "entries" ? name : undefined;
};

type Route = { readonly route: readonly string[]; readonly receiver: Node };

/**
 * The field paths `body` reads keys from `map` by, with what it reads them
 * from: `[]` for `env[MAP[k]]`, `[field]` for `env[MAP[k].field]` or a
 * `field` destructured from `MAP[k]`. `k` must reach every entry: a
 * parameter of `body`, or the key of a loop over `Object.keys(MAP)` or
 * `Object.entries(MAP)`.
 */
const mapRoutes = ({ body, map, source }: RouteOptions) => {
  const reachesEveryEntry = (name: string, ancestors: readonly Node[]) => {
    const scope = bindingScope(name, ancestors);
    const cited = scope === body ? functionNode(body) : undefined;
    if (cited !== undefined) {
      return cited.params.some(
        (parameter) =>
          parameter.type === "Identifier" && parameter.name === name,
      );
    }
    if (
      scope?.type !== "ForOfStatement" ||
      scope.left.type !== "VariableDeclaration"
    ) {
      return false;
    }
    const binding = scope.left.declarations.at(0)?.id;
    const iteration = mapIteration(scope.right, map);
    switch (iteration) {
      case "keys":
        return binding?.type === "Identifier" && binding.name === name;
      case "entries": {
        const key =
          binding?.type === "ArrayPattern" ? binding.elements.at(0) : undefined;
        return key?.type === "Identifier" && key.name === name;
      }
      case undefined:
        return false;
      default:
        iteration satisfies never;
        return panic("Unknown map iteration");
    }
  };
  const isMapEntry = (node: Node | undefined, ancestors: readonly Node[]) =>
    node?.type === "MemberExpression" &&
    node.computed &&
    node.object.type === "Identifier" &&
    node.object.name === map &&
    node.property.type === "Identifier" &&
    reachesEveryEntry(node.property.name, ancestors);
  const routedLocals = new Map<string, string>();
  walk(body, (node, ancestors) => {
    if (
      node.type !== "VariableDeclarator" ||
      node.id.type !== "ObjectPattern" ||
      !isMapEntry(node.init ?? undefined, [...ancestors, node])
    ) {
      return;
    }
    for (const property of node.id.properties) {
      const local = property.type === "Property" ? property.value : undefined;
      const field =
        property.type === "Property" ? staticPropertyName(property) : undefined;
      if (field !== undefined && local?.type === "Identifier") {
        routedLocals.set(local.name, field);
      }
    }
  });
  const routes: Route[] = [];
  const lookups = lookupsIn({ root: body, resolveKey: source.resolveKey });
  for (const { keyNode: key, ancestors, receiver } of lookups) {
    let route: readonly string[] | undefined;
    if (isMapEntry(key, ancestors)) {
      route = [];
    } else if (
      key?.type === "MemberExpression" &&
      !key.computed &&
      key.property.type === "Identifier" &&
      isMapEntry(key.object, [...ancestors, key])
    ) {
      route = [key.property.name];
    } else if (key?.type === "Identifier") {
      const field = routedLocals.get(key.name);
      route = field === undefined ? undefined : [field];
    }
    if (route !== undefined && receiver !== undefined) {
      routes.push({ route, receiver });
    }
  }
  return routes;
};

/** Whether `root` or a node inside it matches. */
const containsNode = (root: Node, matches: (node: Node) => boolean) => {
  let found = false;
  walk(root, (node) => {
    found ||= matches(node);
    return found ? "skip-children" : undefined;
  });
  return found;
};

const exportedFunctions = (program: Program) =>
  program.body.flatMap((statement) => {
    const declaration =
      statement.type === "ExportNamedDeclaration"
        ? statement.declaration
        : null;
    const nodes =
      declaration?.type === "VariableDeclaration"
        ? declaration.declarations.flatMap(({ init }) =>
            init === null ? [] : [init],
          )
        : [declaration];
    return nodes.flatMap((node) => {
      const invoker = node === null ? undefined : functionNode(node);
      return invoker === undefined ? [] : [invoker];
    });
  });

/** What `node`, `(parameter, ...) => ...`, looks `parameter` up in. */
const parameterReceivers = (node: Node, resolveKey: KeyResolver) => {
  const reader = functionNode(node);
  const parameter = reader?.params.at(0);
  if (
    reader?.body === null ||
    reader === undefined ||
    parameter?.type !== "Identifier"
  ) {
    return [];
  }
  return lookupsIn({ root: reader.body, resolveKey }).flatMap(
    ({ keyNode, receiver, ancestors }) =>
      keyNode?.type === "Identifier" &&
      keyNode.name === parameter.name &&
      bindingScope(parameter.name, ancestors) === undefined &&
      receiver !== undefined
        ? [receiver]
        : [],
  );
};

type OffEnvironmentOptions = {
  keys: readonly string[];
  receivers: readonly Node[];
  isEnv: EnvReceiver;
};

/** Keys none of `receivers` reads from the environment. */
const offEnvironment = ({ keys, receivers, isEnv }: OffEnvironmentOptions) =>
  keys.filter((key) => !receivers.some((receiver) => isEnv(receiver, key)));

const typeReferenceName = (node: Node | null | undefined) =>
  node?.type === "TSTypeReference" && node.typeName.type === "Identifier"
    ? node.typeName.name
    : undefined;

const parameterType = (parameter: Node | undefined) =>
  parameter?.type === "Identifier"
    ? parameter.typeAnnotation?.typeAnnotation
    : undefined;

/** Where `binder` takes a reader `(key: keyType) => ...`: position and name. */
const readerParameter = (node: Node, keyType: string) => {
  const binder = functionNode(node);
  if (binder === undefined) {
    return undefined;
  }
  const position = binder.params.findIndex((parameter) => {
    const type = parameterType(parameter);
    return (
      type?.type === "TSFunctionType" &&
      typeReferenceName(parameterType(type.params.at(0))) === keyType
    );
  });
  const parameter = binder.params.at(position);
  return position === -1 || parameter?.type !== "Identifier"
    ? undefined
    : { position, name: parameter.name };
};

type CallsOptions = {
  root: Node;
  callee: string;
  argument: (node: Node) => boolean;
};

const calls = ({ root, callee, argument }: CallsOptions) =>
  containsNode(
    root,
    (node) =>
      node.type === "CallExpression" &&
      node.callee.type === "Identifier" &&
      node.callee.name === callee &&
      node.arguments.some(argument),
  );

type InvokesReaderOptions = {
  binder: Declared;
  reader: string;
  keyType: string;
};

/**
 * Whether `binder` calls its reader, or stores it in a module binding that
 * an exported function calls with its own `keyType` parameter.
 */
const invokesReader = ({ binder, reader, keyType }: InvokesReaderOptions) => {
  if (calls({ root: binder.node, callee: reader, argument: () => true })) {
    return true;
  }
  const slots = new Set<string>();
  walk(binder.node, (node) => {
    if (
      node.type === "AssignmentExpression" &&
      node.operator === "=" &&
      node.left.type === "Identifier" &&
      binder.source.declarations.has(node.left.name) &&
      node.right.type === "Identifier" &&
      node.right.name === reader
    ) {
      slots.add(node.left.name);
    }
  });
  return exportedFunctions(binder.source.program).some((invoker) => {
    const keys = new Set(
      invoker.params.flatMap((parameter) =>
        parameter.type === "Identifier" &&
        typeReferenceName(parameterType(parameter)) === keyType
          ? [parameter.name]
          : [],
      ),
    );
    return [...slots].some((slot) =>
      calls({
        root: invoker,
        callee: slot,
        argument: (node) => node.type === "Identifier" && keys.has(node.name),
      }),
    );
  });
};

/** Whether `node` is `{ ... } satisfies Record<keyType, ...>`. */
const isTotalRecord = (node: Node, keyType: string) => {
  if (
    node.type !== "TSSatisfiesExpression" ||
    node.typeAnnotation.type !== "TSTypeReference"
  ) {
    return false;
  }
  return (
    typeReferenceName(node.typeAnnotation) === "Record" &&
    typeReferenceName(node.typeAnnotation.typeArguments?.params.at(0)) ===
      keyType
  );
};

type Declared = { readonly node: Node; readonly source: Source };

type SourceIndex = {
  readonly read: (file: string) => SourceRead;
  /** `symbol` as declared in `source` or in the file it imports it from. */
  readonly declared: (source: Source, symbol: string) => Declared | undefined;
};

type SourceIndexOptions = Pick<
  CheckSourceEnvReadersOptions,
  "envModules" | "sources"
>;

const sourceIndex = ({
  envModules,
  sources,
}: SourceIndexOptions): SourceIndex => {
  const parsed = new Map<string, SourceRead>();
  const read = (file: string): SourceRead => {
    const known = parsed.get(file);
    if (known !== undefined) {
      return known;
    }
    const text = sources.get(file);
    let result: SourceRead;
    if (text === undefined) {
      result = failed(`${file} does not exist.`);
    } else if (SCRIPT_SOURCE_PATTERN.test(file)) {
      const { program } = parseSource(file, text);
      result = {
        type: "read",
        source: {
          program,
          declarations: topLevelDeclarations(file, text),
          resolveKey: keyResolver({ file, program, sources }),
          isEnv: envObjects({ file, program, envModules }),
          imports: importedFiles({ file, program, sources }),
        },
      };
    } else {
      result = failed(`${file} is not a TypeScript or JavaScript module.`);
    }
    parsed.set(file, result);
    return result;
  };
  const declared = (source: Source, symbol: string): Declared | undefined => {
    const local = source.declarations.get(symbol);
    if (local !== undefined) {
      return { node: local, source };
    }
    const target = source.imports.get(symbol);
    const imported = target === undefined ? undefined : read(target);
    if (imported?.type !== "read") {
      return undefined;
    }
    const node = imported.source.declarations.get(symbol);
    return node === undefined ? undefined : { node, source: imported.source };
  };
  return { read, declared };
};

type SchemaReaderKeys = Extract<SourceEnvReaderKeys, { type: "schema" }>;

const schemaCoverage = (
  index: SourceIndex,
  keys: SchemaReaderKeys,
): Covered => {
  const schema = index.read(keys.file);
  if (schema.type === "failed") {
    return schema;
  }
  const node = schema.source.declarations.get(keys.symbol);
  if (node === undefined) {
    return failed(`${keys.file} declares no schema ${keys.symbol}.`);
  }
  const derived = schemaKeys(node, schema.source.declarations, new Set());
  return derived.type === "keys"
    ? derived
    : failed(
        `${keys.file} ${keys.symbol} holds ${derived.reason}, so its keys cannot be read statically; ${UNREADABLE_SCHEMA_FIX}.`,
      );
};

type CoverageOptions<Type extends SourceEnvReader["type"]> = {
  index: SourceIndex;
  reader: Extract<SourceEnvReader, { type: Type }>;
  source: Source;
};

const lookupCoverage = ({
  index,
  reader,
  source,
}: CoverageOptions<"lookup">): Covered => {
  const covered: Covered =
    reader.keys.type === "named"
      ? { type: "keys", keys: reader.keys.names }
      : schemaCoverage(index, reader.keys);
  if (covered.type === "failed") {
    return covered;
  }
  const lookups = new Set<string>();
  for (const symbol of reader.symbols) {
    const node = source.declarations.get(symbol);
    if (node === undefined) {
      return failed(`${reader.file} declares no ${symbol}.`);
    }
    for (const key of lookedUpKeys(node, source.resolveKey)) {
      lookups.add(key);
    }
  }
  const missing = covered.keys.filter((key) => !lookups.has(key));
  return missing.length === 0
    ? covered
    : failed(
        `${reader.symbols.join(", ")} in ${reader.file} never look up ${missing.join(", ")}.`,
      );
};

const routedCoverage = ({
  index,
  reader,
  source,
}: CoverageOptions<"routed">): Covered => {
  const body = source.declarations.get(reader.symbol);
  if (body === undefined) {
    return failed(`${reader.file} declares no ${reader.symbol}.`);
  }
  const map = index.declared(source, reader.map);
  if (map === undefined) {
    return failed(`${reader.file} neither declares nor imports ${reader.map}.`);
  }
  const routes = mapRoutes({ body, map: reader.map, source });
  if (routes.length === 0) {
    return failed(
      `${reader.symbol} in ${reader.file} looks up no key taken from ${reader.map}.`,
    );
  }
  const entries = unwrap(map.node);
  if (entries.type !== "ObjectExpression") {
    return failed(`${reader.map} is not an object literal.`);
  }
  const keys: string[] = [];
  const offEnv = new Set<string>();
  for (const { route, receiver } of routes) {
    for (const entry of entries.properties) {
      const leaf =
        entry.type === "Property" ? routedValue(entry.value, route) : undefined;
      const key =
        leaf === undefined ? undefined : map.source.resolveKey(leaf, []);
      if (key === undefined) {
        return failed(
          `${reader.map}${route.map((field) => `.${field}`).join("")} holds a value that is not a key literal or a constant holding one.`,
        );
      }
      keys.push(key);
      if (!source.isEnv(receiver, key)) {
        offEnv.add(key);
      }
    }
  }
  return offEnv.size === 0
    ? { type: "keys", keys }
    : failed(
        `${reader.symbol} in ${reader.file} reads ${[...offEnv].join(", ")} from something other than the environment.`,
      );
};

const typedCoverage = ({
  index,
  reader,
  source,
}: CoverageOptions<"typed">): Covered => {
  const binder = index.declared(source, reader.binding);
  const parameter =
    binder === undefined
      ? undefined
      : readerParameter(binder.node, reader.keyType);
  if (binder === undefined || parameter === undefined) {
    return failed(
      `${reader.binding} takes no reader of a ${reader.keyType} key.`,
    );
  }
  if (
    !invokesReader({ binder, reader: parameter.name, keyType: reader.keyType })
  ) {
    return failed(
      `${reader.binding} neither calls its reader nor stores it for an exported function that calls it with a ${reader.keyType}.`,
    );
  }
  const receivers: Node[] = [];
  walk(source.program, (node) => {
    const argument =
      node.type === "CallExpression" &&
      node.callee.type === "Identifier" &&
      node.callee.name === reader.binding
        ? node.arguments.at(parameter.position)
        : undefined;
    if (argument !== undefined) {
      pushEach(receivers, parameterReceivers(argument, source.resolveKey));
    }
  });
  if (receivers.length === 0) {
    return failed(
      `${reader.file} hands ${reader.binding} no reader that looks up its parameter.`,
    );
  }
  const recordRead = index.read(reader.record.file);
  if (recordRead.type === "failed") {
    return recordRead;
  }
  const record = recordRead.source.declarations.get(reader.record.symbol);
  if (record === undefined || !isTotalRecord(record, reader.keyType)) {
    return failed(
      `${reader.record.file} declares no ${reader.record.symbol} satisfying Record<${reader.keyType}, ...>.`,
    );
  }
  const derived = schemaKeys(record, recordRead.source.declarations, new Set());
  if (derived.type === "unreadable") {
    return failed(
      `${reader.record.file} ${reader.record.symbol} holds ${derived.reason}; ${UNREADABLE_SCHEMA_FIX}.`,
    );
  }
  const offEnv = offEnvironment({
    keys: derived.keys,
    receivers,
    isEnv: source.isEnv,
  });
  return offEnv.length === 0
    ? derived
    : failed(
        `${reader.file} hands ${reader.binding} a reader that reads ${offEnv.join(", ")} from something other than the environment.`,
      );
};

const coverage = (index: SourceIndex, reader: SourceEnvReader): Covered => {
  const cited = index.read(reader.file);
  if (cited.type === "failed") {
    return cited;
  }
  const { source } = cited;
  switch (reader.type) {
    case "lookup":
      return lookupCoverage({ index, reader, source });
    case "routed":
      return routedCoverage({ index, reader, source });
    case "typed":
      return typedCoverage({ index, reader, source });
    default:
      reader satisfies never;
      return panic("Unknown source environment reader");
  }
};

type CheckSourceEnvReadersOptions = {
  readers: Readonly<Record<string, SourceEnvReader>>;
  /** Modules that build their environment with `createEnv`. */
  envModules: ReadonlySet<string>;
  /** Every key a schema declares. */
  names: ReadonlySet<string>;
  /** Repository sources by repository-relative path. */
  sources: ReadonlyMap<string, string>;
};

export type SourceEnvReaderCheck = {
  /** Each key an entry covers, and the entry. */
  readonly reads: ReadonlyMap<string, string>;
  readonly failures: readonly string[];
};

/**
 * Verifies each citation, fail closed: the cited declarations exist and look
 * up every key the entry covers, and every key is one a schema declares.
 */
export const checkSourceEnvReaders = ({
  readers,
  envModules,
  names,
  sources,
}: CheckSourceEnvReadersOptions): SourceEnvReaderCheck => {
  const index = sourceIndex({ envModules, sources });
  const reads = new Map<string, string>();
  const failures: string[] = [];
  for (const [label, reader] of Object.entries(readers)) {
    const fail = (problem: string) =>
      failures.push(
        `SOURCE_ENV_READERS "${label}": ${problem} Fix the citation in scripts/env-source-readers.ts.`,
      );
    const covered = coverage(index, reader);
    if (covered.type === "failed") {
      fail(covered.problem);
      continue;
    }
    for (const key of covered.keys) {
      if (names.has(key)) {
        reads.set(key, label);
      } else {
        fail(`it covers ${key}, which no schema declares.`);
      }
    }
  }
  return { reads, failures };
};
