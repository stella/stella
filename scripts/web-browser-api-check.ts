// Checks the built web bundle for built-in JavaScript APIs that a supported
// browser lacks. Vite's `build.target` lowers syntax only: a built-in newer
// than the range (a static such as `Promise.try`, a global such as
// `Iterator`, a prototype method such as `.toSorted`) ships as written and
// throws in an older browser. The range comes from
// apps/web/scripts/browser-range.ts; the first version of each API from MDN
// compat data (`javascript.builtins`).
//
// What it reads, per built chunk:
// - static members of a global builtin (`RegExp.escape`, `Intl.DurationFormat`,
//   `Array.prototype.toSorted`), also through `globalThis.`/`window.`/`self.`
//   and destructuring (`const { groupBy } = Object`);
// - references to a global builtin (`Iterator`, `Temporal`);
// - calls of a prototype method by name (`x.toSorted()`), only for names no
//   in-range builtin also has. A bundle carries no types, so `.map` on an
//   iterator cannot be told from `.map` on an array and is not read, and a
//   library method that shares an unambiguous name (a schema library's
//   `.union()`) is reported and needs a reviewed allowlist entry.
//
// Feature-detected uses pass: `typeof X.y`, `!X.y`, `X.y ? … : …`,
// `X.y && X.y()`, `X.y ?? fallback`, `X.y?.()`, `"y" in X`, a comparison
// with `X.y`, the branches of an `if`/conditional whose test detects the same
// API, and the statements after `if (!X.y) return`.
//
// Fails closed: a missing build, a chunk that does not parse, an API this
// check must cover that the compat data no longer describes, or an API the
// data gives no version for.

import bcd from "@mdn/browser-compat-data" with { type: "json" };
import type {
  Identifier as CompatIdentifier,
  SimpleSupportStatement,
  SupportStatement,
} from "@mdn/browser-compat-data";
import { panic } from "better-result";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { parseSync } from "oxc-parser";

import { repoRelativePath } from "@stll/portable-path";

import {
  WEB_BROWSER_MINIMUMS,
  type WebBrowser,
  type WebBrowserMinimum,
} from "../apps/web/scripts/browser-range";
import { type Node, walk } from "../packages/scripts/src/syntax-tree";
import { attributeChunk, type SourceMapV3 } from "./bundle-startup-sourcemap";

const REPO_ROOT = path.resolve(import.meta.dir, "..");
export const DEFAULT_CLIENT_DIR = path.join(REPO_ROOT, "apps/web/dist/client");

export type ApiKind = "global" | "static" | "prototype";

/** One built-in API and the first version of each browser that has it. */
export type BuiltinApi = {
  /** `Iterator`, `RegExp.escape` or `Set.prototype.union`. */
  readonly api: string;
  readonly kind: ApiKind;
  readonly owner: string;
  readonly member: string | undefined;
  /** A version string, `false` (no release has it) or `undefined` (no data). */
  readonly firstVersion: Readonly<
    Partial<Record<WebBrowser, string | false | undefined>>
  >;
};

export type RangeGap = {
  readonly browser: WebBrowser;
  /** The first version with the API, or why there is none. */
  readonly needs: string;
};

// Spec intrinsics compat data lists under javascript.builtins that no global
// binding names (%TypedArray%, %AsyncFunction%, ...): an identifier with one
// of these names is the bundle's own.
const NON_GLOBAL_INTRINSICS = new Set([
  "AsyncFunction",
  "AsyncGenerator",
  "AsyncGeneratorFunction",
  "AsyncIterator",
  "Generator",
  "GeneratorFunction",
  "TypedArray",
]);

// Objects whose members are all static: they have no constructor entry.
const isNamespace = (owner: string, entry: CompatIdentifier) =>
  entry[owner] === undefined;

const GLOBAL_OBJECTS = new Set(["globalThis", "window", "self"]);

const MEMBER_NAME = /^(?:__\w+__|[A-Za-z$][A-Za-z\d$]*)$/u;

/**
 * APIs this check must be able to judge. If the compat data stops describing
 * one (a rename, a moved entry), the check fails instead of going blind.
 */
export const REQUIRED_APIS = [
  "RegExp.escape",
  "Promise.try",
  "Object.groupBy",
  "Map.groupBy",
  "Math.sumPrecise",
  "Iterator.from",
  "Array.fromAsync",
  "Error.isError",
  "Uint8Array.fromBase64",
  "Iterator",
  "Temporal",
  "Array.prototype.toSorted",
  "Array.prototype.findLast",
  "Set.prototype.union",
  "Set.prototype.intersection",
  "Iterator.prototype.map",
] as const;

/** What to use instead, where the repository has an owner for it. */
const REPLACEMENTS: ReadonlyMap<string, string> = new Map();

export type AllowlistEntry = {
  readonly api: string;
  /** Package name, or a repository path prefix for first-party code. */
  readonly origin: string;
  readonly reason: string;
};

/**
 * Reviewed uses the check cannot see as safe. Each entry names one API in
 * one package and says why it cannot throw in a supported browser.
 */
