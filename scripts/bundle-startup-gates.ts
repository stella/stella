// Startup bundle gates: what a cold visit downloads before the first paint.
//
// The initial graph is the Start manifest's `__root__` preloads: the client
// entry and every chunk it imports statically. Those chunks hold the route
// tree, so every route file and everything a route file imports is paid on
// every cold visit, whichever page the visitor opened. Five gates keep that
// graph to the shell and the loading views:
//
//   1. Initial JS ratchet: the gzip of the initial chunks stays within
//      INITIAL_GROWTH_LIMIT_BYTES of the committed budget.
//   2. Pending layer: `*.pending.tsx` loading views are eager by design, so
//      each stays within PENDING_MODULE_LIMIT_BYTES. Their minified sum stays
//      within PENDING_SLACK_BYTES of the committed `pending` total. Raising
//      that total is a re-anchor its pull request justifies, as for
//      `initial`; gate 1 counts the pending layer too.
//   3. No page code at startup: no page module, no `?tsr-shared=1` module and
//      no route-file code that only the route's `component` reaches in the
//      initial chunks (see STARTUP_KINDS).
//   4. No extra cold-load hop: the chunk holding a route's page is one of the
//      route's manifest preloads, so the document links it at once instead
//      of the browser discovering it after the route chunk ran. An import()
//      counts wherever the route's code issues it: the route file, its split
//      component, and every app module the component reaches statically (its
//      page module and what that imports).
//   5. Message catalogs load by domain: the initial chunks hold no merged
//      `src/i18n/langs/<locale>.json` and no domain catalog but the English
//      shell (SHELL_CATALOG_MODULE); the root loads the rest before it
//      renders.
//   6. Deferred boot modules stay out of startup: no module of
//      DEFERRED_STARTUP_MODULES, no package of DEFERRED_STARTUP_PATH_MATCHERS
//      outside its leaf modules, and no `vendor-base-ui-deferred-*` chunk may
//      enter the initial chunks.
//
// Gates 3, 4, 5 and 6 allow no offender.
//
// The ratchets (1 and 2) compare a cumulative total, so main can drift past a
// budget through many small changes, none of them past the slack alone. A
// change is then judged by what it adds itself: when a total is over, the
// caller measures the change's merge base (MergeBase), and a change that adds
// no more than BASE_NOISE_BYTES to it passes with a warning instead of failing
// for main's drift. A change that grows an over-budget total fails, so the
// committed budget stays the ceiling: past it, only a shrink or a justified
// rebaseline lets the startup graph grow again.
//
// The gates are pure functions over a StartupGraph; bundle-startup-build.ts
// reads one from a production build.

import { panic } from "better-result";

import { pushEach } from "@stll/collections";

export const INITIAL_GROWTH_LIMIT_BYTES = 8 * 1024;
export const PENDING_MODULE_LIMIT_BYTES = 6 * 1024;
export const PENDING_SLACK_BYTES = 1024;
/**
 * How far a change may sit above its merge base and still count as adding
 * nothing. The commit SHA and the content hashes of lazy chunks are baked
 * into the initial chunks, so two builds of the same startup code differ by
 * some gzip bytes: at most 33 B across seven consecutive main builds, measured
 * 2026-12-04. About twice that keeps an unrelated change from failing on
 * noise while bounding what each change may add once main is over budget.
 */
export const BASE_NOISE_BYTES = 64;

/** A module's minified size in one chunk, keyed by its app-relative id. */
export type BuiltChunk = {
  fileName: string;
  gzipBytes: number;
  /** Minified size: the chunk's length in UTF-8 bytes. */
  codeBytes: number;
  /** Module id (app-relative path, query kept) to minified UTF-8 bytes. */
  modules: ReadonlyMap<string, number>;
  /** Chunk file names this one imports or re-exports statically. */
  staticImports: readonly string[];
  /** Chunks this one loads with `import()`, and the module that does. */
  dynamicImports: readonly { target: string; importer: string | undefined }[];
};

