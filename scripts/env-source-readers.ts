/**
 * stella modules that read schema keys through an indirection the strict
 * lookup in `env:check` does not follow: a separate parse of the
 * environment, an environment passed in as a parameter, or a key name held as
 * a value. Each entry cites the module and the declaration that reads, and
 * where its keys come from. `env:check` verifies every citation and counts
 * the keys as read.
 */
import { panic } from "better-result";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import {
  type Node,
  parseSource,
  staticPropertyName,
  type TSSignature,
  walk,
} from "../packages/scripts/src/syntax-tree.ts";
import { rustProductionCode } from "./rust-source-mask";

/**
 * The keys an entry covers: derived from a schema declared in `file` (an
 * object literal, `v.object({ ... })` or a type literal, with same-file
 * spreads), so they cannot drift from the parser; or, where the reader holds
 * key names as values, listed and checked against the reader's source.
 */
export type SourceEnvReaderKeys =
  | { readonly type: "schema"; readonly file: string; readonly symbol: string }
  | { readonly type: "named"; readonly names: readonly string[] };

/** `file` is relative to the repository root; `symbol` is declared there. */
export type SourceEnvReader = {
  readonly file: string;
  readonly symbol: string;
  readonly keys: SourceEnvReaderKeys;
};

const API = "apps/api/src";

