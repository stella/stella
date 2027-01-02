import { Result } from "better-result";
import { expect, test } from "bun:test";

import * as documentAst from "../../packages/legal-ast/src/document-ast.ts";
import type { Block } from "../../packages/legal-ast/src/document-ast.ts";
import * as inline from "../../packages/legal-ast/src/inline.ts";
import type { Inline } from "../../packages/legal-ast/src/inline.ts";
import * as textGap from "../../packages/legal-ast/src/text-gap.ts";
import { RAW_PROJECTIONS } from "../no-parser-inline-flatten.ts";
import { lintSingleRule } from "./lint-single-rule.ts";

test("parser text projections cannot read inline leaves instead of the owner", async () => {
  expect(
    await lintSingleRule(
      "no-parser-inline-flatten",
      [
        'import type { Inline as Node } from "@stll/legal-ast/inline";',
        "const flatten = (inlines: readonly Node[]): string => {",
        '  let out = "";',
        "  for (const node of inlines) {",
        '    if (node.type === "text") out += node.text;',
        '    else if ("children" in node) out += flatten(node.children);',
        "  }",
        "  return out;",
        "};",
        'const mapped = (nodes: Node[]): string[] => nodes.filter((node) => node.type === "text").map(({ text }) => text);',
        'function declared(nodes: Node[]): string { return nodes.map((node) => node.type === "text" ? node["text"] : "").join(""); }',
      ].join("\n"),
    ),
  ).toEqual([5, 10, 11]);
});

test("parser projections delegate while inline transformations and source text stay available", async () => {
  expect(
    await lintSingleRule(
      "no-parser-inline-flatten",
      [
        'import type { Inline } from "@stll/legal-ast/inline";',
        'import { flattenInlineText } from "@stll/legal-ast/inline";',
        'import { plainTextOf } from "@stll/legal-ast/document-ast";',
        "const canonical = (nodes: readonly Inline[]): string => flattenInlineText(nodes);",
        "const rendered = (nodes: readonly Inline[]): string => plainTextOf(nodes);",
        'const transform = (nodes: Inline[]): Inline[] => nodes.map((node) => node.type === "text" ? { type: "text", text: node.text.trim() } : node);',
        "const xmlText = (node: XmlNode): string => node.text;",
      ].join("\n"),
    ),
  ).toEqual([]);
});

test("a projection's own source nodes keep their text reads", async () => {
  expect(
    await lintSingleRule(
      "no-parser-inline-flatten",
      [
        'import type { Inline } from "@stll/legal-ast/inline";',
        'import { flattenInlineText } from "@stll/legal-ast/inline";',
        "const caption = (inlines: readonly Inline[], source: XmlNode): string =>",
        "  source.text + flattenInlineText(inlines);",
        "const cells = (inlines: Inline[], rows: XmlNode[]): string[] =>",
        "  rows.map((row) => row.text).concat(flattenInlineText(inlines));",
        "const leak = (inlines: Inline[], rows: XmlNode[]): string[] =>",
        '  [...rows.map(({ text }) => text), ...inlines.map((node) => node.type === "text" ? node.text : "")];',
      ].join("\n"),
    ),
  ).toEqual([8]);
});

test("corpus delivery reads through the projection owner", async () => {
  expect(
    await lintSingleRule(
      "no-parser-inline-flatten",
      [
        'import {plainTextOf as render} from "@stll/legal-ast/document-ast";',
        "const value = block.plainText;",
        "const {plainText: text} = heading;",
        'const lookup = block["plainText"];',
        "const served = lawBlockText(block).text;",
      ].join("\n"),
      { ruleOptions: { delivery: true } },
    ),
  ).toEqual([1, 2, 3, 4]);
});

test("delivery distinguishes namespace projections from local methods and text length", async () => {
  expect(
    await lintSingleRule(
      "no-parser-inline-flatten",
      [
        'import * as ast from "@stll/legal-ast/document-ast";',
        'import * as inline from "@stll/legal-ast/inline";',
        "const raw = ast.plainTextOf(nodes);",
        'const project = inline["flattenInlineText"];',
        "const text = ast.storedBlockText(block);",
        "const local = (ast) => ast.plainTextOf(nodes);",
        "logger.info({ length: block.plainText.length });",
        "const trimmed = block.plainText.trim();",
      ].join("\n"),
      { ruleOptions: { delivery: true } },
    ),
  ).toEqual([3, 4, 5, 8]);
});

test("the rule names every text-gap helper that reads a block as stored", () => {
  const inlines: Inline[] = [
    { type: "text", text: "10" },
    { type: "superscript", children: [{ type: "text", text: "18" }] },
  ];
  const stored = documentAst.plainTextOf(inlines);
  const block: Block = {
    id: "b1",
    anchorId: "b1",
    type: "paragraph",
    inlines,
    plainText: stored,
  };
  expect(textGap.lawBlockText(block).text).not.toContain(stored);

  const storedReaders = Object.entries(textGap).flatMap(([name, helper]) => {
    if (typeof helper !== "function") {
      return [];
    }
    return [block, [block]].some((argument) => {
      // A helper that takes something other than a block may refuse it.
      const read = Result.try((): unknown =>
        Reflect.apply(helper, undefined, [argument]),
      );
      if (!Result.isOk(read)) {
        return false;
      }
      // One that only orders what it is given hands the block itself back.
      const handedBack =
        Array.isArray(read.value) &&
        read.value.every((item: unknown) => item === block);
      return !handedBack && JSON.stringify([read.value]).includes(stored);
    })
      ? [name]
      : [];
  });
  expect(storedReaders).not.toEqual([]);
  expect(storedReaders.filter((name) => !RAW_PROJECTIONS.has(name))).toEqual(
    [],
  );
});

test("every name in the rule is a legal-ast export", () => {
  const exported = new Set(
    [documentAst, inline, textGap].flatMap((module) => Object.keys(module)),
  );
  expect([...RAW_PROJECTIONS].filter((name) => !exported.has(name))).toEqual(
    [],
  );
});
