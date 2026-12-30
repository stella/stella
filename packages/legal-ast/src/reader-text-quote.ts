// parser-output-unchanged: Mark placement reads existing text and never changes parser output.
import { panic } from "better-result";

import { collapseSpacedLetters } from "@stll/text-normalize";

import {
  type ReaderTextField,
  type SupplementField,
  supplementFieldOf,
} from "./reader-text-fields.js";

const LONG_PASSAGE_LENGTH = 32;

/**
 * How much text either side of a quote is kept to tell its occurrences
 * apart, in UTF-16 code units.
 */
export const READER_TEXT_QUOTE_CONTEXT_LENGTH = 32;

/** A run of text the reader anchors marks in, with its anchor. */
export type ReaderTextPiece = {
  anchorId: string;
  text: string;
  kind: ReaderTextField | "unknown" | { fields: readonly SupplementField[] };
};

/** A stored mark's position and the words it was made on. */
export type ReaderTextQuoteSelector = {
  blockAnchorId: string;
  startOffset: number;
  endOffset: number;
  quote: string;
  /** The text just before the quote in its block; also empty for older marks. */
  quotePrefix: string;
  /** The text just after the quote in its block; also empty for older marks. */
  quoteSuffix: string;
};

/** No supported match, or multiple possible matches. */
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
  raw: string;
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
  return { raw: wellFormed, text, rawIndex };
};

const compactText = (raw: string): string => compact(raw).text;

/** Whitespace-insensitive comparison key. Different words can share a key. */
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
 * Whether a span matches the compact quote, independent of placement.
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

const contextAgrees = (
  stored: string,
  actual: string,
  side: "before" | "after",
): boolean =>
  side === "before" ? actual.endsWith(stored) : actual.startsWith(stored);

type IndexedPiece = Pick<ReaderTextPiece, "anchorId" | "kind"> & {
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
  // The span must cover exactly the compact quote.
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

type PositionPolicy = "prefer-stored" | "require-unique";

/** Places stored marks in one version of a document's text. */
export type ReaderTextQuoteLocator = (
  selector: ReaderTextQuoteSelector,
) => ReaderTextQuotePlacement;

const samePlace = (anchorId: string, kind: ReaderTextPiece["kind"]) => {
  const field = supplementFieldOf(anchorId) ?? "body";
  return typeof kind === "string"
    ? kind === field
    : kind.fields.some((candidate) => candidate === field);
};

const words = (text: string) =>
  collapseSpacedLetters(text.toWellFormed()).trim().replaceAll(/\s+/gu, " ");

/** Restore word breaks across the matched context, including paragraph breaks. */
const passageWords = (
  pieces: readonly IndexedPiece[],
  { start, end }: CompactSpan,
) => {
  const fragments: string[] = [];
  for (const { compact: block, streamStart } of pieces) {
    if (streamStart >= end) {
      break;
    }
    const from = Math.max(0, start - streamStart);
    const to = Math.min(block.text.length, end - streamStart);
    if (from < to) {
      const { startOffset, endOffset } = rawSpanOf(block, {
        start: from,
        end: to,
      });
      fragments.push(block.raw.slice(startOffset, endOffset));
    }
  }
  return words(fragments.join(" "));
};

/**
 * Prefer the stored span and context unless comparing library revisions.
 * A reused anchor can still hold the same words. Older marks without context
 * cannot be distinguished from whole lines there. Elsewhere a unique long
 * passage can cross changed boundaries, while short matches need the same
 * edges, word breaks and place. Identical replacement lines can still match.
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
  ): ReaderTextQuotePlacement | null => {
    const raw = byAnchor.get(selector.blockAnchorId);
    if (raw === undefined) {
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
    const stayed =
      positionPolicy === "prefer-stored" ? inPlace(selector, quote) : null;
    if (stayed !== null) {
      return stayed;
    }

    const { pieces: indexedPieces, stream } = index();
    const short =
      quote.prefix.length + quote.needle.length + quote.suffix.length <
      LONG_PASSAGE_LENGTH;
    let occurrences = 0;
    const candidates: { piece: IndexedPiece; span: CompactSpan }[] = [];
    for (const piece of indexedPieces) {
      for (const start of compactOccurrences(
        piece.compact.text,
        quote.needle,
      )) {
        occurrences += 1;
        if (agreesInStream(stream, piece.streamStart + start, quote)) {
          candidates.push({
            piece,
            span: { start, end: start + quote.needle.length },
          });
        }
      }
    }
    const atStoredPosition =
      positionPolicy === "prefer-stored"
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
    if (others.length > 0 || (short && occurrences !== 1)) {
      return { status: "orphaned", reason: "quote_ambiguous" };
    }
    const { piece, span } = only;
    if (short) {
      const start = piece.streamStart + span.start - quote.prefix.length;
      const end = piece.streamStart + span.end + quote.suffix.length;
      const withinBlock =
        start >= piece.streamStart &&
        end <= piece.streamStart + piece.compact.text.length;
      if (
        !samePlace(selector.blockAnchorId, piece.kind) ||
        (quote.prefix === "" && span.start !== 0) ||
        (quote.suffix === "" && span.end !== piece.compact.text.length) ||
        passageWords(withinBlock ? [piece] : indexedPieces, { start, end }) !==
          words(selector.quotePrefix + selector.quote + selector.quoteSuffix)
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
