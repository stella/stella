// parser-output-unchanged: Only library revision recovery opts into unique placement. Existing readers still prefer stored positions.
// parser-output-unchanged: Short mark placement runs when a mark is read. Parsers use only readerTextQuoteKey, which is the same.
/**
 * Where a reader's mark sits in a document whose structure may have changed
 * since it was made.
 *
 * A mark is stored as a position (a block anchor and offsets into that
 * block's text) and as the words themselves with a little of the text on
 * either side, the shape of a W3C `TextQuoteSelector`. A position alone is
 * not an identity: a re-parse that joins or splits paragraphs renumbers the
 * anchors after it, so `p-2` can name another paragraph and its offsets
 * other words. The quote is what the reader marked, so it decides: a mark is
 * placed where its quote is, or, when the quote is gone or the text gives
 * no single place for it, reported as orphaned. It is never drawn on words
 * it was not made on.
 *
 * Matching ignores whitespace: a plain space for a non-breaking one, a line
 * break a re-parse turned into a paragraph boundary or a space, a
 * letter-spaced heading. Every other character must agree.
 */

import { panic } from "better-result";

import {
  type ReaderTextField,
  type SupplementField,
  supplementFieldOf,
} from "./reader-text-fields.js";

const SHORT_QUOTE_LIMIT = 32;

/**
 * How much text either side of a quote is kept to tell its occurrences
 * apart, in UTF-16 code units. The W3C selector's own default.
 */
export const READER_TEXT_QUOTE_CONTEXT_LENGTH = 32;

/** A run of text the reader anchors marks in, with its anchor. */
export type ReaderTextPiece = {
  anchorId: string;
  text: string;
  /** A separate field, ordinary body text, or body text serving these fields. */
  kind: ReaderTextField | { fields: readonly SupplementField[] };
};

/** A stored mark's position and the words it was made on. */
export type ReaderTextQuoteSelector = {
  blockAnchorId: string;
  startOffset: number;
  endOffset: number;
  quote: string;
  /** The text just before the quote in its block; empty at the block start. */
  quotePrefix: string;
  /** The text just after the quote in its block; empty at the block end. */
  quoteSuffix: string;
};

/**
 * Why a mark has no place in the current text: its words are not there (or
 * only where the text around them contradicts the stored context), or they
 * are in several places the stored context cannot tell apart. Short quotes
 * without context may also lack a compatible whole block.
 */
export const READER_TEXT_QUOTE_ORPHAN_REASONS = [
  "quote_not_found",
  "quote_ambiguous",
] as const;
export type ReaderTextQuoteOrphanReason =
  (typeof READER_TEXT_QUOTE_ORPHAN_REASONS)[number];

type ReaderTextPosition = {
  blockAnchorId: string;
  startOffset: number;
  endOffset: number;
};

export type ReaderTextQuotePlacement =
  | ({ status: "placed" } & ReaderTextPosition)
  | { status: "orphaned"; reason: ReaderTextQuoteOrphanReason };

type CompactText = {
  text: string;
  /** UTF-16 offset in the raw text of every compact code unit. */
  rawIndex: number[];
};

const WHITESPACE = /\s/u;

/**
 * The text with every whitespace character dropped, one entry per UTF-16
 * code unit (the unit a browser selection measures, and the unit `indexOf`
 * returns). Both sides are read as Unicode scalar values first: an isolated
 * surrogate becomes U+FFFD (one unit, so offsets are unchanged) and can never
 * match half of a surrogate pair. Every whitespace character is in the BMP,
 * so dropping one never splits a pair.
 */
const compact = (raw: string): CompactText => {
  const wellFormed = raw.toWellFormed();
  let text = "";
  const rawIndex: number[] = [];
  for (let index = 0; index < wellFormed.length; index += 1) {
    const unit = wellFormed.charAt(index);
    if (WHITESPACE.test(unit)) {
      continue;
    }
    text += unit;
    rawIndex.push(index);
  }
  return { text, rawIndex };
};

const compactText = (raw: string): string => compact(raw).text;

/**
 * What identifies a quote's words, whatever whitespace they were spelled
 * with: two quotes with the same key are the same words.
 */
export const readerTextQuoteKey = (quote: string): string => compactText(quote);

type CompactSpan = { start: number; end: number };

const compactOccurrences = (haystack: string, needle: string): number[] => {
  const occurrences: number[] = [];
  if (needle.length === 0) {
    return occurrences;
  }
  for (
    let at = haystack.indexOf(needle);
    at !== -1;
    at = haystack.indexOf(needle, at + 1)
  ) {
    occurrences.push(at);
  }
  return occurrences;
};

