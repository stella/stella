import { describe, expect, test } from "bun:test";

import { lintSingleRule } from "./lint-single-rule";

const IMPORTS = [
  'import fs, { readFileSync } from "node:fs";',
  'import { readFile } from "node:fs/promises";',
  'import path from "node:path";',
  'import assert from "node:assert";',
  'import { parseSource } from "@stll/scripts/src/syntax-tree";',
  'import { REPO_ROOT } from "./root";',
];

/** The reported lines, counted from the first line after the imports. */
const reported = async (lines: readonly string[]) =>
  (
    await lintSingleRule(
      "no-source-text-assertion",
      [...IMPORTS, ...lines].join("\n"),
    )
  ).map((line) => line - IMPORTS.length);

const SEARCH = 'expect(source).toContain("remove(");';

describe("reads that name one source file", () => {
  test.each([
    'const source = readFileSync("src/delete.ts", "utf-8");',
    'const source = fs.readFileSync(path.join(import.meta.dir, "delete.ts"), "utf-8");',
    'const source = await readFile(new URL("delete.ts", import.meta.url), "utf-8");',
    'const source = await fs.promises.readFile(path.join(REPO_ROOT, "delete.tsx"), "utf-8");',
    'const source = await Bun.file(new URL("delete.js", import.meta.url)).text();',
    `const source = await Bun.file(\`\${import.meta.dir}/bulk/delete.ts\`).text();`,
    'const source = readFileSync(path.resolve(process.cwd(), "src-tauri/src/lib.rs")).toString();',
    'import source from "./delete.ts" with { type: "text" };',
    'const [source] = await Promise.all([Bun.file("delete.ts").text()]);',
    'const { source } = { source: readFileSync("delete.ts", "utf-8") };',
  ])("reports %s", async (read) => {
    expect(await reported([read, SEARCH])).toEqual([1]);
  });

  test("reports a read assigned in a hook", async () => {
    expect(
      await reported([
        "let source;",
        'beforeAll(async () => { source = await Bun.file("delete.ts").text(); });',
        SEARCH,
      ]),
    ).toEqual([2]);
  });

  test("reports the helper call that names the file, once per call", async () => {
    expect(
      await reported([
        "const read = (name) => {",
        '  const file = path.join(REPO_ROOT, "src", name);',
        '  return readFileSync(file, "utf-8");',
        "};",
        'const source = read("delete.ts");',
        SEARCH,
        'expect(source).not.toContain("purge(");',
        'expect(read("other.ts")).toMatch(/remove/u);',
      ]),
    ).toEqual([5, 8]);
  });
});

describe("assertions on the text", () => {
  test.each([
    "expect(source).toMatch(/remove/u);",
    'expect(source.indexOf("lock(")).toBeLessThan(9);',
    'expect(source.includes("lock(")).toBe(true);',
    "expect(/remove/u.test(source)).toBe(true);",
    "expect([...source.matchAll(/remove/gu)]).toHaveLength(2);",
    'expect(source.slice(source.indexOf("a"))).toEqual("b");',
    'expect(["a", "b"].filter((name) => !source.includes(name))).toEqual([]);',
    'expect(3).toBeLessThan(source.indexOf("lock("));',
    'for (const line of source.split("\\n")) { expect(line).not.toBe("x"); }',
    'source.split("\\n").forEach((line) => { expect(line).not.toBe("x"); });',
    'const check = (text) => { expect(text).toContain("a"); }; check(source);',
    'const body = (text) => text.slice(4); expect(body(source)).toBe("a");',
    'let rest = source; rest = rest.slice(1); expect(rest).toContain("a");',
    "assert.match(source, /remove/u);",
    'assert(source.includes("remove("));',
  ])("reports %s", async (assertion) => {
    expect(
      await reported([
        'const source = readFileSync("delete.ts", "utf-8");',
        assertion,
      ]),
    ).toEqual([1]);
  });
});

test("a file name from a directory, a list or the test's own output is no finding", async () => {
  expect(
    await reported([
      'for (const file of new Glob("src/**/*.ts").scanSync(REPO_ROOT)) {',
      '  expect(readFileSync(path.join(REPO_ROOT, file), "utf-8")).not.toContain("a");',
      "}",
      "const visit = (dir) => readdirSync(dir).flatMap((entry) => visit(path.join(dir, entry)));",
      'for (const file of visit("src")) {',
      '  expect(readFileSync(file, "utf-8").includes("a")).toBe(false);',
      "}",
      "const output = mkdtempSync(tmpdir());",
      'expect(readFileSync(path.join(output, "generated.ts"), "utf-8")).toContain("a");',
      'expect(readFileSync("/tmp/output.ts", "utf-8")).toContain("a");',
    ]),
  ).toEqual([]);
});