export type StartupRoute = {
  id: string;
  /** App-relative route file, as the route tree records it. */
  filePath: string;
  /** Chunk file names the document preloads for this route. */
  preloads: readonly string[];
};

export type StartupGraph = {
  /** Chunk file names of the `__root__` preloads. */
  initialChunks: readonly string[];
  chunks: ReadonlyMap<string, BuiltChunk>;
  routes: readonly StartupRoute[];
  /**
   * Route file to the initial-chunk bytes that map to the top-level
   * declarations its route's `component` refers to.
   */
  routeComponentBytes: ReadonlyMap<string, number>;
  /**
   * App module id to the app modules it imports statically, type-only
   * imports left out.
   */
  moduleImports: ReadonlyMap<string, readonly string[]>;
};

// --- Module classification ---------------------------------------------------

const modulePath = (id: string): string => {
  const query = id.indexOf("?");
  return query === -1 ? id : id.slice(0, query);
};

const moduleQuery = (id: string): URLSearchParams => {
  const query = id.indexOf("?");
  return new URLSearchParams(query === -1 ? "" : id.slice(query + 1));
};

// Module paths, chunk names and route ids are not language: compare them by
// code unit so the order is the same on every machine.
const byCodeUnit = (a: string, b: string): number => {
  if (a === b) {
    return 0;
  }
  return a < b ? -1 : 1;
};

const isPendingModule = (id: string): boolean =>
  modulePath(id).endsWith(".pending.tsx");

/**
 * A page module: `x.page.tsx`, the convention for a route's page, or a
 * route-local `-x-page.tsx` page that predates it. Both are a route's whole
 * screen, which only that route's own chunk should carry.
 */
export const isPageModule = (id: string): boolean => {
  const file = modulePath(id);
  if (file.endsWith(".page.tsx")) {
    return true;
  }
  return file.startsWith("src/routes/") && file.endsWith("-page.tsx");
};

const isSharedRouteModule = (id: string): boolean =>
  moduleQuery(id).has("tsr-shared");

const isSplitComponentModule = (id: string, routeFile: string): boolean =>
  modulePath(id) === routeFile &&
  (moduleQuery(id).get("tsr-split") ?? "").split("---").includes("component");

// --- Ratchets (gates 1 and 2) ------------------------------------------------

/**
 * - ok: within the slack of the budget.
 * - shrunk: below budget - slack.
 * - over: past budget + slack, and either the change grew it past its merge
 *   base or no merge base was measured.
 * - inherited: past budget + slack, but within BASE_NOISE_BYTES of the merge
 *   base: main drifted over, this change did not grow it.
 */
type RatchetResult =
  | { status: "ok" | "shrunk"; measured: number; budget: number }
  | {
      status: "over";
      measured: number;
      budget: number;
      /** The same total at the merge base, when one was measured. */
      base: number | undefined;
    }
  | { status: "inherited"; measured: number; budget: number; base: number };

type RatchetArgs = {
  measured: number;
  budget: number;
  slack: number;
  base: number | undefined;
};

export const checkRatchet = ({
  measured,
  budget,
  slack,
  base,
}: RatchetArgs): RatchetResult => {
  if (measured > budget + slack) {
    if (base !== undefined && measured - base <= BASE_NOISE_BYTES) {
      return { status: "inherited", measured, budget, base };
    }
    return { status: "over", measured, budget, base };
  }
  if (measured < budget - slack) {
    return { status: "shrunk", measured, budget };
  }
  return { status: "ok", measured, budget };
};

// --- Gate 1: initial JS ------------------------------------------------------

export const initialGzipBytes = (graph: StartupGraph): number =>
  graph.initialChunks.reduce(
    (sum, file) => sum + (graph.chunks.get(file)?.gzipBytes ?? 0),
    0,
  );

// --- Initial modules -----------------------------------------------------------

