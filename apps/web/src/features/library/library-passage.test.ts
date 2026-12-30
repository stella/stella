import { expect, test } from "bun:test";

import { tableCellPieceId } from "@stll/legal-ast/document-ast";

import {
  libraryPageRange,
  resolveLibraryPassage,
  selectedLibraryPages,
} from "./library-passage";

const paragraph = (anchorId: string, text = anchorId) => ({
  type: "paragraph" as const,
  id: anchorId,
  anchorId,
  plainText: text,
  inlines: [{ type: "text" as const, text }],
});

test("every contiguous selection cites exactly its physical pages in reading order", () => {
  const blocks = ["b-8", "b-9", "b-10", "b-11", "b-12", "b-13"].map((id) =>
    paragraph(id),
  );
  const pages = [
    { startBlockAnchorId: "b-8", endBlockAnchorId: "b-9", pdfPageIndex: 1 },
    { startBlockAnchorId: "b-10", endBlockAnchorId: "b-10", pdfPageIndex: 3 },
    { startBlockAnchorId: "b-11", endBlockAnchorId: "b-13", pdfPageIndex: 4 },
  ];
  expect(libraryPageRange(pages)).toEqual({
    type: "pdf",
    range: { first: "1", last: "4" },
  });
  const labels = ["1", "1", "3", "4", "4", "4"];
  for (const [start, first] of labels.entries()) {
    for (const [end, last] of labels.entries()) {
      if (end < start) {
        continue;
      }
      const anchors = blocks
        .slice(start, end + 1)
        .map((block) => ({ blockAnchorId: block.anchorId }));
      expect(selectedLibraryPages({ blocks, pages, anchors })).toEqual({
        type: "pdf",
        range: { first, last },
      });
    }
  }
  expect(
    selectedLibraryPages({
      blocks,
      pages,
      anchors: [{ blockAnchorId: "footnote" }],
    }),
  ).toBeNull();
  expect(selectedLibraryPages({ blocks, pages, anchors: [] })).toBeNull();
});

test("a cell inherits its table's page, and a range never mixes printed and physical numbering", () => {
  const blocks = [
    {
      type: "table" as const,
      id: "t",
      anchorId: "tbl",
      plainText: "One",
      rows: [
        [
          {
            inlines: [{ type: "text" as const, text: "One" }],
            plainText: "One",
          },
        ],
      ],
    },
    paragraph("b"),
  ];
  const pages = [
    {
      startBlockAnchorId: "tbl",
      endBlockAnchorId: "tbl",
      printedPage: "iv",
      pdfPageIndex: 6,
    },
    { startBlockAnchorId: "b", endBlockAnchorId: "b", pdfPageIndex: 7 },
  ];
  const anchors = [
    {
      blockAnchorId: tableCellPieceId({
        blockId: "t",
        columnIndex: 0,
        rowIndex: 0,
      }),
    },
  ];
  expect(selectedLibraryPages({ blocks, pages, anchors })).toEqual({
    type: "printed",
    range: { first: "iv", last: "iv" },
  });
  expect(
    selectedLibraryPages({
      blocks,
      pages,
      anchors: [...anchors, { blockAnchorId: "b" }],
    }),
  ).toEqual({ type: "pdf", range: { first: "6", last: "7" } });
  expect(
    libraryPageRange(
      pages.map((page, index) => ({
        ...page,
        printedPage: index === 0 ? "iv" : "v",
      })),
    ),
  ).toEqual({ type: "printed", range: { first: "iv", last: "v" } });
});

test("a linked paragraph follows a unique match through a join only when long enough", () => {
  const priorBlocks = [paragraph("b-1", "The notice")];
  const blocks = [
    paragraph("b-1", "New text"),
    paragraph("b-2", "The\u00a0notice"),
  ];
  const passage = "b-1";
  expect(resolveLibraryPassage({ passage, blocks })).toBe("b-1");
  expect(resolveLibraryPassage({ passage, blocks, priorBlocks })).toBe("b-2");
  expect(
    resolveLibraryPassage({
      passage,
      blocks: [paragraph("merged", "Preface. The notice applies.")],
      priorBlocks,
    }),
  ).toBeNull();
  const long = "The notice applies to every party to the agreement.";
  expect(
    resolveLibraryPassage({
      passage,
      blocks: [paragraph("merged", `Preface. ${long}`)],
      priorBlocks: [paragraph(passage, long)],
    }),
  ).toBe("merged");
  expect(
    resolveLibraryPassage({
      passage,
      blocks: [...blocks, paragraph("b-3", "The notice")],
      priorBlocks,
    }),
  ).toBeNull();
  expect(
    resolveLibraryPassage({
      passage,
      blocks: [paragraph("b-1", "Other")],
      priorBlocks,
    }),
  ).toBeNull();
});
