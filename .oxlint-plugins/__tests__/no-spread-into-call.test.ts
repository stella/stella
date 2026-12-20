import { expect, test } from "bun:test";

import { lintSingleRule } from "./lint-single-rule.ts";

const DECLARATIONS = `declare const values: number[];
declare const target: number[];
declare const pair: [number, number];
declare const f: (...xs: number[]) => number;
`;

/** The lines the rule reports in each source, after the declarations. */
const lintAll = async (sources: readonly string[]) =>
  await Promise.all(
    sources.map(
      async (source) =>
        await lintSingleRule(
          "no-spread-into-call",
          `${DECLARATIONS}${source}`,
          {
            sourcePath: "module.ts",
          },
        ),
    ),
  );

test("reports a spread of a list whose size it cannot prove", async () => {
  const reported = await lintAll([
    "target.push(...values);",
    "target.unshift(...values);",
    "target.splice(0, 0, ...values);",
    "Math.max(...values);",
    "String.fromCharCode(...values);",
    "f(...values);",
    "new Set(...values);",
    "f(...values.map((x) => x));",
    "f(...pair);",
    "f(...[1, ...values]);",
  ]);
  for (const lines of reported) {
    expect(lines).toEqual([5]);
  }
});

test("reports a list handed to apply", async () => {
  expect(
    await lintAll([
      "f.apply(null, values);",
      "Reflect.apply(f, null, values);",
    ]),
  ).toEqual([[5], [5]]);
});

test("accepts array literals, rest parameters and arguments", async () => {
  const reported = await lintAll([
    "Math.max(...[1, 2, 3]);",
    "f(...[1, ...[2, 3]]);",
    "f.apply(null, [1, 2]);",
    "f.call(null);",
    "const g = (...xs: number[]) => f(...xs);",
    "function h() { return f.apply(null, arguments); }",
  ]);
  for (const lines of reported) {
    expect(lines).toEqual([]);
  }
});

test("a reassigned rest parameter or a local list is unbounded", async () => {
  expect(
    await lintAll([
      "const g = (...xs: number[]) => {\n  xs = values;\n  return f(...xs);\n};",
      "const arguments_ = values;\nf(...arguments_);",
    ]),
  ).toEqual([[7], [6]]);
});
