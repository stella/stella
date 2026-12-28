import { expect, test } from "bun:test";

import {
  readerAnchorPiecesOf,
  visibleDecisionBlocks,
} from "@stll/legal-ast/case-law-reader";
import {
  allDocumentBlocks,
  type Block,
  hasUsableAst,
  plainTextOf,
} from "@stll/legal-ast/document-ast";
import {
  parseSource,
  staticPropertyName,
  walk,
} from "@stll/scripts/src/syntax-tree";

import { PARSER_PARITY_MANIFEST } from "@/api/handlers/case-law/ingestion/parsers/parity-manifest";
import { caseLawIndexText } from "@/api/lib/legal-search/case-law-index-text";
import { CASE_LAW_CONFORMANCE_FIXTURES } from "@/api/tests/helpers/case-law-enrolled-fixtures";
import {
  buildCaseLawFixture,
  parserParityOutput,
} from "@/api/tests/helpers/case-law-parity";

const samples = [
  ...Object.entries(CASE_LAW_CONFORMANCE_FIXTURES).map(([name, fixture]) => ({
    name,
    read: async () => buildCaseLawFixture(fixture()),
  })),
  ...PARSER_PARITY_MANIFEST.map((entry) => ({
    name: entry.fixture,
    read: async () => parserParityOutput(entry),
  })),
];

// Ignore note brackets, index carets and punctuation. Keep digit runs intact.
// Only ASCII spaces within printed letter sequences may disappear.
const words = (text: string) => new Set(text.match(/[\p{L}\p{M}]+|\p{N}+/gu));
const readerWords = (text: string) =>
  words(
    text.replaceAll(/(?<!\p{L})(?:\p{L} ){3,}\p{L}(?!\p{L})/gu, (run) =>
      run.replaceAll(" ", ""),
    ),
  );

// A numeric superscript after digits starts a separate index.
const printedPieces = (block: Block) => {
  if (!("inlines" in block)) {
    return readerAnchorPiecesOf(block).map((piece) => piece.text);
  }
  const parts = block.inlines.map((node) => {
    const text = plainTextOf([node]);
    return node.type === "superscript" && /^\d+$/u.test(text)
      ? `^${text}`
      : text;
  });
  return [parts.join("")];
};

for (const { name, read } of samples) {
  test(`${name} indexes the reader's words independently of stored text`, async () => {
    const { documentAst, fulltext } = await read();
    const ast = hasUsableAst(documentAst) ? structuredClone(documentAst) : null;
    const text = fulltext ?? "";
    const expected = visibleDecisionBlocks(ast, text).flatMap(printedPieces);
    for (const block of ast ? allDocumentBlocks(ast) : []) {
      if (block.type === "table" && block.rows.length) {
        block.plainText = "stale table";
        for (const cell of block.rows.flat()) {
          cell.plainText = "stale cell";
        }
      } else if ("inlines" in block) {
        block.plainText = "stale paragraph";
      }
    }
    const { chunks } = caseLawIndexText({ ast, text });
    const indexed = words(chunks.map((chunk) => chunk.text).join(" "));
    for (const piece of expected) {
      expect(
        [...readerWords(piece)].filter((word) => !indexed.has(word)).length,
      ).toBe(0);
    }
  });
}

test("passage paths only read stored text at declared boundaries", async () => {
  type Exception = [reason: string, read: string, ...otherReads: string[]];
  const stored = "block.plainText";
  const exceptions = {
    "case-law-index-text": [
      ["Publisher fallback", "text: fallbackText"],
      ["Reader supplement", "plainText"],
      ["Indexed passage", "text"],
    ],
    "corpus-passage-reader": [["Selection", "chunk.text", "selected.text"]],
    "corpus-index-projection-builder": [
      ["Stem field name", "stemmed.fields.text"],
      ["Legislation writers", "text", "text", "text"],
      ["Legislation input", "payload.text", "payload.text", "payload.text"],
      ["Legislation passage", "text"],
    ],
    "../case-law/corpus-plain-text": [
      ["Note replacement", stored, stored, stored],
      ["Read fallback", "plainText", stored, "cell.plainText", stored],
    ],
    "../corpus-index/chunking": [
      ["Merge tail", "text", "previous.text", "previous.text"],
      ["Heading path", "entry.text"],
      ["Shape, v11 split and blank check", stored, stored, "text"],
      ["Note comparison", stored, "previous.text", "chunk.text"],
      ["Legislation", stored, ...Array.from({ length: 6 }, () => stored)],
    ],
  } satisfies Record<string, Exception[]>;
  const reads = (source: string) => {
    const found: string[] = [];
    walk(parseSource("passages.ts", source).program, (node, parents) => {
      let name;
      if (node.type === "MemberExpression") {
        const { property: key, computed } = node;
        name = staticPropertyName({ key, computed });
      } else if (
        node.type === "Property" &&
        parents.at(-1)?.type === "ObjectPattern"
      ) {
        name = staticPropertyName(node);
      }
      if (name === "plainText" || name === "text") {
        found.push(source.slice(node.start, node.end));
      }
    });
    return found;
  };
  for (const [file, groups] of Object.entries(exceptions)) {
    const source = await Bun.file(`${import.meta.dir}/${file}.ts`).text();
    expect(reads(source), file).toEqual(
      groups.flatMap(([, ...allowed]) => allowed),
    );
  }
  for (const fault of [
    "b.plainText",
    'block["plainText"]',
    "const { text, ast } = p",
    "p?.text",
    "type LegislationManifest = string; cell.plainText",
    "const { inlines, plainText: stored } = b",
  ]) {
    expect(reads(fault), fault).toHaveLength(1);
  }
});