/** Raw offsets of a compact match: its first and past its last character. */
const rawSpanOf = (
  { rawIndex }: CompactText,
  { start, end }: CompactSpan,
): { startOffset: number; endOffset: number } => {
  const startOffset = rawIndex[start];
  const last = rawIndex[end - 1];
  if (startOffset === undefined || last === undefined) {
    return panic("A compact match lies outside its own text");
  }
  return { startOffset, endOffset: last + 1 };
};

/** Every place `quote` occurs in `raw`, as offsets into `raw`. */
export const readerTextQuoteOccurrences = (
  raw: string,
  quote: string,
): { startOffset: number; endOffset: number }[] => {
  const haystack = compact(raw);
  const needle = compactText(quote);
  return compactOccurrences(haystack.text, needle).map((start) =>
    rawSpanOf(haystack, { start, end: start + needle.length }),
  );
};

const isLowSurrogate = (unit: number): boolean =>
  unit >= 0xdc_00 && unit <= 0xdf_ff;

/**
 * The context a new mark stores: up to the context length of the block's
 * text on either side of the quote, never cut through a surrogate pair, and
 * well formed so the database can hold it.
 */
export const readerTextQuoteContext = (
  text: string,
  { startOffset, endOffset }: { startOffset: number; endOffset: number },
): { quotePrefix: string; quoteSuffix: string } => {
  let from = Math.max(0, startOffset - READER_TEXT_QUOTE_CONTEXT_LENGTH);
  if (from > 0 && isLowSurrogate(text.codePointAt(from) ?? 0)) {
    from += 1;
  }
  let to = Math.min(text.length, endOffset + READER_TEXT_QUOTE_CONTEXT_LENGTH);
  if (to < text.length && isLowSurrogate(text.codePointAt(to) ?? 0)) {
    to -= 1;
  }
  return {
    quotePrefix: text.slice(from, startOffset).toWellFormed(),
    quoteSuffix: text.slice(endOffset, to).toWellFormed(),
  };
};

/**
 * Whether the words at a position are the quote. The check every drawn mark
 * passes, whoever placed it.
 */
export const readerTextQuoteMatchesAt = (
  text: string,
  {
    endOffset,
    quote,
    startOffset,
  }: { startOffset: number; endOffset: number; quote: string },
): boolean => {
  if (startOffset < 0 || endOffset > text.length || endOffset <= startOffset) {
    return false;
  }
  const needle = compactText(quote);
  return (
    needle.length > 0 &&
    compactText(text.slice(startOffset, endOffset)) === needle
  );
};

/**
 * Whether the text around an occurrence holds the whole stored context. A
 * re-segmented text keeps every word around a passage, across whatever block
 * boundary now falls there, so the passage a mark was made on always has all
 * of it; an occurrence with less text on a side, at the start or end of the
 * document, is another passage. An empty stored context asks for nothing.
 */
const contextAgrees = (
  stored: string,
  actual: string,
  side: "before" | "after",
): boolean =>
  side === "before" ? actual.endsWith(stored) : actual.startsWith(stored);

type IndexedPiece = {
  kind: ReaderTextPiece["kind"];
  anchorId: string;
  compact: CompactText;
  /** Where the piece's compact text starts in the document's. */
  streamStart: number;
};

type StoredQuote = { needle: string; prefix: string; suffix: string };

/** The first compact unit at or after a raw offset, by binary search. */
const compactIndexAtOrAfter = (rawIndex: number[], offset: number): number => {
  let low = 0;
  let high = rawIndex.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if ((rawIndex[middle] ?? Number.POSITIVE_INFINITY) < offset) {
      low = middle + 1;
    } else {
      high = middle;
    }
  }
  return low;
};

/** The compact span a stored raw position covers, if it is the quote. */
const storedSpanIn = (
  { rawIndex, text }: CompactText,
  { startOffset, endOffset }: ReaderTextQuoteSelector,
  needle: string,
): CompactSpan | null => {
  const start = compactIndexAtOrAfter(rawIndex, startOffset);
  if (start === rawIndex.length) {
    return null;
  }
  const end = start + needle.length;
  const last = rawIndex[end - 1];
  const next = rawIndex[end];
  // The stored span holds exactly the quote: no word of it falls outside,
  // and no other word falls inside.
  if (
    last === undefined ||
    last >= endOffset ||
    (next !== undefined && next < endOffset)
  ) {
    return null;
  }
  return text.slice(start, end) === needle ? { start, end } : null;
};

