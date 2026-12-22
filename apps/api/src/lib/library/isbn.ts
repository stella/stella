const ISBN_CANDIDATE_PATTERN =
  /\b(?:ISBN(?:-1[03])?:?[ \t]{0,4})?([0-9][0-9 -]{8,16}[0-9Xx])\b/gu;

const asciiDigit = (str: string, idx: number): number =>
  (str.codePointAt(idx) ?? 48) - 48;

export const validateIsbnChecksum = (raw: string): string | null => {
  const digits = raw.replaceAll(/[-\s]/gu, "").toUpperCase();
  if (digits.length === 13 && /^\d{13}$/u.test(digits)) {
    let sum = 0;
    for (let index = 0; index < 12; index += 1) {
      const digit = asciiDigit(digits, index);
      sum += index % 2 === 0 ? digit : digit * 3;
    }
    const check = (10 - (sum % 10)) % 10;
    return check === asciiDigit(digits, 12) ? digits : null;
  }
  if (digits.length === 10 && /^\d{9}[\dX]$/u.test(digits)) {
    let sum = 0;
    for (let index = 0; index < 9; index += 1) {
      sum += asciiDigit(digits, index) * (10 - index);
    }
    const last = digits[9] === "X" ? 10 : asciiDigit(digits, 9);
    return (sum + last) % 11 === 0 ? digits : null;
  }
  return null;
};

/** The first ISBN of a text whose check digit is right, as bare digits. */
export const extractFirstValidIsbn = (text: string): string | null => {
  for (const match of text.matchAll(ISBN_CANDIDATE_PATTERN)) {
    const candidate = match[1];
    if (!candidate) {
      continue;
    }
    const validated = validateIsbnChecksum(candidate);
    if (validated !== null) {
      return validated;
    }
  }
  return null;
};
