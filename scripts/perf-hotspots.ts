// Perf-debt hotspot report.
//
// Both committed perf baselines (apps/web/e2e/network-baseline.json,
// scripts/bundle-baseline.json) are one-directional guards: a route that
// grows a deeper waterfall, an endpoint that starts issuing more SQL, or a
// bundle chunk that gets heavier fails CI, but a route that was ALREADY slow
// when its baseline was written just sits there, passing forever. The
// baseline records the debt; nothing ever prints it back out. An agent
// fixing an unrelated bug in, say, `/workspaces/$workspaceId` has no way to
// tell that route already carries the deepest waterfall in the app short of
// diffing raw JSON by hand.
//
// This script reads both committed baselines and prints the current worst
// budgets, worst first, so a hotspot is visible before you touch it: fix it,
// then tighten the baseline with the sibling scripts' `rewrite`/write-baseline
// mode (`E2E_NETWORK_BASELINE=rewrite` for the network suite,
// `bun scripts/bundle-baseline.ts --write-baseline` for bundle size) so the
// improvement can never silently regress back up.
//
// Referenced by the /conventions-perf skill. Not wired into CI — the numbers
// only change when a baseline is rewritten, so there is nothing for a
// continuous gate to catch; run this manually when hunting for perf debt to
// pay down.
//
// Modes:
//   bun scripts/perf-hotspots.ts          ranked text report
//   bun scripts/perf-hotspots.ts --json   same ranking as JSON

import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { parseSync } from "oxc-parser";

import { pushEach } from "@stll/collections";
import { repoRelativePath } from "@stll/portable-path";

const SCRIPTS_DIR = import.meta.dir;
const REPO_ROOT = path.resolve(SCRIPTS_DIR, "..");

const NETWORK_BASELINE_REL = "apps/web/e2e/network-baseline.json";
const NETWORK_BASELINE_PATH = path.resolve(REPO_ROOT, NETWORK_BASELINE_REL);
const BUNDLE_BASELINE_REL = "scripts/bundle-baseline.json";
const BUNDLE_BASELINE_PATH = path.resolve(SCRIPTS_DIR, "bundle-baseline.json");
const API_HANDLERS_REL = "apps/api/src/handlers";
const API_HANDLERS_DIR = path.resolve(REPO_ROOT, API_HANDLERS_REL);

// How many rows each ranked section prints.
const LIMIT = 10;

// --- Baseline shapes ---------------------------------------------------------
// Mirrors apps/web/e2e/helpers/network.ts's NetworkBaselineEntry /
// NetworkBaseline and scripts/bundle-baseline.ts's Sizes: this script only
// reads the committed JSON, so it declares the subset of each shape it
// consumes rather than importing across the e2e/scripts boundary.

type NetworkBaselineEntry = {
  depth: number;
  requests: string[];
  requestCounts?: Record<string, number>;
  dbQueries?: Record<string, number>;
};
type NetworkBaseline = Record<string, NetworkBaselineEntry>;

type BundleBaseline = Record<string, number>;

// --- Loading ------------------------------------------------------------

type LoadResult<T> = { ok: true; data: T } | { ok: false; error: string };

const loadJson = <T>(absPath: string, relPath: string): LoadResult<T> => {
  let raw: string;
  try {
    raw = readFileSync(absPath, "utf-8");
  } catch {
    return { ok: false, error: `Missing baseline file: ${relPath}` };
  }
  try {
    const data: T = JSON.parse(raw);
    return { ok: true, data };
  } catch {
    return { ok: false, error: `Could not parse ${relPath} as JSON` };
  }
};

// --- Ranking --------------------------------------------------------------

type DbQueryHotspot = { route: string; endpoint: string; queries: number };

// Flattens every route's dbQueries map into (route, endpoint) rows so the
// worst individual budget surfaces regardless of which route it lives on.
const dbQueryHotspots = (
  network: NetworkBaseline,
  limit: number,
): DbQueryHotspot[] => {
  const rows: DbQueryHotspot[] = [];
  for (const [route, entry] of Object.entries(network)) {
    for (const [endpoint, queries] of Object.entries(entry.dbQueries ?? {})) {
      rows.push({ route, endpoint, queries });
    }
  }
  rows.sort((a, b) => b.queries - a.queries);
  return rows.slice(0, limit);
};