const placed = (
  { anchorId, compact: text }: Pick<IndexedPiece, "anchorId" | "compact">,
  span: CompactSpan,
): ReaderTextQuotePlacement => ({
  status: "placed",
  blockAnchorId: anchorId,
  ...rawSpanOf(text, span),
});

/**
 * What a stored position is worth. `prefer-stored` keeps it while its words
 * agree and asks more of a short quote without context. `trust-stored` is for
 * marks already compared with this text. `require-unique` ignores it.
 */
export type PositionPolicy =
  "prefer-stored" | "trust-stored" | "require-unique";

/** Places stored marks in one version of a document's text. */
export type ReaderTextQuoteLocator = (
  selector: ReaderTextQuoteSelector,
) => ReaderTextQuotePlacement;

const samePlace = (anchorId: string, kind: ReaderTextPiece["kind"]) => {
  const field = supplementFieldOf(anchorId);
  if (field === undefined) {
    return kind === "body" || typeof kind !== "string";
  }
  return typeof kind === "string"
    ? kind === field
    : kind.fields.includes(field);
};

/**
 * A locator over the document's anchored pieces, in reading order.
 *
 * A re-parse re-segments a text: it moves where blocks start and end, and
 * with them anchors and offsets, but it does not change the words or their
 * order. Read as one run with the whitespace dropped, the text around a
 * passage is therefore the same before and after, across whatever block
 * boundary now falls inside its context. So a candidate is an occurrence of
 * the quote inside one block whose surroundings in that run agree with the
 * whole stored context, and the mark is placed only on such a candidate:
 *
 * - by default at its stored position, which settles every mark on a
 *   text nobody re-parsed by reading one block. Across revisions use
 *   require-unique to ignore possibly reused positions;
 * - at the only candidate, when there is one;
 * - nowhere otherwise: no candidate means the words or the text around them
 *   changed, several mean nothing the mark holds tells them apart.
 *
 * Without stored context a short quote must also be unique across block
 * boundaries and fill a compatible block when relocated, under the default
 * policy.
 * Identical replacement passages can still be indistinguishable.
 */
