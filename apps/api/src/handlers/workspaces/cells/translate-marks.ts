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