type RouteDepth = { route: string; depth: number };

const depthHotspots = (
  network: NetworkBaseline,
  limit: number,
): RouteDepth[] => {
  const rows = Object.entries(network).map(([route, entry]) => ({
    route,
    depth: entry.depth,
  }));
  rows.sort((a, b) => b.depth - a.depth);
  return rows.slice(0, limit);
};

// A route's total request count: each observed key counts once unless
// requestCounts records a higher repeat budget for it (mirrors
// requestCountBudget in apps/web/e2e/helpers/network.ts).
const requestTotal = (entry: NetworkBaselineEntry): number => {
  const counts = entry.requestCounts ?? {};
  let total = 0;
  for (const key of entry.requests) {
    total += counts[key] ?? 1;
  }
  return total;
};

type RouteRequestTotal = { route: string; total: number };

const requestCountHotspots = (
  network: NetworkBaseline,
  limit: number,
): RouteRequestTotal[] => {
  const rows = Object.entries(network).map(([route, entry]) => ({
    route,
    total: requestTotal(entry),
  }));
  rows.sort((a, b) => b.total - a.total);
  return rows.slice(0, limit);
};

type BundleGroupSize = { group: string; bytes: number };

const bundleHotspots = (
  bundle: BundleBaseline,
  limit: number,
): BundleGroupSize[] => {
  const rows = Object.entries(bundle).map(([group, bytes]) => ({
    group,
    bytes,
  }));
  rows.sort((a, b) => b.bytes - a.bytes);
  return rows.slice(0, limit);
};

type MultiSafeDbHotspot = {
  file: string;
  handler: string;
  safeDbCalls: number;
};

type NestedArrayScanHotspot = {
  file: string;
  count: number;
  samples: string[];
};

const OUTER_LOOP_NODE_TYPES = new Set([
  "ForStatement",
  "ForOfStatement",
  "ForInStatement",
  "WhileStatement",
  "DoWhileStatement",
]);

const OUTER_ARRAY_METHODS = new Set([
  "map",
  "filter",
  "flatMap",
  "forEach",
  "reduce",
  "reduceRight",
]);

const INNER_SCAN_METHODS = new Set([
  "find",
  "filter",
  "findIndex",
  "findLast",
  "findLastIndex",
  "some",
  "every",
]);

const isAstRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const getMemberMethodName = (node: Record<string, unknown>): string | null => {
  if (node["type"] !== "CallExpression") {
    return null;
  }
  const callee = node["callee"];
  if (!isAstRecord(callee) || callee["type"] !== "MemberExpression") {
    return null;
  }
  const prop = callee["property"];
  if (
    !isAstRecord(prop) ||
    prop["type"] !== "Identifier" ||
    typeof prop["name"] !== "string"
  ) {
    return null;
  }
  return prop["name"];
};

const hasCallbackFirstArg = (node: Record<string, unknown>): boolean => {
  const args = node["arguments"];
  if (!Array.isArray(args) || args.length === 0) {
    return false;
  }
  const first = args[0];
  if (!isAstRecord(first)) {
    return false;
  }
  return first["type"] !== "Literal" && first["type"] !== "TemplateLiteral";
};

const isSpreadArrayIncludes = (
  node: Record<string, unknown>,
  methodName: string,
): boolean => {
  if (methodName !== "includes") {
    return false;
  }
  const callee = node["callee"];
  if (!isAstRecord(callee) || callee["type"] !== "MemberExpression") {
    return false;
  }
  const obj = callee["object"];
  if (!isAstRecord(obj) || obj["type"] !== "ArrayExpression") {
    return false;
  }
  const elements = obj["elements"];
  return (
    Array.isArray(elements) &&
    elements.some((el) => isAstRecord(el) && el["type"] === "SpreadElement")
  );
};

const lineNumberAt = (source: string, offset: number): number => {
  let line = 1;
  const limit = Math.min(offset, source.length);
  for (let i = 0; i < limit; i += 1) {
    if (source.codePointAt(i) === 10) {
      line += 1;
    }
  }
  return line;
};

