import { expect, test } from "bun:test";

import { expectEquivalentFix, runFixerModule } from "./fixer-runtime.ts";
import { lintSingleRule, runSingleRule } from "./lint-single-rule.ts";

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

test("only a proxy apply trap receives the original argument list", async () => {
  expect(
    await lintAll([
      "new Proxy(f, { apply(target, receiver, args) { return Reflect.apply(target, receiver, args); } });",
      "new Proxy(f, { apply: (target, receiver, args) => Reflect.apply(target, receiver, args) });",
      "const handler = { apply(target, receiver, args) { return Reflect.apply(target, receiver, args); } };",
      "new Proxy(f, { apply(target, receiver, args) { args = values; return Reflect.apply(target, receiver, args); } });",
      "new Proxy(f, { apply(target, receiver, args) { return Reflect.apply(target, receiver, values); } });",
      "const forward = (...args: number[]) => f(...args.map(Math.abs));",
      "const forward = (...args: number[]) => f(...args.flatMap(() => values));",
      "const forward = (args: number[]) => f(...args.map(Math.abs));",
    ]),
  ).toEqual([[], [], [5], [5], [5], [], [5], [5]]);
});

const fixSource = async (source: string, sourcePath: string) =>
  await runSingleRule("no-spread-into-call", source, { sourcePath, fix: true });

test("private workspaces use the shared operations and reach a fixed point", async () => {
  const header = 'import { values } from "./source";\n';
  for (const [source, helper, expected] of [
    [
      "const target: number[] = []; target.push(...values);",
      "pushEach",
      "const target: number[] = []; pushEach(target, values);",
    ],
    [
      "const render = () => Math.min(...values); render();",
      "minOf",
      "const render = () => minOf(values); render();",
    ],
    ["Math.min(...values);", "minOf", "minOf(values);"],
    ["Math.max(...values);", "maxOf", "maxOf(values);"],
  ] as const) {
    const file = "apps/api/src/example.ts";
    const fixed = await fixSource(header + source, file);
    expect(fixed).toEqual({
      lines: [],
      source: `import { ${helper} } from "@stll/collections";\n${header}${expected}`,
    });
    expect(await fixSource(fixed.source, file)).toEqual(fixed);
  }
});

test("published workspaces and install-free scripts iterate without private imports", async () => {
  for (const file of ["packages/ui/src/example.ts", "scripts/example.ts"]) {
    const fixed = await fixSource(
      "const list = [1]; list.push(...list);",
      file,
    );
    expect(fixed).toEqual({
      lines: [],
      source:
        "const list = [1]; for (const appendedItem of [...(list)]) { list.push(appendedItem); }",
    });
  }
});

test("uncertain receivers and observable push results stay for review", async () => {
  for (const call of [
    "target.push(...values);",
    "const list = []; list.push(...values);",
    "const list = []; const length = list.push(...values);",
    "const Math = custom; Math.max(...values);",
    "const maxOf = custom; Math.max(...values);",
    "const minOf = custom; Math.min(...values);",
    "const pushEach = custom; const list = [1]; list.push(...values);",
    "const list = []; list.push(.../* keep */ values);",
    "const list = []; list?.push(...values);",
  ]) {
    const source = `import { values } from "./source";\n${call}`;
    expect(await fixSource(source, "apps/api/src/example.ts")).toEqual({
      lines: [2],
      source,
    });
  }
});

test("script fixes preserve bootstrap imports and use installed workspace dependencies", async () => {
  const local =
    'import { readFile } from "node:fs/promises";\nconst output = []; output.push(...values);';
  const installed =
    'import { Result } from "better-result";\nMath.max(...values);';
  const file = "scripts/example.ts";
  const standalone = await fixSource(local, file);
  expect(standalone.lines).toEqual([]);
  expect(standalone.source).not.toContain("@stll/collections");
  expect(await fixSource(installed, file)).toEqual({
    lines: [],
    source:
      'import { maxOf } from "@stll/collections";\nimport { Result } from "better-result";\nmaxOf(values);',
  });
});

