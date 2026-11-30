const BRACKET_MARK = /\[[^\]\n]{1,64}\]/gu;

/**
 * Whether a translation kept the source's bracketed marks, such as `[page 20]`,
 * the same in number and in order. A mark may be translated (`[strana 20]`),
 * so only its digits must survive.
 */
export const keepsBracketMarks = (source: string, translated: string) => {
  const digits = (text: string) =>
    (text.match(BRACKET_MARK) ?? []).map((mark) => mark.replace(/\D/gu, ""));
  const expected = digits(source);
  const actual = digits(translated);
  return (
    expected.length === actual.length &&
    expected.every((mark, index) => mark === actual[index])
  );
};