/** Every module in the initial chunks with its summed minified size. */
export const initialModules = (graph: StartupGraph): Map<string, number> => {
  const modules = new Map<string, number>();
  for (const file of graph.initialChunks) {
    for (const [id, bytes] of graph.chunks.get(file)?.modules ?? []) {
      modules.set(id, (modules.get(id) ?? 0) + bytes);
    }
  }
  return modules;
};

// --- Gate 2: pending layer -------------------------------------------------------

export type PendingLayer = {
  modules: readonly { module: string; bytes: number }[];
  totalBytes: number;
  oversized: readonly { module: string; bytes: number }[];
};

export const pendingLayer = (graph: StartupGraph): PendingLayer => {
  const modules = [...initialModules(graph)]
    .filter(([id]) => isPendingModule(id))
    .map(([module, bytes]) => ({ module, bytes: Math.round(bytes) }))
    .toSorted((a, b) => b.bytes - a.bytes || byCodeUnit(a.module, b.module));
  const totalBytes = modules.reduce((sum, entry) => sum + entry.bytes, 0);
  return {
    modules,
    totalBytes,
    oversized: modules.filter(
      (entry) => entry.bytes > PENDING_MODULE_LIMIT_BYTES,
    ),
  };
};

// --- Gate 3: no page code at startup ---------------------------------------------

/**
 * - page-module: a `x.page.tsx` (or route-local `-x-page.tsx`) module.
 * - tsr-shared: the module the route code splitter makes of code both the
 *   lazy component and an eager route option use.
 * - route-component: the part of a route file its `component` refers to.
 */
export const STARTUP_KINDS = [
  "page-module",
  "tsr-shared",
  "route-component",
] as const;
export type StartupKind = (typeof STARTUP_KINDS)[number];

export type StartupOffender = {
  kind: StartupKind;
  module: string;
  bytes: number;
};

export const startupPageCode = (graph: StartupGraph): StartupOffender[] => {
  const offenders: StartupOffender[] = [];
  for (const [module, rawBytes] of initialModules(graph)) {
    const bytes = Math.round(rawBytes);
    if (bytes === 0) {
      continue;
    }
    if (isSharedRouteModule(module)) {
      offenders.push({ kind: "tsr-shared", module, bytes });
    } else if (isPageModule(module)) {
      offenders.push({ kind: "page-module", module, bytes });
    }
  }
  for (const [module, rawBytes] of graph.routeComponentBytes) {
    const bytes = Math.round(rawBytes);
    if (bytes > 0) {
      offenders.push({ kind: "route-component", module, bytes });
    }
  }
  return offenders.toSorted(
    (a, b) => b.bytes - a.bytes || byCodeUnit(a.module, b.module),
  );
};

// --- Gate 4: no extra cold-load hop ----------------------------------------------

export type ColdLoadHop = {
  route: string;
  /** The chunk the route loads with `import()` that holds its page. */
  chunk: string;
  /** The page or split component module in that chunk. */
  module: string;
  /** Minified size of the late chunk. */
  bytes: number;
};

/**
 * The chunks an `import()` of `target` fetches late: the target and,
 * transitively, the chunks it imports or re-exports statically, stopping at
 * chunks the document already preloads (whose own static imports the
 * manifest preloads with them).
 */
const lateChunks = (
  graph: StartupGraph,
  target: string,
  preloaded: ReadonlySet<string>,
): BuiltChunk[] => {
  const late: BuiltChunk[] = [];
  const visited = new Set<string>();
  const pending = [target];
  for (let file = pending.pop(); file !== undefined; file = pending.pop()) {
    if (visited.has(file) || preloaded.has(file)) {
      continue;
    }
    visited.add(file);
    const chunk = graph.chunks.get(file);
    if (chunk !== undefined) {
      late.push(chunk);
      pushEach(pending, chunk.staticImports);
    }
  }
  return late;
};

