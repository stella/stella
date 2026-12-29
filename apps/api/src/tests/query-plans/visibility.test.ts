import { describe, expect, test } from "bun:test";
import path from "node:path";

const API_SOURCE = path.resolve(import.meta.dir, "../..");

/**
 * A test that imports nothing else reads plans it wrote out itself: it has no
 * way to reach a database, so no pages to settle.
 */
const WRITTEN_PLAN_IMPORTS: ReadonlySet<string> = new Set([
  "bun:test",
  "./plan-analyzer",
]);
const transpiler = new Bun.Transpiler({ loader: "ts" });
const readsOnlyWrittenPlans = (source: string) =>
  transpiler
    .scanImports(source)
    .every(({ path: imported }) => WRITTEN_PLAN_IMPORTS.has(imported));

/**
 * A heap-fetch count is visibility-map state, so a test asserting one must
 * first establish that every page is all-visible, through the helper that
 * waits for concurrent snapshots and names them when they outlast it.
 */
describe("heap-fetch assertions", () => {
  test("establish all-visible pages through vacuumUntilAllVisible", async () => {
    const asserting: string[] = [];
    const violations: string[] = [];
    for await (const file of new Bun.Glob("**/*.test.ts").scan({
      cwd: API_SOURCE,
    })) {
      const absolute = path.join(API_SOURCE, file);
      if (absolute === import.meta.path) {
        continue;
      }
      const source = await Bun.file(absolute).text();
      if (!source.includes("Heap Fetches") || readsOnlyWrittenPlans(source)) {
        continue;
      }
      asserting.push(file);
      if (!source.includes("vacuumUntilAllVisible(")) {
        violations.push(`${file}: no vacuumUntilAllVisible call`);
      }
      if (/\bVACUUM\b/u.test(source)) {
        violations.push(`${file}: runs VACUUM directly`);
      }
    }
    expect(asserting).toContain(
      "handlers/case-law/decisions/court-vocabulary-plan.postgres.test.ts",
    );
    expect(violations).toEqual([]);
  });

  test("exempt only a test that can reach no database", () => {
    const written = `import { test } from "bun:test";
      import { heapFetches } from "./plan-analyzer";
      test("a", () => heapFetches({}));`;
    expect(readsOnlyWrittenPlans(written)).toBe(true);
    for (const reach of [
      'import { db } from "./fixture"; db();',
      'const { db } = await import("./fixture"); db();',
      'const { db } = require("./fixture"); db();',
    ]) {
      expect(readsOnlyWrittenPlans(`${written}\n${reach}`)).toBe(false);
    }
  });
});
