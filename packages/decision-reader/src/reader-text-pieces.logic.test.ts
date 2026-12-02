import { expect, test } from "bun:test";

import type {
  Block,
  DocumentAst,
  ParagraphBlock,
} from "@stll/legal-ast/document-ast";
import {
  parseDocumentAst,
  tableCellPieceId,
} from "@stll/legal-ast/document-ast";
import { normalizeUnicode } from "@stll/text-normalize";

import {
  decisionReaderProjection,
  decisionReaderTextPieces,
} from "./reader-text-pieces.logic";
import type { ReaderTextDecision } from "./reader-text-pieces.logic";

const paragraph = (
  id: string,
  text: string,
  role?: ParagraphBlock["role"],
): ParagraphBlock => ({
  id,
  anchorId: `anchor-${id}`,
  type: "paragraph",
  inlines: [{ type: "text", text }],
  plainText: text,
  ...(role === undefined ? {} : { role }),
});
const absent = { type: "absent", reason: "not_published" } as const;
const readerDecision = (blocks: Block[]): ReaderTextDecision => {
  const documentAst = {
    version: 1,
    source: {
      system: "cz-nsoud",
      documentId: "30-cdo-161-2024",
      webUrl: "https://court.example/decision",
      printUrl: "",
    },
    metadata: {
      caseNumber: null,
      court: null,
      decisionDate: null,
      decisionType: null,
      ecli: null,
      keywords: [],
      statutes: [],
    },
    blocks,
  } satisfies DocumentAst;
  // The reader accepts late head matter through its persisted, any-order boundary.
  const parsed = parseDocumentAst(documentAst);
  expect(parsed).not.toBeNull();
  expect(parsed?.blocks.map((block) => block.id)).toEqual(
    blocks.map((block) => block.id),
  );
  return {
    caseNumberType: "case-number",
    documentAst,
    fulltext: null,
    textFields: {
      abstract: absent,
      headnote: absent,
      legalSentence: absent,
      summary: absent,
    },
  };
};

test("publisher sections precede body regardless of where their AST blocks occur", () => {
  const body = paragraph("body", "Soud návrh odmítl.");
  const headnote = paragraph("headnote", "Právní věta soudu.", "headnotes");
  const abstract = paragraph("abstract", "Shrnutí rozhodnutí.", "summary");
  for (const blocks of [
    [body, headnote, abstract],
    [body, abstract, headnote],
    [headnote, body, abstract],
    [headnote, abstract, body],
    [abstract, body, headnote],
    [abstract, headnote, body],
  ]) {
    const decision = readerDecision(blocks);
    const plan = decisionReaderProjection(decision);
    expect(plan.renderedBlocks.map((block) => block.id)).toEqual([
      "headnote",
      "abstract",
      "body",
    ]);
    expect(
      plan.pieces.map(({ field, anchorId, blockId }) => ({
        field,
        anchorId,
        blockId,
      })),
    ).toEqual([
      { field: "body", anchorId: "anchor-headnote", blockId: "headnote" },
      { field: "body", anchorId: "anchor-abstract", blockId: "abstract" },
      { field: "body", anchorId: "anchor-body", blockId: "body" },
    ]);
    expect(decisionReaderTextPieces(decision)).toEqual(
      plan.pieces.map(({ anchorId, text }) => ({ anchorId, text })),
    );
  }
});

test("metadata legal sentence precedes a lifted AST abstract without copying its field", () => {
  const decision = readerDecision([
    paragraph("body", "Soud návrh odmítl."),
    paragraph("abstract", "Shrnutí rozhodnutí.", "syllabus"),
  ]);
  const metadataAbstract = "Pole ustupuje označenému odstavci.";
  decision.textFields = {
    ...decision.textFields,
    legalSentence: { type: "present", text: "Právní věta soudu." },
    abstract: { type: "present", text: metadataAbstract },
  };
  const plan = decisionReaderProjection(decision);
  expect(plan.pieces.map(({ field, anchorId }) => [field, anchorId])).toEqual([
    ["supplement-legal-sentence", "supplement-legal-sentence:0"],
    ["body", "anchor-abstract"],
    ["body", "anchor-body"],
  ]);
  expect(plan.pieces.map((piece) => piece.text)).not.toContain(
    metadataAbstract,
  );
});

