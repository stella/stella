/**
 * A publisher's numbered list written as one run of text: legal sentences
 * "I. …; II. …; III. …", or points "1. …", "a) …", one after another.
 *
 * Some publishers join the sentences with "; " into a single field, others
 * keep each on its own line. The reader draws each item on its own row. It
 * does so only when the whole text is such a list: the first item opens it,
 * every next marker is the next in order and stands right after the "; "
 * separator or a line break, and no other marker of the same kind follows a
 * separator. Anything else (a numeral inside a sentence such as "čl. II", a
 * skipped or repeated number, a single item) leaves the text as it is.
 *
 * The items are offsets into the untouched text: an item runs from its
 * marker to the separator before the next one, so the items and the
 * separators between them are the text, character for character.
 */

export type EnumeratedItem = {
  /** Where the item, its marker included, starts in the text. */
  start: number;
  /** Where it ends: the separator before the next item, or the text's end. */
  end: number;
  /** The marker the item opens with, as written: "II.", "3.", "b)". */
  marker: string;
};

type MarkerFamily = {
  /** The marker of the nth item, from 1. */
  markerAt: (position: number) => string;
  /** Any marker of this family, so a stray or out-of-order one is caught. */
  anyMarker: string;
};

const ROMAN_DIGITS = [
  [10, "X"],
  [9, "IX"],
  [5, "V"],
  [4, "IV"],
  [1, "I"],
] as const;

const romanNumeral = (value: number): string => {
  let rest = value;
  let numeral = "";
  for (const [amount, digits] of ROMAN_DIGITS) {
    while (rest >= amount) {
      numeral += digits;
      rest -= amount;
    }
  }
  return numeral;
};

const LETTERS = "abcdefghijklmnopqrstuvwxyz";

const FAMILIES: readonly MarkerFamily[] = [
  {
    markerAt: (position) => `${romanNumeral(position)}.`,
    anyMarker: "[IVXLCDM]+\\.",
  },
  {
    markerAt: (position) => `${String(position)}.`,
    anyMarker: "\\d+\\.",
  },
  {
    markerAt: (position) => `${LETTERS.charAt(position - 1)})`,
    anyMarker: "[a-z]\\)",
  },
];

/** The most items a list may have; past it the text is left as it is. */
const MAX_ITEMS = 26;

// What may stand between two items: the publisher's "; " or a line break,
// with the spaces around them.
const SEPARATOR = String.raw`(?:;[ \t]+|[ \t]*\n[ \t\n]*)`;
// A marker is followed by a space and is never the end of the text.
const AFTER_MARKER = String.raw`(?=[ \t]+\S)`;
// Where a stray marker may stand: before a space or at the very end, so a
// marker with nothing after it still counts as out of place.
const AFTER_STRAY_MARKER = String.raw`(?=[ \t]|$)`;

const escapeRegExp = (value: string) =>
  value.replaceAll(/[.*+?^${}()|[\]\\]/gu, (character) => `\\${character}`);

const itemsOfFamily = (
  text: string,
  family: MarkerFamily,
): EnumeratedItem[] | null => {
  const first = family.markerAt(1);
  if (!new RegExp(`^${escapeRegExp(first)}${AFTER_MARKER}`, "u").test(text)) {
    return null;
  }
  const items: EnumeratedItem[] = [];
  let start = 0;
  let marker = first;
  for (let position = 2; position <= MAX_ITEMS + 1; position++) {
    const next = position <= MAX_ITEMS ? family.markerAt(position) : undefined;
    const nextAt =
      next === undefined
        ? null
        : new RegExp(
            `${SEPARATOR}(${escapeRegExp(next)})${AFTER_MARKER}`,
            "gu",
          );
    if (nextAt !== null) {
      nextAt.lastIndex = start + marker.length;
    }
    const found = nextAt?.exec(text) ?? null;
    if (found === null) {
      items.push({ start, end: text.length, marker });
      break;
    }
    items.push({ start, end: found.index, marker });
    start = found.index + found[0].length - (next?.length ?? 0);
    marker = next ?? marker;
  }
  if (items.length < 2) {
    return null;
  }
  // No other marker of the family may follow a separator inside an item:
  // that would be a skipped, repeated or out-of-order number.
  const stray = new RegExp(
    `${SEPARATOR}${family.anyMarker}${AFTER_STRAY_MARKER}`,
    "u",
  );
  for (const item of items) {
    if (stray.test(text.slice(item.start + item.marker.length, item.end))) {
      return null;
    }
  }
  return items;
};

/**
 * The items of a numbered list written as one text, or null when the text is
 * not wholly such a list and must be shown as it is.
 */
export const enumeratedItems = (text: string): EnumeratedItem[] | null => {
  for (const family of FAMILIES) {
    const items = itemsOfFamily(text, family);
    if (items !== null) {
      return items;
    }
  }
  return null;
};