/** The page or split component module a late chunk holds for a route. */
const pageModuleIn = (
  chunk: BuiltChunk,
  routeFile: string,
): string | undefined =>
  [...chunk.modules.keys()]
    .toSorted(byCodeUnit)
    .find((id) => isSplitComponentModule(id, routeFile) || isPageModule(id));

/**
 * The modules whose `import()` is the route's own: the route file and its
 * split modules, and every module its split component reaches through static
 * imports, which holds the page module and everything the page imports.
 */
export const routeModules = (
  graph: StartupGraph,
  route: Pick<StartupRoute, "filePath">,
): Set<string> => {
  const owned = new Set<string>();
  const pending: string[] = [];
  for (const chunk of graph.chunks.values()) {
    for (const id of chunk.modules.keys()) {
      if (modulePath(id) === route.filePath && !owned.has(id)) {
        owned.add(id);
        if (isSplitComponentModule(id, route.filePath)) {
          pending.push(id);
        }
      }
    }
  }
  for (let id = pending.pop(); id !== undefined; id = pending.pop()) {
    for (const imported of graph.moduleImports.get(id) ?? []) {
      if (!owned.has(imported)) {
        owned.add(imported);
        pending.push(imported);
      }
    }
  }
  return owned;
};

export const coldLoadHops = (graph: StartupGraph): ColdLoadHop[] => {
  const hops: ColdLoadHop[] = [];
  for (const route of graph.routes) {
    const preloaded = new Set(route.preloads);
    const seen = new Set<string>();
    const owned = routeModules(graph, route);
    for (const chunk of graph.chunks.values()) {
      for (const { target, importer } of chunk.dynamicImports) {
        if (importer === undefined || !owned.has(importer)) {
          continue;
        }
        for (const late of lateChunks(graph, target, preloaded)) {
          const page = pageModuleIn(late, route.filePath);
          if (page === undefined || seen.has(late.fileName)) {
            continue;
          }
          seen.add(late.fileName);
          hops.push({
            route: route.id,
            chunk: late.fileName,
            module: page,
            bytes: late.codeBytes,
          });
        }
      }
    }
  }
  return hops.toSorted(
    (a, b) => byCodeUnit(a.route, b.route) || byCodeUnit(a.module, b.module),
  );
};

// --- Gate 5: message catalogs load by domain --------------------------------------

/** The one catalog the startup bundle carries: the English `core` domain. */
export const SHELL_CATALOG_MODULE = "src/i18n/namespaces/en/core.json";

const MERGED_CATALOG = /^src\/i18n\/langs\/[^/]+\.json$/u;
const DOMAIN_CATALOG = /^src\/i18n\/namespaces\/[^/]+\/[^/]+\.json$/u;

export type StartupCatalog = { module: string; bytes: number };

export const startupCatalogs = (graph: StartupGraph): StartupCatalog[] =>
  [...initialModules(graph)]
    .filter(([id]) => {
      const file = modulePath(id);
      return (
        MERGED_CATALOG.test(file) ||
        (DOMAIN_CATALOG.test(file) && file !== SHELL_CATALOG_MODULE)
      );
    })
    .map(([module, bytes]) => ({ module, bytes: Math.round(bytes) }))
    .toSorted((a, b) => b.bytes - a.bytes || byCodeUnit(a.module, b.module));

