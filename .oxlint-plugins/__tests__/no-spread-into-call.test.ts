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

test("accepts a const of this module bound once to an as const literal", async () => {
  const reported = await lintAll([
    "const SIZES = [1, 2, 3] as const;\nf(...SIZES);",
    "const SIZES = [1, 2] as const satisfies readonly number[];\nf(...SIZES);",
    "const A = [1] as const;\nconst B = [...A, 2] as const;\nf(...B);",
    "export const SIZES = [1, 2] as const;\nf(...SIZES);",
  ]);
  for (const lines of reported) {
    expect(lines).toEqual([]);
  }
});

test("every other const list is unbounded", async () => {
  expect(
    await lintAll([
      // A plain array can grow.
      "const SIZES = [1, 2];\nf(...SIZES);",
      // `satisfies` alone leaves the binding mutable.
      "const SIZES = [1, 2] satisfies readonly number[];\nf(...SIZES);",
      "let SIZES = [1, 2] as const;\nf(...SIZES);",
      "const SIZES = [1] as const;\nSIZES = values;\nf(...SIZES);",
      // An alias is not the literal.
      "const A = [1, 2] as const;\nconst B = A;\nf(...B);",
      'import { SIZES } from "./sizes";\nf(...SIZES);',
      // The literal's own spread is checked too.
      "const SIZES = [...values] as const;\nf(...SIZES);",
      "const [SIZES] = [[1, 2]] as const;\nf(...SIZES);",
      // The binding is resolved where the spread is written.
      "const SIZES = [1] as const;\nconst g = () => {\n  const SIZES = [...values] as const;\n  return f(...SIZES);\n};",
      // Two literals spreading each other end the walk, unproven.
      "const A = [...B] as const;\nconst B = [...A] as const;\nf(...A);",
    ]),
  ).toEqual([[6], [6], [6], [7], [7], [6], [6], [6], [8], [7]]);
});

test("a reassigned rest parameter or a local list is unbounded", async () => {
  expect(
    await lintAll([
      "const g = (...xs: number[]) => {\n  xs = values;\n  return f(...xs);\n};",
      "const arguments_ = values;\nf(...arguments_);",
    ]),
  ).toEqual([[7], [6]]);
});

test("only direct, unmodified rest parameters forward a call", async () => {
  const cases = [
    "function g([...xs]: number[]) { return f(...xs); }",
    ...[
      "xs.length = 99",
      "xs.push(1)",
      "xs.splice(0, 0, 1)",
      "xs[10] = 2",
      "xs['push'](1)",
    ].map(
      (write) => `function g(...xs: number[]) { ${write}; return f(...xs); }`,
    ),
  ];
  expect(await lintAll(cases)).toEqual(cases.map(() => [5]));
  expect(
    await lintSingleRule(
      "no-spread-into-call",
      "function g(arguments) { return f(...arguments); }",
      { sourcePath: "script.cjs" },
    ),
  ).toEqual([1]);
});

test("resolves static apply keys and the global Reflect receiver", async () => {
  expect(
    await lintAll([
      'Math.max["apply"](null, values);',
      "globalThis.Reflect.apply(f, [], values);",
      "const Reflect = Math.max; Reflect.apply(null, values);",
      "const globalThis = custom; globalThis.Reflect.apply(null, values);",
      "Math.max.apply(...[null, values]);",
      "Math.max.apply(null, null);",
      "Math.max.apply(null, undefined);",
      "function g(undefined: number[]) { f.apply(null, undefined); }",
      "f(...([1, 2] as const));",
      "f(...([1, 2] satisfies number[]));",
      "f(...(values as readonly number[]));",
    ]),
  ).toEqual([[5], [5], [5], [5], [5], [], [], [5], [], [], [5]]);
});
