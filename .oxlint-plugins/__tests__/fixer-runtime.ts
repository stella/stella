import { panic } from "better-result";
import { expect } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { runSingleRule } from "./lint-single-rule.ts";

// Resolve the generated workspace imports and JSX runtime as the caller would.
// A fresh module path per execution also isolates globals closed over by fixtures.
export const runFixerModule = async (source: string): Promise<unknown> => {
  const directory = await mkdtemp(path.join(import.meta.dir, ".fixer-"));
  try {
    const file = path.join(directory, "fixture.tsx");
    await writeFile(file, source);
    const loaded: unknown = await import(pathToFileURL(file).href);
    if (!loaded || typeof loaded !== "object" || !("default" in loaded)) {
      return panic("A runtime fixture must export its observation as default");
    }
    return loaded.default;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
};

type EquivalentFixOptions = {
  source: string;
  expected: unknown;
  options?: Pick<
    NonNullable<Parameters<typeof runSingleRule>[2]>,
    "plugin" | "sourcePath"
  >;
};

export const expectEquivalentFix = async (
  rule: string,
  { source, expected, options }: EquivalentFixOptions,
) => {
  const fixed = await runSingleRule(rule, source, { ...options, fix: true });
  expect(fixed.lines).toEqual([]);
  expect(fixed.source).not.toBe(source);
  const original = await runFixerModule(source);
  expect(original).toEqual(expected);
  expect(await runFixerModule(fixed.source)).toEqual(original);
};
