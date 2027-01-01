import {
  blockSpacingReading,
  plainTextOf,
  tableCellPieceId,
} from "./document-ast";
import type { Block } from "./document-ast";
import { flattenInlineText } from "./inline";

/**
 * A stretch of a block's text the reader renders as one piece: the unit a
 * find-bar match or a comparison mark is offset into.
 */
export type DocumentTextPiece = {
  id: string;
  text: string;
  /** The reading its block was stored with, which a find has to share. */
  spacing: ReturnType<typeof blockSpacingReading>["reading"];
  renderedOffsets?: readonly number[];
};

/** The piece a paragraph's hanging number is rendered as. */
export const getParagraphNumberPieceId = (blockId: string): string =>
  `paragraph-number:${blockId}`;

/**
 * Search pieces for a block list, in render order. Table cells get one
 * piece each so a match scrolls to the cell, and a hanging paragraph
 * number gets its own piece: folding it into the paragraph's text would
 * shift every highlight offset in that paragraph.
 */
export const buildDocumentAstSearchPieces = (
  blocks: readonly Block[],
  projection: "rendered" | "law" = "rendered",
): DocumentTextPiece[] => {
  const pieces: DocumentTextPiece[] = [];
  const pieceText = (block: Parameters<typeof blockSpacingReading>[0]) => {
    const { reading: spacing } = blockSpacingReading(block);
    if (projection === "rendered") {
      return { text: plainTextOf(block.inlines), spacing };
    }
    const renderedOffsets: number[] = [];
    const text = flattenInlineText(block.inlines, "law", renderedOffsets);
    return renderedOffsets.length === 0
      ? { text, spacing }
      : { text, spacing, renderedOffsets };
  };

  for (const block of blocks) {
    // A figure's only text is its alt, which is chrome for a screen
    // reader rather than the document's words: a find-bar hit on it
    // would scroll to a picture with nothing highlighted in it.
    if (block.type === "image") {
      continue;
    }

    if (block.type === "table") {
      for (const [rowIndex, row] of block.rows.entries()) {
        for (const [columnIndex, cell] of row.entries()) {
          pieces.push({
            id: tableCellPieceId({
              blockId: block.id,
              rowIndex,
              columnIndex,
            }),
            ...pieceText(cell),
          });
        }
      }
      continue;
    }

    pieces.push({ id: block.id, ...pieceText(block) });

    if (block.type === "paragraph" && block.number !== undefined) {
      pieces.push({
        id: getParagraphNumberPieceId(block.id),
        text: String(block.number),
        spacing: "published",
      });
    }
  }

  return pieces;
};