const DEFERRED_STARTUP_MODULES = new Set([
  "src/lib/auth-client.ts",
  "src/components/app-hotkeys-provider.tsx",
  "src/features/case-law/queries/decisions.ts",
  "src/features/case-law/research/question-columns.logic.ts",
  "src/features/statutes/queries/statutes.ts",
  // Every setting and its search words: routes name their page from
  // `settings-pages.logic.ts`.
  "src/routes/_protected.settings/-components/settings-shell/settings-map.logic.ts",
]);
const DEFERRED_STARTUP_PATH_MATCHERS: readonly {
  readonly target: string;
  readonly segment: string;
  /** Modules under the segment that hold only what startup reads. */
  readonly leaves?: readonly string[];
}[] = [
  // Code and direction checks at boot do not need the names shown by pickers.
  {
    target: "packages/locales/src/languages.ts",
    segment: "packages/locales/src/languages.ts",
  },
  // The index brings every contract with it; startup code imports the subpath
  // that holds what it needs.
  {
    target: "packages/api-contract/src/index.ts",
    segment: "packages/api-contract/src/index.ts",
  },
  // Every model and its capabilities: startup names a provider without them.
  {
    target: "@stll/ai-catalog",
    segment: "packages/ai-catalog/src/",
  },
  {
    target: "@stll/legal-ast",
    segment: "packages/legal-ast/src/",
    leaves: ["packages/legal-ast/src/document-window-budget.ts"],
  },
  {
    target: "@stll/money",
    segment: "packages/money/src/",
    leaves: [
      "packages/money/src/cents.ts",
      "packages/money/src/display.ts",
      "packages/money/src/minor-unit-amount.ts",
    ],
  },
  {
    target: "@noble/hashes",
    segment: "node_modules/@noble/hashes/",
  },
  {
    target: "packages/api-contract/src/document-format.ts",
    segment: "packages/api-contract/src/document-format.ts",
  },
  {
    target: "packages/api-contract/src/statute-identity.ts",
    segment: "packages/api-contract/src/statute-identity.ts",
  },
  {
    target: "packages/api-contract/src/statute-query-intent.ts",
    segment: "packages/api-contract/src/statute-query-intent.ts",
  },
  {
    target: "packages/text-normalize/src/unaccent-rules.ts",
    segment: "packages/text-normalize/src/unaccent-rules.ts",
  },
  {
    target: "@tanstack/react-hotkeys",
    segment: "node_modules/@tanstack/react-hotkeys/",
  },
  {
    target: "@tanstack/hotkeys",
    segment: "node_modules/@tanstack/hotkeys/",
  },
  {
    target: "@formatjs/icu-messageformat-parser",
    segment: "node_modules/@formatjs/icu-messageformat-parser/",
  },
  {
    target: "immer",
    segment: "node_modules/immer/",
  },
  {
    target: "zod",
    segment: "node_modules/zod/",
  },
];
const DEFERRED_STARTUP_CHUNK_PREFIX = "vendor-base-ui-deferred-";

export type StartupDeferredOffender = {
  target: string;
  kind: "deferred-module" | "deferred-chunk";
  bytes: number;
};

/**
 * Deferred modules and vendor chunks that must stay out of `__root__` preloads.
 * Keeping these modules and `vendor-base-ui-deferred-*` out of `initialChunks`
 * prevents Better Auth, hotkeys, tooltip/floating-ui, runtime ICU parsing,
 * the whole API contract and lazy Base UI primitives from being pulled back into every cold page load.
 */
export const startupDeferredModules = (
  graph: StartupGraph,
): StartupDeferredOffender[] => {
  const offenders: StartupDeferredOffender[] = [];
  for (const file of graph.initialChunks) {
    if (!file.startsWith(DEFERRED_STARTUP_CHUNK_PREFIX)) {
      continue;
    }
    const chunk = graph.chunks.get(file);
    offenders.push({
      target: file,
      kind: "deferred-chunk",
      bytes: Math.round(chunk?.codeBytes ?? 0),
    });
  }
  const matchedModuleBytes = new Map<string, number>();
  for (const [id, bytes] of initialModules(graph)) {
    const file = modulePath(id);
    if (DEFERRED_STARTUP_MODULES.has(file)) {
      matchedModuleBytes.set(file, (matchedModuleBytes.get(file) ?? 0) + bytes);
      continue;
    }
    for (const matcher of DEFERRED_STARTUP_PATH_MATCHERS) {
      if (
        file.includes(matcher.segment) &&
        !matcher.leaves?.some((leaf) => file.endsWith(leaf))
      ) {
        matchedModuleBytes.set(
          matcher.target,
          (matchedModuleBytes.get(matcher.target) ?? 0) + bytes,
        );
        break;
      }
    }
  }
  for (const [target, bytes] of matchedModuleBytes) {
    offenders.push({
      target,
      kind: "deferred-module",
      bytes: Math.round(bytes),
    });
  }
  return offenders.toSorted(
    (a, b) => b.bytes - a.bytes || byCodeUnit(a.target, b.target),
  );
};