const isAstFunction = (node: Record<string, unknown>): boolean =>
  node["type"] === "FunctionExpression" ||
  node["type"] === "ArrowFunctionExpression" ||
  node["type"] === "FunctionDeclaration";

const isSafeHandlerWrapper = (node: Record<string, unknown>): boolean => {
  if (node["type"] !== "CallExpression") {
    return false;
  }
  const callee = node["callee"];
  if (!isAstRecord(callee) || callee["type"] !== "Identifier") {
    return false;
  }
  const name = callee["name"];
  return name === "createSafeHandler" || name === "createSafeRootHandler";
};

const TRANSPARENT_AST_WRAPPER_TYPES: ReadonlySet<string> = new Set([
  "ParenthesizedExpression",
  "TSAsExpression",
  "TSSatisfiesExpression",
]);

const unwrapTransparentAst = (node: unknown): unknown => {
  let current = node;
  while (
    isAstRecord(current) &&
    typeof current["type"] === "string" &&
    TRANSPARENT_AST_WRAPPER_TYPES.has(current["type"])
  ) {
    current = current["expression"];
  }
  return current;
};

const SAFE_DB_TX_HELPERS: ReadonlySet<string> = new Set([
  "resultTx",
  "abortableTx",
]);

const isSafeDbTransactionOpen = (node: Record<string, unknown>): boolean => {
  if (node["type"] !== "CallExpression") {
    return false;
  }
  const callee = unwrapTransparentAst(node["callee"]);
  if (!isAstRecord(callee) || callee["type"] !== "Identifier") {
    return false;
  }
  const calleeName = callee["name"];
  if (calleeName === "safeDb") {
    return true;
  }
  if (typeof calleeName === "string" && SAFE_DB_TX_HELPERS.has(calleeName)) {
    const args = node["arguments"];
    const firstArg = Array.isArray(args)
      ? unwrapTransparentAst(args.at(0))
      : undefined;
    return (
      isAstRecord(firstArg) &&
      firstArg["type"] === "Identifier" &&
      firstArg["name"] === "safeDb"
    );
  }
  return false;
};

const countSafeDbCalls = (root: unknown): number => {
  let count = 0;
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const item of node) {
        visit(item);
      }
      return;
    }
    if (!isAstRecord(node)) {
      return;
    }
    if (isSafeHandlerWrapper(node)) {
      // Nested handler wrappers own their own transaction budget.
      return;
    }
    if (isSafeDbTransactionOpen(node)) {
      count += 1;
    }
    for (const [key, value] of Object.entries(node)) {
      if (key === "start" || key === "end" || key === "type") {
        continue;
      }
      visit(value);
    }
  };
  visit(root);
  return count;
};

const collectHandlerFiles = (dir: string): string[] => {
  const files: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      if (name !== "tests") {
        pushEach(files, collectHandlerFiles(full));
      }
      continue;
    }
    if (
      name.endsWith(".ts") &&
      !name.endsWith(".test.ts") &&
      !name.endsWith(".spec.ts")
    ) {
      files.push(full);
    }
  }
  return files;
};

type RecordIfMultiSafeDbOptions = {
  found: MultiSafeDbHotspot[];
  relPath: string;
  handler: string;
  fnNode: unknown;
};

const recordIfMultiSafeDb = ({
  found,
  relPath,
  handler,
  fnNode,
}: RecordIfMultiSafeDbOptions): void => {
  const calls = countSafeDbCalls(fnNode);
  if (calls >= 2) {
    found.push({
      file: relPath,
      handler,
      safeDbCalls: calls,
    });
  }
};

