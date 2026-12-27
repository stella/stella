import { expect, test } from "bun:test";

import { readerAnchorPiecesOf } from "@stll/legal-ast/case-law-reader";
import {
  allDocumentBlocks,
  type Block,
  hasUsableAst,
} from "@stll/legal-ast/document-ast";
import { sha256Hex } from "@stll/sha256/bun";
import {
  collapseSpacedLetters,
  normalizeNumericIndices,
} from "@stll/text-normalize";

import { PARSER_PARITY_MANIFEST } from "@/api/handlers/case-law/ingestion/parsers/parity-manifest";
import { caseLawIndexText } from "@/api/lib/legal-search/case-law-index-text";
import {
  compareCaseLawIndexText,
  sampleCaseLawIndexText,
} from "@/api/lib/legal-search/case-law-index-text-census";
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

// Images and flat blocks have no selectable pieces. A note marker can add
// brackets and a superscript a caret without changing the printed digits.
const readerWords = (block: Block) => {
  const pieces = readerAnchorPiecesOf(block);
  return pieces.length === 0
    ? block.plainText
    : pieces
        .map(({ text }) =>
          collapseSpacedLetters(text.replaceAll("\u00a0", " ").trim()),
        )
        .join(" ");
};

const words = (text: string) => {
  const tokens = normalizeNumericIndices(text).match(/[\p{L}\p{M}]+|\p{N}/gu);
  return sha256Hex(tokens?.join(" ") ?? "");
};

for (const { name, read } of samples) {
  test(`${name} indexes the reader's words independently of stored text`, async () => {
    const { documentAst, fulltext } = await read();
    const ast = hasUsableAst(documentAst) ? structuredClone(documentAst) : null;
    const blocks = ast ? allDocumentBlocks(ast) : [];
    const text = ast ? "stale fallback" : (fulltext ?? "");
    const expected = words(ast ? blocks.map(readerWords).join(" ") : text);
    for (const block of blocks) {
      if (block.type === "table" && block.rows.length) {
        block.plainText = "stale table";
        for (const cell of block.rows.flat()) {
          if (cell.inlines.length) {
            cell.plainText = "stale cell";
          }
        }
      } else if ("inlines" in block && block.inlines.length) {
        block.plainText = "stale paragraph";
      }
    }
    const { chunks } = caseLawIndexText({ ast, text });
    expect(words(chunks.map((chunk) => chunk.text).join(" "))).toBe(expected);
  });
}

test("the daily sample rotates within a source and distinguishes missing legacy digests from drift", async () => {
  const text = "§ 505⁹";
  const observation = {
    documentId: "d",
    payload: { text, ast: null },
    passages: [{ chunk_id: "d:0", text: "§ 505^9" }],
  };
  const group = {
    source: "fixture",
    language: "cs",
    copies: 3,
    read: async () => ({ status: "read", observation }) as const,
  };
  const groups = [
    { ...group, generation: "case_law_v11" },
    { ...group, generation: "case_law_v13" },
  ] as const;
  const first = await Array.fromAsync(sampleCaseLawIndexText(groups, 0));
  expect(first).toMatchObject([
    { ordinal: 0, current: true, missingDigest: 1 },
    { ordinal: 0, current: false, missingDigest: 1 },
  ]);
  const passage = {
    chunk_id: "d:0",
    text: "§ 505^9",
    text_sha256: sha256Hex("§ 505^9"),
  };
  const check = (passages: (typeof passage)[]) =>
    compareCaseLawIndexText({
      ...observation,
      generation: "case_law_v13",
      passages,
    });
  expect(check([passage]).current).toBe(true);
  expect(check([{ ...passage, text_sha256: sha256Hex(text) }]).current).toBe(
    false,
  );
  expect(check([{ ...passage, text }]).current).toBe(false);
  expect(check([passage, passage]).duplicate).toBe(1);
  expect(check([]).missing).toBe(1);
  observation.passages = Array.from({ length: 33 }, () => passage);
  const next = await Array.fromAsync(sampleCaseLawIndexText(groups, 1));
  expect(next.at(0)).toMatchObject({ ordinal: 1, status: "capped" });
});
