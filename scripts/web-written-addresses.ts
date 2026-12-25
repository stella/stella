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
// A base of the API may reach every route, too, wherever it goes: to a function,
// into an object, or out of the module. So may a URL object of an address, unless
// it is read where it is made: a name for one is enough to change it later.
// Only an address read to its end narrows that, a comparison, and the few
// `RECEIVERS` that build one known address of the base they are handed. An
// address the API itself returned is not read here.

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import { STELLA_API_VERSION_PREFIX } from "@stll/api-contract/api-version";
import { repoRelativePath } from "@stll/portable-path";

import {
  type CallExpression,
  isTypeSyntax,
  type MemberExpression,
  type NewExpression,
  type Node,
  parseSource,
  type Program,
  staticPropertyName,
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
/** The settings the bases are read from, under any object that holds them. */
const BASE_SETTINGS: ReadonlySet<string> = new Set([
  "VITE_API_URL",
  "VITE_BROWSER_API_URL",
]);
const DESKTOP = "the desktop app";
const SESSION_READ = "the session read of the sign-in server";
/**
 * Who may be handed a base alone, by name and module, and what it makes of it.
 * None lets its caller choose another address of the API.
 */
export const RECEIVERS: ReadonlyMap<string, string> = new Map([
  ["createApiClient of @stll/api-client", "calls `inspectWebWrites` reads"],
  ["createAuthClient of better-auth/react", "calls to the sign-in server"],
  ["sessionReadUrl of @/boot-prefetch", SESSION_READ],
  ["fileDeliveryLink of @stll/api-contract/storage-link", "a file link"],
  ["linkDesktopAccount of @/lib/desktop-bridge", DESKTOP],
  ["openDesktopAccountSwitch of @/lib/desktop-bridge", DESKTOP],
  ["openFileInDesktop of @/lib/desktop-bridge", DESKTOP],
  [
    "libraryConversionPrompt of @stll/api-contract/library-conversion-prompt",
    "text to copy",
  ],
  [
    "ClientSetupGroups of @/routes/_protected.settings/-components/account/connections/client-setup-groups",
    "text to copy",
  ],
  ["samlServiceProviderUrls of ./sso-setup.logic", "text to copy"],
  ["scimBaseUrl of ./sso-setup.logic", "text to copy"],
  ["browserApiInvariantViolation of @/env-schema", "a check of the setting"],
  [
    "withContentSecurityPolicy of @/security/content-security-policy.server",
    "the page's policy",
  ],
  [
    "mapApiUrlToBrowserBase of apps/web/src/lib/api-origins.ts",
    "an address the API returned",
  ],
  [
    "mcpAppSandboxUrlIn of apps/web/src/lib/api-url.ts",
    "the page of a sandbox",
  ],
  ["visualSandboxUrl of apps/web/src/lib/api-url.ts", "the page of a sandbox"],
]);
const MENTIONS_ADDRESS = new RegExp(
  [
    "v1",
    "/api",
    "STELLA_API_VERSION_PREFIX",
    ...MAKERS.keys(),
    ...BASES,
    ...BASE_SETTINGS,
  ].join("|"),
  "u",
);
/** The version as a whole segment, and what follows it. */
const VERSIONED = /(?:^|\/|\0)v1(?=\/|\0|$)[^?#]*/u;
/** An address on a server the source names is not this deployment's API. */
const NAMED_SERVER = /^[a-z]+:\/\/[^/\0]+\//u;
/** The browser's own mount of the API, spelled out. */
const MOUNTED = /^\/api(?=\/|\0|$)/u;
/** Where a path begins behind the base; the mount may be spelled out. */
const MOUNT = /^\/?(?:api(?=\/|\0|$)\/?)?/u;
/** Where the version begins behind a base, mounted or not. */
const VERSION_STARTS = ["/api/v1", "api/v1", "/v1", "v1"];
/** What a string or a URL object may be asked without becoming another one. */
const PLAIN_READS: ReadonlySet<string> = new Set([
  "endsWith",
  "hash",
  "includes",
  "length",
  "search",
  "searchParams",
  "startsWith",
]);
/** A step to where an address already is, or back from it. */
const DOT_SEGMENT = /\/(?:\.|%2e){1,2}(?=[/?#\0]|$)/iu;
const COMPARISONS: ReadonlySet<string> = new Set(["===", "!==", "==", "!="]);
const TRAILING_SLASH = /^\\\/\+?\$$/u;
const MAX_DEPTH = 12;
const MAX_READINGS = 64;

export type WebSource = { file: string; text: string };

type Module = {
  file: string;
  /** The one value of each constant; null for a name with none, or several. */
  values: ReadonlyMap<string, Node | null>;
  /** Where each imported value is from, by its local name. */
  imports: ReadonlyMap<string, { name: string; from: string }>;
};

const moduleOf = (file: string, program: Program): Module => {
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
  return { file, values, imports };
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
  const module = moduleOf(repoRelativePath(ROOT, file), program);
  const value = module.values.get(name);
  return value ? { value, module } : undefined;
};

/** Too much to read: any address of the API. */
const UNREAD = `${BASE}${ANY_TEXT}`;

const joined = (left: readonly string[], right: readonly string[]) =>
  left.length * right.length > MAX_READINGS
    ? [UNREAD]
    : left.flatMap((start) => right.map((end) => `${start}${end}`));

const memberName = ({ computed, property }: MemberExpression) => {
  if (!computed && property.type === "Identifier") {
    return property.name;
  }
  return property.type === "Literal" ? String(property.value) : undefined;
};

const isBaseSetting = (node: Node) =>
  node.type === "MemberExpression" && BASE_SETTINGS.has(memberName(node) ?? "");

/** The parts of a URL object `readingsOf` knows as addresses of their own. */
const ADDRESS_PARTS: ReadonlySet<string> = new Set(["href", "origin"]);

/** Whether a method call leaves the address as it is, but for a last slash. */
const keepsText = ({ callee, arguments: [first, second] }: CallExpression) => {
  if (callee.type !== "MemberExpression") {
    return false;
  }
  const method = memberName(callee);
  return (
    method === "toString" ||
    (method === "replace" &&
      first?.type === "Literal" &&
      "regex" in first &&
      TRAILING_SLASH.test(first.regex.pattern) &&
      second?.type === "Literal" &&
      second.value === "")
  );
};

/** What a call returns: a maker's address, a base, or a helper's own text. */
const calledReadings = (
  node: CallExpression,
  module: Module,
  read: (inner: Node) => readonly string[],
): readonly string[] => {
  const made = pathOf(node, module);
  if (made !== undefined) {
    return made;
  }
  const { callee } = node;
  if (callee.type === "MemberExpression") {
    return keepsText(node) ? read(callee.object) : [ANY_TEXT];
  }
  if (callee.type !== "Identifier") {
    return [ANY_TEXT];
  }
  if (callee.name === "encodeURIComponent") {
    return [ENCODED];
  }
  if (isImportedFrom(callee.name, BASES, module)) {
    return [BASE];
  }
  const helper = module.values.get(callee.name);
  return helper?.type === "ArrowFunctionExpression" &&
    helper.body.type !== "BlockStatement"
    ? read(helper.body)
    : [ANY_TEXT];
};

type Wrapper = Extract<
  Node,
  {
    type:
      | `TS${"As" | "Satisfies" | "NonNull"}Expression`
      | "ParenthesizedExpression";
  }
>;

const isWrapper = (node: Node): node is Wrapper =>
  node.type === "ParenthesizedExpression" ||
  node.type === "TSAsExpression" ||
  node.type === "TSSatisfiesExpression" ||
  node.type === "TSNonNullExpression";

const isUrl = (node: Node): node is NewExpression =>
  node.type === "NewExpression" &&
  node.callee.type === "Identifier" &&
  node.callee.name === "URL";

/** Every text the expression can be, as far as the module tells. */
const readingsOf = (
  node: Node,
  module: Module,
  depth = 0,
): readonly string[] => {
  const read = (inner: Node) => readingsOf(inner, module, depth + 1);
  if (depth > MAX_DEPTH) {
    return [UNREAD];
  }
  if (node.type === "Literal") {
    return [node.value === null ? ANY_TEXT : String(node.value)];
  }
  if (node.type === "TemplateLiteral") {
    let texts: readonly string[] = [""];
    for (const [index, quasi] of node.quasis.entries()) {
      const hole = node.expressions[index];
      texts = joined(texts, [templateElementText(quasi)]);
      texts = hole === undefined ? texts : joined(texts, read(hole));
    }
    return texts;
  }
  if (node.type === "BinaryExpression" && node.operator === "+") {
    return joined(read(node.left), read(node.right));
  }
  if (node.type === "ConditionalExpression") {
    return [...read(node.consequent), ...read(node.alternate)];
  }
  if (node.type === "LogicalExpression") {
    return [...read(node.left), ...read(node.right)];
  }
  if (isWrapper(node)) {
    return read(node.expression);
  }
  if (node.type === "Identifier") {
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
  if (isUrl(node)) {
    const [address, base] = node.arguments;
    if (address === undefined || base === undefined) {
      return address ? read(address) : [ANY_TEXT];
    }
    const bases = read(base);
    // A path behind the base may be kept, cut or replaced.
    if (bases.some((text) => addressIn(text) !== undefined && text !== BASE)) {
      return [UNREAD];
    }
    const slash = read(address).map((text) =>
      text.startsWith("/") || text.startsWith(ANY_TEXT) ? text : `/${text}`,
    );
    return joined(bases, slash);
  }
  if (isBaseSetting(node)) {
    return [BASE];
  }
  if (node.type === "MemberExpression") {
    const part = memberName(node);
    if (part === "href") {
      return read(node.object);
    }
    return part === "origin" && read(node.object).some(isOnApi)
      ? [BASE]
      : [ANY_TEXT];
  }
  return node.type === "CallExpression"
    ? calledReadings(node, module, read)
    : [ANY_TEXT];
};

const importedName = (local: string, { file, imports }: Module) => {
  if (OWNERS.has(file) && (MAKERS.has(local) || BASES.has(local))) {
    return local;
  }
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
  isUrl(node) ||
  (node.type === "CallExpression" && pathOf(node, module) !== undefined);

const isOnApi = (reading: string) =>
  reading.includes(BASE) || MOUNTED.test(reading);

/** Whether the reading is a base alone, or one the version may still follow. */
const isBare = (reading: string) => {
  const rest = reading.slice(reading.indexOf(BASE) + 1);
  return (
    isOnApi(reading) && VERSION_STARTS.some((start) => start.startsWith(rest))
  );
};

/** The versioned address in a reading; undefined where there is none. */
const addressIn = (reading: string) => {
  if (NAMED_SERVER.test(reading)) {
    return undefined;
  }
  const found = VERSIONED.exec(reading);
  if ((found !== null || isOnApi(reading)) && DOT_SEGMENT.test(reading)) {
    return ANY_TEXT;
  }
  if (found === null) {
    const [first = ""] = reading
      .slice(reading.indexOf(BASE) + 1)
      .replace(MOUNT, "")
      .split(/[/?#]/u);
    return isBare(reading) ||
      (isOnApi(reading) &&
        (first.includes(ANY_TEXT) || first.includes(ENCODED)))
      ? ANY_TEXT
      : undefined;
  }
  const address = found[0].replace(/^[/\0]?/u, "/");
  // A later step may add to the text, unless its query has begun.
  return found.index + found[0].length < reading.length
    ? address
    : `${address}${ANY_TEXT}`;
};

const isOurs = (reading: string) =>
  isOnApi(reading) || addressIn(reading) !== undefined;

/** Whether the node is a base: a call, a setting, or a constant holding one. */
const isBase = (node: Node, module: Module): boolean => {
  if (node.type === "Identifier") {
    const value = module.values.get(node.name);
    return value !== undefined && value !== null && isBase(value, module);
  }
  return (
    isBaseSetting(node) ||
    (node.type === "CallExpression" &&
      node.callee.type === "Identifier" &&
      isImportedFrom(node.callee.name, BASES, module))
  );
};

type Place = { node: Node; ancestors: readonly Node[] };

type Scan = {
  module: Module;
  program: Program;
  receivers: ReadonlyMap<string, string>;
};

/** Whether `readingsOf` reads the parent through this part of it. */
const isReadThrough = (node: Node, parent: Node, module: Module) => {
  if (parent.type === "BinaryExpression") {
    return parent.operator === "+";
  }
  if (parent.type === "ConditionalExpression") {
    return parent.test !== node;
  }
  if (parent.type === "MemberExpression") {
    return (
      parent.object === node && ADDRESS_PARTS.has(memberName(parent) ?? "")
    );
  }
  if (parent.type === "CallExpression") {
    return parent.callee !== node && pathOf(parent, module) !== undefined;
  }
  return (
    parent.type === "TemplateLiteral" ||
    parent.type === "LogicalExpression" ||
    isWrapper(parent) ||
    isUrl(parent)
  );
};

/** The longest expression the reader follows the node into. */
const wholeOf = (place: Place, module: Module): Place => {
  let { node, ancestors } = place;
  for (;;) {
    const parent = ancestors.at(-1);
    const call = ancestors.at(-2);
    if (
      parent === undefined ||
      (call?.type === "AssignmentExpression" && call.left === parent)
    ) {
      return { node, ancestors };
    }
    if (isReadThrough(node, parent, module)) {
      node = parent;
      ancestors = ancestors.slice(0, -1);
    } else if (
      parent.type === "MemberExpression" &&
      parent.object === node &&
      call?.type === "CallExpression" &&
      call.callee === parent &&
      keepsText(call)
    ) {
      node = call;
      ancestors = ancestors.slice(0, -2);
    } else {
      return { node, ancestors };
    }
  }
};

/** An object, or a prop, that only carries the value to a call or a tag. */
const isCarrier = (node: Node) =>
  node.type === "Property" ||
  node.type === "ObjectExpression" ||
  node.type === "JSXExpressionContainer" ||
  node.type === "JSXAttribute";

/** Whom the value is handed to at once, or who returns it, with its module. */
const receiverOf = ({ node, ancestors }: Place, module: Module) => {
  const at = ancestors.findLastIndex((ancestor) => !isCarrier(ancestor));
  const taker = ancestors[at];
  const handed = ancestors[at + 1] ?? node;
  let name: Node | undefined;
  if (taker?.type === "CallExpression" && taker.callee !== handed) {
    name = taker.callee;
  } else if (taker?.type === "JSXOpeningElement") {
    name = taker.name;
  } else if (taker?.type === "ArrowFunctionExpression") {
    const owner = ancestors[at - 1];
    name = owner?.type === "VariableDeclarator" ? owner.id : undefined;
  }
  if (name?.type !== "Identifier" && name?.type !== "JSXIdentifier") {
    return undefined;
  }
  const source = module.imports.get(name.name);
  return source
    ? `${source.name} of ${source.from}`
    : `${name.name} of ${module.file}`;
};

/** Whether an identifier stands for its value here, not for a name. */
const isReference = (node: Node, parent: Node | undefined) => {
  if (parent?.type === "MemberExpression") {
    return parent.object === node || parent.computed;
  }
  if (parent?.type === "Property") {
    return parent.value === node || parent.computed;
  }
  return parent?.type !== "VariableDeclarator" || parent.id !== node;
};

/** Whether a part or a method of the value may make another address of it. */
const isRewritten = ({ node, ancestors }: Place) => {
  const parent = ancestors.at(-1);
  return (
    parent?.type === "MemberExpression" &&
    parent.object === node &&
    !PLAIN_READS.has(memberName(parent) ?? "")
  );
};

/**
 * Whether the value ends here: compared, asked for a part, or handed to one of
 * the `RECEIVERS`. A constant only this module sees ends where each of its
 * uses does.
 */
const isSettled = (place: Place, scan: Scan): boolean => {
  const { module, program, receivers } = scan;
  const { node, ancestors } = place;
  const parent = ancestors.at(-1);
  if (parent?.type === "BinaryExpression") {
    return COMPARISONS.has(parent.operator);
  }
  if (parent?.type === "MemberExpression") {
    return parent.object === node && !isRewritten(place);
  }
  if (parent?.type !== "VariableDeclarator") {
    return receivers.has(receiverOf(place, module) ?? "");
  }
  const { id } = parent;
  if (
    id.type !== "Identifier" ||
    module.values.get(id.name) !== node ||
    ancestors.at(-3)?.type === "ExportNamedDeclaration"
  ) {
    return false;
  }
  const uses: Place[] = [];
  walk(program, (use, above) => {
    const user = above.at(-1);
    if (isTypeSyntax(use, user)) {
      return "skip-children";
    }
    if (
      use.type === "Identifier" &&
      use.name === id.name &&
      isReference(use, user)
    ) {
      uses.push({ node: use, ancestors: [...above] });
    }
    return undefined;
  });
  return uses.every((use) => {
    const whole = wholeOf(use, module);
    // A longer address it is part of is read on its own.
    return whole.node === use.node
      ? isSettled(whole, scan)
      : !isRewritten(whole);
  });
};

/**
 * Whether a new URL object is read where it is made, so nobody can change it:
 * a part of it, its text, a request, or one of the `RECEIVERS`.
 */
const isReadAtOnce = (place: Place, { module, receivers }: Scan) => {
  const { node, ancestors } = place;
  const parent = ancestors.at(-1);
  const call = ancestors.at(-2);
  if (parent?.type === "MemberExpression") {
    return (
      ADDRESS_PARTS.has(memberName(parent) ?? "") ||
      (call?.type === "CallExpression" && keepsText(call))
    );
  }
  if (parent?.type === "CallExpression") {
    const { callee, arguments: handed } = parent;
    if (callee.type === "Identifier" && callee.name === "fetch") {
      return (
        handed[0] === node &&
        !module.values.has(callee.name) &&
        !module.imports.has(callee.name)
      );
    }
  }
  return (
    parent?.type === "TemplateLiteral" ||
    receivers.has(receiverOf(place, module) ?? "")
  );
};

/** Whether the node takes a setting out of the object that holds it. */
const unpacksBase = (node: Node, parent: Node | undefined) =>
  node.type === "Property" &&
  parent?.type === "ObjectPattern" &&
  BASE_SETTINGS.has(staticPropertyName(node) ?? "");

/** Whether the node passes a maker's module on whole or to other modules. */
const passesMakersOn = (node: Node, parent: Node | undefined) => {
  if (node.type === "ImportNamespaceSpecifier") {
    return (
      parent?.type === "ImportDeclaration" &&
      MAKER_MODULE.test(parent.source.value)
    );
  }
  if (node.type === "ImportExpression") {
    return (
      node.source.type === "Literal" &&
      MAKER_MODULE.test(String(node.source.value))
    );
  }
  if (node.type === "ExportAllDeclaration") {
    return MAKER_MODULE.test(node.source.value);
  }
  return (
    node.type === "ExportNamedDeclaration" &&
    node.source !== null &&
    MAKER_MODULE.test(node.source.value) &&
    node.specifiers.some(
      ({ local }) =>
        local.type !== "Identifier" ||
        MAKERS.has(local.name) ||
        BASES.has(local.name),
    )
  );
};

/** Whether a maker or a base function is handed on rather than called. */
const isHandedOn = (node: Node, parent: Node | undefined, module: Module) =>
  node.type === "Identifier" &&
  (isImportedFrom(node.name, MAKERS, module) ||
    isImportedFrom(node.name, BASES, module)) &&
  isReference(node, parent) &&
  parent?.type !== "ImportSpecifier" &&
  !(parent?.type === "ExportSpecifier" && OWNERS.has(module.file)) &&
  !(parent?.type === "CallExpression" && parent.callee === node);

/** The addresses the sources write out, each open where it cannot be read. */
export const writtenAddresses = (
  sources: readonly WebSource[],
  receivers = RECEIVERS,
): ReadonlySet<string> => {
  const addresses = new Set<string>();
  for (const { file, text } of sources) {
    if (!MENTIONS_ADDRESS.test(text)) {
      continue;
    }
    const { program } = parseSource(file, text);
    const module = moduleOf(file, program);
    const isOwner = OWNERS.has(file);
    const wholes = new Set<Node>();
    walk(program, (node, ancestors) => {
      const parent = ancestors.at(-1);
      if (isTypeSyntax(node, parent)) {
        return "skip-children";
      }
      if (
        isOwner &&
        node.type === "VariableDeclarator" &&
        node.id.type === "Identifier" &&
        (MAKERS.has(node.id.name) || BASES.has(node.id.name))
      ) {
        // The definition itself; every call to it is read where it stands.
        return "skip-children";
      }
      if (
        isHandedOn(node, parent, module) ||
        unpacksBase(node, parent) ||
        (!isOwner && passesMakersOn(node, parent))
      ) {
        // What it is asked for elsewhere stays unknown.
        addresses.add(ANY_TEXT);
      }
      const scan = { module, program, receivers };
      if (
        isUrl(node) &&
        readingsOf(node, module).some(isOurs) &&
        !isReadAtOnce({ node, ancestors }, scan)
      ) {
        addresses.add(ANY_TEXT);
      }
      const isNamedAddress =
        node.type === "Identifier" &&
        parent?.type === "MemberExpression" &&
        parent.object === node &&
        module.values.has(node.name);
      if (
        !(isBase(node, module) && isReference(node, parent)) &&
        !isAddress(node, module) &&
        !isNamedAddress
      ) {
        return undefined;
      }
      const whole = wholeOf({ node, ancestors }, module);
      if (wholes.has(whole.node)) {
        return undefined;
      }
      wholes.add(whole.node);
      const readings = readingsOf(whole.node, module);
      if (
        (readings.some(isOurs) && isRewritten(whole)) ||
        (readings.some(isBare) && !isSettled(whole, scan))
      ) {
        addresses.add(ANY_TEXT);
      }
      for (const reading of readings) {
        const address = isBare(reading) ? undefined : addressIn(reading);
        if (address !== undefined) {
          addresses.add(address);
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
      ...(segment.startsWith(":") ? [":"] : segment.split("")),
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