export const REVIEWED_ALLOWLIST: readonly AllowlistEntry[] = [];

// --- compat data -----------------------------------------------------------

const supportStatements = (
  support: SupportStatement,
): SimpleSupportStatement[] =>
  Array.isArray(support) ? [...support] : [support];

const RELEASE = /^(?:≤)?(\d+(?:\.\d+)*)$/u;

/**
 * The first release with the API unflagged and unprefixed, `false` when none
 * has it, `undefined` when the data does not say.
 */
const firstRelease = (
  support: SupportStatement | undefined,
): string | false | undefined => {
  if (support === undefined) {
    return undefined;
  }
  let first: string | undefined;
  let unknown = false;
  for (const statement of supportStatements(support)) {
    if (
      statement.flags !== undefined ||
      statement.prefix !== undefined ||
      statement.alternative_name !== undefined ||
      statement.version_removed !== undefined
    ) {
      continue;
    }
    const added = statement.version_added;
    if (added === false || added === "preview") {
      continue;
    }
    const release = RELEASE.exec(added)?.[1];
    if (release === undefined) {
      unknown = true;
      continue;
    }
    if (first === undefined || compareVersions(release, first) < 0) {
      first = release;
    }
  }
  return first ?? (unknown ? undefined : false);
};

export const compareVersions = (left: string, right: string): number => {
  const a = left.split(".").map(Number);
  const b = right.split(".").map(Number);
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0);
    if (difference !== 0) {
      return difference;
    }
  }
  return 0;
};

const specFragments = (entry: CompatIdentifier): string[] => {
  const spec = entry.__compat?.spec_url;
  let urls: readonly string[] = [];
  if (Array.isArray(spec)) {
    urls = spec;
  } else if (spec !== undefined) {
    urls = [spec];
  }
  return urls.map((url) => (url.split("#")[1] ?? "").toLowerCase());
};

/** Static or prototype member, read from the member's spec anchor. */
const memberKind = (
  owner: string,
  member: string,
  entry: CompatIdentifier,
  ownerEntry: CompatIdentifier,
): "static" | "prototype" | undefined => {
  if (isNamespace(owner, ownerEntry)) {
    return "static";
  }
  const name = member.toLowerCase();
  for (const fragment of specFragments(entry)) {
    if (
      fragment.endsWith(`.prototype.${name}`) &&
      !fragment.includes("%symbol")
    ) {
      return "prototype";
    }
    if (
      fragment.endsWith(`.${name}`) &&
      !fragment.includes(".prototype.") &&
      /^sec-(?:get-)?[\w%]+\./u.test(fragment)
    ) {
      return "static";
    }
  }
  return undefined;
};

export type BuiltinCatalog = {
  readonly globals: ReadonlyMap<string, BuiltinApi>;
  /** Keyed `Owner.member`. */
  readonly statics: ReadonlyMap<string, BuiltinApi>;
  /** Keyed `Owner.member`. */
  readonly prototypes: ReadonlyMap<string, BuiltinApi>;
  /** Member names of web platform and WebAssembly interfaces. */
  readonly platformMemberNames: ReadonlySet<string>;
};

const supportOf = (
  entry: CompatIdentifier,
  browsers: readonly WebBrowser[],
): BuiltinApi["firstVersion"] =>
  Object.fromEntries(
    browsers.map((browser) => [
      browser,
      firstRelease(entry.__compat?.support[browser]),
    ]),
  );

/** The sub-features of a compat entry, without its own `__compat` record. */
const children = (
  entry: CompatIdentifier,
): (readonly [string, CompatIdentifier])[] =>
  Object.keys(entry).flatMap((key) => {
    const child = key === "__compat" ? undefined : entry[key];
    return child === undefined ? [] : [[key, child] as const];
  });

export const readBuiltinCatalog = (
  browsers: readonly WebBrowser[],
): BuiltinCatalog => {
  const builtins = bcd.javascript["builtins"];
  if (builtins === undefined) {
    panic(
      "@mdn/browser-compat-data has no javascript.builtins; update the check for the new data layout.",
    );
  }
  const globals = new Map<string, BuiltinApi>();
  const statics = new Map<string, BuiltinApi>();
  const prototypes = new Map<string, BuiltinApi>();
  for (const [owner, ownerEntry] of children(builtins)) {
    if (NON_GLOBAL_INTRINSICS.has(owner)) {
      continue;
    }
    // The global binding is the constructor where there is one: Iterator's
    // prototype predates the `Iterator` global by years.
    globals.set(owner, {
      api: owner,
      kind: "global",
      owner,
      member: undefined,
      firstVersion: supportOf(ownerEntry[owner] ?? ownerEntry, browsers),
    });
    for (const [member, entry] of children(ownerEntry)) {
      // snake_case children describe behaviour (`iterable_allowed`), not members.
      if (member === owner || !MEMBER_NAME.test(member)) {
        continue;
      }
      const kind = memberKind(owner, member, entry, ownerEntry);
      if (kind === undefined) {
        continue;
      }
      const api =
        kind === "static"
          ? `${owner}.${member}`
          : `${owner}.prototype.${member}`;
      (kind === "static" ? statics : prototypes).set(`${owner}.${member}`, {
        api,
        kind,
        owner,
        member,
        firstVersion: supportOf(entry, browsers),
      });
    }
  }
  const platformMemberNames = new Set<string>();
  for (const tree of [bcd.api, bcd.webassembly["api"]]) {
    for (const [, entry] of tree === undefined ? [] : children(tree)) {
      for (const [member] of children(entry)) {
        platformMemberNames.add(member);
      }
    }
  }
  return { globals, statics, prototypes, platformMemberNames };
};

