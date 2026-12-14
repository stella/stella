const DIGITS_AT_END = /(?<!\d)\d+$/u;
const DIGITS_AT_START = /^\d+/u;

const compareDigits = (left: string, right: string): number => {
  const width = Math.max(left.length, right.length);
  return left.padStart(width, "0").localeCompare(right.padStart(width, "0"));
};

/**
 * The number a range from `near` would end on if `tail`, after a dash, stood
 * for its last digits: 46 after 1545 is 1546, and 11 after `15c2` is `15c11`.
 * Null where that is not above `near`, so that no range is printed so. Both
 * are a regulation's section without its part.
 */
export const rangeEndAfterDash = (
  near: string,
  tail: string,
): string | null => {
  const far = DIGITS_AT_START.exec(tail)?.[0] ?? "";
  const last = DIGITS_AT_END.exec(near)?.[0];
  if (last === undefined) {
    const lead = DIGITS_AT_START.exec(near)?.[0] ?? "";
    return compareDigits(far, lead) > 0 ? far : null;
  }
  const kept = near.slice(
    0,
    Math.max(near.length - last.length, near.length - far.length),
  );
  return compareDigits(far, last.slice(-far.length)) > 0
    ? `${kept}${far}`
    : null;
};
