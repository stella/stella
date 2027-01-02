import { expect, test } from "bun:test";

import { lintSingleRule } from "./lint-single-rule.ts";

const lint = async (source: string) =>
  await lintSingleRule("no-rm-retry-options", source, {
    sourcePath: "scripts/remove.ts",
  });

test("reports retry options on every form of rm", async () => {
  const results = await Promise.all([
    lint('import { rmSync } from "node:fs";\nrmSync("a", { maxRetries: 3 });'),
    lint('import { rm } from "node:fs";\nrm("a", { retryDelay: 3 }, () => 0);'),
    lint(
      'import { rm as gone } from "node:fs/promises";\ngone("a", { "maxRetries": 3 });',
    ),
    lint('import fs from "fs";\nfs.rmSync("a", { ["retryDelay"]: 3 });'),
    lint(
      'import { promises } from "fs";\npromises.rm("a", { maxRetries: 3 });',
    ),
    lint(
      'import * as fs from "node:fs";\nfs.promises.rm("a", { maxRetries: 3 });',
    ),
    lint('import fs from "fs";\nfs.promises.rm("a", { maxRetries: 3 });'),
  ]);
  expect(results).toEqual([[2], [2], [2], [2], [2], [2], [2]]);
});

test("follows options through stable bindings and spreads", async () => {
  const [bound, spread, reassigned] = await Promise.all([
    lint(
      'import { rmSync } from "node:fs";\nconst options = { maxRetries: 3 };\nrmSync("a", options);',
    ),
    lint(
      'import { rmSync } from "node:fs";\nconst options = { maxRetries: 3 };\nrmSync("a", { ...options, force: true });',
    ),
    lint(
      'import { rmSync } from "node:fs";\nlet options = { maxRetries: 3 };\noptions = {};\nrmSync("a", options);',
    ),
  ]);
  expect({ bound, spread, reassigned }).toEqual({
    bound: [3],
    spread: [3],
    reassigned: [],
  });
});

test("accepts a single try and retry options of other functions", async () => {
  const results = await Promise.all([
    lint(
      'import { rmSync } from "node:fs";\nrmSync("a", { recursive: true, force: true });',
    ),
    lint('import { rmSync } from "node:fs";\nrmSync("a");'),
    lint(
      'import { rmSync } from "node:fs";\nconst { once } = { once: { force: true }, maxRetries: 3 };\nrmSync("a", once);',
    ),
    lint(
      'import { rm } from "./remove";\nrm("a", { maxRetries: 3, retryDelay: 1 });',
    ),
    lint(
      'import { cp } from "node:fs/promises";\ncp("a", "b");\nconnect("a", { maxRetries: 3 });',
    ),
  ]);
  expect(results).toEqual([[], [], [], [], []]);
});
