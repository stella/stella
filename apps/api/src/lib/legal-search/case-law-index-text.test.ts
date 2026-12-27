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
    read: () => buildCaseLawFixture(fixture()),
  })),
  ...PARSER_PARITY_MANIFEST.map((entry) => ({
    name: entry.fixture,
    read: () => parserParityOutput(entry),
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
  const exceptions = {
    "case-law-index-text": ["text: fallbackText", "{ plainText }"], // publisher text and reader supplement
    "corpus-passage-reader": [],
    "corpus-index-projection-builder": [],
    "../case-law/corpus-plain-text": Array.from(
      { length: 5 },
      () => "block.plainText",
    ), // legacy read and note replacement
    "../corpus-index/chunking": [
      "typeof block.plainText", // shape check
      "block.plainText.length", // old v11 split
      "(block) => block.plainText", // historical note comparison
    ],
  } as const;
  const reads = (source: string) =>
    source.match(
      /(?:typeof |\(block\) => )?\bblock\.plainText(?:\.length)?|\bpayload\.text|text: fallbackText|\{ plainText \}/gu,
    ) ?? [];
  for (const [file, allowed] of Object.entries(exceptions)) {
    const source = await Bun.file(`${import.meta.dir}/${file}.ts`).text();
    const [scoped = ""] = source.split(
      /type LegislationManifest|const legislationAstBoundaries/u,
    );
    expect([...reads(scoped)]).toEqual([...allowed]);
    for (const fault of ["block.plainText", "payload.text"]) {
      expect([...reads(`${scoped}\n${fault}`)]).not.toEqual([...allowed]);
    }
  }
});
