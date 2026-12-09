import type { AnalysisAnchorRange } from "@stll/legal-ast/analysis";
import type { Block } from "@stll/legal-ast/document-ast";

type FormatNumber = (value: number) => string;

/**
 * A cited block as a reader cites it: by the number the court printed on it,
 * which the reader shows beside it, or null for a block without one.
 */
type CitedParagraph = {
  anchorId: string;
  number: string | null;
  text: string;
};

export type ResolvedParagraphReference = AnalysisAnchorRange & {
  endIndex: number;
  label: string;
  /** Every block the range covers, in reading order. */
  paragraphs: CitedParagraph[];
  startIndex: number;
};

/**
 * What a reference shows for a block the court did not number: the paragraph
 * mark alone. A count of blocks ("¶8") would be a number the reader shows
 * nowhere; the chip previews the block and leads to it, which names it.
 */
export const UNNUMBERED_PARAGRAPH_MARK = "¶";

const paragraphNumber = (
  block: Block,
  formatNumber: FormatNumber,
): string | null =>
  block.type === "paragraph" && block.number !== undefined
    ? formatNumber(block.number)
    : null;

/**
 * Where a cited range sits among the blocks: its first and last block index,
 * or null when either anchor is missing or the range runs backwards. The one
 * place a range is located, for drawing a reference and for highlighting it.
 */
export const paragraphRangeIndices = (
  blocks: readonly Block[],
  { startAnchorId, endAnchorId }: AnalysisAnchorRange,
): {
  endBlock: Block;
  endIndex: number;
  startBlock: Block;
  startIndex: number;
} | null => {
  const startIndex = blocks.findIndex(
    (block) => block.anchorId === startAnchorId,
  );
  const endIndex = blocks.findIndex((block) => block.anchorId === endAnchorId);
  const startBlock = blocks[startIndex];
  const endBlock = blocks[endIndex];
  return startBlock === undefined ||
    endBlock === undefined ||
    endIndex < startIndex
    ? null
    : { endBlock, endIndex, startBlock, startIndex };
};

type ResolveParagraphReferenceOptions = {
  blocks: readonly Block[];
  formatNumber: FormatNumber;
  range: AnalysisAnchorRange;
};

/** A cited range read against the loaded text; null when it does not resolve. */
export const resolveParagraphReference = ({
  blocks,
  formatNumber,
  range,
}: ResolveParagraphReferenceOptions): ResolvedParagraphReference | null => {
  const indices = paragraphRangeIndices(blocks, range);
  if (indices === null) {
    return null;
  }
  const { startAnchorId, endAnchorId } = range;
  const { startBlock, startIndex, endBlock, endIndex } = indices;
  const paragraphs = blocks.slice(startIndex, endIndex + 1).map((block) => ({
    anchorId: block.anchorId,
    number: paragraphNumber(block, formatNumber),
    text: block.plainText,
  }));
  const startNumber = paragraphNumber(startBlock, formatNumber);
  const endNumber = paragraphNumber(endBlock, formatNumber);
  const start = startNumber ?? UNNUMBERED_PARAGRAPH_MARK;
  return {
    startAnchorId,
    endAnchorId,
    startIndex,
    endIndex,
    paragraphs,
    // A range between two unnumbered blocks has no number to span: one mark.
    label:
      startIndex === endIndex || (startNumber === null && endNumber === null)
        ? `[${start}]`
        : `[${start}]-[${endNumber ?? UNNUMBERED_PARAGRAPH_MARK}]`,
  };
};

/** Characters a preview shows before it hands the rest to the reader. */
export const PARAGRAPH_PREVIEW_CHARACTER_LIMIT = 1200;

type ParagraphPreview = {
  paragraphs: CitedParagraph[];
  /** Whether text was left out, so the preview offers the full paragraph. */
  truncated: boolean;
};

const WHITESPACE = /\s/u;
/** A high surrogate whose pair the cut dropped. */
const DANGLING_HIGH_SURROGATE = /[\uD800-\uDBFF]$/u;

/**
 * Where the last whitespace run before the cut's trailing partial word starts,
 * or -1 without one. One backward scan, so a long run costs linear time.
 */
const trailingPartialWordStart = (text: string): number => {
  let index = text.length;
  while (index > 0 && !WHITESPACE.test(text.charAt(index - 1))) {
    index -= 1;
  }
  if (index === 0) {
    return -1;
  }
  while (index > 0 && WHITESPACE.test(text.charAt(index - 1))) {
    index -= 1;
  }
  return index;
};

const cutAtWord = (text: string, budget: number): string => {
  const cut = text.slice(0, budget);
  const wordEnd = trailingPartialWordStart(cut);
  return wordEnd > 0
    ? cut.slice(0, wordEnd)
    : cut.replace(DANGLING_HIGH_SURROGATE, "");
};

/**
 * The cited paragraphs cut to a reading budget: whole paragraphs in order,
 * then the next one cut at a word. A range of long paragraphs would otherwise
 * draw a card the size of the decision.
 */
export const paragraphPreview = (
  paragraphs: readonly CitedParagraph[],
  limit = PARAGRAPH_PREVIEW_CHARACTER_LIMIT,
): ParagraphPreview => {
  const shown: CitedParagraph[] = [];
  let remaining = limit;
  for (const paragraph of paragraphs) {
    if (paragraph.text.length <= remaining) {
      shown.push(paragraph);
      remaining -= paragraph.text.length;
      continue;
    }
    const text = cutAtWord(paragraph.text, remaining);
    if (text.length > 0) {
      shown.push({
        anchorId: paragraph.anchorId,
        number: paragraph.number,
        text,
      });
    }
    return { paragraphs: shown, truncated: true };
  }
  return { paragraphs: shown, truncated: false };
};