export const rangeGaps = (
  api: BuiltinApi,
  range: readonly WebBrowserMinimum[],
): RangeGap[] =>
  range.flatMap(({ browser, version }) => {
    const first = api.firstVersion[browser];
    if (first === undefined) {
      return [{ browser, needs: "no compat data" }];
    }
    if (first === false) {
      return [{ browser, needs: "no release" }];
    }
    return compareVersions(first, version) > 0
      ? [{ browser, needs: first }]
      : [];
  });

const catalogApi = (catalog: BuiltinCatalog, api: string) => {
  const prototypeMatch = /^(\w+)\.prototype\.(\w+)$/u.exec(api);
  if (prototypeMatch !== null) {
    return catalog.prototypes.get(
      `${prototypeMatch[1] ?? ""}.${prototypeMatch[2] ?? ""}`,
    );
  }
  return api.includes(".")
    ? catalog.statics.get(api)
    : catalog.globals.get(api);
};

/** Every REQUIRED_APIS entry the compat data does not describe. */
export const missingRequiredApis = (catalog: BuiltinCatalog): string[] =>
  REQUIRED_APIS.filter((api) => {
    const entry = catalogApi(catalog, api);
    return (
      entry === undefined ||
      Object.values(entry.firstVersion).every((first) => first === undefined)
    );
  });

// --- targets ----------------------------------------------------------------

export type ScanTargets = {
  readonly globals: ReadonlyMap<string, BuiltinApi>;
  readonly statics: ReadonlyMap<string, BuiltinApi>;
  /** Out-of-range prototype APIs by unambiguous method name. */
  readonly methods: ReadonlyMap<string, BuiltinApi>;
  /** Out-of-range Iterator helpers, read on a receiver known to be an iterator. */
  readonly iteratorMethods: ReadonlyMap<string, BuiltinApi>;
  readonly prototypes: ReadonlyMap<string, BuiltinApi>;
  /** Globals with an out-of-range static member. */
  readonly owners: ReadonlySet<string>;
  /** Every global builtin name, in range or not. */
  readonly knownGlobals: ReadonlySet<string>;
  readonly range: readonly WebBrowserMinimum[];
};

export const scanTargets = (
  catalog: BuiltinCatalog,
  range: readonly WebBrowserMinimum[],
): ScanTargets => {
  const outOfRange = (map: ReadonlyMap<string, BuiltinApi>) =>
    new Map([...map].filter(([, api]) => rangeGaps(api, range).length > 0));
  // A method name an in-range builtin member or a web platform interface
  // (WebAssembly.Memory#grow) also has cannot be attributed without types.
  const sharedNames = new Set([
    ...[...catalog.prototypes.values(), ...catalog.statics.values()]
      .filter((api) => rangeGaps(api, range).length === 0)
      .map((api) => api.member),
    ...catalog.platformMemberNames,
  ]);
  const globals = outOfRange(catalog.globals);
  const methods = new Map<string, BuiltinApi>();
  const iteratorMethods = new Map<string, BuiltinApi>();
  for (const api of catalog.prototypes.values()) {
    if (api.member === undefined || rangeGaps(api, range).length === 0) {
      continue;
    }
    if (api.owner === "Iterator") {
      iteratorMethods.set(api.member, api);
    } else if (!globals.has(api.owner) && !sharedNames.has(api.member)) {
      // A method of an out-of-range global (DisposableStack#use) needs an
      // instance of it, and the global itself is what gets reported.
      methods.set(api.member, api);
    }
  }
  const statics = outOfRange(catalog.statics);
  return {
    globals,
    statics,
    methods,
    iteratorMethods,
    prototypes: outOfRange(catalog.prototypes),
    owners: new Set([...statics.values()].map((api) => api.owner)),
    knownGlobals: new Set(catalog.globals.keys()),
    range,
  };
};

// --- scopes -----------------------------------------------------------------

const patternNames = (pattern: Node | null | undefined, into: Set<string>) => {
  if (pattern?.type === "Identifier") {
    into.add(pattern.name);
  } else if (pattern?.type === "ObjectPattern") {
    for (const property of pattern.properties) {
      patternNames(
        property.type === "RestElement" ? property.argument : property.value,
        into,
      );
    }
  } else if (pattern?.type === "ArrayPattern") {
    for (const element of pattern.elements) {
      patternNames(element, into);
    }
  } else if (pattern?.type === "AssignmentPattern") {
    patternNames(pattern.left, into);
  } else if (pattern?.type === "RestElement") {
    patternNames(pattern.argument, into);
  }
};

