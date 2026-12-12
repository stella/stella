import { describe, expect, test } from "bun:test";

import { runSingleRule } from "./lint-single-rule.ts";

const rule = "no-repeated-glob-construction";
const sourcePath = "scripts/document-identity-guard.ts";

describe("no-repeated-glob-construction", () => {
  test("flags static Bun.Glob constructed inside nested loops and array callbacks", async () => {
    const source = [
      'const PATTERN = "**/*.ts";',
      "export const scan = (dirs: readonly string[]) => {",
      "  for (const dir of dirs) {",
      '    for (const f of new Bun.Glob("**/*.ts").scanSync(dir)) {',
      "      void f;",
      "    }",
      "  }",
      "  return dirs.flatMap((dir) => [...new Bun.Glob(PATTERN).scanSync(dir)]);",
      "};",
    ].join("\n");

    const result = await runSingleRule(rule, source, { sourcePath });
    expect(result.lines).toEqual([4, 8]);
  });

  test("allows hoisted glob, single-loop iterable, dynamic pattern, and shadowed Bun", async () => {
    const source = [
      'const MATCHER = new Bun.Glob("**/*.ts");',
      "export const scan = (dir: string, patterns: readonly string[]) => {",
      '  for (const f of new Bun.Glob("**/*.ts").scanSync(dir)) {',
      "    void f;",
      "  }",
      "  const built = patterns.map((p) => new Bun.Glob(p));",
      "  const dynamic = patterns.map((p) => new Bun.Glob(`$" +
        "{p}/**/*.ts`));",
      "  return [MATCHER, built, dynamic];",
      "};",
      "export const shadowed = (dirs: readonly string[]) => {",
      "  const Bun = { Glob: class { constructor(_p: string) {} } };",
      '  return dirs.map(() => new Bun.Glob("**/*.ts"));',
      "};",
    ].join("\n");

    const result = await runSingleRule(rule, source, { sourcePath });
    expect(result.lines).toEqual([]);
  });
});
