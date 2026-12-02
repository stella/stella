/**
 * Canonical Roman numerals 1 to 399, the one definition every provision
 * reader uses: `iv`, never `iiv`, `il`, `vx` or `iiiiii`. No provision level
 * a reader serves counts past a few hundred, so `d` and `m` are not read.
 */

/** A RegExp source matching one canonical numeral (use with the `i` flag). */
export const ROMAN_NUMERAL_SOURCE = String.raw`(?=[ivxlc])c{0,3}(?:xc|xl|l?x{0,3})(?:ix|iv|v?i{0,3})`;

const ROMAN_ONLY = new RegExp(String.raw`^(?:${ROMAN_NUMERAL_SOURCE})$`, "iu");

const ROMAN_DIGITS: Readonly<Record<string, number>> = {
  i: 1,
  v: 5,
  x: 10,
  l: 50,
  c: 100,
};

/**
 * The number a canonical Roman numeral stands for (`IV` and `iv` are 4), or
 * null where the text is not one. Case-insensitive; whether a lower-case
 * word of running text may count as a numeral is the caller's rule.
 */
export const readCanonicalRoman = (value: string): number | null => {
  if (!ROMAN_ONLY.test(value)) {
    return null;
  }
  const numeral = value.toLowerCase();
  let total = 0;
  for (const [index, digit] of numeral.split("").entries()) {
    const current = ROMAN_DIGITS[digit] ?? 0;
    const next = ROMAN_DIGITS[numeral.charAt(index + 1)] ?? 0;
    total += current < next ? -current : current;
  }
  return total;
};