// --- Evaluation ----------------------------------------------------------------------

export type GateFailure = { title: string; message: string };

/**
 * - pass: no gate failed.
 * - measure-base: only the ratchets failed and no merge base was measured;
 *   the merge base decides whether the change or main's drift put them over.
 * - fail: a gate failed on the change's own account.
 */
export type StartupVerdict = "pass" | "measure-base" | "fail";

export type StartupEvaluation = {
  verdict: StartupVerdict;
  initial: RatchetResult;
  pending: PendingLayer;
  pendingBudget: RatchetResult;
  pageCode: readonly StartupOffender[];
  hops: readonly ColdLoadHop[];
  catalogs: readonly StartupCatalog[];
  deferredModules: readonly StartupDeferredOffender[];
  failures: readonly GateFailure[];
  /** Not failures: main is over a budget this change did not grow. */
  warnings: readonly string[];
  /** Not failures: a ratchet the budget can take. */
  notices: readonly string[];
};

const kib = (bytes: number): string =>
  bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KiB`;

/** The startup ratchets' totals: committed as a budget, or measured. */
export type StartupTotals = {
  /** Gzip of the initial chunks. */
  initial: number;
  /** Minified sum of the pending views in the initial chunks. */
  pending: number;
};

/**
 * The startup totals of the change's merge base, built the same way as the
 * change. Only an over-budget ratchet needs it.
 */
export type MergeBase =
  { type: "unmeasured" } | { type: "measured"; totals: StartupTotals };

export type StartupEvaluationOptions = {
  /** The committed totals. */
  budget: StartupTotals;
  base: MergeBase;
  /** The command that rewrites the committed totals. */
  writeHint: string;
};

/** What a change adds over its merge base, for an over-budget message. */
const ownGrowth = (base: number | undefined, measured: number): string =>
  base === undefined
    ? ""
    : ` This change adds ${kib(measured - base)} over its merge base (${kib(base)}); up to ${kib(BASE_NOISE_BYTES)} counts as build noise.`;

/** Runs all five gates; a run passes when the verdict is `pass`. */
export const evaluateStartup = (
  graph: StartupGraph,
  { budget, base, writeHint }: StartupEvaluationOptions,
): StartupEvaluation => {
  const failures: GateFailure[] = [];
  const warnings: string[] = [];
  const notices: string[] = [];
  const baseTotals = base.type === "measured" ? base.totals : undefined;

  const initial = checkRatchet({
    measured: initialGzipBytes(graph),
    budget: budget.initial,
    slack: INITIAL_GROWTH_LIMIT_BYTES,
    base: baseTotals?.initial,
  });
  switch (initial.status) {
    case "over": {
      failures.push({
        title: "Initial JS over budget",
        message: `The initial chunks are ${kib(initial.measured)} gzip, ${kib(initial.measured - initial.budget)} over the ${kib(initial.budget)} budget (limit +${kib(INITIAL_GROWTH_LIMIT_BYTES)}).${ownGrowth(initial.base, initial.measured)} Move the new code behind a route, or rebaseline with \`${writeHint}\` and state why every cold visit should pay for it.`,
      });
      break;
    }
    case "inherited": {
      warnings.push(
        `The initial chunks are ${kib(initial.measured)} gzip, over the ${kib(initial.budget)} budget (limit +${kib(INITIAL_GROWTH_LIMIT_BYTES)}) already at the merge base (${kib(initial.base)}); this change does not grow them. Any change that does fails until main shrinks back under the limit or rebaselines with \`${writeHint}\`, stating why every cold visit should pay for it.`,
      );
      break;
    }
    case "shrunk": {
      notices.push(
        `The initial chunks shrank to ${kib(initial.measured)} gzip from the ${kib(initial.budget)} budget. Run \`${writeHint}\` and commit the lower budget.`,
      );
      break;
    }
    case "ok": {
      break;
    }
    default: {
      initial satisfies never;
      panic("evaluateStartup: unknown initial ratchet status");
    }
  }

  const pending = pendingLayer(graph);
  for (const entry of pending.oversized) {
    failures.push({
      title: `Pending view too large: ${entry.module}`,
      message: `${entry.module} puts ${kib(entry.bytes)} minified into the initial chunks; a pending view may use ${kib(PENDING_MODULE_LIMIT_BYTES)}. Keep it to the page's skeleton and import nothing from its page.`,
    });
  }
  const pendingBudget = checkRatchet({
    measured: pending.totalBytes,
    budget: budget.pending,
    slack: PENDING_SLACK_BYTES,
    base: baseTotals?.pending,
  });
  switch (pendingBudget.status) {
    case "over": {
      failures.push({
        title: "Pending layer over budget",
        message: `The pending views put ${kib(pendingBudget.measured)} minified into the initial chunks, ${kib(pendingBudget.measured - pendingBudget.budget)} over the committed ${kib(pendingBudget.budget)} (limit +${kib(PENDING_SLACK_BYTES)}).${ownGrowth(pendingBudget.base, pendingBudget.measured)} Trim the loading views, or re-anchor \`pending\` with \`${writeHint}\` and state why every cold visit should pay for it, as for \`initial\`.`,
      });
      break;
    }
    case "inherited": {
      warnings.push(
        `The pending views put ${kib(pendingBudget.measured)} minified into the initial chunks, over the committed ${kib(pendingBudget.budget)} (limit +${kib(PENDING_SLACK_BYTES)}) already at the merge base (${kib(pendingBudget.base)}); this change does not grow them. Any change that does fails until main trims them back under the limit or re-anchors \`pending\` with \`${writeHint}\`.`,
      );
      break;
    }
    case "shrunk": {
      notices.push(
        `The pending views shrank to ${kib(pendingBudget.measured)} minified from the committed ${kib(pendingBudget.budget)}. Run \`${writeHint}\` and commit the lower total.`,
      );
      break;
    }
    case "ok": {
      break;
    }
    default: {
      pendingBudget satisfies never;
      panic("evaluateStartup: unknown pending ratchet status");
    }
  }

  const pageCode = startupPageCode(graph);
  for (const offender of pageCode) {
    failures.push({
      title: `Page code at startup: ${offender.module}`,
      message: `${offender.module} (${offender.kind}) puts ${kib(offender.bytes)} minified into the initial chunks. Import the page only from the route's component, and give the pending view its own .pending.tsx module that imports nothing from the page.`,
    });
  }

  const hops = coldLoadHops(graph);
  for (const hop of hops) {
    failures.push({
      title: `Extra cold-load hop: ${hop.route}`,
      message: `${hop.route} loads ${hop.module} (${hop.chunk}, ${kib(hop.bytes)}) with import() outside its manifest preloads, so a cold visit fetches it only after the route chunk ran. Import the page statically from the route's component and let the router split it.`,
    });
  }

  const catalogs = startupCatalogs(graph);
  for (const catalog of catalogs) {
    failures.push({
      title: `Message catalog at startup: ${catalog.module}`,
      message: `${catalog.module} puts ${kib(catalog.bytes)} minified into the initial chunks. Load catalogs through the generated loaders in src/i18n/langs/loaders.gen.ts (loadLocaleMessages in @/i18n/i18n-store); only ${SHELL_CATALOG_MODULE} is eager.`,
    });
  }

  const deferredModules = startupDeferredModules(graph);
  for (const offender of deferredModules) {
    failures.push({
      title: `Deferred boot target at startup: ${offender.target}`,
      message:
        offender.kind === "deferred-module"
          ? `${offender.target} puts ${kib(offender.bytes)} minified into the initial chunks. Import it dynamically inside async operations, import the subpath that holds what startup needs, or move the constant or function startup needs into a leaf module of its owner.`
          : `${offender.target} (${kib(offender.bytes)} minified) entered the initial chunks. Remove the eager startup import pulling a deferred Base UI primitive into __root__ preloads.`,
    });
  }

  const ratchetFailures = [initial, pendingBudget].filter(
    (ratchet) => ratchet.status === "over",
  ).length;
  const verdict = ((): StartupVerdict => {
    if (failures.length === 0) {
      return "pass";
    }
    return base.type === "unmeasured" && failures.length === ratchetFailures
      ? "measure-base"
      : "fail";
  })();

  return {
    verdict,
    initial,
    pending,
    pendingBudget,
    pageCode,
    hops,
    catalogs,
    deferredModules,
    failures,
    warnings,
    notices,
  };
};

