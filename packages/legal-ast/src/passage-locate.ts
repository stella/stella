// parser-output-unchanged: list operations retain element order, numeric bounds and predicate ordering.
/**
 * Find a passage an answer quotes from a matter document, in the document's
 * extracted text on the server or in one PDF page's text in the viewer. Both
 * sides call this, so a passage the server verified is the passage the viewer
 * highlights.
 *
 * Extraction breaks lines, splits words with a hyphen at a line end and adds or
 * loses spaces between words, so none of those count. Quote marks and dashes
 * match their variants (`foldQuoteText`). Every other character, letter case
 * included, must be the document's: a quote that differs is a misquote.
 */

import { pushEach } from "@stll/collections";
import { normalizeUnicode } from "@stll/text-normalize";

import { quotePieces } from "./answer-quote";
import { foldQuoteText } from "./quote-fold";
import { WORD_NON_BREAKING_HYPHEN } from "./word-hyphens";

type Span = { start: number; end: number };

/**
 * Shorter passages prove nothing and land anywhere: "the Seller" occurs on
 * every page of a contract. Counted in folded characters, without whitespace.
 */
export const DOCUMENT_PASSAGE_MIN_CHARS = 12;

const SOFT_HYPHEN = "\u00AD";
const WORD_HYPHENS: ReadonlySet<string> = new Set([
  "-",
  "\u2010",
  WORD_NON_BREAKING_HYPHEN,
]);
const COMBINING_MARK = /\p{M}/u;
// Code points, not UTF-16 units: a letter may be astral or end in a mark.
const ENDS_IN_LETTER = /[\p{L}\p{M}]$/u;
const STARTS_WITH_LETTER = /^\p{L}/u;
const LINE_BREAK = /[\n\r]/u;

/**
 * Per folded UTF-16 unit, the original offsets of the character it came
 * from: `start` where that character begins, `end` where it ends, so a match
 * maps back to whole characters of the original.
 */
type FoldedPassageText = { folded: string; start: number[]; end: number[] };

/**
 * `text` without whitespace and soft hyphens, each letter with its combining
 * marks in one composed form (NFC), so text extracted decomposed matches a
 * quote typed composed. With `joinLineHyphens`, also without a hyphen that
 * ends a line between two letters, which extraction leaves where a word was
 * split across lines.
 */
const foldPassageText = (
  text: string,
  joinLineHyphens: boolean,
): FoldedPassageText => {
  const { folded, origin } = foldQuoteText(text, "drop");
  let joined = "";
  const start: number[] = [];
  const end: number[] = [];
  let index = 0;
  while (index < folded.length) {
    let clusterEnd = index + 1;
    while (
      clusterEnd < folded.length &&
      COMBINING_MARK.test(folded.charAt(clusterEnd))
    ) {
      clusterEnd += 1;
    }
    const cluster = folded.slice(index, clusterEnd);
    const first = origin.at(index);
    const last = origin.at(clusterEnd - 1);
    const next = origin.at(clusterEnd);
    index = clusterEnd;
    if (first === undefined || last === undefined || cluster === SOFT_HYPHEN) {
      continue;
    }
    const splitsWord =
      joinLineHyphens &&
      WORD_HYPHENS.has(cluster) &&
      next !== undefined &&
      ENDS_IN_LETTER.test(text.slice(Math.max(0, first - 2), first)) &&
      STARTS_WITH_LETTER.test(folded.slice(clusterEnd, clusterEnd + 2)) &&
      LINE_BREAK.test(text.slice(first + 1, next));
    if (splitsWord) {
      continue;
    }
    const composed = normalizeUnicode(cluster, "NFC");
    joined += composed;
    // One entry per UTF-16 unit, as `indexOf` counts them.
    const units = { length: composed.length };
    pushEach(
      start,
      Array.from(units, () => first),
    );
    pushEach(
      end,
      Array.from(units, () => last + 1),
    );
  }
  return { folded: joined, start, end };
};

const spanIn = (
  text: string,
  needle: string,
  joinLineHyphens: boolean,
): Span | null => {
  const haystack = foldPassageText(text, joinLineHyphens);
  const at = haystack.folded.indexOf(needle);
  if (at === -1) {
    return null;
  }
  const spanStart = haystack.start.at(at);
  const spanEnd = haystack.end.at(at + needle.length - 1);
  return spanStart === undefined || spanEnd === undefined
    ? null
    : { start: spanStart, end: spanEnd };
};

/**
 * The quoted passage, folded for matching, or null when it cannot locate
 * anything: empty, elided ("…" marks text the answer left out, so the
 * passage is not one run of the document) or too short to prove a place.
 */
export const documentPassageNeedle = (quote: string): string | null => {
  const pieces = quotePieces(quote);
  const piece = pieces.at(0);
  if (pieces.length !== 1 || piece === undefined) {
    return null;
  }
  const needle = foldPassageText(piece, false).folded;
  return needle.length >= DOCUMENT_PASSAGE_MIN_CHARS ? needle : null;
};

/**
 * The first place `quote` occurs in `text`, as offsets into `text`, or null.
 * A hyphen at a line end is first read as splitting a word and then, if that
 * finds nothing, as the document's own hyphen ("Česko-\nslovensko").
 */
export const locateDocumentPassage = (
  text: string,
  quote: string,
): Span | null => {
  const needle = documentPassageNeedle(quote);
  if (needle === null) {
    return null;
  }
  return spanIn(text, needle, true) ?? spanIn(text, needle, false);
};