export const scanSourceMultiSafeDb = (
  source: string,
  relPath: string,
): MultiSafeDbHotspot[] => {
  // Fast prefilter: only parse files with at least two `safeDb` tokens.
  const first = source.indexOf("safeDb");
  if (first === -1 || !source.includes("safeDb", first + 6)) {
    return [];
  }
  const parsed = parseSync(relPath, source);
  const found: MultiSafeDbHotspot[] = [];

  const inspectNestedWrappers = (node: unknown, nameHint: string): void => {
    if (Array.isArray(node)) {
      for (const item of node) {
        inspectNestedWrappers(item, nameHint);
      }
      return;
    }
    if (!isAstRecord(node)) {
      return;
    }
    if (node["type"] === "VariableDeclarator") {
      const id = node["id"];
      const nextName =
        isAstRecord(id) &&
        id["type"] === "Identifier" &&
        typeof id["name"] === "string"
          ? id["name"]
          : nameHint;
      inspectNestedWrappers(node["init"], nextName);
      return;
    }
    if (node["type"] === "Property") {
      const propKey = node["key"];
      const nextName =
        isAstRecord(propKey) &&
        propKey["type"] === "Identifier" &&
        typeof propKey["name"] === "string"
          ? propKey["name"]
          : nameHint;
      inspectNestedWrappers(node["value"], nextName);
      return;
    }
    if (isSafeHandlerWrapper(node)) {
      const args = node["arguments"];
      if (Array.isArray(args)) {
        const fn = args
          .map(unwrapTransparentAst)
          .find((arg) => isAstRecord(arg) && isAstFunction(arg));
        if (fn !== undefined) {
          recordIfMultiSafeDb({
            found,
            relPath,
            handler: nameHint || "<anonymous>",
            fnNode: fn,
          });
          return;
        }
      }
    }
    for (const [key, value] of Object.entries(node)) {
      if (key === "start" || key === "end" || key === "type") {
        continue;
      }
      inspectNestedWrappers(value, nameHint);
    }
  };

  const inspect = (node: unknown, nameHint: string): void => {
    if (Array.isArray(node)) {
      for (const item of node) {
        inspect(item, nameHint);
      }
      return;
    }
    if (!isAstRecord(node)) {
      return;
    }
    if (node["type"] === "FunctionDeclaration") {
      const id = node["id"];
      const fnName =
        isAstRecord(id) &&
        id["type"] === "Identifier" &&
        typeof id["name"] === "string"
          ? id["name"]
          : nameHint || "<anonymous>";
      recordIfMultiSafeDb({
        found,
        relPath,
        handler: fnName,
        fnNode: node["body"],
      });
      inspectNestedWrappers(node["body"], fnName);
      return;
    }
    if (node["type"] === "VariableDeclarator") {
      const id = node["id"];
      const nextName =
        isAstRecord(id) &&
        id["type"] === "Identifier" &&
        typeof id["name"] === "string"
          ? id["name"]
          : nameHint;
      const init = unwrapTransparentAst(node["init"]);
      if (isAstRecord(init) && isAstFunction(init)) {
        recordIfMultiSafeDb({
          found,
          relPath,
          handler: nextName || "<anonymous>",
          fnNode: init,
        });
        inspectNestedWrappers(init, nextName);
        return;
      }
      inspect(init, nextName);
      return;
    }
    if (isSafeHandlerWrapper(node)) {
      const args = node["arguments"];
      if (Array.isArray(args)) {
        const fn = args
          .map(unwrapTransparentAst)
          .find((arg) => isAstRecord(arg) && isAstFunction(arg));
        if (fn !== undefined) {
          recordIfMultiSafeDb({
            found,
            relPath,
            handler: nameHint || "<anonymous>",
            fnNode: fn,
          });
          return;
        }
      }
    }
    for (const [key, value] of Object.entries(node)) {
      if (key === "start" || key === "end" || key === "type") {
        continue;
      }
      inspect(value, nameHint);
    }
  };
  inspect(parsed.program.body, "");
  return found;
};

const scanFileMultiSafeDb = (
  absPath: string,
  relPath: string,
): MultiSafeDbHotspot[] =>
  scanSourceMultiSafeDb(readFileSync(absPath, "utf-8"), relPath);

const compareOrdinal = (left: string, right: string): number => {
  if (left < right) {
    return -1;
  }
  return left > right ? 1 : 0;
};

const MAX_SAMPLES_PER_FILE = 3;

