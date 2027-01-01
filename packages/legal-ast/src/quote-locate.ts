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

// A decimal digit and a dash can each occupy two UTF-16 units, plus the caret.
const NUMBER_UNITS = 5;

/** Check both folded and literal quotes, including cuts on either side of a sign. */
export const cutsQuoteNumber = (text: string, border: number): boolean => {
  const left = text.slice(Math.max(0, border - NUMBER_UNITS), border);
  const right = text.slice(border, border + NUMBER_UNITS);
  return (
    (/\p{Nd}$/u.test(left) && /^(?:\^[\p{Dash}+⁺]?)?\p{Nd}/u.test(right)) ||
    (/\p{Nd}\^$/u.test(left) && /^[\p{Dash}+⁺]?\p{Nd}/u.test(right)) ||
    (/\p{Nd}\^[\p{Dash}+⁺]$/u.test(left) && /^\p{Nd}/u.test(right)) ||
    (/\p{Nd}$/u.test(left) && /^[⁻⁺]?[⁰¹²³⁴⁵⁶⁷⁸⁹]/u.test(right)) ||
    (/\p{Nd}[⁻⁺]$/u.test(left) && /^[⁰¹²³⁴⁵⁶⁷⁸⁹]/u.test(right))
  );
};

/** The first occurrence of `needle` from `from` that cuts no number, or -1. */
const indexOfWholeNumbers = (
  text: string,
  needle: string,
  from: number,
): number => {
  let at = text.indexOf(needle, from);
  while (
    at !== -1 &&
    (cutsQuoteNumber(text, at) || cutsQuoteNumber(text, at + needle.length))
  ) {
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