test("fulltext fallback and legal-sentence-only decisions retain the reader's anchored pieces", () => {
  for (const fulltext of [null, "  Výrok soudu.\n\nOdůvodnění zůstává.  "]) {
    const decision = readerDecision([]);
    decision.documentAst = null;
    decision.fulltext = fulltext;
    decision.textFields = {
      ...decision.textFields,
      legalSentence: {
        type: "present",
        text: "  Právní věta soudu.\n\nDalší právní závěr. ",
      },
    };
    const plan = decisionReaderProjection(decision);
    expect(plan.body.type).toBe(fulltext === null ? "unavailable" : "fallback");
    expect(
      plan.pieces
        .slice(0, 2)
        .map(({ field, sourceStart, text }) => ({ field, sourceStart, text })),
    ).toEqual([
      {
        field: "supplement-legal-sentence",
        sourceStart: 2,
        text: "Právní věta soudu.",
      },
      {
        field: "supplement-legal-sentence",
        sourceStart: 22,
        text: "Další právní závěr.",
      },
    ]);
    expect(
      plan.pieces
        .slice(2)
        .map(({ field, anchorId, text }) => ({ field, anchorId, text })),
    ).toEqual(
      fulltext === null
        ? []
        : [
            { field: "body", anchorId: "fulltext:0", text: "  Výrok soudu." },
            {
              field: "body",
              anchorId: "fulltext:1",
              text: "Odůvodnění zůstává.  ",
            },
          ],
    );
  }
  const onlyHeadnote = decisionReaderProjection(
    readerDecision([paragraph("headnote", "Právní věta soudu.", "headnotes")]),
  );
  expect(onlyHeadnote.body.type).toBe("structured");
  expect(onlyHeadnote.body.blocks).toEqual([]);
  expect(onlyHeadnote.pieces.map((piece) => piece.anchorId)).toEqual([
    "anchor-headnote",
  ]);
});

test("piece text preserves raw inline UTF-16 and table coordinates use the table block id", () => {
  const raw = "🔎 c\u030c. 89/2012\u00a0Sb.";
  expect(normalizeUnicode(raw, "NFC")).not.toBe(raw);
  const block = paragraph("body", raw);
  block.plainText = "Vyhledávací kopie se nepoužije.";
  const table = {
    id: "table-block",
    anchorId: "table-anchor",
    type: "table",
    rows: [
      [
        {
          inlines: [{ type: "text", text: raw }],
          plainText: "Vyhledávací kopie buňky.",
        },
      ],
    ],
    plainText: "Vyhledávací kopie tabulky.",
  } satisfies DocumentAst["blocks"][number];
  const plan = decisionReaderProjection(readerDecision([block, table]));
  expect(plan.pieces).toEqual([
    {
      field: "body",
      anchorId: "anchor-body",
      blockId: "body",
      type: "paragraph",
      text: raw,
    },
    {
      field: "body",
      anchorId: tableCellPieceId({
        blockId: table.id,
        rowIndex: 0,
        columnIndex: 0,
      }),
      blockId: table.id,
      type: "table-cell",
      text: raw,
    },
  ]);
  for (const piece of plan.pieces) {
    expect(piece.text.slice(3, 5)).toBe("c\u030c");
  }
});

test("metadata supplements carry their own namespace when no AST source wins", () => {
  const cases = [
    { field: "legalSentence", namespace: "supplement-legal-sentence" },
    { field: "summary", namespace: "supplement-summary" },
    { field: "abstract", namespace: "supplement-abstract" },
  ] as const;
  for (const { field, namespace } of cases) {
    const decision = readerDecision([]);
    decision.textFields = {
      ...decision.textFields,
      [field]: { type: "present", text: "Právní závěr soudu." },
    };
    const plan = decisionReaderProjection(decision);
    expect(
      plan.pieces.map(({ field: pieceField, anchorId, text }) => ({
        field: pieceField,
        anchorId,
        text,
      })),
    ).toEqual([
      {
        field: namespace,
        anchorId: `${namespace}:0`,
        text: "Právní závěr soudu.",
      },
    ]);
  }
});
