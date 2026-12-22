import { expect, test } from "bun:test";
import path from "node:path";

import { RTF_CONTROLS } from "@stll/case-law-parsers/rtf-control-vocabulary";
import { type Node, parseSource, walk } from "@stll/scripts/src/syntax-tree";

const OWNER = "packages/case-law-parsers/src/rtf-reader.ts";
const SOURCE_ROOT = path.resolve(import.meta.dir, "../../../../../..");

const readerMarkers = [
  "ansicpg",
  String.raw`\\'`,
  "unicodeFallback",
  'word === "bin"',
] as const;

const looksLikeRtfReader = (source: string): boolean =>
  readerMarkers.filter((marker) => source.includes(marker)).length >= 3;

const CONTROL_PROBES = [
  { text: String.raw`\picw100}{\pich32`, token: String.raw`\picw100` },
  { text: String.raw`{\rtf1\ansi`, token: String.raw`\rtf1` },
  { text: String.raw`{\*\generator`, token: String.raw`\generator` },
  { text: String.raw`\'e8\'92`, token: String.raw`\'e8` },
  { text: String.raw`\u8?\u9?`, token: String.raw`\u8` },
  ...RTF_CONTROLS.filter(
    (control) => control !== "u" && /^[A-Za-z]+$/u.test(control),
  ).map((control) => ({
    text: `\\${control}\\plain`,
    token: `\\${control}`,
  })),
];

const findsRtfControls = (pattern: string, flags: string): boolean => {
  if (!pattern.includes(String.raw`\\`)) {
    return false;
  }
  const expression = new RegExp(pattern, flags.replace(/[gy]/gu, ""));
  return CONTROL_PROBES.some(
    ({ text, token }) =>
      expression.exec(text)?.[0].includes(token) &&
      !expression.test(text.replace(/[A-Za-z0-9]/gu, "@")),
  );
};

const staticPattern = (node: Node | undefined): string | undefined => {
  if (node?.type === "Literal" && typeof node.value === "string") {
    return node.value;
  }
  if (node?.type === "TemplateLiteral" && node.expressions.length === 0) {
    return node.quasis.at(0)?.value.cooked ?? undefined;
  }
  if (
    node?.type === "TaggedTemplateExpression" &&
    node.tag.type === "MemberExpression" &&
    node.tag.object.type === "Identifier" &&
    node.tag.object.name === "String" &&
    node.tag.property.type === "Identifier" &&
    node.tag.property.name === "raw" &&
    !node.tag.computed &&
    node.quasi.expressions.length === 0
  ) {
    return node.quasi.quasis.at(0)?.value.raw;
  }
  return undefined;
};

const residueRegexes = (file: string, source: string): string[] => {
  if (!source.includes(String.raw`\\`)) {
    return [];
  }
  const matches: string[] = [];
  const { program } = parseSource(file, source);
  walk(program, (node) => {
    if (node.type === "Literal" && "regex" in node) {
      const { pattern, flags } = node.regex;
      if (findsRtfControls(pattern, flags)) {
        matches.push(pattern);
      }
      return;
    }
    if (
      (node.type !== "CallExpression" && node.type !== "NewExpression") ||
      node.callee.type !== "Identifier" ||
      node.callee.name !== "RegExp"
    ) {
      return;
    }
    const [argument, flags] = node.arguments;
    const pattern = staticPattern(argument);
    if (
      pattern !== undefined &&
      findsRtfControls(pattern, staticPattern(flags) ?? "")
    ) {
      matches.push(pattern);
    }
  });
  return matches;
};

test("the census recognizes a second RTF reader and residue regex", () => {
  const syntheticSecondReader = [
    'const page = "ansicpg";',
    String.raw`const hex = "\\'";`,
    "let unicodeFallback = 1;",
    'if (word === "bin") return;',
  ].join("\n");
  expect(looksLikeRtfReader(syntheticSecondReader)).toBe(true);
  expect(
    residueRegexes(
      "reader.ts",
      String.raw`const scan = /\\[A-Za-z]+\s*\\[A-Za-z]+/gu;`,
    ),
  ).toHaveLength(1);
  expect(
    residueRegexes(
      "reader.ts",
      String.raw`const scan = new RegExp("\\\\pard\\\\plain", "u");`,
    ),
  ).toHaveLength(1);
  expect(
    residueRegexes(
      "reader.ts",
      `const scan = new RegExp(String.raw\`${String.raw`\\pard\\plain`}\`, "u");`,
    ),
  ).toHaveLength(1);
  expect(
    residueRegexes("reader.ts", String.raw`const path = /^[A-Za-z]:\\/u;`),
  ).toEqual([]);
  expect(
    residueRegexes(
      "reader.ts",
      String.raw`const escape = /[\\]/u; const token = /\S+|\\./u;`,
    ),
  ).toEqual([]);
});

test("RTF decoding and residue detection remain confined to their owner", async () => {
  const readers: string[] = [];
  const otherDetectors: string[] = [];
  for (const pattern of [
    "apps/api/src/**/*.ts",
    "packages/case-law-parsers/src/**/*.ts",
    "packages/case-law-ingestion-core/src/**/*.ts",
  ]) {
    const glob = new Bun.Glob(pattern);
    for await (const file of glob.scan({ cwd: SOURCE_ROOT })) {
      if (file.endsWith(".test.ts")) {
        continue;
      }
      const source = await Bun.file(path.join(SOURCE_ROOT, file)).text();
      if (looksLikeRtfReader(source)) {
        readers.push(file);
      }
      if (file !== OWNER) {
        for (const expression of residueRegexes(file, source)) {
          otherDetectors.push(`${file}: ${expression}`);
        }
      }
    }
  }

  expect(readers).toEqual([OWNER]);
  // OFD glyph names can encode a character as a backslash and four hex digits.
  // The file scanner flags linked objects in raw RTF before decoding.
  expect(otherDetectors.toSorted()).toEqual([
    String.raw`apps/api/src/lib/file-scan/signatures.ts: \\objlink`,
    String.raw`apps/api/src/lib/files/ofd-document.ts: \\([\da-f]{4})`,
  ]);
});
