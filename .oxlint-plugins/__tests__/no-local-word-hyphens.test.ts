import { describe, expect, test } from "bun:test";

import { lintSingleRule } from "./lint-single-rule.ts";

const lint = async (
  source: string,
  sourcePath = "packages/case-law-parsers/src/reader.ts",
) =>
  await lintSingleRule("no-local-word-hyphens", source, {
    sourcePath,
    cwd: "scratch",
  });

describe.serial("Word's hyphen codes outside their owner", () => {
  test("reports every spelling of a code or of the hyphen alone", async () => {
    const cases = [
      String.raw`const code = "\u001e";`,
      String.raw`const code = "\u001F";`,
      String.raw`const code = "a\x1fb";`,
      String.raw`const code = "\u{1e}";`,
      `const code = \`x\\u001e\${y}\`;`,
      String.raw`const pattern = /[\u001e\u001f]/gu;`,
      String.raw`const pattern = /\x1F/u;`,
      String.raw`const pattern = /\u{1f}/u;`,
      "const code = String.fromCodePoint(0x1e);",
      "const code = String.fromCharCode(31);",
      "const code = String.fromCodePoint(30);",
      "const hyphen = String.fromCodePoint(0x2011);",
      String.raw`const pattern = new RegExp("\\u001e", "gu");`,
      String.raw`const pattern = RegExp("[\\x1e\\x1f]", "u");`,
      String.raw`const pattern = /\u2011/gu;`,
      String.raw`const pattern = /\\\x1f/u;`,
      String.raw`const hyphen = "\u2011";`,
      "const hyphen = `‑`;",
      'const hyphen = "‑";',
    ];
    const results = await Promise.all(cases.map(async (body) => lint(body)));
    expect(results).toEqual(cases.map(() => [1]));
  });

  test("accepts the owner's names, other dashes and numbers", async () => {
    const results = await Promise.all([
      lint(
        'import { normalizeWordHyphens, WORD_NON_BREAKING_HYPHEN } from "@stll/legal-ast/word-hyphens";\nexport const read = (text: string) => [normalizeWordHyphens(text), WORD_NON_BREAKING_HYPHEN];',
      ),
      lint('const dashes = "[-‐‑‒–—]";'),
      lint(String.raw`const pattern = /[-\u2011\u2013]/u;`),
      lint("const isGzip = (bytes: Uint8Array) => bytes[0] === 0x1f;"),
      lint("const dash = String.fromCodePoint(0x2d);"),
      lint(String.raw`const escapedBackslash = /\\x1e/u;`),
      lint(String.raw`const prose = "a \\u001e in documentation";`),
      lint("const fixture = String.raw`\\u001e`;"),
      lint(
        "const String = { fromCodePoint: (code: number) => code };\nString.fromCodePoint(0x1e);",
      ),
    ]);
    expect(results).toEqual([[], [], [], [], [], [], [], [], []]);
  });

  test("leaves tests alone", async () => {
    expect(
      await lint(
        String.raw`const code = "\u001e";`,
        "packages/case-law-parsers/src/reader.test.ts",
      ),
    ).toEqual([]);
  });
});
