/**
 * Czech typesetting: the spaces a line must not break at become no-break
 * spaces. Only an ASCII space is ever replaced, and only by U+00A0, so the
 * text reads the same and a second pass changes nothing.
 *
 * - inside a date: "21. 9. 2026"
 * - after a one-letter preposition or conjunction: "v Praze", "a spol."
 * - between a number and its unit or currency: "1 ks", "100 Kč", "21 %"
 * - after a section sign: "§ 12"
 * - in a thousands separator: "100 000"
 */
const NBSP = "\u00A0";

const DATE = /\d{1,2}\.[ \u00A0]?\d{1,2}\.[ \u00A0]?\d{4}/gu;
// The letter stands alone: at the start, or after whitespace, an opening
// bracket or an opening quotation mark.
const ONE_LETTER_WORD = /(?<=^|[\s(„“"‘'[])([AIKOSUVZaikosuvz]) /gu;
// Units and currencies a number is written with; a word after a number may break.
const NUMBER_UNIT =
  /(?<=\d) (?=(?:Kč|EUR|CZK|USD|GBP|PLN|€|%|‰|h|hod\.?|min|ks|kg|g|t|km|m|cm|mm|m²|m³|l|ml|Sb\.)(?=$|[\s,.;:)!?]))/gu;
const SECTION_SIGN = /(?<=§) (?=\d)/gu;
const THOUSANDS = /(?<=\d) (?=\d{3}(?!\d))/gu;

/** The one rule every invoice language shares: "§ 12" never breaks. */
export const sectionNonBreakingSpaces = (text: string): string =>
  text.replaceAll(SECTION_SIGN, () => NBSP);

export const czechNonBreakingSpaces = (text: string): string =>
  sectionNonBreakingSpaces(
    text
      .replaceAll(DATE, (date) => date.replaceAll(" ", () => NBSP))
      .replaceAll(ONE_LETTER_WORD, (_match, letter: string) => letter + NBSP)
      .replaceAll(NUMBER_UNIT, () => NBSP),
  ).replaceAll(THOUSANDS, () => NBSP);
