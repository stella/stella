/**
 * A case-law CELEX number: sector 6, the year, a two-letter descriptor and
 * the case number. The descriptor's first letter names the court (C the Court
 * of Justice, T the General Court, F the Civil Service Tribunal) and its
 * second the document (J judgment, O order, C opinion, T third-party
 * proceedings, …), so every document form of a court maps to that court's
 * register, `62013FO0060` (an order) as much as `62009FJ0100`.
 */
const CASE_LAW_CELEX =
  /^6(?<year>\d{4})(?<court>[CTF])[A-Z](?<num>\d{1,4})(?!\d)/u;

export const celexToCaseNumber = (celex: string): string => {
  const { year, court, num } = CASE_LAW_CELEX.exec(celex)?.groups ?? {};
  if (year === undefined || court === undefined || num === undefined) {
    return celex;
  }
  // "2024" → "24"; leading zeros of the case number drop, as text: the
  // number is a label, never arithmetic.
  return `${court}-${num.replace(/^0+(?=\d)/u, "")}/${year.slice(2)}`;
};