const isFunction = (node: Node) =>
  node.type === "FunctionDeclaration" ||
  node.type === "FunctionExpression" ||
  node.type === "ArrowFunctionExpression";

/** `var` names hoisted to the function or program `node` encloses. */
const hoistedVars = (body: Node, into: Set<string>) => {
  walk(body, (node) => {
    if (node !== body && isFunction(node)) {
      if (node.type === "FunctionDeclaration" && node.id !== null) {
        into.add(node.id.name);
      }
      return "skip-children";
    }
    if (node.type === "VariableDeclaration" && node.kind === "var") {
      for (const declarator of node.declarations) {
        patternNames(declarator.id, into);
      }
    }
    return undefined;
  });
};

const lexicalNames = (statements: readonly Node[], into: Set<string>) => {
  for (const statement of statements) {
    if (statement.type === "VariableDeclaration") {
      for (const declarator of statement.declarations) {
        patternNames(declarator.id, into);
      }
    } else if (
      (statement.type === "FunctionDeclaration" ||
        statement.type === "ClassDeclaration") &&
      statement.id !== null
    ) {
      into.add(statement.id.name);
    } else if (statement.type === "ImportDeclaration") {
      for (const specifier of statement.specifiers) {
        into.add(specifier.local.name);
      }
    } else if (
      statement.type === "ExportNamedDeclaration" &&
      statement.declaration !== null
    ) {
      lexicalNames([statement.declaration], into);
    } else if (statement.type === "ExportDefaultDeclaration") {
      lexicalNames([statement.declaration], into);
    }
  }
};

const scopeNamesCache = new WeakMap<Node, ReadonlySet<string>>();

/** Names `node` binds for its own scope (empty for non-scope nodes). */
const scopeNames = (node: Node): ReadonlySet<string> => {
  const cached = scopeNamesCache.get(node);
  if (cached !== undefined) {
    return cached;
  }
  const names = new Set<string>();
  if (node.type === "Program") {
    hoistedVars(node, names);
    lexicalNames(node.body, names);
  } else if (
    node.type === "FunctionDeclaration" ||
    node.type === "FunctionExpression" ||
    node.type === "ArrowFunctionExpression"
  ) {
    for (const param of node.params) {
      patternNames(param, names);
    }
    if (node.type === "FunctionExpression" && node.id !== null) {
      names.add(node.id.name);
    }
    if (node.body?.type === "BlockStatement") {
      hoistedVars(node.body, names);
      lexicalNames(node.body.body, names);
    }
  } else if (node.type === "BlockStatement" || node.type === "StaticBlock") {
    lexicalNames(node.body, names);
  } else if (node.type === "SwitchStatement") {
    lexicalNames(
      node.cases.flatMap((switchCase) => switchCase.consequent),
      names,
    );
  } else if (
    node.type === "ForStatement" &&
    node.init?.type === "VariableDeclaration"
  ) {
    lexicalNames([node.init], names);
  } else if (
    (node.type === "ForInStatement" || node.type === "ForOfStatement") &&
    node.left.type === "VariableDeclaration"
  ) {
    lexicalNames([node.left], names);
  } else if (node.type === "CatchClause") {
    patternNames(node.param, names);
  } else if (node.type === "ClassExpression" && node.id !== null) {
    names.add(node.id.name);
  }
  scopeNamesCache.set(node, names);
  return names;
};

const isShadowed = (name: string, ancestors: readonly Node[]) =>
  ancestors.some((ancestor) => scopeNames(ancestor).has(name));

// --- uses -------------------------------------------------------------------

/** A key one feature detection covers: `static:Owner.member`, `global:Name`, `method:name`. */
type GuardKey = string;

/** A string literal's value, including a template without substitutions. */
const stringValue = (node: Node): string | undefined => {
  if (node.type === "Literal" && typeof node.value === "string") {
    return node.value;
  }
  return node.type === "TemplateLiteral" && node.expressions.length === 0
    ? (node.quasis[0]?.value.cooked ?? undefined)
    : undefined;
};

const propertyName = (node: Node): string | undefined => {
  if (node.type !== "MemberExpression") {
    return undefined;
  }
  if (!node.computed && node.property.type === "Identifier") {
    return node.property.name;
  }
  return stringValue(node.property);
};

const ITERATOR_SOURCES = new Set(["keys", "values", "entries", "matchAll"]);

/**
 * Whether a call result is an iterator: a no-argument `keys()`/`values()`/
 * `entries()` on an instance (`Object.keys(x)` returns an array),
 * `matchAll()`, `Iterator.from()`, or an iterator helper on one of those.
 */
