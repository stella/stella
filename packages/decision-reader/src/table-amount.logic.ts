const SIGN = String.raw`[+\-\u2010-\u2015\u2212±]`;
/** A symbol, or a short name as `Kč`, `EUR` and `zł` are. */
const CURRENCY = String.raw`(?:\p{L}{0,3}\p{Sc}|\p{L}{1,3}\.?)`;
/** Digit groups with their separators, and the dash of `1 000,-`. */
const DIGITS = String.raw`\p{Nd}+(?:[\s.,'\u2019\u066B\u066C]\p{Nd}+)*(?:[.,][\-\u2013\u2014])?`;

const AMOUNT = new RegExp(
  String.raw`^\(?${SIGN}?\s?(?:${CURRENCY}\s?)?(?:${SIGN}\s?)?${DIGITS}\s?(?:${CURRENCY}|[%‰\u066A])?\)?$`,
  "u",
);

/** Longer than any amount: such a cell has to be able to wrap. */
const MAX_AMOUNT_LENGTH = 32;

/**
 * Whether a cell holds one number, amount or percentage and nothing else.
 * Broken at a space inside it, `120 000` reads as two numbers.
 */
export const isAmount = (text: string): boolean => {
  const trimmed = text.trim();
  return trimmed.length <= MAX_AMOUNT_LENGTH && AMOUNT.test(trimmed);
};