export const SOURCE_ENV_READERS = {
  "rate-limit budgets": {
    file: `${API}/lib/rate-limit/budget-config.ts`,
    symbol: "bindRateLimitBudgetReader",
    keys: {
      type: "schema",
      file: `${API}/lib/rate-limit/budget-config-schema.ts`,
      symbol: "rateLimitBudgetEnvSchema",
    },
  },
  "public-corpus limits": {
    file: `${API}/lib/limits.ts`,
    symbol: "getPublicCorpusLimits",
    keys: {
      type: "schema",
      file: `${API}/env-public-corpus-schema.ts`,
      symbol: "envPublicCorpusServerSchema",
    },
  },
  "Redis connection": {
    file: "packages/redis-config/src/connection.ts",
    symbol: "redisConnectionConfig",
    keys: {
      type: "schema",
      file: "packages/redis-config/src/connection.ts",
      symbol: "redisSettingsSchema",
    },
  },
  "action size limits": {
    file: `${API}/lib/rate-limit/action-size-settings.ts`,
    symbol: "readActionSizeLimits",
    keys: {
      type: "schema",
      file: `${API}/lib/rate-limit/action-size-settings.ts`,
      symbol: "ActionSizeLimitSettings",
    },
  },
  "online index and database admission": {
    file: `${API}/env-online-index.ts`,
    symbol: "readOnlineIndexConfig",
    keys: {
      type: "schema",
      file: `${API}/env-online-index.ts`,
      symbol: "envOnlineIndexServerSchema",
    },
  },
  "database URL components": {
    file: `${API}/db-url.ts`,
    symbol: "resolveDatabaseUrl",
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
    file: `${API}/lib/db/ebs-signal-reader.ts`,
    symbol: "resolveEbsConfiguration",
    keys: {
      type: "schema",
      file: `${API}/lib/db/ebs-signal-reader.ts`,
      symbol: "EbsEnvironment",
    },
  },
  "push credentials": {
    file: `${API}/lib/push/apns-config.ts`,
    symbol: "readApnsCredentials",
    keys: {
      type: "schema",
      file: `${API}/lib/push/apns-config.ts`,
      symbol: "ApnsSettings",
    },
  },
  "Apple sign-in": {
    file: `${API}/env-apple-sign-in.ts`,
    symbol: "resolveAppleSignIn",
    keys: {
      type: "schema",
      file: `${API}/env-apple-sign-in.ts`,
      symbol: "AppleSignInInput",
    },
  },
  "inbound mail": {
    file: `${API}/lib/email/inbound/receiving-config.ts`,
    symbol: "resolveInboundMailReceiving",
    keys: {
      type: "schema",
      file: `${API}/lib/email/inbound/receiving-config.ts`,
      symbol: "InboundMailReceivingInput",
    },
  },
  "mail delivery events": {
    file: `${API}/lib/email/deliverability-config.ts`,
    symbol: "resolveEmailEvents",
    keys: {
      type: "schema",
      file: `${API}/lib/email/deliverability-config.ts`,
      symbol: "EmailEventsInput",
    },
  },
  "case-law adapter activation": {
    file: "packages/case-law-ingestion-core/src/adapter-manifest.ts",
    symbol: "readAdapterActivation",
    keys: { type: "named", names: ["DISABLED_ADAPTERS", "OPT_IN_ADAPTERS"] },
  },
  "deployment features": {
    file: `${API}/lib/deployment-feature.ts`,
    symbol: "isDeploymentFeatureEnabled",
    keys: {
      type: "schema",
      file: `${API}/lib/deployment-feature.ts`,
      symbol: "LOCAL_DEV_ACCESS_BY_FLAG",
    },
  },
  "model-run caps": {
    file: `${API}/lib/usage/model-run-caps/caps.ts`,
    symbol: "getModelRunCaps",
    keys: {
      type: "schema",
      file: `${API}/lib/usage/model-run-caps/config.ts`,
      symbol: "modelRunCapEnvSchema",
    },
  },
  "corpus-index ingest topology": {
    file: `${API}/lib/legal-search/corpus-index-ingest-topology.ts`,
    symbol: "CORPUS_INDEX_Q09_INGEST_TOPOLOGY_ENV",
    keys: { type: "named", names: ["CORPUS_INDEX_Q09_INGEST_TOPOLOGY"] },
  },
  // The legal atlas runner may import only `@/api/env-base` of the API's
  // environment modules (scripts/app-boundary-exceptions.json), so these
  // per-call readers stay beside `envBase`.
  "corpus storage mode": {
    file: `${API}/env-base.ts`,
    symbol: "corpusStorageMode",
    keys: {
      type: "named",
      names: ["CORPUS_STORAGE_ENABLED", "CORPUS_STORAGE_MODE"],
    },
  },
  "corpus member layout": {
    file: `${API}/env-base.ts`,
    symbol: "corpusMemberLayout",
    keys: { type: "named", names: ["CORPUS_MEMBER_LAYOUT"] },
  },
  "base environment invariants": {
    file: `${API}/env-base-schema.ts`,
    symbol: "envBaseInvariantViolation",
    keys: { type: "named", names: ["CORPUS_PROJECTION_OWNER"] },
  },
  "web render admission": {
    file: "apps/web/src/ssr-admission.ts",
    symbol: "readSsrAdmissionLimits",
    keys: { type: "named", names: ["STELLA_WEB_SSR_MAX_IN_FLIGHT"] },
  },
  "CLI API key": {
    file: "packages/cli/src/auth/constants.ts",
    symbol: "API_KEY_ENV_VAR",
    keys: { type: "named", names: ["STELLA_API_KEY"] },
  },
  "desktop clipboard persistence": {
    file: "apps/desktop/src-tauri/src/clipboard.rs",
    symbol: "DEBUG_PERSISTENCE_ENV",
    keys: {
      type: "named",
      names: ["STELLA_ENABLE_DEBUG_CLIPBOARD_PERSISTENCE"],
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
      keys.push(...inner.keys);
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

/** Names a TypeScript source spells outside comments. */
const scriptNames = (file: string, text: string) => {
  const names = new Set<string>();
  walk(parseSource(file, text).program, (node) => {
    if (node.type === "Identifier") {
      names.add(node.name);
    } else if (node.type === "Literal" && typeof node.value === "string") {
      names.add(node.value);
    } else if (node.type === "TemplateLiteral") {
      for (const quasi of node.quasis) {
        names.add(quasi.value.cooked ?? "");
      }
    }
  });
  return names;
};

const RUST_STRING = /^"(.*)"$/su;

type SourceFacts = {
  /** Whether the file declares `symbol` at its top level. */
  readonly declares: (symbol: string) => boolean;
  /** Names the file spells as strings or identifiers outside comments. */
  readonly names: ReadonlySet<string>;
  readonly declarations: Declarations;
};

type SourceRead =
  | { readonly type: "read"; readonly facts: SourceFacts }
  | { readonly type: "failed"; readonly problem: string };

/** Rust declarations, and string literals, outside comments and tests. */
const rustFacts = (file: string, text: string): SourceRead => {
  const production = rustProductionCode(text);
  if (production.type === "unparseable") {
    return {
      type: "failed",
      problem: `${file} has a test item it cannot parse at line ${production.line}.`,
    };
  }
  const names = new Set(
    production.literals.flatMap(({ start, end }) => {
      const value = RUST_STRING.exec(text.slice(start, end))?.[1];
      return value === undefined ? [] : [value];
    }),
  );
  return {
    type: "read",
    facts: {
      declares: (symbol) =>
        new RegExp(
          String.raw`\b(?:const|static|fn|struct|enum)\s+${symbol}\b`,
          "u",
        ).test(production.code),
      names,
      declarations: new Map(),
    },
  };
};

const sourceFacts = (file: string, text: string): SourceRead => {
  if (file.endsWith(".rs")) {
    return rustFacts(file, text);
  }
  const declarations = topLevelDeclarations(file, text);
  return {
    type: "read",
    facts: {
      declares: (symbol) => declarations.has(symbol),
      names: scriptNames(file, text),
      declarations,
    },
  };
};

type CheckSourceEnvReadersOptions = {
  readers: Readonly<Record<string, SourceEnvReader>>;
  /** Every key a schema declares. */
  names: ReadonlySet<string>;
  root: string;
};

export type SourceEnvReaderCheck = {
  /** Each key an entry covers, and the entry. */
  readonly reads: ReadonlyMap<string, string>;
  readonly failures: readonly string[];
};

/**
 * Verifies each citation, fail closed: the reader file exists and declares
 * its symbol; schema keys are read from the cited schema; named keys appear
 * in the reader's source; and every key is one a schema declares.
 */
export const checkSourceEnvReaders = ({
  readers,
  names,
  root,
}: CheckSourceEnvReadersOptions): SourceEnvReaderCheck => {
  const reads = new Map<string, string>();
  const failures: string[] = [];
  const facts = new Map<string, SourceRead>();
  const factsOf = (file: string) => {
    const known = facts.get(file);
    if (known !== undefined) {
      return known;
    }
    const absolute = path.join(root, file);
    const found: SourceRead = existsSync(absolute)
      ? sourceFacts(file, readFileSync(absolute, "utf-8"))
      : { type: "failed", problem: `${file} does not exist.` };
    facts.set(file, found);
    return found;
  };
  for (const [label, reader] of Object.entries(readers)) {
    const fail = (problem: string) =>
      failures.push(
        `SOURCE_ENV_READERS "${label}": ${problem} Fix the citation in scripts/env-source-readers.ts.`,
      );
    const read = factsOf(reader.file);
    if (read.type === "failed") {
      fail(read.problem);
      continue;
    }
    const source = read.facts;
    if (!source.declares(reader.symbol)) {
      fail(`${reader.file} declares no ${reader.symbol}.`);
      continue;
    }
    let keys: readonly string[];
    switch (reader.keys.type) {
      case "schema": {
        const { file, symbol } = reader.keys;
        const schemaRead = factsOf(file);
        if (schemaRead.type === "failed") {
          fail(schemaRead.problem);
          continue;
        }
        const schema = schemaRead.facts;
        const declaration = schema.declarations.get(symbol);
        if (declaration === undefined) {
          fail(`${file} declares no schema ${symbol}.`);
          continue;
        }
        const derived = schemaKeys(declaration, schema.declarations, new Set());
        if (derived.type === "unreadable") {
          fail(
            `${file} ${symbol} holds ${derived.reason}, so its keys cannot be read statically; make it an object literal, v.object({ ... }) or a type literal, or list the keys by name.`,
          );
          continue;
        }
        ({ keys } = derived);
        break;
      }
      case "named": {
        keys = reader.keys.names;
        const missing = keys.filter((key) => !source.names.has(key));
        if (missing.length > 0) {
          fail(`${reader.file} never spells ${missing.join(", ")}.`);
          continue;
        }
        break;
      }
      default:
        reader.keys satisfies never;
        return panic("Unknown source environment reader keys");
    }
    for (const key of keys) {
      if (names.has(key)) {
        reads.set(key, label);
      } else {
        fail(`it covers ${key}, which no schema declares.`);
      }
    }
  }
  return { reads, failures };
};
