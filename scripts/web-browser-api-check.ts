// Checks the built web bundle for JavaScript built-ins and web platform APIs
// that a supported browser lacks. Vite's `build.target` lowers syntax only:
// an API newer than the range (a static such as `Promise.try` or `URL.parse`,
// a global such as `Iterator`, a prototype method such as `.toSorted`) ships
// as written and throws in an older browser. The range is the pinned floor
// (apps/web/src/lib/browser-support/browser-floor.gen.json); the first
// version of each API comes from MDN compat data (`javascript.builtins` and
// `api`, read through apps/web/scripts/compat-release.ts).
//
// What it reads, per built chunk:
// - static members of a global (`RegExp.escape`, `Intl.DurationFormat`,
//   `URL.parse`, `AbortSignal.any`), members of the window's singletons
//   (`navigator.clipboard`, `document.startViewTransition`), also through
//   `globalThis.`/`window.`/`self.` and destructuring
//   (`const { groupBy } = Object`);
// - references to a global builtin, interface or window function
//   (`Iterator`, `Temporal`, `structuredClone`);
// - calls of a prototype method by name (`x.toSorted()`), only for names no
//   in-range builtin also has. A bundle carries no types, so `.map` on an
//   iterator cannot be told from `.map` on an array and is not read, and a
//   library method that shares an unambiguous name (a schema library's
//   `.union()`) is reported and needs a reviewed allowlist entry.
//
// Feature-detected uses pass: `typeof X.y`, `!X.y`, `X.y ?? fallback`,
// `X.y?.()`, `"y" in X`, a comparison with `X.y`, and a use only reached
// when a test found the API: `X.y && X.y()`, `!X.y || X.y()`, the branch of
// an `if`/conditional the test takes when the API is there, and the
// statements after `if (!X.y) return`. A use reached when the test found it
// missing (`X.y || X.y()`, the else branch of `if (X.y)`) still counts.
//
// The browser gate enforces the range itself. The syntax probe it runs first
// (apps/web/scripts/browser-gate.ts) uses syntax a browser has only from a
// fixed cutoff version on; every API used here that is newer than that cutoff
// and not in an APP list is a floor probe the gate checks
// (apps/web/src/lib/browser-support/floor-probes.gen.json). The check derives
// that list from the build and fails when the committed one differs;
// `--write` regenerates it, and with it the built-ins newer than the floor
// that the gate's error classifier knows
// (apps/web/src/lib/browser-support/newer-builtins.gen.json).
//
// Fails closed: a missing build, a chunk that does not parse, an API this
// check must cover that the compat data no longer describes, or an API the
// data gives no version for.

import { panic } from "better-result";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseSync } from "oxc-parser";

import { repoRelativePath } from "@stll/portable-path";

import {
  BROWSER_GATE_MODULE_PATH,
  currentBrowserGate,
  FLOOR_PROBES_PATH,
  NEWER_BUILTINS_PATH,
  readFloorProbes,
  readNewerBuiltins,
  renderBrowserGateModule,
  SYNTAX_PROBE_FEATURES,
  UNSUPPORTED_BROWSER_FLAG,
} from "../apps/web/scripts/browser-gate";
import {
  derivedFloor,
  floorDrift,
  pdfFloorFor,
} from "../apps/web/scripts/browser-range";
import {
  compareVersions,
  compatData as bcd,
  type CompatIdentifier,
  compatRelease,
  firstRelease,
  newerBuiltins,
} from "../apps/web/scripts/compat-release";
import {
  BROWSER_FLOOR,
  FLOOR_RAISING_FEATURES,
  WEB_BROWSER_MINIMUMS,
  type WebBrowser,
  type WebBrowserMinimum,
} from "../apps/web/src/lib/browser-support/browser-floor";
import { PDF_REQUIRED_BROWSER_FEATURES } from "../apps/web/src/lib/browser-support/required-browser-features";
import {
  type Node,
  type Program,
  walk,
} from "../packages/scripts/src/syntax-tree";
import { attributeChunk, type SourceMapV3 } from "./bundle-startup-sourcemap";

const REPO_ROOT = path.resolve(import.meta.dir, "..");
export const DEFAULT_CLIENT_DIR = path.join(REPO_ROOT, "apps/web/dist/client");

export type ApiKind = "global" | "static" | "prototype";

