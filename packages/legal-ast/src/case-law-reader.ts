import { panic } from "better-result";

import { normalizeCaseLawDecisionAst } from "./case-law-normalize.js";
import { isCaseNumberLine } from "./case-number-line.js";
import {
  type Block,
  type DocumentAst,
  documentParts,
  type ParagraphBlock,
  parseUsableDocumentAst,
  plainTextOf,
  tableCellPieceId,
} from "./document-ast.js";
import { withDesignatorHeadingLevels } from "./heading-designator-levels.js";
import type { Inline } from "./inline.js";
import type { ReaderTextPiece } from "./reader-text-quote.js";
import { leadingSourceContentsBlockIds } from "./source-contents.js";

/** Parse persisted case-law content and apply every read-time structural repair. */
export const parseCaseLawDecisionAst = (raw: unknown): DocumentAst | null => {
  const ast = parseUsableDocumentAst(raw);
  return ast === null ? null : normalizeCaseLawDecisionAst(ast);
};

/** A run of words the reader renders under its own `data-anchor`. */
type ReaderAnchorPiece = { anchorId: string; text: string };

/**
 * The anchored runs of a block, one per place a selection can land in. A
 * table is anchored per cell, an image not at all.
 */
export const readerAnchorInlinesOf = (
  block: Block,
): { anchorId: string; inlines: readonly Inline[] }[] => {
  switch (block.type) {
    case "heading":
    case "paragraph":
      return [{ anchorId: block.anchorId, inlines: block.inlines }];
    case "table":
      return block.rows.flatMap((row, rowIndex) =>
        row.map(({ inlines }, columnIndex) => ({
          anchorId: tableCellPieceId({
            blockId: block.id,
            columnIndex,
            rowIndex,
          }),
          inlines,
        })),
      );
    case "image":
      return [];
    default:
      block satisfies never;
      return panic(`Unhandled block type: ${String(block)}`);
  }
};

/**
 * The anchored pieces a reader selection can land in, each with the text
 * its offsets index.
 */
export const readerAnchorPiecesOf = (block: Block): ReaderTextPiece[] =>
  readerAnchorInlinesOf(block).map(({ anchorId, inlines }) => ({
    kind: "body",
    anchorId,
    text: plainTextOf(inlines),
  }));

const FULLTEXT_PARAGRAPH_PREFIX = "fulltext:";

/** The same namespace used by the plaintext paragraph generator. */
export const isFulltextParagraphIdentity = (value: string): boolean =>
  value.startsWith(FULLTEXT_PARAGRAPH_PREFIX) &&
  /^(?:0|[1-9]\d*)$/u.test(value.slice(FULLTEXT_PARAGRAPH_PREFIX.length));

/** A decision stored as flat text, one paragraph per blank-line-separated run. */
export const buildFulltextParagraphBlocks = (text: string): ParagraphBlock[] =>
  text.split(/\n{2,}/u).map((paragraph, index) => ({
    id: `${FULLTEXT_PARAGRAPH_PREFIX}${index}`,
    anchorId: `${FULLTEXT_PARAGRAPH_PREFIX}${index}`,
    type: "paragraph",
    plainText: paragraph,
    inlines: [{ text: paragraph, type: "text" }],
  }));

/** The words a printed case number line carries, or null for any other block. */
export const printedCaseNumber = (block: Block): string | null =>
  block.type === "paragraph" && isCaseNumberLine(block)
    ? plainTextOf(block.inlines).replace(/\s+/gu, " ").trim()
    : null;

/**
 * The plaintext drawn below the blocks already shown. Paragraphs at its start
 * that only repeat a printed case number are left out; every other paragraph
 * keeps the identity it has in the whole text.
 */
export const fulltextBlocksBelow = (
  shown: readonly Block[],
  fulltext: string,
): ParagraphBlock[] => {
  const numbers = new Set(shown.map(printedCaseNumber));
  const paragraphs = buildFulltextParagraphBlocks(fulltext);
  let start = 0;
  for (const [index, { plainText }] of paragraphs.entries()) {
    const text = plainText.replace(/\s+/gu, " ").trim();
    if (numbers.has(text)) {
      start = index + 1;
    } else if (text !== "") {
      break;
    }
  }
  return paragraphs.slice(start);
};

