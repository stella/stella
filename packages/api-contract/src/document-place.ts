/** "3.", "3.2", "(3)", "(8a)", "(iv)", "§ 5": an open document may number the
 *  same paragraph by itself. Only to find a paragraph again: a comparison of
 *  two versions reads its numbers with more care. */
const PARAGRAPH_NUMBERING =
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

/** A place, and how many paragraphs of its document say the same. */
export type CountedDocumentPlace = DocumentPlace & { twins: number };

type FoundBlock<Block> = {
  block: Block;
  /** "unsure" where the document was edited since and holds more or fewer
   *  blocks that say the same: this may be another of them. */
  match: "exact" | "unsure";
};

/** The block that stands at `place`; where fewer blocks say the same, the last
 *  one that does. */
export const blockAtPlace = <Block extends { text: string }>(
  blocks: readonly Block[],
  { key, nth, twins }: CountedDocumentPlace,
): FoundBlock<Block> | null => {
  const same = blocks.filter(({ text }) => documentPlaceKey(text) === key);
  const block = same[nth] ?? same.at(-1);
  return block === undefined
    ? null
    : { block, match: same.length === twins ? "exact" : "unsure" };
};
