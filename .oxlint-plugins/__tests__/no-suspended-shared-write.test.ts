import { expect, test } from "bun:test";

import { lintSingleRule } from "./lint-single-rule";

const RULE = "no-suspended-shared-write";

test("reports each captured read and suspended write once", async () => {
  expect(
    await lintSingleRule(
      RULE,
      [
        "let count = 0;",
        "let entry: string | undefined;",
        "async function run() {",
        "  count += await first() + await second();",
        "  count = await advance(count);",
        "  entry ??= await load();",
        "}",
        "function* add() { count += yield 1; }",
      ].join("\n"),
    ),
  ).toEqual([4, 5, 6, 8]);
});

test("separates local state, late reads, callbacks and mutually exclusive branches", async () => {
  expect(
    await lintSingleRule(
      RULE,
      [
        "let count = 0;",
        "async function run(ready: boolean) {",
        "  let local = 0;",
        "  local += await first();",
        "  count = (await first()) + count;",
        "  count = ready ? count : await second();",
        "  count = await later(() => count);",
        "  { let count = 1; count += await first(); }",
        "}",
      ].join("\n"),
    ),
  ).toEqual([]);
});