/** One built-in or web API and the first version of each browser that has it. */
export type BuiltinApi = {
  /** `Iterator`, `RegExp.escape`, `Set.prototype.union` or `navigator.clipboard`. */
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

// The window's own instances of an interface: their members are read like
// statics (`navigator.clipboard`), so a use names the API exactly.
const PLATFORM_SINGLETONS: Readonly<Record<string, string>> = {
  caches: "CacheStorage",
  crypto: "Crypto",
  customElements: "CustomElementRegistry",
  document: "Document",
  history: "History",
  indexedDB: "IDBFactory",
  localStorage: "Storage",
  location: "Location",
  navigator: "Navigator",
  performance: "Performance",
  scheduler: "Scheduler",
  screen: "Screen",
  sessionStorage: "Storage",
  visualViewport: "VisualViewport",
};

/**
 * APIs this check must be able to judge. If the compat data stops describing
 * one (a rename, a moved entry), the check fails instead of going blind.
 */
export const COVERED_APIS = [
  "RegExp.escape",
  "URL.parse",
  "AbortSignal.any",
  "structuredClone",
  "navigator.clipboard",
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

export type AllowlistEntry = {
  readonly apis: readonly string[];
  /** Package name, or a repository path prefix for first-party code. */
  readonly origin: string;
  readonly reason: string;
};

/**
 * Reviewed uses that cannot throw in a supported browser although the check
 * reads them as unsupported. Each entry names the APIs in one package and
 * says why; every API in it must still match a use in the build.
 */
export const REVIEWED_ALLOWLIST: readonly AllowlistEntry[] = [
  {
    apis: ["open"],
    origin: "apps/web/src/lib/open-isolated-window.ts",
    reason:
      "iOS Safari's support is partial only in what it opens for some targets: `window.open` is there in every supported browser, and a call it declines returns null instead of throwing.",
  },
  {
    apis: ["open"],
    origin: "apps/web/src/lib/mcp-oauth-channel.ts",
    reason:
      "iOS Safari's support is partial only in what it opens for some targets: `window.open` is there in every supported browser, and a call it declines returns null instead of throwing.",
  },
  {
    apis: ["open"],
    origin: "packages/chat/src/link-editor.ts",
    reason:
      "iOS Safari's support is partial only in what it opens for some targets: `window.open` is there in every supported browser, and a call it declines returns null instead of throwing.",
  },
  {
    apis: ["open"],
    origin: "streamdown",
    reason:
      "iOS Safari's support is partial only in what it opens for some targets: `window.open` is there in every supported browser, and a call it declines returns null instead of throwing.",
  },
  {
    apis: ["open"],
    origin: "@vscode/markdown-editor",
    reason:
      "iOS Safari's support is partial only in what it opens for some targets: `window.open` is there in every supported browser, and a call it declines returns null instead of throwing.",
  },
  {
    apis: ["open"],
    origin: "@stll/folio-react",
    reason:
      "iOS Safari's support is partial only in what it opens for some targets: `window.open` is there in every supported browser, and a call it declines returns null instead of throwing.",
  },
  {
    apis: ["Notification", "Notification.requestPermission"],
    origin: "apps/web/src/features/chat/use-chat-turn-notifications.ts",
    reason:
      'iOS Safari defines Notification only for a web app saved to the home screen; every use sits behind `supportsChatTurnNotifications()` (`"Notification" in window`).',
  },
  {
    apis: ["Set.prototype.union", "Set.prototype.intersection"],
    origin: "@mcp-ui/client",
    reason:
      "The bundled schema library's own `union()` and `intersection()` builders (`z.union([...])`), not Set methods.",
  },
  {
    apis: [
      "Temporal",
      "Temporal.Duration",
      "Temporal.Instant",
      "Temporal.PlainDate",
      "Temporal.PlainDateTime",
      "Temporal.PlainMonthDay",
      "Temporal.PlainTime",
      "Temporal.PlainYearMonth",
      "Temporal.ZonedDateTime",
    ],
    origin: "seroval",
    reason:
      'Reached only for Temporal values: the serializer emits them after `typeof Temporal !== "undefined"` and the deserializer only for a Temporal node behind the Temporal feature flag (`features & 64`).',
  },
  {
    apis: ["Uint8Array.fromBase64", "Uint8Array.prototype.toBase64"],
    origin: "@scure/base",
    reason:
      "Behind `hasBase64Builtin`, which checks `typeof Uint8Array.from([]).toBase64` and `typeof Uint8Array.fromBase64` once at load.",
  },
  {
    apis: ["Float16Array"],
    origin: "pdfjs-dist",
    reason:
      'Behind `FeatureTest.isFloat16ArraySupported` (`typeof Float16Array !== "undefined"`), with Float32Array otherwise.',
  },
  {
    apis: ["ImageDecoder", "ImageDecoder.isTypeSupported", "VideoFrame"],
    origin: "pdfjs-dist",
    reason:
      "Behind `FeatureTest.isImageDecoderSupported` and `isVideoFrameSupported` (`typeof ImageDecoder`/`VideoFrame`), and the VideoFrame copy sits in a try that logs instead.",
  },
  {
    apis: ["ClipboardItem"],
    origin: "streamdown",
    reason:
      "The table copy returns early without `navigator.clipboard.write`, which browsers ship together with ClipboardItem, and runs in a try that reports the error.",
  },
  {
    apis: ["EditContext", "Highlight"],
    origin: "@vscode/markdown-editor",
    reason:
      "EditContext is installed by @neftaly/editcontext-polyfill, which packages/markdown-editor imports before the editor in the same chunk; Highlight is created only through a registry that is a no-op without `CSS.highlights`, which ships with Highlight.",
  },
  {
    apis: ["navigator.keyboard"],
    origin: "@tanstack/hotkeys",
    reason:
      "`navigator.keyboard.getLayoutMap()` runs inside a try whose catch returns, keeping the default layout.",
  },
  {
    apis: ["navigation"],
    origin: "react-dom",
    reason:
      'The handlers that read `navigation` are registered and scheduled only after `typeof navigation == "object"`.',
  },
  {
    apis: ["Iterator.prototype.find", "Iterator.prototype.map"],
    origin: "@stll/folio-core",
    reason:
      "Called on `ZipArchive.entries()`, which returns an array (@stll/docx-core zip archive), not an iterator.",
  },
];

// --- compat data -----------------------------------------------------------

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

const STATIC_SUFFIX = "_static";

/**
 * Web platform APIs (`api`): interfaces and window functions as globals,
 * `Interface.member_static` entries as statics, window members as globals
 * and singleton members as `singleton.member`. A name the language built-ins
 * already define keeps that entry.
 */
const readPlatformApis = (
  browsers: readonly WebBrowser[],
  globals: Map<string, BuiltinApi>,
  statics: Map<string, BuiltinApi>,
) => {
  const platform = bcd.api;
  const addGlobal = (name: string, entry: CompatIdentifier) => {
    if (!globals.has(name) && MEMBER_NAME.test(name)) {
      globals.set(name, {
        api: name,
        kind: "global",
        owner: name,
        member: undefined,
        firstVersion: supportOf(entry, browsers),
      });
    }
  };
  const addStatic = (
    owner: string,
    member: string,
    entry: CompatIdentifier,
  ) => {
    const api = `${owner}.${member}`;
    if (!statics.has(api) && MEMBER_NAME.test(member)) {
      statics.set(api, {
        api,
        kind: "static",
        owner,
        member,
        firstVersion: supportOf(entry, browsers),
      });
    }
  };
  for (const [name, entry] of children(platform)) {
    addGlobal(name, entry);
    for (const [key, child] of children(entry)) {
      if (key.endsWith(STATIC_SUFFIX)) {
        addStatic(name, key.slice(0, -STATIC_SUFFIX.length), child);
      }
    }
  }
  for (const [singleton, iface] of [
    ["Window", "Window"],
    ...Object.entries(PLATFORM_SINGLETONS),
  ] as const) {
    const entry = platform[iface];
    if (entry === undefined) {
      panic(
        `@mdn/browser-compat-data has no api.${iface}; update PLATFORM_SINGLETONS in scripts/web-browser-api-check.ts.`,
      );
    }
    for (const [member, child] of children(entry)) {
      if (member === iface || member.endsWith(STATIC_SUFFIX)) {
        continue;
      }
      if (singleton === "Window") {
        addGlobal(member, child);
      } else {
        addStatic(singleton, member, child);
      }
    }
  }
};

/**
 * The oldest release of each browser that can run the gate's syntax probe:
 * the latest first release among SYNTAX_PROBE_FEATURES. A browser past the
 * gate is at least this new, so only APIs newer than it need a probe.
 */
export const syntaxProbeCutoff = (
  browsers: readonly WebBrowser[],
): WebBrowserMinimum[] =>
  browsers.map((browser) => {
    let version = "0";
    for (const feature of SYNTAX_PROBE_FEATURES) {
      const release = compatRelease(feature, browser);
      if (typeof release !== "string") {
        return panic(
          `@mdn/browser-compat-data gives no ${browser} release for ${feature}; update SYNTAX_PROBE_FEATURES in apps/web/scripts/browser-gate.ts.`,
        );
      }
      if (compareVersions(release, version) > 0) {
        version = release;
      }
    }
    return { browser, version };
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
  readPlatformApis(browsers, globals, statics);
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

/** Every COVERED_APIS entry the compat data does not describe. */
export const missingRequiredApis = (catalog: BuiltinCatalog): string[] =>
  COVERED_APIS.filter((api) => {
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
  /**
   * Out-of-range prototype APIs by unambiguous method name; a name several
   * owners share (Map and WeakMap `getOrInsert`) lists each of them.
   */
  readonly methods: ReadonlyMap<string, readonly BuiltinApi[]>;
  /** Out-of-range Iterator helpers, read on a receiver known to be an iterator. */
  readonly iteratorMethods: ReadonlyMap<string, BuiltinApi>;
  readonly prototypes: ReadonlyMap<string, BuiltinApi>;
  /** Globals with an out-of-range static member. */
  readonly owners: ReadonlySet<string>;
  /** Every global builtin name, in range or not. */
  readonly knownGlobals: ReadonlySet<string>;
  /** What the scan reads: APIs any of these versions lack. */
  readonly range: readonly WebBrowserMinimum[];
  /** What findings measure their gaps against: the supported range. */
  readonly floor: readonly WebBrowserMinimum[];
};

/**
 * What to read in a chunk: every API `range` lacks. Findings measure their
 * gaps against `floor`, the supported range; a scan from an older `range`
 * also finds the APIs between the two, which have no gaps.
 */
export const scanTargets = (
  catalog: BuiltinCatalog,
  range: readonly WebBrowserMinimum[],
  floor: readonly WebBrowserMinimum[] = range,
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
  const methods = new Map<string, BuiltinApi[]>();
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
      methods.set(api.member, [...(methods.get(api.member) ?? []), api]);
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
    floor,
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

/**
 * The guard keys a read of `node` names when it is truthy or not nullish:
 * `X.y.z` names `X.y.z` and `X.y`, `typeof Name` names the global.
 */
const readKeys = (
  node: Node,
  ancestors: readonly Node[],
  targets: ScanTargets,
): Set<GuardKey> => {
  const keys = new Set<GuardKey>();
  let read: Node = node;
  for (;;) {
    if (read.type === "ChainExpression") {
      read = read.expression;
      continue;
    }
    for (const use of usesAt(read, ancestors, targets)) {
      keys.add(use.key);
    }
    if (read.type === "Identifier") {
      keys.add(`global:${read.name}`);
      return keys;
    }
    if (read.type !== "MemberExpression") {
      return keys;
    }
    const member = propertyName(read);
    if (member !== undefined) {
      // `typeof x.toSorted == "function"` reads the method without a call.
      keys.add(`method:${member}`);
      if (
        read.object.type === "Identifier" &&
        GLOBAL_OBJECTS.has(read.object.name) &&
        !isShadowed(read.object.name, ancestors)
      ) {
        keys.add(`global:${member}`);
      }
    }
    read = read.object;
  }
};

const NULLISH = (node: Node) =>
  (node.type === "Literal" && node.value === null) ||
  (node.type === "Identifier" && node.name === "undefined") ||
  (node.type === "UnaryExpression" && node.operator === "void");

/** `presentKeys` of an `in`, typeof or nullish comparison. */
const comparisonKeys = (
  test: Node & { type: "BinaryExpression" },
  outcome: boolean,
  ancestors: readonly Node[],
  targets: ScanTargets,
): Set<GuardKey> => {
  if (test.operator === "in") {
    const name = stringValue(test.left);
    if (!outcome || name === undefined) {
      return new Set();
    }
    const isBuiltin = (owner: string) =>
      targets.globals.has(owner) || targets.owners.has(owner);
    const owner = globalName(test.right, ancestors, isBuiltin);
    const keys = new Set<GuardKey>([`method:${name}`]);
    if (owner !== undefined) {
      keys.add(`static:${owner}.${name}`);
    }
    if (
      test.right.type === "Identifier" &&
      GLOBAL_OBJECTS.has(test.right.name)
    ) {
      keys.add(`global:${name}`);
    }
    return keys;
  }
  // Minifiers write `typeof X < "u"` for "X is defined" and
  // `typeof X > "u"` for "X is undefined".
  if (
    (test.operator === "<" || test.operator === ">") &&
    test.left.type === "UnaryExpression" &&
    test.left.operator === "typeof" &&
    stringValue(test.right) === "u"
  ) {
    return (test.operator === "<") === outcome
      ? readKeys(test.left.argument, ancestors, targets)
      : new Set();
  }
  if (!COMPARISONS.has(test.operator)) {
    return new Set();
  }
  const equal = test.operator === "==" || test.operator === "===";
  for (const [read, other] of [
    [test.left, test.right],
    [test.right, test.left],
  ] as const) {
    // `typeof X.y == "function"`, `typeof X.y < "u"` aside: a typeof
    // equal to anything but "undefined" means the API is there.
    if (read.type === "UnaryExpression" && read.operator === "typeof") {
      const type = stringValue(other);
      if (type === undefined) {
        continue;
      }
      const present = type === "undefined" ? !equal : equal;
      return present === outcome
        ? readKeys(read.argument, ancestors, targets)
        : new Set();
    }
    if (NULLISH(other)) {
      return equal !== outcome ? readKeys(read, ancestors, targets) : new Set();
    }
  }
  return new Set();
};

/**
 * The guard keys known present when `test` evaluates truthy (`outcome`
 * true) or falsy (false): `X.y`, `typeof X.y == "function"`,
 * `X.y != null` and `"y" in X` when true, their negations when false, `&&`
 * when true and `||` when false through both sides.
 */
const presentKeys = (
  test: Node,
  outcome: boolean,
  ancestors: readonly Node[],
  targets: ScanTargets,
): Set<GuardKey> => {
  if (test.type === "UnaryExpression" && test.operator === "!") {
    return presentKeys(test.argument, !outcome, ancestors, targets);
  }
  if (test.type === "SequenceExpression") {
    const last = test.expressions.at(-1);
    return last === undefined
      ? new Set()
      : presentKeys(last, outcome, ancestors, targets);
  }
  if (test.type === "LogicalExpression") {
    // `a && b` true and `a || b` false take both sides' outcomes.
    if (
      (test.operator === "&&" && outcome) ||
      (test.operator === "||" && !outcome)
    ) {
      return new Set([
        ...presentKeys(test.left, outcome, ancestors, targets),
        ...presentKeys(test.right, outcome, ancestors, targets),
      ]);
    }
    return new Set();
  }
  if (test.type === "BinaryExpression") {
    return comparisonKeys(test, outcome, ancestors, targets);
  }
  return outcome ? readKeys(test, ancestors, targets) : new Set();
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
  return (targets.methods.get(member) ?? []).map((api) => ({
    api,
    key: `method:${member}`,
    node,
  }));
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
const isDetection = (node: Node, ancestors: readonly Node[]): boolean => {
  const parent = ancestors.at(-1);
  // Reading a missing global binding throws anywhere but under `typeof`.
  if (node.type === "Identifier") {
    return parent?.type === "UnaryExpression" && parent.operator === "typeof";
  }
  // `X?.y` sits in a chain; the chain's position decides.
  if (parent?.type === "ChainExpression") {
    return isDetection(parent, ancestors.slice(0, -1));
  }
  if (parent?.type === "UnaryExpression") {
    return parent.operator === "typeof" || parent.operator === "!";
  }
  if (parent?.type === "LogicalExpression") {
    // The right side's value is the expression's: `a && X.y` in a test.
    return parent.left === node || isDetection(parent, ancestors.slice(0, -1));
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
    const detects = (test: Node, outcome: boolean) =>
      presentKeys(test, outcome, [...outer, ancestor], targets).has(use.key);
    if (
      (ancestor.type === "IfStatement" ||
        ancestor.type === "ConditionalExpression") &&
      ancestor.test !== child &&
      detects(ancestor.test, ancestor.consequent === child)
    ) {
      return true;
    }
    if (
      ancestor.type === "LogicalExpression" &&
      ancestor.right === child &&
      ancestor.operator !== "??" &&
      detects(ancestor.left, ancestor.operator === "&&")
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
            detects(statement.test, false),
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

const parseChunk = (file: string, code: string): Program => {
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
  return parsed.program;
};

/** Scans one chunk. `file` is relative to `root` in findings. */
export const scanChunk = ({
  code,
  file,
  map,
  targets,
  program = parseChunk(file, code),
}: {
  code: string;
  file: string;
  map: SourceMapV3 | undefined;
  targets: ScanTargets;
  /** The parsed chunk, when the caller parsed it already. */
  program?: Program;
}): Finding[] => {
  const starts = lineStarts(code);
  const sourceAt =
    map === undefined ? undefined : attributeChunk(code, map).sourceAt;
  const findings: Finding[] = [];
  // `if (typeof X.y !== "function") X.y = …` installs the API for this chunk.
  const installed = new Set<string>();
  walk(program, (node, ancestors) => {
    for (const use of usesAt(node, ancestors, targets)) {
      const useAncestors = use.node === node ? ancestors : [...ancestors, node];
      const parent = useAncestors.at(-1);
      if (
        parent?.type === "AssignmentExpression" &&
        parent.left === use.node &&
        parent.operator === "="
      ) {
        installed.add(use.api.api);
      }
      if (
        isDetection(use.node, useAncestors) ||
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
        gaps: rangeGaps(use.api, targets.floor),
        source,
        origin: sourceOrigin(source),
      });
    }
    return undefined;
  });
  return findings.filter(({ api }) => !installed.has(api));
};

const chunkFiles = (root: string): string[] =>
  readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.m?js$/u.test(entry.name))
    .map((entry) => path.join(entry.parentPath, entry.name))
    .toSorted();

// --- which chunks load only with PDF.js ------------------------------------

/** Modules that start PDF.js: its main build and its worker build. */
const PDFJS_ENTRY_MODULES = [
  "node_modules/pdfjs-dist/build/pdf.mjs",
  "node_modules/pdfjs-dist/build/pdf.worker.mjs",
] as const;

/** The one module that may load PDF.js: loadPdfjs. */
export const PDFJS_LOADER_MODULE = "apps/web/src/lib/pdf/pdfjs-loader.ts";

/**
 * The modules that load code needing APIs above the floor. Each must load it
 * through loadGatedFeature, so the browser check runs before the import.
 */
export const GATED_FEATURE_LOADERS = [PDFJS_LOADER_MODULE] as const;

const FUNCTION_TYPES = new Set([
  "ArrowFunctionExpression",
  "FunctionExpression",
]);

/**
 * Whether the dynamic import at the end of `ancestors` runs inside the
 * loader argument of a `loadGatedFeature(features, loader)` call: its nearest
 * function is that second argument.
 */
const insideGatedLoader = (ancestors: readonly Node[]): boolean => {
  const index = ancestors.findLastIndex((node) =>
    FUNCTION_TYPES.has(node.type),
  );
  const loader = ancestors[index];
  const call = ancestors[index - 1];
  return (
    loader !== undefined &&
    call?.type === "CallExpression" &&
    call.callee.type === "Identifier" &&
    call.callee.name === "loadGatedFeature" &&
    call.arguments[1] === loader
  );
};

/**
 * Gated loaders that import code other than inside the loader argument of a
 * loadGatedFeature call (or import nothing at all), read from their source.
 */
export const ungatedLoaders = (
  read: (module: string) => string = (module) =>
    readFileSync(path.join(REPO_ROOT, module), "utf-8"),
): string[] =>
  GATED_FEATURE_LOADERS.flatMap((module) => {
    const code = read(module);
    const parsed = parseSync(module, code, {
      lang: "ts",
      sourceType: "module",
    });
    const starts = lineStarts(code);
    const ungated: string[] = [];
    let gated = 0;
    walk(parsed.program, (node, ancestors) => {
      if (node.type !== "ImportExpression") {
        return undefined;
      }
      if (insideGatedLoader(ancestors)) {
        gated += 1;
      } else {
        const { line, column } = locate(starts, node.start);
        ungated.push(`${line + 1}:${column + 1}`);
      }
      return undefined;
    });
    const fix =
      "load it inside the loader argument of loadGatedFeature (apps/web/src/lib/browser-support/gated-feature-loader.ts) with its feature list, so the browser check runs first";
    if (ungated.length > 0) {
      return [
        `${module} imports code at ${ungated.join(", ")} outside a loadGatedFeature loader; ${fix}.`,
      ];
    }
    return gated === 0
      ? [`${module} loads nothing through loadGatedFeature; ${fix}.`]
      : [];
  });

const LISTS_FILE =
  "apps/web/src/lib/browser-support/required-browser-features.ts";
const FLOOR_PROBES_FILE = repoRelativePath(REPO_ROOT, FLOOR_PROBES_PATH);
const NEWER_BUILTINS_FILE = repoRelativePath(REPO_ROOT, NEWER_BUILTINS_PATH);

/**
 * `app`: the chunk can load without PDF.js, so the browser gate must cover
 * it. `pdf`: it loads only with PDF.js, after loadPdfjs checked the browser.
 */
export type ChunkLoad = "app" | "pdf";

export type ChunkImport = {
  readonly target: string;
  readonly dynamic: boolean;
  /** The source module the import comes from, when the sourcemap says. */
  readonly from?: string | undefined;
};

export type ChunkNode = {
  /** Relative to the client directory, `/`-separated. */
  readonly file: string;
  readonly imports: readonly ChunkImport[];
  /** Repository-relative sourcemap sources. */
  readonly sources: readonly string[];
};

const hasModule = (sources: readonly string[], module: string) =>
  sources.some((source) => source === module || source.endsWith(`/${module}`));

/** The chunks `program` imports, by file relative to the client directory. */
export const chunkImports = (
  program: Program,
  file: string,
  chunks: ReadonlySet<string>,
  /** The source module at a chunk offset, from the chunk's sourcemap. */
  sourceAt: (offset: number) => string | undefined = () => undefined,
): ChunkImport[] => {
  const found: ChunkImport[] = [];
  const add = (
    specifier: string | undefined,
    dynamic: boolean,
    from?: string,
  ) => {
    if (specifier === undefined) {
      return;
    }
    let target: string | undefined;
    if (specifier.startsWith("./") || specifier.startsWith("../")) {
      target = path.posix.normalize(
        path.posix.join(path.posix.dirname(file), specifier),
      );
    } else if (specifier.startsWith("/")) {
      target = specifier.slice(1);
    }
    if (target !== undefined && chunks.has(target)) {
      found.push({ target, dynamic, from });
    }
  };
  walk(program, (node) => {
    if (
      node.type === "ImportDeclaration" ||
      node.type === "ExportAllDeclaration" ||
      (node.type === "ExportNamedDeclaration" && node.source !== null)
    ) {
      add(node.source === null ? undefined : stringValue(node.source), false);
    } else if (node.type === "ImportExpression") {
      add(stringValue(node.source), true, sourceAt(node.start));
    }
    return undefined;
  });
  return found;
};

const reachable = (
  roots: readonly string[],
  edges: (file: string) => readonly string[],
): Map<string, string | undefined> => {
  // Each reached chunk with the chunk that reached it first.
  const reachedFrom = new Map<string, string | undefined>(
    roots.map((root) => [root, undefined]),
  );
  const queue = [...roots];
  for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
    for (const target of edges(next)) {
      if (!reachedFrom.has(target)) {
        reachedFrom.set(target, next);
        queue.push(target);
      }
    }
  }
  return reachedFrom;
};

/**
 * Sorts every chunk into `app` or `pdf` from the build's import graph. PDF.js
 * starts in the chunks holding its entry modules; a chunk is `pdf` when only
 * those reach it, and the only way in from the app is loadPdfjs's dynamic
 * import. Any other way in is a problem: PDF.js would load unchecked.
 */
export const classifyChunks = (
  nodes: readonly ChunkNode[],
): { load: ReadonlyMap<string, ChunkLoad>; problems: string[] } => {
  const byFile = new Map(nodes.map((node) => [node.file, node]));
  const pdfRoots = new Set(
    nodes
      .filter(({ sources }) =>
        PDFJS_ENTRY_MODULES.some((module) => hasModule(sources, module)),
      )
      .map(({ file }) => file),
  );
  const imported = new Set(
    nodes.flatMap(({ imports }) => imports.map(({ target }) => target)),
  );
  const appRoots = nodes
    .map(({ file }) => file)
    .filter((file) => !imported.has(file) && !pdfRoots.has(file));
  // Only loadPdfjs's own dynamic import may lead into PDF.js, not another
  // module that shares its chunk.
  const viaLoader = ({ target, dynamic, from }: ChunkImport) =>
    dynamic &&
    pdfRoots.has(target) &&
    from !== undefined &&
    hasModule([from], PDFJS_LOADER_MODULE);
  const app = reachable(appRoots, (file) =>
    (byFile.get(file)?.imports ?? [])
      .filter((chunkImport) => !viaLoader(chunkImport))
      .map(({ target }) => target),
  );
  const pdf = reachable([...pdfRoots], (file) =>
    (byFile.get(file)?.imports ?? []).map(({ target }) => target),
  );
  const problems = [...pdfRoots]
    .filter((root) => app.has(root))
    .map(
      (root) =>
        `${root} holds PDF.js and loads without loadPdfjs (imported by ${app.get(root) ?? "an entry"}), so no browser check runs first; import PDF.js only through loadPdfjs in ${PDFJS_LOADER_MODULE}.`,
    );
  const load = new Map<string, ChunkLoad>();
  for (const { file } of nodes) {
    if (app.has(file)) {
      load.set(file, "app");
    } else if (pdf.has(file)) {
      load.set(file, "pdf");
    } else {
      panic(
        `${file} is reached by no entry chunk and no PDF.js chunk, so the check cannot tell which browser check covers it; find what loads it and teach classifyChunks in scripts/web-browser-api-check.ts.`,
      );
    }
  }
  return { load, problems };
};

// --- the check -------------------------------------------------------------

export type CheckedFinding = Finding & { readonly load: ChunkLoad };

export type UnusedRequired = {
  readonly api: string;
  readonly list: ChunkLoad;
  /** The range reached the API on its own: a note, not a failure. */
  readonly inRange: boolean;
};

export type CheckResult = {
  readonly chunkCount: number;
  /** Chunks that load only with PDF.js. */
  readonly pdfChunkCount: number;
  /** Uses of an API neither its browser check covers nor the allowlist reviews. */
  readonly unsupported: readonly CheckedFinding[];
  /** Uses of an API the browser gate or loadPdfjs detects. */
  readonly gated: readonly CheckedFinding[];
  /** Uses the reviewed allowlist covers. */
  readonly allowed: readonly CheckedFinding[];
  /** List entries no use their list covers matched. */
  readonly unusedRequired: readonly UnusedRequired[];
  /** Allowlisted APIs no use in their package matched, with whether they are in range now. */
  readonly unusedEntries: readonly {
    api: string;
    origin: string;
    inRange: boolean;
  }[];
  /** PDF.js chunks the app loads without loadPdfjs. */
  readonly graphProblems: readonly string[];
  /**
   * The floor probes this build needs: every API it uses unguarded that the
   * supported range has but the syntax probe's cutoff does not, minus the
   * APP list and the reviewed allowlist.
   */
  readonly probes: readonly string[];
  /** Whether the committed floor probes differ from `probes`. */
  readonly staleProbes: boolean;
  /** Syntax in the gate an ES5 browser cannot parse. */
  readonly gateSyntax: readonly string[];
  /** Client chunks that carry the gate, which only the server renders. */
  readonly clientGate: readonly string[];
};

const matchesEntry = (finding: Finding, entry: AllowlistEntry) =>
  entry.apis.includes(finding.api) &&
  (finding.origin === entry.origin ||
    finding.origin.startsWith(`${entry.origin}/`));

const GATE_FILE = "browser-gate";

// The node types ES5 has (ESTree); the gate must parse in any browser so that
// an old one shows the update page instead of a syntax error.
const ES5_NODE_TYPES = new Set([
  "Program",
  "ExpressionStatement",
  "BlockStatement",
  "EmptyStatement",
  "DebuggerStatement",
  "WithStatement",
  "ReturnStatement",
  "LabeledStatement",
  "BreakStatement",
  "ContinueStatement",
  "IfStatement",
  "SwitchStatement",
  "SwitchCase",
  "ThrowStatement",
  "TryStatement",
  "CatchClause",
  "WhileStatement",
  "DoWhileStatement",
  "ForStatement",
  "ForInStatement",
  "FunctionDeclaration",
  "FunctionExpression",
  "VariableDeclaration",
  "VariableDeclarator",
  "ThisExpression",
  "ArrayExpression",
  "ObjectExpression",
  "Property",
  "UnaryExpression",
  "UpdateExpression",
  "BinaryExpression",
  "AssignmentExpression",
  "LogicalExpression",
  "MemberExpression",
  "ConditionalExpression",
  "CallExpression",
  "NewExpression",
  "SequenceExpression",
  "Identifier",
  "Literal",
]);

const ES5_OPERATORS = new Set([
  "=",
  "+=",
  "-=",
  "*=",
  "/=",
  "%=",
  "<<=",
  ">>=",
  ">>>=",
  "|=",
  "^=",
  "&=",
  "==",
  "!=",
  "===",
  "!==",
  "<",
  "<=",
  ">",
  ">=",
  "<<",
  ">>",
  ">>>",
  "+",
  "-",
  "*",
  "/",
  "%",
  "|",
  "^",
  "&",
  "in",
  "instanceof",
  "||",
  "&&",
]);

/** What makes `node` newer than ES5, if anything. */
const newerThanEs5 = (node: Node): string | undefined => {
  if (!ES5_NODE_TYPES.has(node.type)) {
    return node.type;
  }
  if (node.type === "VariableDeclaration" && node.kind !== "var") {
    return `a ${node.kind} declaration`;
  }
  if (
    node.type === "Property" &&
    (node.shorthand || node.method || node.computed)
  ) {
    return "a shorthand, method or computed property";
  }
  if (
    (node.type === "FunctionDeclaration" ||
      node.type === "FunctionExpression") &&
    (node.async || node.generator)
  ) {
    return "an async or generator function";
  }
  if (
    (node.type === "BinaryExpression" ||
      node.type === "AssignmentExpression" ||
      node.type === "LogicalExpression") &&
    !ES5_OPERATORS.has(node.operator)
  ) {
    return `the ${node.operator} operator`;
  }
  if (node.type === "CatchClause" && node.param === null) {
    return "a catch without a binding";
  }
  if (
    node.type === "Literal" &&
    (typeof node.value === "bigint" ||
      ("regex" in node && /[^gim]/u.test(node.regex.flags)))
  ) {
    return "a BigInt or a regular expression flag newer than ES5";
  }
  return undefined;
};

/** Syntax in `code` that an ES5 browser cannot parse, as `what at line:column`. */
export const newerThanEs5Syntax = (code: string): string[] => {
  const parsed = parseSync(GATE_FILE, code, {
    lang: "js",
    sourceType: "script",
    preserveParens: false,
  });
  if (parsed.errors.length > 0) {
    return parsed.errors.map(({ message }) => `a parse error (${message})`);
  }
  const starts = lineStarts(code);
  const found: string[] = [];
  walk(parsed.program, (node) => {
    const what = newerThanEs5(node);
    if (what !== undefined) {
      const { line, column } = locate(starts, node.start);
      found.push(`${what} at ${line + 1}:${column + 1}`);
    }
    return undefined;
  });
  return found;
};

/** The sourcemap source at a chunk offset, if the chunk has a map. */
const importSource = (
  code: string,
  map: SourceMapV3 | undefined,
): ((offset: number) => string | undefined) => {
  if (map === undefined) {
    return () => undefined;
  }
  const starts = lineStarts(code);
  const { sourceAt } = attributeChunk(code, map);
  return (offset) => {
    const { line, column } = locate(starts, offset);
    const index = sourceAt(line, column);
    return index >= 0 ? map.sources[index] : undefined;
  };
};

export const checkBuild = ({
  clientDir,
  range,
  cutoff = range,
  floorApis = [],
  pdfRequired,
  allowlist,
  probes = [],
  gate,
}: {
  clientDir: string;
  range: readonly WebBrowserMinimum[];
  /** The versions the gate's syntax probe lets through; the range by default. */
  cutoff?: readonly WebBrowserMinimum[];
  /** The floor-raising APIs the gate always probes. */
  floorApis?: readonly string[];
  /** The APIs loadPdfjs detects. */
  pdfRequired: readonly string[];
  allowlist: readonly AllowlistEntry[];
  /** The committed floor probes. */
  probes?: readonly string[];
  /** The gate script the server inlines. */
  gate: string;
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
  const browsersOf = (versions: readonly WebBrowserMinimum[]) =>
    versions.map(({ browser }) => browser).join(",");
  if (browsersOf(cutoff) !== browsersOf(range)) {
    panic("The syntax probe cutoff must name the range's browsers in order.");
  }
  const missing = missingRequiredApis(catalog);
  if (missing.length > 0) {
    panic(
      `@mdn/browser-compat-data no longer describes ${missing.join(", ")}; find the renamed entry and update COVERED_APIS in scripts/web-browser-api-check.ts.`,
    );
  }
  const unknown = [...floorApis, ...pdfRequired].filter(
    (api) => catalogApi(catalog, api) === undefined,
  );
  if (unknown.length > 0) {
    panic(
      `@mdn/browser-compat-data has no ${unknown.join(", ")}; use the MDN name (Owner.member, Owner.prototype.member or Global) in ${LISTS_FILE}.`,
    );
  }
  // Read from the cutoff: what the range lacks fails or is gated as before,
  // and what lies between the two becomes a floor probe.
  const targets = scanTargets(catalog, cutoff, range);
  const names = files.map((file) => repoRelativePath(clientDir, file));
  const chunkSet = new Set(names);
  const clientGate: string[] = [];
  const scanned = files.map((file, index) => {
    const name = names[index] ?? file;
    const code = readFileSync(file, "utf-8");
    if (code.includes(UNSUPPORTED_BROWSER_FLAG)) {
      clientGate.push(name);
    }
    const map = readSourceMap(file);
    const program = parseChunk(name, code);
    return {
      node: {
        file: name,
        imports: chunkImports(program, name, chunkSet, importSource(code, map)),
        sources: map?.sources ?? [],
      },
      findings: scanChunk({ code, file: name, map, targets, program }),
    };
  });
  const classified = classifyChunks(scanned.map(({ node }) => node));
  const { load } = classified;
  const graphProblems = [...classified.problems, ...ungatedLoaders()];
  const found: CheckedFinding[] = scanned.flatMap(({ node, findings }) =>
    findings.map((finding) => ({
      ...finding,
      load: load.get(node.file) ?? "app",
    })),
  );
  // Uses the range has are floor probes, unless the gate or a review covers them.
  const all = found.filter(({ gaps }) => gaps.length > 0);
  const floorSet = new Set(floorApis);
  const pdfSet = new Set(pdfRequired);
  const isGated = ({ api, load: chunkLoad }: CheckedFinding) =>
    chunkLoad === "pdf" && pdfSet.has(api);
  const isAllowed = (finding: Finding) =>
    allowlist.some((entry) => matchesEntry(finding, entry));
  const inRange = (api: string) => {
    const entry = catalogApi(catalog, api);
    return entry !== undefined && rangeGaps(entry, range).length === 0;
  };
  const unusedIn = (list: ChunkLoad, apis: readonly string[]) =>
    apis
      .filter(
        (api) =>
          !found.some(
            (finding) => finding.api === api && finding.load === list,
          ),
      )
      .map((api) => ({ api, list, inRange: inRange(api) }));
  const derivedProbes = [
    ...new Set(
      found
        .filter(
          (finding) =>
            finding.gaps.length === 0 &&
            !floorSet.has(finding.api) &&
            !isAllowed(finding),
        )
        .map(({ api }) => api),
    ),
  ].toSorted();
  return {
    chunkCount: files.length,
    pdfChunkCount: [...load.values()].filter((value) => value === "pdf").length,
    unsupported: all.filter(
      (finding) => !isGated(finding) && !isAllowed(finding),
    ),
    gated: all.filter(isGated),
    allowed: all.filter((finding) => !isGated(finding) && isAllowed(finding)),
    unusedRequired: unusedIn("pdf", pdfRequired),
    unusedEntries: allowlist.flatMap(({ apis, origin, reason }) =>
      apis
        .filter(
          (api) =>
            !found.some((finding) =>
              matchesEntry(finding, { apis: [api], origin, reason }),
            ),
        )
        .map((api) => ({ api, origin, inRange: inRange(api) })),
    ),
    graphProblems,
    probes: derivedProbes,
    staleProbes:
      JSON.stringify(derivedProbes) !== JSON.stringify([...probes].toSorted()),
    gateSyntax: newerThanEs5Syntax(gate),
    clientGate,
  };
};

const describeGaps = (gaps: readonly RangeGap[]) =>
  gaps.map(({ browser, needs }) => `${browser} ${needs}`).join(", ");

const REVIEW_STEP =
  "otherwise replace it, or, for a use that cannot throw, add it to REVIEWED_ALLOWLIST in scripts/web-browser-api-check.ts with the reason";

const NEXT_STEP = {
  app: `it runs without a gated loader, so if the app needs it throughout, raise the browser floor on purpose (add it to FLOOR_RAISING_FEATURES in apps/web/src/lib/browser-support/browser-floor.ts, run \`bun scripts/browser-range.ts --write\` in apps/web and commit the new floor); if one feature needs it, load that feature through loadGatedFeature (apps/web/src/lib/browser-support/gated-feature-loader.ts) with a list of what it needs; ${REVIEW_STEP}`,
  pdf: `it runs only after loadPdfjs, so if PDF.js needs it, add it to PDF_REQUIRED_BROWSER_FEATURES (${LISTS_FILE}), so older browsers get the PDF update state; ${REVIEW_STEP}`,
} as const satisfies Record<ChunkLoad, string>;

const unusedRequiredProblem = ({ api }: UnusedRequired) =>
  `${api} is in PDF_REQUIRED_BROWSER_FEATURES but no PDF.js chunk uses it, so the PDF viewer turns browsers away for nothing; remove the entry.`;

/**
 * What fails the check (`problems`, each saying what to do next) and what
 * only informs (`notes`): an entry whose API reached the range on its own is
 * a note, so the calendar alone never fails a change.
 */
export const checkVerdict = (
  result: CheckResult,
): { problems: string[]; notes: string[] } => {
  const problems: string[] = [...result.graphProblems];
  const notes: string[] = [];
  for (const unused of result.unusedRequired) {
    if (unused.inRange) {
      notes.push(
        `${unused.api} is now in the supported range; its PDF_REQUIRED_BROWSER_FEATURES entry can go.`,
      );
    } else {
      problems.push(unusedRequiredProblem(unused));
    }
  }
  for (const { api, origin, inRange } of result.unusedEntries) {
    if (inRange) {
      notes.push(
        `${api} (${origin}) is now in range; its REVIEWED_ALLOWLIST entry can go.`,
      );
    } else {
      problems.push(
        `REVIEWED_ALLOWLIST lists ${api} for ${origin}, but no use in the build matches it; remove it from the entry.`,
      );
    }
  }
  if (result.gateSyntax.length > 0) {
    problems.push(
      `The browser gate uses syntax an old browser cannot parse (${result.gateSyntax.join(", ")}), so that browser would get a broken page instead of the update page; write the template in apps/web/scripts/browser-gate.ts in ES5.`,
    );
  }
  for (const file of result.clientGate) {
    problems.push(
      `${file} carries the browser gate; only the server renders it (apps/web/src/routes/__root.tsx), so keep its import behind import.meta.env.SSR.`,
    );
  }
  if (result.staleProbes) {
    problems.push(
      `${FLOOR_PROBES_FILE} is not the floor probes this build needs (${result.probes.join(", ") || "none"}); run \`bun scripts/web-browser-api-check.ts --write\` after the web build and commit it.`,
    );
  }
  for (const finding of result.unsupported) {
    problems.push(
      `${finding.file}:${finding.line}:${finding.column} ${finding.api} from ${finding.source ?? finding.origin} needs ${describeGaps(finding.gaps)}; ${NEXT_STEP[finding.load]}.`,
    );
  }
  return { problems, notes };
};

const main = () => {
  const json = process.argv.includes("--json");
  const write = process.argv.includes("--write");
  const dirFlag = process.argv.indexOf("--client-dir");
  const clientDir =
    dirFlag === -1
      ? DEFAULT_CLIENT_DIR
      : path.resolve(process.argv[dirFlag + 1] ?? "");
  const browsers = WEB_BROWSER_MINIMUMS.map(({ browser }) => browser);
  const cutoff = syntaxProbeCutoff(browsers);
  const pdfRequired = PDF_REQUIRED_BROWSER_FEATURES.map(({ api }) => api);
  const result = checkBuild({
    clientDir,
    range: WEB_BROWSER_MINIMUMS,
    cutoff,
    floorApis: FLOOR_RAISING_FEATURES.map(({ api }) => api),
    pdfRequired,
    allowlist: REVIEWED_ALLOWLIST,
    probes: readFloorProbes(),
    gate: currentBrowserGate(),
  });
  const builtins = newerBuiltins(WEB_BROWSER_MINIMUMS);
  const staleBuiltins =
    JSON.stringify(builtins) !== JSON.stringify(readNewerBuiltins().toSorted());
  if (write && (result.staleProbes || staleBuiltins)) {
    // The gate module derives from both lists; the next build inlines it.
    writeFileSync(
      FLOOR_PROBES_PATH,
      `${JSON.stringify(result.probes, null, 2)}\n`,
    );
    writeFileSync(
      NEWER_BUILTINS_PATH,
      `${JSON.stringify(builtins, null, 2)}\n`,
    );
    writeFileSync(BROWSER_GATE_MODULE_PATH, renderBrowserGateModule());
    console.log(
      `Wrote ${result.probes.length} floor probes to ${FLOOR_PROBES_FILE} and ${builtins.length} newer built-ins to ${NEWER_BUILTINS_FILE}; rebuild the web app to ship them.`,
    );
  }
  const { problems, notes } = checkVerdict(
    write ? { ...result, staleProbes: false } : result,
  );
  if (!write && staleBuiltins) {
    problems.push(
      `${NEWER_BUILTINS_FILE} is not the built-ins newer than the floor that the compat data gives (${builtins.length}); run \`bun scripts/web-browser-api-check.ts --write\` and commit it.`,
    );
  }
  for (const drift of floorDrift(WEB_BROWSER_MINIMUMS, derivedFloor().app)) {
    notes.push(
      `The pinned browser floor has ${drift}; moving it is \`bun scripts/browser-range.ts --write\` in apps/web and a commit.`,
    );
  }
  const pinned = BROWSER_FLOOR;
  const pdfDrift = floorDrift(pinned.pdf, pdfFloorFor(pinned.app));
  if (pdfDrift.length > 0) {
    problems.push(
      `The pinned PDF viewer floor has ${pdfDrift.join(", ")} for PDF_REQUIRED_BROWSER_FEATURES; run \`bun scripts/browser-range.ts --write\` in apps/web and commit it.`,
    );
  }
  if (json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    for (const note of notes) {
      console.log(`note: ${note}`);
    }
    for (const problem of problems) {
      console.error(problem);
    }
  }
  const describe = (versions: readonly WebBrowserMinimum[]) =>
    versions.map(({ browser, version }) => `${browser} ${version}`).join(", ");
  const apis = new Set(result.unsupported.map((finding) => finding.api));
  console.log(
    `Checked ${result.chunkCount} chunks (${result.pdfChunkCount} load only with PDF.js) against the pinned floor: ${result.unsupported.length} unsupported uses of ${apis.size} APIs, ${result.gated.length} detected by loadPdfjs, ${result.allowed.length} reviewed; the gate probes ${FLOOR_RAISING_FEATURES.length} floor-raising APIs and ${result.probes.length} APIs above the syntax probe's ${describe(cutoff)}.\nEffective minimums: app ${describe(WEB_BROWSER_MINIMUMS)}; PDF viewer ${describe(pinned.pdf)}.`,
  );
  if (problems.length > 0) {
    process.exitCode = 1;
  }
};

if (import.meta.main) {
  main();
}
