/**
 * A marked passage as the text reads, for whoever is handed the passage.
 *
 * A mark's quote and offsets are an anchor on the rendered letters, where a
 * raised 25 after 10 is "1025". They stay that way. Whoever gets the passage
 * as text gets the projection every other reader of that text gets: "10^25".
 */

import { readerAnchorInlinesOf } from "./case-law-reader.js";
import { type Block, plainTextOf } from "./document-ast.js";
import { flattenInlineText, type Inline } from "./inline.js";
import { readerTextQuoteKey } from "./reader-text-quote.js";

/** `law` for a statute, `search` for a decision. */
export type PassageProjection = "law" | "search";

type TextSpan = { startOffset: number; endOffset: number };

/** A text beside its rendered letters. */
export type PassageReading = {
  text: string;
  /** The rendered offset of each character; empty where both axes agree. */
  renderedOffsets: readonly number[];
};

/** How a run of text reads, or null where it reads as it is rendered. */
export const inlineReading = (
  inlines: readonly Inline[],
  projection: PassageProjection,
): PassageReading | null => {
  const renderedOffsets: number[] = [];
  const text = flattenInlineText(inlines, projection, renderedOffsets);
  return text === plainTextOf(inlines) ? null : { text, renderedOffsets };
};

/**
 * A rendered span on the reading's axis. A delimiter belongs to the span only
 * with what stands before it: a raised 25 marked alone is "25".
 */
export const readingSpanOf = (
  { renderedOffsets, text }: PassageReading,
  { startOffset, endOffset }: TextSpan,
): TextSpan => {
  if (renderedOffsets.length === 0) {
    return { startOffset, endOffset };
  }
  const indexFrom = (offset: number): number => {
    const index = renderedOffsets.findIndex((rendered) => rendered >= offset);
    return index === -1 ? text.length : index;
  };
  let start = indexFrom(startOffset);
  while (
    start + 1 < text.length &&
    renderedOffsets[start + 1] === renderedOffsets[start]
  ) {
    start += 1;
  }
  return {
    startOffset: start,
    endOffset: Math.max(start, indexFrom(endOffset)),
  };
};

/** A span of at least one character of the reading, as rendered offsets. */
export const renderedSpanOf = (
  { renderedOffsets }: PassageReading,
  { startOffset, endOffset }: TextSpan,
): TextSpan => ({
  startOffset: renderedOffsets[startOffset] ?? startOffset,
  endOffset: (renderedOffsets[endOffset - 1] ?? endOffset - 1) + 1,
});

type PlacedPassage = TextSpan & { blockAnchorId: string; quote: string };

/**
 * Reads marked passages in `blocks`. A passage whose words are not at its
 * position is returned as it was saved: there is no text to read it in.
 */
export const createPassageReader = (
  blocks: readonly Block[],
  projection: PassageProjection,
): ((passage: PlacedPassage) => string) => {
  let inlinesByAnchor: Map<string, readonly Inline[]> | null = null;
  const readings = new Map<string, PassageReading | null>();
  return ({ blockAnchorId, endOffset, quote, startOffset }) => {
    inlinesByAnchor ??= new Map(
      blocks
        .flatMap(readerAnchorInlinesOf)
        .map(({ anchorId, inlines }) => [anchorId, inlines]),
    );
    const inlines = inlinesByAnchor.get(blockAnchorId);
    if (inlines === undefined) {
      return quote;
    }
    let reading = readings.get(blockAnchorId);
    if (reading === undefined) {
      reading = inlineReading(inlines, projection);
      readings.set(blockAnchorId, reading);
    }
    if (reading === null) {
      return quote;
    }
    const marked = plainTextOf(inlines)
      .slice(startOffset, endOffset)
      .toWellFormed();
    if (readerTextQuoteKey(marked) !== readerTextQuoteKey(quote)) {
      return quote;
    }
    const span = readingSpanOf(reading, { startOffset, endOffset });
    const read = reading.text
      .slice(span.startOffset, span.endOffset)
      .toWellFormed();
    return read === marked ? quote : read;
  };
};
