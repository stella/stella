import { panic } from "better-result";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import manifest from "../package.json" with { type: "json" };
import { copyStylesheets } from "./copy-stylesheets";

const SOURCE_PREFIX = "./src/";
const THEME_EXPORT = manifest.exports["./theme.css"];
if (!THEME_EXPORT.startsWith(SOURCE_PREFIX)) {
  panic(`./theme.css must be exported from ${SOURCE_PREFIX}: ${THEME_EXPORT}`);
}
const THEME = THEME_EXPORT.slice(SOURCE_PREFIX.length);

const root = mkdtempSync(path.join(tmpdir(), "stella-ui-stylesheets-"));
const dist = path.join(root, "dist");

beforeAll(async () => {
  await copyStylesheets(dist);
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

const relativeImports = (css: string): string[] => {
  const stripped = css.replace(/\/\*[\s\S]*?\*\//gu, "");
  const targets: string[] = [];
  for (const match of stripped.matchAll(
    /@import\s+(?:url\(\s*)?["']?(\.{1,2}\/[^"')\s;]+)/gu,
  )) {
    const target = match[1];
    if (target !== undefined) {
      targets.push(target);
    }
  }
  return targets;
};

test("the package build copies the stylesheets", () => {
  const steps = manifest.scripts.build.split("&&").map((step) => step.trim());

  expect(steps).toContain("bun scripts/copy-stylesheets.ts");
});

test("every stylesheet the exported theme reaches is in the build", () => {
  // A Set visits entries added while it is iterated, so this follows imports
  // of imports and stops on a cycle.
  const reached = new Set([THEME]);
  const missing: string[] = [];
  for (const file of reached) {
    const built = path.join(dist, file);
    if (!existsSync(built)) {
      missing.push(file);
      continue;
    }
    for (const target of relativeImports(readFileSync(built, "utf-8"))) {
      reached.add(path.join(path.dirname(file), target));
    }
  }

  expect(missing).toEqual([]);
  expect(reached.size).toBeGreaterThan(1);
});

test("the build carries no fixture stylesheet", () => {
  const built = [...new Bun.Glob("**/*.css").scanSync({ cwd: dist })];

  expect(built).toContain(THEME);
  expect(built.filter((file) => file.includes("fixture"))).toEqual([]);
});
