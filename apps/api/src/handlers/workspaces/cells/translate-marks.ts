const BRACKET_MARK = /\[[^\]\n]{1,64}\]/gu;

/**
 * Whether a translation kept the source's bracketed marks, such as `[page 20]`,
 * the same in number and in order. A mark's words may be translated
 * (`[strana 20]`), so only the numbers in each mark must survive, one by one.
 */
export const keepsBracketMarks = (source: string, translated: string) => {
  const marks = (text: string) =>
    Array.from(text.matchAll(BRACKET_MARK), ([mark]) =>
      Array.from(mark.matchAll(/\d+/gu), ([number]) => number).join(","),
    );
  const expected = marks(source);
  const actual = marks(translated);
  return (
    expected.length === actual.length &&
    expected.every((mark, index) => mark === actual[index])
  );
};

export const CELL_OPEN = "[[stella-translation:cell]]";
const CELL_CLOSE = "[[/stella-translation:cell]]";
const CONTROL_MARKER = /\[\[\/?stella-translation:/u;

/**
 * An answer as the translator reads it: inside one marker pair, the boundary
 * its instructions tell it to keep and to translate between.
 */
export const cellTaggedText = (text: string) =>
  `${CELL_OPEN}${text}${CELL_CLOSE}`;

/**
 * The translated answer from between its marker pair, or `null` when the pair
 * did not come back intact around a non-empty text.
 */
export const unwrapCellTranslation = (taggedText: string) => {
  const tagged = taggedText.trim();
  if (!tagged.startsWith(CELL_OPEN) || !tagged.endsWith(CELL_CLOSE)) {
    return null;
  }
  const value = tagged.slice(CELL_OPEN.length, -CELL_CLOSE.length);
  return value.trim() === "" || CONTROL_MARKER.test(value) ? null : value;
};
