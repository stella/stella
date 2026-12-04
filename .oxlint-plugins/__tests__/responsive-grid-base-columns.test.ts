import { expect, test } from "bun:test";

import { lintSingleRule } from "./lint-single-rule.ts";

const RULE = "responsive-grid-base-columns";

test("rejects a grid whose columns start at a screen breakpoint", async () => {
  expect(
    await lintSingleRule(
      RULE,
      'const view = <div className="grid gap-3 md:grid-cols-3" />;',
      { sourcePath: "source.tsx" },
    ),
  ).toEqual([1]);
});

test("rejects a subgrid that starts at a breakpoint", async () => {
  expect(
    await lintSingleRule(
      RULE,
      'const SECTION = "col-span-full grid auto-rows-min gap-3 md:grid-cols-subgrid";',
    ),
  ).toEqual([1]);
});

test("rejects container-query, arbitrary and important column templates", async () => {
  expect(
    await lintSingleRule(
      RULE,
      [
        'const a = "grid gap-4 @md:grid-cols-2";',
        'const b = "grid sm:grid-cols-[minmax(0,1fr)_auto] lg:grid-cols-3";',
        'const c = "grid md:[grid-template-columns:1fr_2fr]";',
        'const d = "!grid min-[40rem]:!grid-cols-2";',
        'const e = "inline-grid md:![grid-template-columns:1fr_2fr]";',
      ].join("\n"),
    ),
  ).toEqual([1, 2, 3, 4, 5]);
});

test("rejects a breakpoint grid whose other templates are not narrow bases", async () => {
  expect(
    await lintSingleRule(
      RULE,
      [
        'const a = "grid md:grid-cols-2 hover:grid-cols-1";',
        'const b = "grid md:hover:grid-cols-2";',
        'const c = "grid dark:grid-cols-1 lg:grid-cols-3";',
      ].join("\n"),
    ),
  ).toEqual([1, 2, 3]);
});

test("reads interpolations as opaque, not as separators", async () => {
  expect(
    await lintSingleRule(
      RULE,
      [
        `const a = \`grid\${suffix} md:grid-cols-2\`;`,
        `const b = \`grid grid-cols-1\${suffix} md:grid-cols-2\`;`,
      ].join("\n"),
    ),
  ).toEqual([2]);
});

test("reads only the utility, not a bracket inside a variant", async () => {
  expect(
    await lintSingleRule(
      RULE,
      'const a = "grid md:supports-[grid-template-columns:subgrid]:block";',
    ),
  ).toEqual([]);
});

test("rejects breakpoint-only columns in template chunks", async () => {
  expect(
    await lintSingleRule(
      RULE,
      `const classes = \`grid gap-3 \${extra} md:grid-cols-2\`;`,
    ),
  ).toEqual([1]);
});

test("accepts a grid that names its narrow columns", async () => {
  expect(
    await lintSingleRule(
      RULE,
      [
        'const a = "grid grid-cols-1 gap-3 md:grid-cols-3";',
        'const b = "grid grid-cols-[1rem_minmax(0,1fr)] sm:grid-cols-3";',
        'const c = "grid [grid-template-columns:1fr] md:grid-cols-2";',
        'const d = "grid max-lg:grid-cols-1 lg:grid-cols-2";',
        'const e = "grid @max-md:grid-cols-1 @md:grid-cols-2";',
      ].join("\n"),
    ),
  ).toEqual([]);
});

test("accepts grids without responsive columns and non-grids", async () => {
  expect(
    await lintSingleRule(
      RULE,
      [
        'const a = "grid gap-1.5";',
        'const b = "md:grid md:grid-cols-2";',
        'const c = "flex gap-2 md:grid-cols-2";',
        'const mode = "grid";',
        'const d = "grid group-data-[wide]:grid-cols-2";',
      ].join("\n"),
    ),
  ).toEqual([]);
});
