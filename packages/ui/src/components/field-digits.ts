/** Arabic keyboards type either set, whatever the interface writes. */
const ARABIC_NUMERALS = ["٠١٢٣٤٥٦٧٨٩", "۰۱۲۳۴۵۶۷۸۹"] as const;

export const createDigits = (locale: string): ReadonlyMap<string, string> => {
  const own = new Intl.NumberFormat(locale, { useGrouping: false });
  const digits = new Map<string, string>();
  for (let digit = 0; digit <= 9; digit += 1) {
    digits.set(own.format(digit), String(digit));
    for (const numerals of ARABIC_NUMERALS) {
      digits.set(numerals.charAt(digit), String(digit));
    }
  }
  return digits;
};

const DIGITS = "0123456789";

/** What a run of plain digits counts. The patterns below let nothing else in. */
export const digitValue = (digits = ""): number =>
  Array.from(digits).reduce(
    (value, digit) => value * 10 + DIGITS.indexOf(digit),
    0,
  );

/** The text with the locale's own numerals as 0 to 9. */
export const withPlainDigits = (
  text: string,
  digits: ReadonlyMap<string, string>,
): string =>
  Array.from(text, (character) => digits.get(character) ?? character).join("");
