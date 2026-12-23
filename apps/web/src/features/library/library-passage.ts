import type { LocatorRange } from "@stll/citations/citation-source";
import { readerAnchorPiecesOf } from "@stll/legal-ast/case-law-reader";
import type { Block } from "@stll/legal-ast/document-ast";
import { createReaderTextQuoteLocator } from "@stll/legal-ast/reader-text-quote";

import type { LibrarySection } from "./library-queries";

type Page = LibrarySection["pageProvenance"][number];

export const pageRangeText = ({ first, last }: LocatorRange): string =>
  first === last ? first : `${first}–${last}`;

/** Pages by the number printed on them, or counted in the PDF file. */
export type LibraryPages = { type: "pdf" | "printed"; range: LocatorRange };

// Ingestion stores the viewer's one-based page number. Only switch to printed
// pagination when both ends can be expressed in that numbering system.
export const libraryPageRange = (
  pages: readonly Page[],
): LibraryPages | null => {
  const first = pages.at(0);
  const last = pages.at(-1);
  if (!first || !last) {
    return null;
  }
  const firstLabel = first.printedPage?.trim();
  const lastLabel = last.printedPage?.trim();
  if (firstLabel && lastLabel) {
    return { type: "printed", range: { first: firstLabel, last: lastLabel } };
  }
  const from = first.pdfPageIndex;
  const to = last.pdfPageIndex;
  return from === undefined || to === undefined
    ? null
    : { type: "pdf", range: { first: String(from), last: String(to) } };
};

export const selectedLibraryPages = ({
  pages,
  blocks,
  anchors,
}: {
  pages: readonly Page[];
  blocks: readonly Block[];
  anchors: readonly { blockAnchorId: string }[];
}) => {
  if (pages.length === 0 || anchors.length === 0) {
    return null;
  }
  // Anchor ids are opaque. A selected cell belongs to the enclosing table.
  const positions = new Map<string, number>();
  for (const [index, block] of blocks.entries()) {
    positions.set(block.anchorId, index);
    if (block.type === "table") {
      for (const piece of readerAnchorPiecesOf(block)) {
        positions.set(piece.anchorId, index);
      }
    }
  }
  let pageIndex = 0;
  let start: number | undefined;
  for (const { blockAnchorId } of anchors) {
    const position = positions.get(blockAnchorId);
    if (position === undefined) {
      return null;
    }
    while (pageIndex < pages.length) {
      const page = pages[pageIndex];
      if (!page) {
        return null;
      }
      const from = positions.get(page.startBlockAnchorId);
      const to = positions.get(page.endBlockAnchorId);
      if (
        from === undefined ||
        to === undefined ||
        from > position ||
        from > to
      ) {
        return null;
      }
      if (position <= to) {
        start ??= pageIndex;
        break;
      }
      pageIndex++;
    }
    if (pageIndex === pages.length) {
      return null;
    }
  }
  return libraryPageRange(pages.slice(start, pageIndex + 1));
};

// A rebuilt edition can reuse positional anchors for different words. Only
// follow a paragraph into the replacement section if its text is unique.
export const resolveLibraryPassage = ({
  passage,
  blocks,
  priorBlocks,
}: {
  passage: string;
  blocks: readonly Block[];
  priorBlocks?: readonly Block[] | undefined;
}) => {
  const pieces = blocks.flatMap(readerAnchorPiecesOf);
  if (!priorBlocks) {
    return pieces.find((piece) => piece.anchorId === passage)?.anchorId ?? null;
  }
  const original = priorBlocks
    .flatMap(readerAnchorPiecesOf)
    .find((piece) => piece.anchorId === passage);
  if (!original) {
    return null;
  }
  const result = createReaderTextQuoteLocator(
    pieces,
    "require-unique",
  )({
    blockAnchorId: passage,
    startOffset: 0,
    endOffset: original.text.length,
    quote: original.text,
    quotePrefix: "",
    quoteSuffix: "",
  });
  return result.status === "placed" ? result.blockAnchorId : null;
};