const isIteratorValue = (
  node: Node,
  ancestors: readonly Node[],
  targets: ScanTargets,
): boolean => {
  if (
    node.type !== "CallExpression" ||
    node.callee.type !== "MemberExpression"
  ) {
    return false;
  }
  const callee = node.callee;
  const name = propertyName(callee);
  if (name === undefined) {
    return false;
  }
  if (name === "from") {
    return (
      callee.object.type === "Identifier" &&
      callee.object.name === "Iterator" &&
      !isShadowed("Iterator", ancestors)
    );
  }
  if (name === "matchAll") {
    return true;
  }
  if (ITERATOR_SOURCES.has(name)) {
    return (
      node.arguments.length === 0 &&
      !(
        callee.object.type === "Identifier" &&
        (targets.knownGlobals.has(callee.object.name) ||
          GLOBAL_OBJECTS.has(callee.object.name))
      )
    );
  }
  return (
    targets.iteratorMethods.has(name) &&
    name !== "toArray" &&
    name !== "reduce" &&
    isIteratorValue(callee.object, ancestors, targets)
  );
};

/** The global builtin name an object expression reads, if it reads one. */
const globalName = (
  node: Node,
  ancestors: readonly Node[],
  known: (name: string) => boolean,
): string | undefined => {
  if (node.type === "Identifier") {
    return known(node.name) && !isShadowed(node.name, ancestors)
      ? node.name
      : undefined;
  }
  if (node.type === "MemberExpression" && node.object.type === "Identifier") {
    const name = propertyName(node);
    return GLOBAL_OBJECTS.has(node.object.name) &&
      !isShadowed(node.object.name, ancestors) &&
      name !== undefined &&
      known(name)
      ? name
      : undefined;
  }
  return undefined;
};

type Use = {
  readonly api: BuiltinApi;
  readonly key: GuardKey;
  readonly node: Node;
};

/** Every guard key a test expression detects. */
const detectedKeys = (
  test: Node,
  ancestors: readonly Node[],
  targets: ScanTargets,
): Set<GuardKey> => {
  const keys = new Set<GuardKey>();
  const isBuiltin = (name: string) =>
    targets.globals.has(name) || targets.owners.has(name);
  walk(test, (node, inner) => {
    const scope = [...ancestors, ...inner];
    for (const use of usesAt(node, scope, targets)) {
      keys.add(use.key);
    }
    const member = propertyName(node);
    if (member !== undefined) {
      // `typeof x.toSorted == "function"` reads the method without a call.
      keys.add(`method:${member}`);
    }
    if (
      node.type === "BinaryExpression" &&
      node.operator === "in" &&
      stringValue(node.left) !== undefined
    ) {
      const name = stringValue(node.left) ?? "";
      const owner = globalName(node.right, scope, isBuiltin);
      keys.add(`method:${name}`);
      if (owner !== undefined) {
        keys.add(`static:${owner}.${name}`);
      }
      if (
        node.right.type === "Identifier" &&
        GLOBAL_OBJECTS.has(node.right.name)
      ) {
        keys.add(`global:${name}`);
      }
    }
    if (
      node.type === "UnaryExpression" &&
      node.operator === "typeof" &&
      node.argument.type === "Identifier"
    ) {
      keys.add(`global:${node.argument.name}`);
    }
    return undefined;
  });
  return keys;
};

/** A static member read on a global builtin: `Owner.member`. */
const staticUse = ({
  object,
  member,
  node,
  ancestors,
  targets,
}: {
  object: Node;
  member: string;
  node: Node;
  ancestors: readonly Node[];
  targets: ScanTargets;
}): Use[] => {
  const owner = globalName(object, ancestors, (name) =>
    targets.statics.has(`${name}.${member}`),
  );
  const api =
    owner === undefined ? undefined : targets.statics.get(`${owner}.${member}`);
  return owner === undefined || api === undefined
    ? []
    : [{ api, key: `static:${owner}.${member}`, node }];
};

const identifierUses = (
  node: Node & { type: "Identifier" },
  ancestors: readonly Node[],
  targets: ScanTargets,
): Use[] => {
  const api = targets.globals.get(node.name);
  if (
    api === undefined ||
    isShadowed(node.name, ancestors) ||
    !isReference(node, ancestors.at(-1)) ||
    readsReportedMember(node, ancestors, targets)
  ) {
    return [];
  }
  return [{ api, key: `global:${node.name}`, node }];
};

const memberUses = (
  node: Node & { type: "MemberExpression" },
  ancestors: readonly Node[],
  targets: ScanTargets,
): Use[] => {
  const parent = ancestors.at(-1);
  const member = propertyName(node);
  if (member === undefined) {
    return [];
  }
  const globalApi = targets.globals.get(member);
  if (
    globalApi !== undefined &&
    node.object.type === "Identifier" &&
    GLOBAL_OBJECTS.has(node.object.name) &&
    !isShadowed(node.object.name, ancestors)
  ) {
    // A missing property of globalThis reads as undefined; calling it throws.
    const called =
      (parent?.type === "CallExpression" || parent?.type === "NewExpression") &&
      parent.callee === node;
    return called ? [{ api: globalApi, key: `global:${member}`, node }] : [];
  }
  // `Owner.prototype.member`
  if (
    node.object.type === "MemberExpression" &&
    propertyName(node.object) === "prototype"
  ) {
    const owner = globalName(node.object.object, ancestors, (name) =>
      targets.prototypes.has(`${name}.${member}`),
    );
    const api =
      owner === undefined
        ? undefined
        : targets.prototypes.get(`${owner}.${member}`);
    if (api !== undefined) {
      return [{ api, key: `method:${member}`, node }];
    }
  }
  const statics = staticUse({
    object: node.object,
    member,
    node,
    ancestors,
    targets,
  });
  if (statics.length > 0) {
    return statics;
  }
  if (parent?.type !== "CallExpression" || parent.callee !== node) {
    return [];
  }
  const iteratorMethod = targets.iteratorMethods.get(member);
  if (
    iteratorMethod !== undefined &&
    isIteratorValue(node.object, ancestors, targets)
  ) {
    return [{ api: iteratorMethod, key: `method:${member}`, node }];
  }
  const method = targets.methods.get(member);
  return method === undefined
    ? []
    : [{ api: method, key: `method:${member}`, node }];
};