const NESTED_SCAN_PREFILTER =
  /\.(?:find|filter|findIndex|findLast|findLastIndex|some|every|includes)\(/u;

const scanFileNestedArrayScans = (
  absPath: string,
  relPath: string,
): NestedArrayScanHotspot | null => {
  const source = readFileSync(absPath, "utf-8");
  if (!NESTED_SCAN_PREFILTER.test(source)) {
    return null;
  }
  const parsed = parseSync(relPath, source);
  let count = 0;
  const samples: string[] = [];

  const visit = (node: unknown, loopDepth: number): void => {
    if (Array.isArray(node)) {
      for (const item of node) {
        visit(item, loopDepth);
      }
      return;
    }
    if (!isAstRecord(node)) {
      return;
    }
    const nodeType = node["type"];
    if (typeof nodeType === "string" && OUTER_LOOP_NODE_TYPES.has(nodeType)) {
      for (const [key, value] of Object.entries(node)) {
        if (key === "start" || key === "end" || key === "type") {
          continue;
        }
        const nextDepth = key === "body" ? loopDepth + 1 : loopDepth;
        visit(value, nextDepth);
      }
      return;
    }

    const methodName = getMemberMethodName(node);
    if (methodName !== null) {
      if (
        loopDepth > 0 &&
        ((INNER_SCAN_METHODS.has(methodName) && hasCallbackFirstArg(node)) ||
          isSpreadArrayIncludes(node, methodName))
      ) {
        count += 1;
        if (samples.length < MAX_SAMPLES_PER_FILE) {
          const start = node["start"];
          const line =
            typeof start === "number" ? lineNumberAt(source, start) : 0;
          samples.push(`L${line}:.${methodName}()`);
        }
      }

      if (OUTER_ARRAY_METHODS.has(methodName)) {
        const callee = node["callee"];
        if (isAstRecord(callee)) {
          visit(callee["object"], loopDepth);
        }
        const args = node["arguments"];
        if (Array.isArray(args)) {
          for (const [index, arg] of args.entries()) {
            const nextDepth =
              index === 0 && isAstRecord(arg) && isAstFunction(arg)
                ? loopDepth + 1
                : loopDepth;
            visit(arg, nextDepth);
          }
        }
        return;
      }
    }

    for (const [key, value] of Object.entries(node)) {
      if (key === "start" || key === "end" || key === "type") {
        continue;
      }
      visit(value, loopDepth);
    }
  };

  visit(parsed.program.body, 0);
  if (count === 0) {
    return null;
  }
  return { file: relPath, count, samples };
};

const multiSafeDbHotspots = (
  handlerFiles: string[],
  limit: number,
): MultiSafeDbHotspot[] => {
  const rows: MultiSafeDbHotspot[] = [];
  for (const absPath of handlerFiles) {
    const relPath = repoRelativePath(REPO_ROOT, absPath);
    pushEach(rows, scanFileMultiSafeDb(absPath, relPath));
  }
  rows.sort(
    (a, b) =>
      b.safeDbCalls - a.safeDbCalls ||
      compareOrdinal(a.file, b.file) ||
      compareOrdinal(a.handler, b.handler),
  );
  return rows.slice(0, limit);
};

const nestedArrayScanHotspots = (
  handlerFiles: string[],
  limit: number,
): NestedArrayScanHotspot[] => {
  const rows: NestedArrayScanHotspot[] = [];
  for (const absPath of handlerFiles) {
    const relPath = repoRelativePath(REPO_ROOT, absPath);
    const hit = scanFileNestedArrayScans(absPath, relPath);
    if (hit !== null) {
      rows.push(hit);
    }
  }
  rows.sort((a, b) => b.count - a.count || compareOrdinal(a.file, b.file));
  return rows.slice(0, limit);
};

type Hotspots = {
  dbQueries: DbQueryHotspot[];
  waterfallDepth: RouteDepth[];
  requestCounts: RouteRequestTotal[];
  bundleGroups: BundleGroupSize[];
  multiSafeDbHandlers: MultiSafeDbHotspot[];
  nestedArrayScans: NestedArrayScanHotspot[];
};

const computeHotspots = (
  network: NetworkBaseline,
  bundle: BundleBaseline,
): Hotspots => {
  const handlerFiles = collectHandlerFiles(API_HANDLERS_DIR);
  return {
    dbQueries: dbQueryHotspots(network, LIMIT),
    waterfallDepth: depthHotspots(network, LIMIT),
    requestCounts: requestCountHotspots(network, LIMIT),
    bundleGroups: bundleHotspots(bundle, LIMIT),
    multiSafeDbHandlers: multiSafeDbHotspots(handlerFiles, LIMIT),
    nestedArrayScans: nestedArrayScanHotspots(handlerFiles, LIMIT),
  };
};

// --- Formatting -------------------------------------------------------------

const kib = (bytes: number): string => `${(bytes / 1024).toFixed(1)} KiB`;

const rank = (index: number): string => `${index + 1}.`.padEnd(4);

const printReport = (hotspots: Hotspots): void => {
  console.log(
    "perf hotspots — recorded debt in committed baselines (worst first)\n",
  );

  console.log(
    `1) top ${LIMIT} route+endpoint pairs by DB query budget (${NETWORK_BASELINE_REL})`,
  );
  if (hotspots.dbQueries.length === 0) {
    console.log("   (no dbQueries recorded in the baseline)");
  }
  for (const [index, row] of hotspots.dbQueries.entries()) {
    console.log(
      `   ${rank(index)} ${`${row.queries} queries`.padEnd(14)} ${row.endpoint}  (${row.route})`,
    );
  }

  console.log(
    `\n2) top ${LIMIT} routes by waterfall depth (${NETWORK_BASELINE_REL})`,
  );
  for (const [index, row] of hotspots.waterfallDepth.entries()) {
    console.log(
      `   ${rank(index)} ${`depth ${row.depth}`.padEnd(10)} ${row.route}`,
    );
  }

  console.log(
    `\n3) top ${LIMIT} routes by total request count (${NETWORK_BASELINE_REL})`,
  );
  for (const [index, row] of hotspots.requestCounts.entries()) {
    console.log(
      `   ${rank(index)} ${`${row.total} requests`.padEnd(14)} ${row.route}`,
    );
  }

  console.log(
    `\n4) top ${LIMIT} bundle chunk groups by gzip size (${BUNDLE_BASELINE_REL})`,
  );
  for (const [index, row] of hotspots.bundleGroups.entries()) {
    console.log(
      `   ${rank(index)} ${kib(row.bytes).padStart(10)}  ${row.group}`,
    );
  }

  console.log(
    `\n5) top ${LIMIT} handlers opening multiple safeDb() transactions (${API_HANDLERS_REL})`,
  );
  for (const [index, row] of hotspots.multiSafeDbHandlers.entries()) {
    console.log(
      `   ${rank(index)} ${`${row.safeDbCalls} safeDb()`.padEnd(12)} ${row.file} (${row.handler})`,
    );
  }

  console.log(
    `\n6) top ${LIMIT} handler files with nested array scans (${API_HANDLERS_REL})`,
  );
  for (const [index, row] of hotspots.nestedArrayScans.entries()) {
    console.log(
      `   ${rank(index)} ${`${row.count} scans`.padEnd(10)} ${row.file}  [${row.samples.join(", ")}]`,
    );
  }
};

// --- Entry --------------------------------------------------------------

const main = (): number => {
  const networkResult = loadJson<NetworkBaseline>(
    NETWORK_BASELINE_PATH,
    NETWORK_BASELINE_REL,
  );
  if (!networkResult.ok) {
    console.error(networkResult.error);
    return 1;
  }
  const bundleResult = loadJson<BundleBaseline>(
    BUNDLE_BASELINE_PATH,
    BUNDLE_BASELINE_REL,
  );
  if (!bundleResult.ok) {
    console.error(bundleResult.error);
    return 1;
  }

  const hotspots = computeHotspots(networkResult.data, bundleResult.data);

  if (process.argv.includes("--json")) {
    console.log(JSON.stringify(hotspots, null, 2));
    return 0;
  }

  printReport(hotspots);
  return 0;
};

if (import.meta.main) {
  process.exit(main());
}