test.each([
  [
    "a file in each folder a directory listing gives",
    [
      'for (const pkg of readdirSync(path.join(REPO_ROOT, "packages"))) {',
      '  expect(readFileSync(path.join(REPO_ROOT, "packages", pkg, "src/index.ts"), "utf-8")).toContain("a");',
      "}",
    ],
  ],
  [
    "a partly computed file name",
    [
      'test.each(["a", "b"])("%s", (name) => {',
      `  expect(readFileSync(path.join(REPO_ROOT, \`src/prefix-\${name}.ts\`), "utf-8")).toContain("a");`,
      "});",
    ],
  ],
  [
    "a folder worked out from the loop's item",
    [
      "for (const entry of entries) {",
      "  const { name } = entry;",
      "  const folder = name.toLowerCase();",
      '  expect(readFileSync(new URL("../" + folder + "/index.ts", import.meta.url), "utf-8")).toContain("a");',
      "}",
    ],
  ],
  [
    "a file name taken from a worklist",
    [
      'const pending = ["plan"];',
      "while (pending.length > 0) {",
      '  const name = pending.pop() ?? "";',
      `  expect(readFileSync(path.join(REPO_ROOT, \`\${name}.ts\`), "utf-8")).toContain("a");`,
      "}",
    ],
  ],
  [
    "a helper that a loop calls with its item",
    [
      "const routes = (domain) => {",
      '  const source = readFileSync(path.join(REPO_ROOT, domain, "routes.ts"), "utf-8");',
      '  expect(source).toContain("a");',
      "};",
      "for (const domain of domains) { routes(domain); }",
    ],
  ],
  [
    "a helper that is itself the callback",
    [
      "const readIndex = (pkg) =>",
      '  readFileSync(path.join(REPO_ROOT, pkg, "index.ts"), "utf-8").includes("a");',
      "expect(packages.filter(readIndex)).toEqual([]);",
    ],
  ],
])("%s is no finding", async (_, lines) => {
  expect(await reported(lines)).toEqual([]);
});

test.each([
  [
    "a constant folder",
    [
      'const pkg = "billing";',
      'expect(readFileSync(path.join(REPO_ROOT, "packages", pkg, "src/index.ts"), "utf-8")).toContain("a");',
    ],
    [2],
  ],
  [
    "a folder looked up by a fixed key",
    [
      'const FOLDERS = { billing: "packages/billing" };',
      'expect(readFileSync(path.join(REPO_ROOT, FOLDERS.billing, "index.ts"), "utf-8")).toContain("a");',
    ],
    [2],
  ],
  [
    "a file name with an imported constant in it",
    [
      'import { NAME } from "./names";',
      `expect(readFileSync(\`\${REPO_ROOT}/src/prefix-\${NAME}.ts\`, "utf-8")).toContain("a");`,
      `expect(readFileSync(path.join(REPO_ROOT, \`\${NAME}.ts\`), "utf-8")).toContain("a");`,
    ],
    [2, 3],
  ],
  [
    "a folder every call of the helper spells out",
    [
      "const routes = (domain) => {",
      '  const source = readFileSync(path.join(REPO_ROOT, domain, "routes.ts"), "utf-8");',
      '  expect(source).toContain("a");',
      "};",
      'routes("billing");',
    ],
    [2],
  ],
  [
    "a constant given to a helper inside a loop",
    [
      'const read = (pkg) => readFileSync(path.join(REPO_ROOT, pkg, "index.ts"), "utf-8");',
      "for (const word of words) {",
      '  expect(read("billing")).toContain(word);',
      "}",
    ],
    [3],
  ],
])("%s is a finding", async (_, lines, expected) => {
  expect(await reported(lines)).toEqual(expected);
});

test("parser input, whole-file equality and other kinds of file are no finding", async () => {
  expect(
    await reported([
      'const source = readFileSync("delete.ts", "utf-8");',
      'expect(parseSource("delete.ts", source).errors).toEqual([]);',
      "expect(source).toBe(render());",
      "expect(render()).toEqual(source);",
      'expect(readFileSync("schema.sql", "utf-8")).toContain("a");',
      'expect(readFileSync("package.json", "utf-8")).toContain("a");',
      'expect(readFileSync("index.html", "utf-8")).toContain("a");',
      'expect(readFileSync("__fixtures__/input.ts", "utf-8")).toContain("a");',
      'expect(readFileSync("catalog.gen.ts", "utf-8")).toContain("a");',
    ]),
  ).toEqual([]);
});

test("a detector the file also runs on other text is no finding, a private slicer is", async () => {
  expect(
    await reported([
      'const source = readFileSync("delete.ts", "utf-8");',
      "const offends = (text) => /eval/u.test(text);",
      "expect(offends(source)).toBe(false);",
      'expect(offends("eval(input)")).toBe(true);',
      'const body = (text) => text.slice(text.indexOf("{"));',
      'expect(body(readFileSync("purge.ts", "utf-8"))).toContain("lock(");',
      "expect(body(source)).toBeString();",
    ]),
  ).toEqual([1, 6]);
});