/** The built-in API uses `node` itself makes (not its children). */
const usesAt = (
  node: Node,
  ancestors: readonly Node[],
  targets: ScanTargets,
): Use[] => {
  if (node.type === "Identifier") {
    return identifierUses(node, ancestors, targets);
  }
  if (node.type === "MemberExpression") {
    return memberUses(node, ancestors, targets);
  }
  // `const { groupBy } = Object`
  if (
    node.type === "VariableDeclarator" &&
    node.id.type === "ObjectPattern" &&
    node.init !== null
  ) {
    const init = node.init;
    return node.id.properties.flatMap((property) =>
      property.type === "RestElement" ||
      property.computed ||
      property.key.type !== "Identifier"
        ? []
        : staticUse({
            object: init,
            member: property.key.name,
            node: property,
            ancestors,
            targets,
          }),
    );
  }
  return [];
};

/**
 * `Iterator.from` reports `Iterator.from`, and `Iterator.prototype.map`
 * `Iterator.prototype.map`; the global they start from is not reported again.
 */
const readsReportedMember = (
  node: Node & { type: "Identifier" },
  ancestors: readonly Node[],
  targets: ScanTargets,
): boolean => {
  const parent = ancestors.at(-1);
  if (parent?.type !== "MemberExpression" || parent.object !== node) {
    return false;
  }
  const member = propertyName(parent);
  if (member === "prototype") {
    const grandparent = ancestors.at(-2);
    const method =
      grandparent === undefined ? undefined : propertyName(grandparent);
    return (
      grandparent?.type === "MemberExpression" &&
      grandparent.object === parent &&
      targets.prototypes.has(`${node.name}.${String(method)}`)
    );
  }
  return targets.statics.has(`${node.name}.${String(member)}`);
};

const NON_REFERENCE_PARENTS = new Set([
  "LabeledStatement",
  "BreakStatement",
  "ContinueStatement",
  "ImportSpecifier",
  "ImportDefaultSpecifier",
  "ImportNamespaceSpecifier",
  "ExportSpecifier",
]);

const isReference = (node: Node, parent: Node | undefined): boolean => {
  if (parent === undefined) {
    return true;
  }
  if (parent.type === "MemberExpression") {
    return parent.object === node || parent.computed;
  }
  if (parent.type === "Property") {
    return parent.value === node || (parent.computed && parent.key === node);
  }
  if (
    parent.type === "MethodDefinition" ||
    parent.type === "PropertyDefinition"
  ) {
    return parent.computed && parent.key === node;
  }
  return !NON_REFERENCE_PARENTS.has(parent.type);
};

const COMPARISONS = new Set(["==", "!=", "===", "!=="]);

/** Whether `node` sits where reading a missing API cannot throw. */
const isDetection = (node: Node, parent: Node | undefined): boolean => {
  if (parent?.type === "UnaryExpression") {
    return parent.operator === "typeof" || parent.operator === "!";
  }
  if (parent?.type === "LogicalExpression") {
    return parent.left === node;
  }
  if (parent?.type === "BinaryExpression") {
    return COMPARISONS.has(parent.operator);
  }
  if (
    parent?.type === "IfStatement" ||
    parent?.type === "ConditionalExpression" ||
    parent?.type === "WhileStatement" ||
    parent?.type === "DoWhileStatement" ||
    parent?.type === "ForStatement"
  ) {
    return parent.test === node;
  }
  if (parent?.type === "CallExpression") {
    return parent.callee === node && parent.optional;
  }
  // `X.y = polyfill` installs it; `X.y ??= polyfill` detects it.
  return parent?.type === "AssignmentExpression" && parent.left === node;
};

const ENDS_FLOW = new Set(["ReturnStatement", "ThrowStatement"]);

const endsFlow = (node: Node): boolean =>
  ENDS_FLOW.has(node.type) ||
  (node.type === "BlockStatement" &&
    node.body.length > 0 &&
    endsFlow(node.body.at(-1) ?? node));

