import { expect, test } from "bun:test";

import { parseSource, walk } from "../../packages/scripts/src/syntax-tree.ts";
import { retainsPromise } from "../retained-promise-sites.ts";
import { lintSingleRule } from "./lint-single-rule";

const PUBLIC_READ_MODULE = "apps/api/src/lib/legal-search/planted.ts";

const lint = async (
  source: readonly string[],
  sourcePath = PUBLIC_READ_MODULE,
) =>
  await lintSingleRule("no-retained-promise", source.join("\n"), {
    cwd: "scratch",
    sourcePath,
  });

const RETAINED = [
  "const flights = new Map<string, Promise<number>>();",
  "export let warmUp: Promise<void> | undefined;",
  "type Entry = { expiresAt: number; load: Promise<number> };",
  "class Cache { pending: PromiseLike<number> | null = null; }",
  "const memo = new WeakMap<object, { run: Promise<number> }>();",
  "const make = () => { const reads = new Set<Promise<void>>(); return reads; };",
];

const CALL_SCOPED = [
  "const settled = new Map<string, number>();",
  "type Reader = { read: (key: string) => Promise<number> };",
  "type Loader = { load(key: string): Promise<number> };",
  "type Visit = (entry: { done: Promise<void> }) => void;",
  "const once = async (load: () => Promise<number>): Promise<number> => await load();",
  "export async function read(key: string): Promise<number> { return key.length; }",
  "const run = async () => { const pending: Promise<number> = Promise.resolve(1); return await pending; };",
];

test("rejects a promise kept in module or closure state", async () => {
  expect(await lint(RETAINED)).toEqual([1, 2, 3, 4, 5, 6]);
});

test("accepts promises that live no longer than the call", async () => {
  expect(await lint(CALL_SCOPED)).toEqual([]);
});

// Shapes whose promise the declaration does not spell out, read from the
// same file. Each pair is a retained line and a call-scoped line.
const CLOSURE = [
  "const make = () => { let p: Promise<number> | undefined;",
  "  return async () => await (p ??= Promise.resolve(1)); };",
  "const run = async () => { let q: Promise<number> | undefined;",
  "  q = Promise.resolve(1); return await q; };",
  "const ready = (() => { const r: Promise<void> = Promise.resolve();",
  "  return { wait: async () => await r }; })();",
  "const read = async (load: (next: () => Promise<number>) => Promise<number>) => {",
  "  let once: Promise<number> | undefined;",
  "  return await load(async () => await (once ??= Promise.resolve(1))); };",
];

const UNTYPED_CONTAINERS = [
  "const load = async (key: string) => key.length;",
  "const flights = new Map();",
  "flights.set('a', load('a'));",
  "const chains = new Set(); chains.add(Promise.resolve(1));",
  "class Pool { private calls = new Map();",
  "  start(key: string) { const call = fetch(key); this.calls.set(key, call); } }",
  "const sizes = new Map(); sizes.set('a', 'a'.length);",
  "const settled = new Set(); settled.add(await load('b'));",
];

const ALIASES = [
  "type Load = Promise<number>;",
  "type MaybeLoad = Load | undefined;",
  "const loads = new Map<string, MaybeLoad>();",
  "export let current: Load | undefined;",
  "type Pending = { [key: string]: Promise<number> };",
  "interface Flights { [key: string]: Load }",
  "type Run = () => Load;",
  "type Lookup = { [key: string]: (key: string) => Promise<number> };",
];

test("rejects a promise a nested function keeps in closure state", async () => {
  expect(await lint(CLOSURE)).toEqual([1, 5]);
});

test("rejects an untyped container whose writes store a promise", async () => {
  expect(await lint(UNTYPED_CONTAINERS)).toEqual([2, 4, 5]);
});

test("resolves same-file aliases and index signatures to their promise", async () => {
  expect(await lint(ALIASES)).toEqual([3, 4, 5, 6]);
});

test("fails only on the public read path", async () => {
  expect(await lint(RETAINED, "apps/api/src/lib/planted.ts")).toEqual([]);
  expect(
    await lint(
      RETAINED,
      "apps/api/src/handlers/case-law/ingestion/adapters/planted.ts",
    ),
  ).toEqual([]);
  expect(await lint(RETAINED, "apps/api/src/mcp/case-law-planted.ts")).toEqual([
    1, 2, 3, 4, 5, 6,
  ]);
});

// The ratchet counts what the lint does not fail with the same detector over
// an `oxc-parser` tree, which carries no parent links; both readings must
// find the same lines.
test("the ratchet's reading finds the lines the lint reports", () => {
  const linesOf = (source: readonly string[]) => {
    const parsed = parseSource("planted.ts", source.join("\n"));
    const lines: number[] = [];
    walk(parsed.program, (node, ancestors) => {
      if (retainsPromise(node, ancestors)) {
        lines.push(parsed.locate(node.start).line);
      }
    });
    return lines;
  };
  expect(linesOf(RETAINED)).toEqual([1, 2, 3, 4, 5, 6]);
  expect(linesOf(CALL_SCOPED)).toEqual([]);
  expect(linesOf(CLOSURE)).toEqual([1, 5]);
  expect(linesOf(UNTYPED_CONTAINERS)).toEqual([2, 4, 5]);
  expect(linesOf(ALIASES)).toEqual([3, 4, 5, 6]);
});