/**
 * Remove structural metadata that the reader renders elsewhere. Content is
 * never hidden by matching its words: a court's title and constitutional
 * formula are part of the decision and remain visible as AST headings, and so
 * is the case number it prints, in its own spelling: the page around the text
 * names the decision by the number we store, which can differ.
 * A publisher's leading table of contents is navigation the reader draws from
 * the headings itself, so its lines are left out of the view, and a heading
 * stored at its parent's level is nested where its designator (`(a)`, `1.`,
 * a leading dash) places it in the outline; storage keeps both as the source
 * gave them. The table of related proceedings is the publisher's note only as
 * the first block, where the parser puts it; any later table is the court's.
 */
export const visibleDecisionParts = (ast: DocumentAst | null) => {
  const { primary, editions } = documentParts(ast ?? { blocks: [] });
  const sourceContents = leadingSourceContentsBlockIds(primary);
  const visible: Block[] = [];
  for (const [index, block] of primary.entries()) {
    const isLeadingRelatedProceedings =
      index === 0 &&
      block.type === "table" &&
      block.role === "related-proceedings";
    if (isLeadingRelatedProceedings || sourceContents.has(block.id)) {
      continue;
    }
    visible.push(block);
  }
  // Only the primary's structural fields are drawn elsewhere in the reader.
  const shown = withDesignatorHeadingLevels(visible);
  return {
    primary: shown,
    editions,
    visibleBlocks:
      editions.length === 0
        ? shown
        : shown.concat(editions.flatMap((part) => part.blocks)),
  };
};

export const visibleDecisionBlocks = (
  ast: DocumentAst | null,
  fulltext?: string | null,
): Block[] => {
  const { visibleBlocks } = visibleDecisionParts(ast);
  return visibleBlocks.every(isCaseNumberLine) && fulltext
    ? visibleBlocks.concat(fulltextBlocksBelow(visibleBlocks, fulltext))
    : visibleBlocks;
};

/**
 * The first paragraph of a decision's separate opinions: the one the court
 * gave the `dissent` role. The AST marks where the opinions are, not whose
 * each one is.
 */
export const firstDissentBlock = (
  blocks: readonly Block[],
): ParagraphBlock | null =>
  blocks.find(
    (block): block is ParagraphBlock =>
      block.type === "paragraph" && block.role === "dissent",
  ) ?? null;

/**
 * Where a reader lands to read the separate opinions: the heading that opens
 * them when the court printed one right above, else their first paragraph.
 */
export const separateOpinionStartAnchorId = (
  blocks: readonly Block[],
): string | null => {
  const first = firstDissentBlock(blocks);
  if (first === null) {
    return null;
  }
  const opener = blocks[blocks.indexOf(first) - 1];
  return opener?.type === "heading" ? opener.anchorId : first.anchorId;
};

/**
 * The pieces of a decision's AST the reader shows and lets someone select.
 * The reader's check before Explain and every server read of a decision for
 * Explain or for a mark use the pieces of these same blocks, so the server
 * never accepts or cites text the reader hides.
 */
export const visibleReaderAnchorPiecesOf = (
  ast: DocumentAst | null,
): ReaderTextPiece[] =>
  visibleDecisionBlocks(ast).flatMap(readerAnchorPiecesOf);

/** One span of a selection, stored as offsets into one anchored piece. */
type ReaderSelectionSpan = {
  anchorId: string;
  startOffset: number;
  endOffset: number;
  quote: string;
};

/**
 * Whether `spans` is a selection the reader offers: at least one span, each
 * exactly the text at its offsets in one of `pieces`, the pieces in reading
 * order without repeats. The reader checks a selection before sending it and
 * the server checks it again on receipt, so both refuse the same selections.
 * The decision's own text bounds a selection, so there is no length cap.
 */
export const readerSelectionMatches = (
  pieces: readonly ReaderAnchorPiece[],
  spans: readonly ReaderSelectionSpan[],
): boolean => {
  const indexById = new Map(
    pieces.map(({ anchorId }, index) => [anchorId, index] as const),
  );
  let previous = -1;
  for (const { anchorId, startOffset, endOffset, quote } of spans) {
    const index = indexById.get(anchorId);
    const text = index === undefined ? undefined : pieces[index]?.text;
    if (
      index === undefined ||
      text === undefined ||
      index <= previous ||
      startOffset < 0 ||
      endOffset > text.length ||
      endOffset <= startOffset ||
      text.slice(startOffset, endOffset) !== quote
    ) {
      return false;
    }
    previous = index;
  }
  return spans.length > 0;
};