/** Whether a feature detection of `key` encloses the use. */
const isGuarded = (
  use: Use,
  ancestors: readonly Node[],
  targets: ScanTargets,
): boolean => {
  const chain = [...ancestors, use.node];
  for (let index = chain.length - 2; index >= 0; index -= 1) {
    const ancestor = chain[index];
    const child = chain[index + 1];
    if (ancestor === undefined || child === undefined) {
      continue;
    }
    const outer = chain.slice(0, index);
    const detects = (test: Node) =>
      detectedKeys(test, [...outer, ancestor], targets).has(use.key);
    if (
      (ancestor.type === "IfStatement" ||
        ancestor.type === "ConditionalExpression") &&
      ancestor.test !== child &&
      detects(ancestor.test)
    ) {
      return true;
    }
    if (
      ancestor.type === "LogicalExpression" &&
      ancestor.right === child &&
      detects(ancestor.left)
    ) {
      return true;
    }
    let body: readonly Node[] | undefined;
    if (ancestor.type === "BlockStatement" || ancestor.type === "Program") {
      body = ancestor.body;
    } else if (ancestor.type === "SwitchCase") {
      body = ancestor.consequent;
    }
    if (body !== undefined) {
      const statementsBefore = body.slice(0, body.indexOf(child));
      if (
        statementsBefore.some(
          (statement) =>
            statement.type === "IfStatement" &&
            endsFlow(statement.consequent) &&
            detects(statement.test),
        )
      ) {
        return true;
      }
    }
  }
  return false;
};

export type Finding = {
  readonly file: string;
  readonly line: number;
  readonly column: number;
  readonly api: string;
  readonly kind: ApiKind;
  readonly gaps: readonly RangeGap[];
  /** Original source from the chunk's sourcemap, if it has one. */
  readonly source: string | undefined;
  /** Package name, or the repository path of first-party code. */
  readonly origin: string;
};

const lineStarts = (text: string) => {
  const starts = [0];
  for (let index = text.indexOf("\n"); index !== -1;) {
    starts.push(index + 1);
    index = text.indexOf("\n", index + 1);
  }
  return starts;
};

const locate = (starts: readonly number[], offset: number) => {
  let low = 0;
  let high = starts.length - 1;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if ((starts[middle] ?? 0) <= offset) {
      low = middle;
    } else {
      high = middle - 1;
    }
  }
  return { line: low, column: offset - (starts[low] ?? 0) };
};

/** Package name of a sourcemap source, or its repository path. */
export const sourceOrigin = (source: string | undefined): string => {
  if (source === undefined) {
    return "unknown (no sourcemap)";
  }
  const marker = "node_modules/";
  const at = source.lastIndexOf(marker);
  if (at === -1) {
    return source;
  }
  const [scope, name] = source.slice(at + marker.length).split("/");
  return scope?.startsWith("@") === true
    ? `${scope}/${String(name)}`
    : String(scope);
};

const readSourceMap = (file: string): SourceMapV3 | undefined => {
  const mapFile = `${file}.map`;
  if (!existsSync(mapFile)) {
    return undefined;
  }
  const parsed: unknown = JSON.parse(readFileSync(mapFile, "utf-8"));
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    !("sources" in parsed) ||
    !("mappings" in parsed) ||
    !Array.isArray(parsed.sources) ||
    typeof parsed.mappings !== "string"
  ) {
    panic(`${mapFile} is not a version 3 sourcemap.`);
  }
  // Sources are relative to the map; name first-party ones from the repository root.
  return {
    sources: parsed.sources.map((source) =>
      repoRelativePath(
        REPO_ROOT,
        path.resolve(path.dirname(mapFile), String(source)),
      ),
    ),
    mappings: parsed.mappings,
  };
};

/** Scans one chunk. `file` is relative to `root` in findings. */
export const scanChunk = ({
  code,
  file,
  map,
  targets,
}: {
  code: string;
  file: string;
  map: SourceMapV3 | undefined;
  targets: ScanTargets;
}): Finding[] => {
  const parsed = parseSync(file, code, {
    lang: "js",
    sourceType: "module",
    preserveParens: false,
  });
  const errors = parsed.errors.filter((error) => {
    const severity: string = error.severity;
    return severity === "Error";
  });
  if (errors.length > 0) {
    panic(
      `${file} does not parse, so its built-in API uses cannot be checked: ${errors
        .map(({ message }) => message)
        .join("; ")}`,
    );
  }
  const starts = lineStarts(code);
  const sourceAt =
    map === undefined ? undefined : attributeChunk(code, map).sourceAt;
  const findings: Finding[] = [];
  walk(parsed.program, (node, ancestors) => {
    for (const use of usesAt(node, ancestors, targets)) {
      const useAncestors = use.node === node ? ancestors : [...ancestors, node];
      if (
        isDetection(use.node, useAncestors.at(-1)) ||
        isGuarded(use, useAncestors, targets)
      ) {
        continue;
      }
      const { line, column } = locate(starts, use.node.start);
      const sourceIndex = sourceAt?.(line, column) ?? -1;
      const source =
        sourceIndex >= 0 && map !== undefined
          ? map.sources[sourceIndex]
          : undefined;
      findings.push({
        file,
        line: line + 1,
        column: column + 1,
        api: use.api.api,
        kind: use.api.kind,
        gaps: rangeGaps(use.api, targets.range),
        source,
        origin: sourceOrigin(source),
      });
    }
    return undefined;
  });
  return findings;
};

