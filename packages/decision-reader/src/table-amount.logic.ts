const SIGN = String.raw`[+\-\u2010-\u2015\u2212±]`;
/** A symbol, or a short name as `Kč`, `EUR` and `zł` are. */
const CURRENCY = String.raw`(?:\p{L}{0,3}\p{Sc}|\p{L}{1,3}\.?)`;
/** Digit groups with their separators, and the dash of `1 000,-`. */
const DIGITS = String.raw`\p{Nd}+(?:[\s.,'\u2019\u066B\u066C]\p{Nd}+)*(?:[.,][\-\u2013\u2014])?`;

const AMOUNT = new RegExp(
  String.raw`^\(?${SIGN}?\s?(?:${CURRENCY}\s?)?(?:${SIGN}\s?)?${DIGITS}\s?(?:${CURRENCY}|[%‰\u066A])?\)?$`,
  "u",
);

/** `0101` names a thing; its digits are not read as a quantity. */
const CODE = /^0\p{Nd}/u;

export const isCode = (text: string): boolean => CODE.test(text.trim());

/** Currencies that are printed by a name of their own, not by their code. */
const CURRENCY_NAMES: ReadonlySet<string> = new Set([
  "DM",
  "Fr",
  "Ft",
  "Kč",
  "Kčs",
  "Kr",
  "Rs",
  "kr",
  "lei",
  "zł",
]);
const CURRENCY_CODES: ReadonlySet<string> = new Set(
  Intl.supportedValuesOf("currency"),
);

const isCurrency = (letters: string): boolean =>
  CURRENCY_NAMES.has(letters) || CURRENCY_CODES.has(letters);

const LETTERS_BEFORE = /^(?<letters>\p{L}{1,3})\.?\s?\p{Nd}/u;
const LETTERS_ATTACHED = /\p{Nd}(?<letters>\p{L}|bis|ter)$/iu;

/**
 * Whether the letters beside a number make it the name of a provision, as in
 * `čl. 5` and `4a`, where a currency would make it an amount.
 */
export const isReference = (text: string): boolean => {
  const trimmed = text.trim();
  const letters =
    LETTERS_BEFORE.exec(trimmed)?.groups?.["letters"] ??
    LETTERS_ATTACHED.exec(trimmed)?.groups?.["letters"];
  return letters !== undefined && !isCurrency(letters);
};

/** `1.5` and `1.5.2026`: a day and a month, where a day is written first. */
const DAY_AND_MONTH =
  /^(?:0?[1-9]|[12]\d|3[01])\.(?:0?[1-9]|1[0-2])(?:\.\d{2,4})?$/u;

/** `(1)` numbers a row, and a spreadsheet takes brackets for a minus and drops
 *  a plus. */
const BRACKET_OR_PLUS = /[()+]/u;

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

/**
 * Whether a spreadsheet may read the cell as a number without changing what it
 * says: it drops the zeros of a code, takes `1.5` for a date where a day is
 * written first, and `(1)` for -1.
 */
export const isSpreadsheetNumber = (text: string): boolean =>
  isAmount(text) &&
  !isCode(text) &&
  !BRACKET_OR_PLUS.test(text) &&
  !DAY_AND_MONTH.test(text.trim());
