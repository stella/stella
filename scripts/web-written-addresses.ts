// The API addresses the web app writes out itself, for requests made without
// the typed client.
//
// `apiUrl` and `buildVersionedApiUrl` put the version before the path they
// take, `browserApiRootUrl` takes it as part of one, and any other address
// spells it or begins with a base of the API. Each expression that does is
// read through constants (imported ones too), conditions, concatenation and
// local helpers. What cannot be read stands for any text, slashes included, so
// an address the scan does not understand may reach every route.
//
// Two kinds are not read here: a base handed on alone (to the typed client,
// whose calls `inspectWebWrites` reads, to the sign-in client, and to the
// desktop app), and an address the API itself returned.

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import { STELLA_API_VERSION_PREFIX } from "@stll/api-contract/api-version";

import {
  type CallExpression,
  isTypeSyntax,
  type Node,
  parseSource,
  type Program,
  templateElementText,
  walk,
} from "../packages/scripts/src/syntax-tree";

const ROOT = path.resolve(import.meta.dir, "..");

/** Stands for any text in an address, none included. */
export const ANY_TEXT = "\0";
/** Stands for text that `encodeURIComponent` keeps within one segment. */
const ENCODED = "\u0002";
/** Stands for a base of the API, the browser's own mount included. */
const BASE = "\u0001";

type AddressMaker = {
  /** What the function puts before the path it takes. */
  prefix: string;
  /** Which argument is the path. */
  path: number;
};
const MAKERS: ReadonlyMap<string, AddressMaker> = new Map([
  ["apiUrl", { prefix: STELLA_API_VERSION_PREFIX, path: 0 }],
  ["buildVersionedApiUrl", { prefix: STELLA_API_VERSION_PREFIX, path: 1 }],
  ["browserApiRootUrl", { prefix: "", path: 0 }],
]);
/** The modules that export them, by any path a source may import them. */
const MAKER_MODULE =
  /(?:^@stll\/api-contract|\/api-(?:url|origins|version)(?:\.ts)?)$/u;