const chunkFiles = (root: string): string[] =>
  readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.m?js$/u.test(entry.name))
    .map((entry) => path.join(entry.parentPath, entry.name))
    .toSorted();

export type CheckResult = {
  readonly chunkCount: number;
  readonly findings: readonly Finding[];
  readonly allowed: readonly Finding[];
  /** Allowlist entries no finding matched, with whether their API is in range now. */
  readonly unusedEntries: readonly {
    entry: AllowlistEntry;
    inRange: boolean;
  }[];
};

const matchesEntry = (finding: Finding, entry: AllowlistEntry) =>
  finding.api === entry.api &&
  (finding.origin === entry.origin ||
    finding.origin.startsWith(`${entry.origin}/`));

export const checkBuild = ({
  clientDir,
  range,
  allowlist,
}: {
  clientDir: string;
  range: readonly WebBrowserMinimum[];
  allowlist: readonly AllowlistEntry[];
}): CheckResult => {
  if (!existsSync(clientDir)) {
    panic(
      `${clientDir} does not exist; build the web app first (bun --filter @stll/web build).`,
    );
  }
  const files = chunkFiles(clientDir);
  if (files.length === 0) {
    panic(
      `${clientDir} has no JavaScript chunks; build the web app first (bun --filter @stll/web build).`,
    );
  }
  const catalog = readBuiltinCatalog(range.map(({ browser }) => browser));
  const missing = missingRequiredApis(catalog);
  if (missing.length > 0) {
    panic(
      `@mdn/browser-compat-data no longer describes ${missing.join(", ")}; find the renamed entry and update REQUIRED_APIS in scripts/web-browser-api-check.ts.`,
    );
  }
  const targets = scanTargets(catalog, range);
  const all = files.flatMap((file) =>
    scanChunk({
      code: readFileSync(file, "utf-8"),
      file: repoRelativePath(clientDir, file),
      map: readSourceMap(file),
      targets,
    }),
  );
  const allowed = all.filter((finding) =>
    allowlist.some((entry) => matchesEntry(finding, entry)),
  );
  return {
    chunkCount: files.length,
    findings: all.filter((finding) => !allowed.includes(finding)),
    allowed,
    unusedEntries: allowlist
      .filter(
        (entry) => !allowed.some((finding) => matchesEntry(finding, entry)),
      )
      .map((entry) => {
        const api = catalogApi(catalog, entry.api);
        return {
          entry,
          inRange: api !== undefined && rangeGaps(api, range).length === 0,
        };
      }),
  };
};

const describeGaps = (gaps: readonly RangeGap[]) =>
  gaps.map(({ browser, needs }) => `${browser} ${needs}`).join(", ");

const nextStep = (api: string) => {
  const replacement = REPLACEMENTS.get(api);
  return replacement === undefined
    ? "replace it with code the range supports, or, for a dependency that feature-detects it in a way this check cannot see, add it to REVIEWED_ALLOWLIST in scripts/web-browser-api-check.ts with the reason"
    : `use ${replacement}`;
};

const main = () => {
  const json = process.argv.includes("--json");
  const dirFlag = process.argv.indexOf("--client-dir");
  const clientDir =
    dirFlag === -1
      ? DEFAULT_CLIENT_DIR
      : path.resolve(process.argv[dirFlag + 1] ?? "");
  const result = checkBuild({
    clientDir,
    range: WEB_BROWSER_MINIMUMS,
    allowlist: REVIEWED_ALLOWLIST,
  });
  if (json) {
    console.log(JSON.stringify(result, null, 2));
  }
  const range = WEB_BROWSER_MINIMUMS.map(
    ({ browser, version }) => `${browser} ${version}`,
  ).join(", ");
  const stale = result.unusedEntries.filter(({ inRange }) => !inRange);
  for (const { entry } of result.unusedEntries.filter(
    ({ inRange }) => inRange,
  )) {
    console.log(
      `note: ${entry.api} (${entry.origin}) is now in range; its REVIEWED_ALLOWLIST entry can go.`,
    );
  }
  for (const { entry } of stale) {
    console.error(
      `stale allowlist entry: ${entry.api} (${entry.origin}) matches no use in the build; remove it from REVIEWED_ALLOWLIST.`,
    );
  }
  if (!json) {
    for (const finding of result.findings) {
      console.error(
        `${finding.file}:${finding.line}:${finding.column} ${finding.api} from ${finding.source ?? finding.origin} needs ${describeGaps(finding.gaps)}; ${nextStep(finding.api)}.`,
      );
    }
  }
  const apis = new Set(result.findings.map((finding) => finding.api));
  console.log(
    `Checked ${result.chunkCount} chunks against ${range}: ${result.findings.length} unsupported uses of ${apis.size} APIs, ${result.allowed.length} reviewed.`,
  );
  if (result.findings.length > 0 || stale.length > 0) {
    process.exitCode = 1;
  }
};

if (import.meta.main) {
  main();
}
