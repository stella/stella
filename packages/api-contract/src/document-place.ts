/** "3.", "3.2", "(3)", "(8a)", "(iv)", "§ 5": numbering moves by itself and is no edit. */
export const PARAGRAPH_NUMBERING =
  /^(?:(?:§|Čl\.|Článek|Article|Art\.|Section)\s*)?(?:\d+(?:\.\d+)+\.?|(?:\d+|[IVXLC]+)[.)]|\(?\p{Ll}\)|\((?:\d+\p{Ll}{0,2}|\p{Ll}{2}|[ivxlc]+)\))\s+/u;

const KEY_LENGTH = 200;

/**
 * One paragraph of a document, named by what it says: the reader of a stored
 * file and the open editor split a document alike, but share no ids.
 */
export type DocumentPlace = {
  /** From `documentPlaceKey`. */
  key: string;
  /** How many paragraphs before it say the same. */
  nth: number;
};

/** The letters and digits a paragraph starts with, without its number. Spaces,
 *  breaks and hyphens come out of a file in more than one way. */
export const documentPlaceKey = (text: string): string =>
  text
    .replaceAll(/\s+/gu, " ")
    .trim()
    .replace(PARAGRAPH_NUMBERING, "")
    .replaceAll(/[^\p{L}\p{N}]+/gu, "")
    .slice(0, KEY_LENGTH);

/** The block that stands at `place`. In a document edited since, where fewer
 *  blocks say the same, the last one that does. */
export const blockAtPlace = <Block extends { text: string }>(
  blocks: readonly Block[],
  { key, nth }: DocumentPlace,
): Block | null => {
  let found: Block | null = null;
  let before = 0;
  for (const block of blocks) {
    if (documentPlaceKey(block.text) !== key) {
      continue;
    }
    found = block;
    if (before === nth) {
      break;
    }
    before += 1;
  }
  return found;
};