test("mapped forwarding loses its bound when the source has writes", async () => {
  expect(
    await lintAll([
      "const fwd = (...args: number[]) => { args[99] = 3; return f(...args.map(Math.abs)); };",
      "new Proxy(f, { apply(target, receiver, args) { args.length = 99; return Reflect.apply(target, receiver, args); } });",
      "f.apply(null, values, extra);",
    ]),
  ).toEqual([[5], [5], [5]]);
});

test("the automatic append requires the variable itself to hold the literal", async () => {
  for (const file of ["apps/api/src/example.ts", "scripts/example.ts"]) {
    for (const binding of [
      "const [sink] = [{ push(...args) { observe(args); } }];",
      "const [{ sink }] = [{ sink: custom }];",
      "const [sink = custom] = [];",
    ]) {
      const source = `import { values } from "./source";\n${binding} sink.push(...values);`;
      expect(await fixSource(source, file)).toEqual({ lines: [2], source });
    }
  }
});

test("serialized callbacks keep their diagnostic without acquiring module imports", async () => {
  for (const call of [
    "row.evaluate(() => { const rects = [0]; rects.push(...values); });",
    "page.evaluateHandle(() => Math.max(...values));",
    "page.addInitScript(() => Math.min(...values));",
    "locator.evaluateAll(xs => xs.map(x => Math.max(...x)));",
    "page.waitForFunction(() => Math.max(...values));",
    "const render = () => Math.min(...values); page.evaluate(render);",
    "function worker() { return Math.min(...values); } new Blob([worker.toString()]);",
    "export const pageScript = () => { const out = [0]; out.push(...values); };",
    "chrome.scripting.executeScript({ func: () => Math.max(...values) });",
  ]) {
    const source = `import { values } from "./source";\n${call}`;
    expect(await fixSource(source, "apps/web/src/example.ts")).toEqual({
      lines: [2],
      source,
    });
  }
});

test("an existing loop binding keeps the standalone append diagnostic", async () => {
  const source =
    "const appendedItem = 1; const target = [appendedItem]; target.push(...values);";
  expect(await fixSource(source, "scripts/example.ts")).toEqual({
    source,
    lines: [1],
  });
});

test("retains the observable return value of push", async () => {
  const source = [
    "const target = [0];",
    "const values = Array.of(1, 2);",
    "const length = target.push(...values);",
    "export default { length, target };",
  ].join("\n");
  const result = await fixSource(source, "scripts/example.ts");
  expect(result).toEqual({ source, lines: [3] });
  expect(await runFixerModule(result.source)).toEqual({
    length: 3,
    target: [0, 1, 2],
  });
});

test.each(["apps/api/src/example.ts", "scripts/example.ts"])(
  "emitted appends finish reading the target before writing to it in %s",
  async (sourcePath) => {
    await expectEquivalentFix("no-spread-into-call", {
      source: [
        'import { Buffer } from "node:buffer";',
        "const target = [1, 2];",
        "function* sizes() { yield target.length; yield target.length; }",
        "target.push(...sizes());",
        "export default target;",
      ].join("\n"),
      expected: [1, 2, 2, 2],
      options: { sourcePath },
    });
  },
);

test.each(["min", "max"])(
  "emitted %s preserves empty inputs, signed zero and NaN",
  async (method) => {
    await expectEquivalentFix("no-spread-into-call", {
      source: [
        'import { Buffer } from "node:buffer";',
        "const results = [];",
        "for (const values of [[], [0, -0], [1, NaN, 2], [-3, 5, 1]]) {",
        `  const value = Math.${method}(...values);`,
        "  results.push(Object.is(value, -0) ? '-0' : String(value));",
        "}",
        "export default results;",
      ].join("\n"),
      expected:
        method === "min"
          ? ["Infinity", "-0", "NaN", "-3"]
          : ["-Infinity", "0", "NaN", "5"],
      options: { sourcePath: "apps/api/src/example.ts" },
    });
  },
);
