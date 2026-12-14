/**
 * The number a range from `near` would end on if the digits after a dash stood
 * for its last ones: 46 after 1545 is 1546, and 12 after 9 is 12. Null where
 * they are lower than the ones they would replace, so that no range is printed
 * so. The last digits again (`340-340a`) can lead to a section beside it.
 */
export const rangeEndAfterDash = (
  near: string,
  digits: string,
): string | null => {
  const replaced = near.slice(-digits.length);
  return digits.padStart(replaced.length, "0") <
    replaced.padStart(digits.length, "0")
    ? null
    : `${near.slice(0, -digits.length)}${digits}`;
};
