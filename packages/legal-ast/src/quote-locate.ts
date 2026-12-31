/**
 * Find a model's quote inside the block it cited, as offsets into the
 * block's own text.
 *
 * Models copy text faithfully but not byte-for-byte: they straighten curly
 * quotes, turn non-breaking spaces into spaces, and collapse runs of
 * whitespace. Those spellings carry one meaning, so they are matched; any
 * other difference is a misquote and is not.
 */

import { foldQuoteText } from "./quote-fold";

type Span = { start: number; end: number };

/** A text prepared for many quotations; see `locateQuote`. */
export const foldQuotedText = (text: string) => foldQuoteText(text, "collapse");

export type FoldedQuotedText = ReturnType<typeof foldQuotedText>;

const ENDS_IN_NUMBER = /\p{Nd}\^?$/u;
const NUMBER_GOES_ON = /^\^?\p{Nd}/u;
const STARTS_IN_NUMBER = /^\^?\p{Nd}/u;
const NUMBER_CAME_BEFORE = /\p{Nd}\^?$/u;
// A caret and a digit that may be a surrogate pair.
const NUMBER_UNITS = 3;

/** Whether `[at, end)` cuts a number, or a number from its raised index. */
const cutsNumber = (text: string, at: number, end: number): boolean =>
  (ENDS_IN_NUMBER.test(text.slice(Math.max(at, end - NUMBER_UNITS), end)) &&
    NUMBER_GOES_ON.test(text.slice(end, end + NUMBER_UNITS))) ||
  (STARTS_IN_NUMBER.test(text.slice(at, Math.min(end, at + NUMBER_UNITS))) &&
    NUMBER_CAME_BEFORE.test(text.slice(Math.max(0, at - NUMBER_UNITS), at)));

/** The first occurrence of `needle` from `from` that cuts no number, or -1. */
const indexOfWholeNumbers = (
  text: string,
  needle: string,
  from: number,
): number => {
  let at = text.indexOf(needle, from);
  while (at !== -1 && cutsNumber(text, at, at + needle.length)) {
    at = text.indexOf(needle, at + 1);
  }
  return at;
};

/**
 * The span of `quote` in `text`, preferring the first occurrence at or after
 * `from` so repeated wording in one block maps to successive claims. Null
 * when the quote is not in the block, or only as part of a longer number:
 * "art. 50" is not a quote of "art. 505". A text that answers many quotations
 * is folded once with `foldQuotedText`.
 */
export const locateQuote = (
  text: string | FoldedQuotedText,
  quote: string,
  from = 0,
): Span | null => {
  const trimmed = quote.trim();
  if (trimmed.length === 0) {
    return null;
  }
  const haystack = typeof text === "string" ? foldQuotedText(text) : text;
  const needle = foldQuotedText(trimmed).folded.trim();
  const foldedFrom =
    from === 0 ? 0 : haystack.origin.findIndex((index) => index >= from);
  let at =
    foldedFrom === -1
      ? -1
      : indexOfWholeNumbers(haystack.folded, needle, foldedFrom);
  if (at === -1 && foldedFrom !== 0) {
    at = indexOfWholeNumbers(haystack.folded, needle, 0);
  }
  if (at === -1) {
    return null;
  }
  const start = haystack.origin.at(at);
  const last = haystack.origin.at(at + needle.length - 1);
  if (start === undefined || last === undefined) {
    return null;
  }
  return { start, end: last + 1 };
};
