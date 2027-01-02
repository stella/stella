import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, test } from "bun:test";

import type { Block, Inline } from "@stll/legal-ast/document-ast";
import { tableCellPieceId } from "@stll/legal-ast/document-ast";
import { IMAGE_PLACEHOLDER, TEXT_GAP_KINDS } from "@stll/legal-ast/inline";
import { textGapInline } from "@stll/legal-ast/text-gap";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { renderReaderFixture } from "../tests/reader-adapters";
import {
  BlockRenderer,
  documentTargets,
  inlinesToPlainText,
  ReaderDocumentTargets,
} from "./document-ast-text";
import type { ReaderMarkRange } from "./reader-search";
import { tableCopyContent } from "./table-copy";

GlobalRegistrator.register();

afterAll(async () => {
  await unregisterDomEnvironment();
});

const words = (text: string): Inline => ({ type: "text", text });

type Cell = { inlines: Inline[]; marks?: ReaderMarkRange[] };

/** Copies one row as the reader itself draws it. */
const copyDrawn = (cells: readonly Cell[]) => {
  const block: Block = {
    anchorId: "table_1",
    id: "b1",
    plainText: "",
    rows: [
      cells.map(({ inlines }) => ({
        inlines,
        plainText: inlinesToPlainText(inlines),
      })),
    ],
    type: "table",
  };
  const note: Block = {
    anchorId: "note_1",
    id: "n1",
    inlines: [words("Note.")],
    note: { type: "footnote", label: "1)" },
    plainText: "Note.",
    type: "paragraph",
  };
  const root = document.createElement("div");
  // safe-html: React renderToStaticMarkup escapes the fixture text.
  root.innerHTML = renderReaderFixture(
    <ReaderDocumentTargets value={documentTargets([block, note])}>
      <BlockRenderer
        activeMatchIndex={-1}
        anchorPresentation="embedded"
        block={block}
        rangesByPieceId={Object.fromEntries(
          cells.map(({ marks = [] }, columnIndex) => [
            tableCellPieceId({ blockId: "b1", columnIndex, rowIndex: 0 }),
            marks,
          ]),
        )}
        variant="case-law"
      />
    </ReaderDocumentTargets>,
  );
  document.body.replaceChildren(root);
  const table = root.querySelector("table");
  if (table === null) {
    throw new TypeError("The reader drew no table");
  }
  return tableCopyContent(table, "search");
};

test("what the reader draws in a cell is what the copy says", () => {
  const { html, plain } = copyDrawn([
    {
      inlines: [words("5 0006 000 Kč")],
      marks: [
        { type: "deleted", start: 0, end: 5 },
        { type: "inserted", start: 5, end: 10 },
      ],
    },
    { inlines: [words("R O Z S U D E K")] },
    {
      inlines: [
        words("12 720"),
        {
          type: "superscript",
          children: [
            { type: "link", href: "#note_1", children: [words("1)")] },
          ],
        },
      ],
    },
    { inlines: [IMAGE_PLACEHOLDER] },
    {
      inlines: [words("Fee "), textGapInline({ kind: "formula" })],
    },
  ]);
  expect(plain).toBe(
    "[Removed 5 000] [Inserted 6 000] Kč\tROZSUDEK\t12 720 1)\t[Image]\tFee […]",
  );
  expect(html).toContain("<del>5 000</del> <ins>6 000</ins> Kč</td>");
  expect(html).toContain(">ROZSUDEK</td>");
  expect(html).toContain("12 720<sup>1)</sup></td>");
  expect(html).toContain(">[Image]</td>");
  expect(html).toContain(">Fee […]</td>");
});

test.each(TEXT_GAP_KINDS)(
  "a copied cell never reads as whole where words are missing: %s",
  (kind) => {
    const gap = textGapInline({ kind });
    const { html, plain } = copyDrawn([
      { inlines: [gap] },
      { inlines: [words("Fee "), gap, words(" per day")] },
      { inlines: [{ type: "bold", children: [words("Fee "), gap] }] },
    ]);
    expect(plain).toBe("[…]\tFee […] per day\tFee […]");
    expect(html.match(/\[…\]/gu)).toHaveLength(3);
  },
);
