import { expect, test } from "bun:test";

import { lintSingleRule } from "./lint-single-rule";

const lint = async (source: readonly string[]) =>
  await lintSingleRule("no-retained-promise", source.join("\n"), {
    cwd: "scratch",
    sourcePath: "apps/api/src/lib/planted.ts",
  });

test("rejects a promise kept in module or closure state", async () => {
  expect(
    await lint([
      "const flights = new Map<string, Promise<number>>();",
      "export let warmUp: Promise<void> | undefined;",
      "type Entry = { expiresAt: number; load: Promise<number> };",
      "class Cache { pending: PromiseLike<number> | null = null; }",
      "const memo = new WeakMap<object, { run: Promise<number> }>();",
      "const make = () => { const reads = new Set<Promise<void>>(); return reads; };",
    ]),
  ).toEqual([1, 2, 3, 4, 5, 6]);
});

test("accepts promises that live no longer than the call", async () => {
  expect(
    await lint([
      "const settled = new Map<string, number>();",
      "type Reader = { read: (key: string) => Promise<number> };",
      "type Loader = { load(key: string): Promise<number> };",
      "type Visit = (entry: { done: Promise<void> }) => void;",
      "const once = async (load: () => Promise<number>): Promise<number> => await load();",
      "export async function read(key: string): Promise<number> { return key.length; }",
      "const run = async () => { const pending: Promise<number> = Promise.resolve(1); return await pending; };",
    ]),
  ).toEqual([]);
});