/** They define the makers; what matters is the path each caller hands them. */
const OWNERS: ReadonlySet<string> = new Set([
  "apps/web/src/lib/api-url.ts",
  "apps/web/src/lib/api-origins.ts",
]);
const BASES: ReadonlySet<string> = new Set([
  "browserApiBaseUrl",
  "browserAuthBaseUrl",
  "externalApiOrigin",
  "sameOriginAuthBaseUrl",
]);
const MENTIONS_ADDRESS = new RegExp(
  ["v1", "STELLA_API_VERSION_PREFIX", ...MAKERS.keys(), ...BASES].join("|"),
  "u",
);
/** The version as a whole segment, and what follows it. */
const VERSIONED = /(?:^|\/|\0)v1(?=\/|\0|$)[^?#]*/u;
/** An address on a server the source names is not this deployment's API. */
const NAMED_SERVER = /^[a-z]+:\/\/[^/\0]+\//u;
/** Where a path begins behind the base; the mount may be spelled out. */
const MOUNT = /^\/?(?:api(?=\/|\0|$)\/?)?/u;
const MAX_DEPTH = 12;
const MAX_READINGS = 64;

export type WebSource = { file: string; text: string };

type Module = {
  /** The one value of each constant; null for a name with none, or several. */
  values: ReadonlyMap<string, Node | null>;
  /** Where each imported value is from, by its local name. */
  imports: ReadonlyMap<string, { name: string; from: string }>;
};

const moduleOf = (program: Program): Module => {
  const values = new Map<string, Node | null>();
  const imports = new Map<string, { name: string; from: string }>();
  const bind = (name: string, value: Node | null) =>
    values.set(name, values.has(name) ? null : value);
  const bindPattern = (pattern: Node) =>
    walk(pattern, (node, ancestors) => {
      if (isTypeSyntax(node, ancestors.at(-1))) {
        return "skip-children";
      }
      if (node.type === "Identifier") {
        bind(node.name, null);
      }
      return undefined;
    });
  walk(program, (node, ancestors) => {
    if (isTypeSyntax(node, ancestors.at(-1))) {
      return "skip-children";
    }
    if (node.type === "ImportDeclaration") {
      for (const specifier of node.specifiers) {
        if (
          specifier.type === "ImportSpecifier" &&
          specifier.imported.type === "Identifier"
        ) {
          imports.set(specifier.local.name, {
            name: specifier.imported.name,
            from: node.source.value,
          });
        }
      }
    }
    if (node.type === "VariableDeclarator") {
      const list = ancestors.at(-1);
      if (node.id.type === "Identifier") {
        const isConstant =
          list?.type === "VariableDeclaration" && list.kind === "const";
        bind(node.id.name, isConstant ? node.init : null);
      } else {
        bindPattern(node.id);
      }
    }
    if (
      node.type === "ArrowFunctionExpression" ||
      node.type === "FunctionExpression" ||
      node.type === "FunctionDeclaration"
    ) {
      for (const parameter of node.params) {
        bindPattern(parameter);
      }
      if (node.type === "FunctionDeclaration" && node.id) {
        bind(node.id.name, null);
      }
    }
    return undefined;
  });
  return { values, imports };
};

const API_CONTRACT = "@stll/api-contract/";

/** The value another module of the app or the contract exports as `name`. */
const importedValue = ({ name, from }: { name: string; from: string }) => {
  const stem = from.startsWith(API_CONTRACT)
    ? `packages/api-contract/src/${from.slice(API_CONTRACT.length)}`
    : from.replace("@/", "apps/web/src/");
  const file = path.join(ROOT, `${stem}.ts`);
  if (stem === from || !existsSync(file)) {
    return undefined;
  }
  const { program } = parseSource(file, readFileSync(file, "utf-8"));
  const module = moduleOf(program);
  const value = module.values.get(name);
  return value ? { value, module } : undefined;
};

const joined = (left: readonly string[], right: readonly string[]) =>
  left.length * right.length > MAX_READINGS
    ? [ANY_TEXT]
    : left.flatMap((start) => right.map((end) => `${start}${end}`));

/** Every text the expression can be, as far as the module tells. */
const readingsOf = (
  node: Node,
  module: Module,
  depth = 0,
): readonly string[] => {
  const read = (inner: Node) => readingsOf(inner, module, depth + 1);
  if (depth > MAX_DEPTH) {
    return [ANY_TEXT];
  }
  switch (node.type) {
    case "Literal":
      return [node.value === null ? ANY_TEXT : String(node.value)];
    case "TemplateLiteral": {
      let texts: readonly string[] = [""];
      for (const [index, quasi] of node.quasis.entries()) {
        const hole = node.expressions[index];
        texts = joined(texts, [templateElementText(quasi)]);
        texts = hole === undefined ? texts : joined(texts, read(hole));
      }
      return texts;
    }
    case "BinaryExpression":
      return node.operator === "+"
        ? joined(read(node.left), read(node.right))
        : [ANY_TEXT];
    case "ConditionalExpression":
      return [...read(node.consequent), ...read(node.alternate)];
    case "LogicalExpression":
      return [...read(node.left), ...read(node.right)];
    case "ParenthesizedExpression":
    case "TSAsExpression":
    case "TSSatisfiesExpression":
    case "TSNonNullExpression":
      return read(node.expression);
    case "Identifier": {
      const value = module.values.get(node.name);
      if (value !== undefined) {
        return value ? read(value) : [ANY_TEXT];
      }
      const source = module.imports.get(node.name);
      const imported = source && importedValue(source);
      return imported
        ? readingsOf(imported.value, imported.module, depth + 1)
        : [ANY_TEXT];
    }
    case "NewExpression": {
      const [address, base] = node.arguments;
      if (node.callee.type !== "Identifier" || node.callee.name !== "URL") {
        return [ANY_TEXT];
      }
      if (address === undefined || base === undefined) {
        return address ? read(address) : [ANY_TEXT];
      }
      const slash = read(address).map((text) =>
        text.startsWith("/") || text.startsWith(ANY_TEXT) ? text : `/${text}`,
      );
      return joined(read(base), slash);
    }
    case "MemberExpression":
      // A base stays one after a trimmed slash or its own origin.
      return read(node.object).includes(BASE) ? [BASE] : [ANY_TEXT];
    case "CallExpression": {
      const made = pathOf(node, module);
      if (made !== undefined) {
        return made;
      }
      if (node.callee.type === "MemberExpression") {
        return read(node.callee);
      }
      if (node.callee.type !== "Identifier") {
        return [ANY_TEXT];
      }
      if (node.callee.name === "encodeURIComponent") {
        return [ENCODED];
      }
      if (isImportedFrom(node.callee.name, BASES, module)) {
        return [BASE];
      }
      const helper = module.values.get(node.callee.name);
      return helper?.type === "ArrowFunctionExpression" &&
        helper.body.type !== "BlockStatement"
        ? read(helper.body)
        : [ANY_TEXT];
    }
    default:
      return [ANY_TEXT];
  }
};

const importedName = (local: string, { imports }: Module) => {
  const source = imports.get(local);
  return source !== undefined && MAKER_MODULE.test(source.from)
    ? source.name
    : undefined;
};

const isImportedFrom = (
  local: string,
  names: { has: (name: string) => boolean },
  module: Module,
) => {
  const name = importedName(local, module);
  return name !== undefined && names.has(name);
};

/** What a call to a maker returns; undefined for any other call. */
const pathOf = (call: CallExpression, module: Module) => {
  const name =
    call.callee.type === "Identifier"
      ? importedName(call.callee.name, module)
      : undefined;
  const maker = name === undefined ? undefined : MAKERS.get(name);
  if (maker === undefined) {
    return undefined;
  }
  const address = call.arguments[maker.path];
  return (address === undefined ? [ANY_TEXT] : readingsOf(address, module)).map(
    (text) => `${BASE}${maker.prefix}${text}`,
  );
};

/** Whether the node is an address, or text one may be spelled in. */
const isAddress = (node: Node, module: Module) =>
  (node.type === "Literal" && typeof node.value === "string") ||
  node.type === "TemplateLiteral" ||
  (node.type === "BinaryExpression" && node.operator === "+") ||
  (node.type === "NewExpression" &&
    node.callee.type === "Identifier" &&
    node.callee.name === "URL") ||
  (node.type === "CallExpression" && pathOf(node, module) !== undefined);

/** The versioned address in a reading; undefined where there is none. */
const addressIn = (reading: string) => {
  if (NAMED_SERVER.test(reading)) {
    return undefined;
  }
  const found = VERSIONED.exec(reading);
  if (found === null) {
    const [first = ""] = (reading.split(BASE).at(1) ?? "")
      .replace(MOUNT, "")
      .split(/[/?#]/u);
    return first.includes(ANY_TEXT) || first.includes(ENCODED)
      ? ANY_TEXT
      : undefined;
  }
  const address = found[0].replace(/^[/\0]?/u, "/");
  // A later step may add to the text, unless its query has begun.
  return found.index + found[0].length < reading.length
    ? address
    : `${address}${ANY_TEXT}`;
};

/** Whether the node passes a maker's module on whole or to other modules. */
const passesMakersOn = (node: Node, parent: Node | undefined) => {
  switch (node.type) {
    case "ImportNamespaceSpecifier":
      return (
        parent?.type === "ImportDeclaration" &&
        MAKER_MODULE.test(parent.source.value)
      );
    case "ImportExpression":
      return (
        node.source.type === "Literal" &&
        MAKER_MODULE.test(String(node.source.value))
      );
    case "ExportAllDeclaration":
      return MAKER_MODULE.test(node.source.value);
    case "ExportNamedDeclaration":
      return (
        node.source !== null &&
        MAKER_MODULE.test(node.source.value) &&
        node.specifiers.some(
          ({ local }) =>
            local.type !== "Identifier" ||
            MAKERS.has(local.name) ||
            BASES.has(local.name),
        )
      );
    default:
      return false;
  }
};

/** The addresses the sources write out, each open where it cannot be read. */
export const writtenAddresses = (
  sources: readonly WebSource[],
): ReadonlySet<string> => {
  const addresses = new Set<string>();
  for (const { file, text } of sources) {
    if (OWNERS.has(file) || !MENTIONS_ADDRESS.test(text)) {
      continue;
    }
    const { program } = parseSource(file, text);
    const module = moduleOf(program);
    walk(program, (node, ancestors) => {
      const parent = ancestors.at(-1);
      if (isTypeSyntax(node, parent)) {
        return "skip-children";
      }
      const isHandedOn =
        node.type === "Identifier" &&
        isImportedFrom(node.name, MAKERS, module) &&
        parent?.type !== "ImportSpecifier" &&
        !(parent?.type === "CallExpression" && parent.callee === node);
      if (isHandedOn || passesMakersOn(node, parent)) {
        // What the maker is asked for elsewhere stays unknown.
        addresses.add(ANY_TEXT);
      }
      // A part of a longer address is read with the whole of it.
      if (
        isAddress(node, module) &&
        !(parent !== undefined && isAddress(parent, module))
      ) {
        for (const reading of readingsOf(node, module)) {
          const address = addressIn(reading);
          if (address !== undefined) {
            addresses.add(address);
          }
        }
      }
      return undefined;
    });
  }
  return addresses;
};

/**
 * Whether the address may be one of the route's. A parameter of the route
 * takes one segment of any text, encoded text stays within one, and `ANY_TEXT`
 * is any text at all.
 */
export const addressReaches = (address: string, route: string): boolean => {
  const parts = route
    .split("/")
    .flatMap((segment, index) => [
      ...(index === 0 ? [] : ["/"]),
      ...(segment.startsWith(":") ? [":"] : segment),
    ]);
  const failed = new Set<number>();
  const meets = (at: number, part: number): boolean => {
    const key = at * (parts.length + 1) + part;
    if (failed.has(key)) {
      return false;
    }
    const sign = address[at];
    const wanted = parts[part];
    let met: boolean;
    if (sign === undefined) {
      met = wanted === undefined;
    } else if (sign === ANY_TEXT) {
      met =
        meets(at + 1, part) || (wanted !== undefined && meets(at, part + 1));
    } else if (sign === ENCODED) {
      met =
        wanted !== undefined &&
        wanted !== "/" &&
        (meets(at + 1, part + 1) ||
          meets(at, part + 1) ||
          (wanted === ":" && meets(at + 1, part)));
    } else if (wanted === ":") {
      met = sign !== "/" && (meets(at + 1, part) || meets(at + 1, part + 1));
    } else {
      met = sign === wanted && meets(at + 1, part + 1);
    }
    if (!met) {
      failed.add(key);
    }
    return met;
  };
  return meets(0, 0);
};