/** The job summary: one row per gate, then every offender. */
export const startupSummary = (evaluation: StartupEvaluation): string => {
  const {
    initial,
    pending,
    pendingBudget,
    pageCode,
    hops,
    catalogs,
    deferredModules,
  } = evaluation;
  const result = (ok: boolean): string => (ok ? "pass" : "**fail**");
  const ratchetResult = (ratchet: RatchetResult): string => {
    switch (ratchet.status) {
      case "over": {
        return result(false);
      }
      case "inherited": {
        return `pass: over at the merge base (${kib(ratchet.base)}), not grown`;
      }
      case "ok":
      case "shrunk": {
        return result(true);
      }
      default: {
        ratchet satisfies never;
        return panic("startupSummary: unknown ratchet status");
      }
    }
  };
  const lines = [
    "### Startup bundle gates",
    "",
    "| Gate | Measured | Limit | Result |",
    "| --- | ---: | ---: | --- |",
    `| Initial JS (gzip) | ${kib(initial.measured)} | ${kib(initial.budget)} + ${kib(INITIAL_GROWTH_LIMIT_BYTES)} | ${ratchetResult(initial)} |`,
    `| Pending layer (minified) | ${kib(pending.totalBytes)} in ${pending.modules.length} module(s) | ${kib(pendingBudget.budget)} + ${kib(PENDING_SLACK_BYTES)}, ${kib(PENDING_MODULE_LIMIT_BYTES)} each | ${pending.oversized.length === 0 ? ratchetResult(pendingBudget) : result(false)} |`,
    `| Page code at startup | ${pageCode.length} | 0 | ${result(pageCode.length === 0)} |`,
    `| Cold-load hops | ${hops.length} | 0 | ${result(hops.length === 0)} |`,
    `| Message catalogs at startup | ${catalogs.length} | 0 | ${result(catalogs.length === 0)} |`,
    `| Deferred boot modules at startup | ${deferredModules.length} | 0 | ${result(deferredModules.length === 0)} |`,
    "",
  ];
  const rows = [
    ...pageCode.map((o) => `| \`${o.module}\` | ${o.kind} | ${kib(o.bytes)} |`),
    ...hops.map(
      (h) =>
        `| \`${h.route}\` loads \`${h.module}\` | cold-load hop | ${kib(h.bytes)} |`,
    ),
    ...pending.oversized.map(
      (p) =>
        `| \`${p.module}\` | pending view over the cap | ${kib(p.bytes)} |`,
    ),
    ...catalogs.map(
      (c) => `| \`${c.module}\` | message catalog | ${kib(c.bytes)} |`,
    ),
    ...deferredModules.map(
      (d) => `| \`${d.target}\` | ${d.kind} | ${kib(d.bytes)} |`,
    ),
  ];
  if (rows.length > 0) {
    pushEach(lines, [
      "| Offender | Gate | Minified |",
      "| --- | --- | ---: |",
      ...rows,
      "",
    ]);
  }
  return `${lines.join("\n")}\n`;
};
