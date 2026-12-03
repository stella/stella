import { expect, test } from "bun:test";

import { lintSingleRule } from "./lint-single-rule.ts";

const RULE = "touch-target-owner";

test("rejects a coarse-pointer pseudo-element sized or placed by hand", async () => {
  expect(
    await lintSingleRule(
      RULE,
      [
        'const a = "relative pointer-coarse:after:absolute pointer-coarse:after:size-full pointer-coarse:after:min-h-11";',
        'const b = "isolate pointer-coarse:after:inset-x-0 pointer-coarse:after:-z-10";',
        'const c = "relative pointer-coarse:before:-inset-3";',
      ].join("\n"),
    ),
  ).toEqual([1, 2, 3]);
});

test("rejects a pseudo-element pushed past its control for every pointer", async () => {
  expect(
    await lintSingleRule(
      RULE,
      [
        'const a = "after:absolute after:-inset-2 md:after:hidden";',
        'const b = "before:absolute before:-inset-x-2 before:-inset-y-3";',
        `const c = \`relative \${tone} after:-start-1\`;`,
        'const d = "after:absolute after:-inset-8 hover:after:bg-red-500";',
        'const e = "after:absolute after:bg-transparent after:-inset-2";',
        'const f = "after:absolute after:bg-none after:shadow-none after:-inset-8";',
        'const g = "after:absolute after:bg-cover after:border-transparent after:-inset-8";',
      ].join("\n"),
    ),
  ).toEqual([1, 2, 3, 4, 5, 6, 7]);
});

test("accepts the owner's class, a mouse's reach, stretched links and finger-sized controls", async () => {
  expect(
    await lintSingleRule(
      RULE,
      [
        'const a = cn("relative", TOUCH_TARGET_CLASS);',
        'const b = "pointer-fine:after:absolute pointer-fine:after:-inset-x-2";',
        'const c = "after:absolute after:inset-0";',
        'const d = "pointer-coarse:min-h-11 pointer-coarse:gap-2";',
        'const e = "after:bg-info after:absolute after:end-0 after:top-0 after:w-px";',
        'const f = "after:bg-border after:absolute after:inset-x-0 after:-bottom-px after:h-px";',
        'const g = "after:pointer-events-none after:absolute after:-inset-1";',
        'const h = "pointer-coarse:after:pointer-events-none pointer-coarse:after:absolute pointer-coarse:after:-inset-1";',
      ].join("\n"),
    ),
  ).toEqual([]);
});

test("the owner module may spell the reach", async () => {
  expect(
    await lintSingleRule(
      RULE,
      'export const TOUCH_TARGET_CLASS = "pointer-coarse:after:absolute pointer-coarse:after:-inset-0.5";',
      { sourcePath: "packages/ui/src/lib/touch-target.ts" },
    ),
  ).toEqual([]);
});
