// New York Department of State DOS ID.
//
// The dos_id column in the Active Corporations snapshot is text holding
// 1 to 7 digits with no zero padding (the shortest IDs in the dataset
// are "10" and "100"). Callers may add padding or whitespace, so inputs
// are normalized by trimming whitespace and stripping leading zeros.

export const normalizeDosId = (input: string): string => {
  const digits = input.trim().replaceAll(/\s/gu, "").replace(/^0+/u, "");
  return digits.length === 0 ? "0" : digits;
};

export const validateDosId = (input: string): boolean => {
  const normalized = normalizeDosId(input);
  if (!/^\d{1,7}$/u.test(normalized)) {
    return false;
  }
  // "0" alone is not a real DOS ID; reject it so callers do not query
  // the snapshot with an obviously invalid lookup.
  return normalized !== "0";
};