export const createReaderTextQuoteLocator = (
  pieces: readonly ReaderTextPiece[],
  positionPolicy: PositionPolicy = "prefer-stored",
): ReaderTextQuoteLocator => {
  // Each block is compacted once, on first use, and read by both paths: a
  // text nobody re-parsed reads only the blocks its marks name, however many
  // marks a block holds.
  const compacted = new Map<ReaderTextPiece, CompactText>();
  const compactOf = (piece: ReaderTextPiece): CompactText => {
    const existing = compacted.get(piece);
    if (existing !== undefined) {
      return existing;
    }
    const text = compact(piece.text);
    compacted.set(piece, text);
    return text;
  };
  let indexed: { pieces: IndexedPiece[]; stream: string } | null = null;
  const index = () => {
    if (indexed !== null) {
      return indexed;
    }
    let stream = "";
    const indexedPieces = pieces.map((piece) => {
      const indexedPiece = {
        anchorId: piece.anchorId,
        kind: piece.kind,
        compact: compactOf(piece),
        streamStart: stream.length,
      };
      stream += indexedPiece.compact.text;
      return indexedPiece;
    });
    indexed = { pieces: indexedPieces, stream };
    return indexed;
  };
  const byAnchor = new Map<string, ReaderTextPiece>();
  for (const piece of pieces) {
    if (!byAnchor.has(piece.anchorId)) {
      byAnchor.set(piece.anchorId, piece);
    }
  }

  /** Whether the stored context agrees with the run around a span. */
  const agreesInStream = (
    stream: string,
    at: number,
    { needle, prefix, suffix }: StoredQuote,
  ): boolean =>
    contextAgrees(
      prefix,
      stream.slice(Math.max(0, at - prefix.length), at),
      "before",
    ) &&
    contextAgrees(
      suffix,
      stream.slice(at + needle.length, at + needle.length + suffix.length),
      "after",
    );

  /**
   * The stored position, when it holds the quote and its own block holds
   * the whole stored context around it: the document run there is that
   * block's text, so no other block need be read.
   */
  const inPlace = (
    selector: ReaderTextQuoteSelector,
    quote: StoredQuote,
    needsWholeBlock: boolean,
  ): ReaderTextQuotePlacement | null => {
    const raw = byAnchor.get(selector.blockAnchorId);
    if (
      raw === undefined ||
      (needsWholeBlock &&
        raw.text.slice(selector.startOffset, selector.endOffset) !==
          selector.quote)
    ) {
      return null;
    }
    const piece = { anchorId: raw.anchorId, compact: compactOf(raw) };
    const span = storedSpanIn(piece.compact, selector, quote.needle);
    if (
      span === null ||
      span.start < quote.prefix.length ||
      piece.compact.text.length - span.end < quote.suffix.length ||
      !agreesInStream(piece.compact.text, span.start, quote)
    ) {
      return null;
    }
    return placed(piece, span);
  };

  return (selector) => {
    const quote: StoredQuote = {
      needle: compactText(selector.quote),
      prefix: compactText(selector.quotePrefix),
      suffix: compactText(selector.quoteSuffix),
    };
    if (quote.needle.length === 0) {
      return { status: "orphaned", reason: "quote_not_found" };
    }
    const storedPiece =
      positionPolicy !== "require-unique"
        ? byAnchor.get(selector.blockAnchorId)
        : undefined;
    const needsWholeBlock =
      positionPolicy === "prefer-stored" &&
      quote.prefix === "" &&
      quote.suffix === "" &&
      quote.needle.length < SHORT_QUOTE_LIMIT &&
      // A block that is still exactly the quote was not replaced or extended.
      (storedPiece === undefined ||
        compactOf(storedPiece).text !== quote.needle);
    const stayed =
      positionPolicy !== "require-unique"
        ? inPlace(selector, quote, needsWholeBlock)
        : null;
    if (stayed !== null) {
      return stayed;
    }

    const { pieces: indexedPieces, stream } = index();
    const candidates: { piece: IndexedPiece; span: CompactSpan }[] = [];
    for (const piece of indexedPieces) {
      for (const start of compactOccurrences(
        piece.compact.text,
        quote.needle,
      )) {
        if (agreesInStream(stream, piece.streamStart + start, quote)) {
          candidates.push({
            piece,
            span: { start, end: start + quote.needle.length },
          });
        }
      }
    }
    const atStoredPosition =
      positionPolicy !== "require-unique" && !needsWholeBlock
        ? candidates.find(
            ({ piece, span }) =>
              piece.anchorId === selector.blockAnchorId &&
              rawSpanOf(piece.compact, span).startOffset ===
                selector.startOffset,
          )
        : undefined;
    if (atStoredPosition !== undefined) {
      return placed(atStoredPosition.piece, atStoredPosition.span);
    }
    const [only, ...others] = candidates;
    if (only === undefined) {
      return { status: "orphaned", reason: "quote_not_found" };
    }
    if (others.length > 0) {
      return { status: "orphaned", reason: "quote_ambiguous" };
    }
    const { piece, span } = only;
    if (needsWholeBlock) {
      if (stream.indexOf(quote.needle) !== stream.lastIndexOf(quote.needle)) {
        return { status: "orphaned", reason: "quote_ambiguous" };
      }
      if (
        piece.compact.text !== quote.needle ||
        !samePlace(selector.blockAnchorId, piece.kind)
      ) {
        return { status: "orphaned", reason: "quote_not_found" };
      }
    }
    return placed(piece, span);
  };
};

type PlacedReaderMarks<T extends ReaderTextQuoteSelector> = {
  /** The marks with a place in this text, at that place. */
  placed: T[];
  /** The marks without one, unchanged, with the reason. */
  orphaned: { mark: T; reason: ReaderTextQuoteOrphanReason }[];
};

/**
 * Every mark placed in the current text or set aside as orphaned. A placed
 * mark carries its current anchor and offsets; its stored ones may name
 * other words now and are not passed on.
 */
export const placeReaderMarks = <T extends ReaderTextQuoteSelector>(
  marks: readonly T[],
  pieces: readonly ReaderTextPiece[],
  positionPolicy?: PositionPolicy,
): PlacedReaderMarks<T> => {
  const locate = createReaderTextQuoteLocator(pieces, positionPolicy);
  const result: PlacedReaderMarks<T> = { placed: [], orphaned: [] };
  for (const mark of marks) {
    const placement = locate(mark);
    switch (placement.status) {
      case "placed":
        result.placed.push({
          ...mark,
          blockAnchorId: placement.blockAnchorId,
          startOffset: placement.startOffset,
          endOffset: placement.endOffset,
        });
        break;
      case "orphaned":
        result.orphaned.push({ mark, reason: placement.reason });
        break;
      default:
        placement satisfies never;
        return panic("Unhandled reader mark placement");
    }
  }
  return result;
};
