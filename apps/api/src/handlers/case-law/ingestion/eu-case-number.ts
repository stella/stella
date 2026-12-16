/**
 * The one reading of the Court's case-law numbers: a sector 6 CELEX number,
 * and a docket as a label prints it. Both answer a docket or a typed refusal,
 * never the text they could not read.
 */

/**
 * The dashes a docket is printed with (hyphen-minus, non-breaking hyphen,
 * en dash, minus sign, hyphen), as the members of a character class. Every
 * docket pattern takes them from this one place.
 */
export const DASHES = String.raw`\-‑–−‐`;
export const DASH = `[${DASHES}]`;

/**
 * Leading zeros of a case number drop, as text: the number is a label,
 * never arithmetic. "0042" → "42", "000" → "0".
 */
const unpadded = (num: string) => num.replace(/^0+(?=\d)/u, "");

/**
 * A case-law CELEX number: sector 6, the year, a two-letter descriptor, the
 * case number in four digits, and the number of an act beside the first or of
 * a corrigendum. The descriptor's first letter names the court (C the Court
 * of Justice, T the General Court, F the Civil Service Tribunal) and its
 * second the document (J judgment, O order, C opinion, T third-party
 * proceedings, …), so every document form of a court maps to that court's
 * register, `62013FO0060` (an order) as much as `62009FJ0100`.
 */
const CASE_LAW_CELEX =
  /^6(?<year>\d{4})(?<court>[CTF])(?<document>[A-Z])(?<num>\d{4})(?<corrigendum>R(?=\())?(?:\(\d+\))?$/u;

/**
 * The years a court registered cases in. A docket prints two digits of its
 * year, so it names one case only within a hundred years of the first.
 */
const REGISTER_YEARS = {
  C: { first: 1953, last: 2052 },
  T: { first: 1989, last: 2052 },
  F: { first: 2005, last: 2016 },
} as const satisfies Record<string, { first: number; last: number }>;
type EuCourt = keyof typeof REGISTER_YEARS;

const isEuCourt = (letter: string): letter is EuCourt =>
  Object.hasOwn(REGISTER_YEARS, letter);

export type CelexRefusal = {
  type: "refused";
  /**
   * `malformed` is no case-law CELEX number; `impossible` has its form, and a
   * year or case number its court's register cannot hold.
   */
  reason: "malformed" | "impossible";
};

type CaseLawCelex = {
  type: "read";
  court: EuCourt;
  /** The descriptor's second letter. */
  document: string;
  corrigendum: boolean;
  /** The docket as the Court prints it today: `C-42/21`. */
  docket: string;
};

export const readCaseLawCelex = (
  celex: string,
): CaseLawCelex | CelexRefusal => {
  const { year, court, document, num, corrigendum } =
    CASE_LAW_CELEX.exec(celex)?.groups ?? {};
  if (
    year === undefined ||
    court === undefined ||
    document === undefined ||
    num === undefined ||
    !isEuCourt(court)
  ) {
    return { type: "refused", reason: "malformed" };
  }
  const { first, last } = REGISTER_YEARS[court];
  if (Number(year) < first || Number(year) > last || num === "0000") {
    return { type: "refused", reason: "impossible" };
  }
  return {
    type: "read",
    court,
    document,
    corrigendum: corrigendum !== undefined,
    // "2024" → "24".
    docket: `${court}-${unpadded(num)}/${year.slice(2)}`,
  };
};

type DocketReading = { type: "docket"; docket: string };

/** The docket a CELEX number names, whatever document of the case it is. */
export const celexToCaseNumber = (
  celex: string,
): DocketReading | CelexRefusal => {
  const read = readCaseLawCelex(celex);
  return read.type === "read" ? { type: "docket", docket: read.docket } : read;
};

type DocketRefusal = {
  type: "refused";
  /**
   * `court_unstated` is a docket without its court's letter from a year when
   * several courts held cases.
   */
  reason: "not_a_docket" | "court_unstated";
};

/** A docket's court letter, its case number, its year, and the rest. */
const EU_DOCKET = new RegExp(
  String.raw`^(?:(?<court>[CTF])\s*${DASH}\s*)?(?<num>\d+)\/(?<year>(?:19|20)?\d{2})(?<rest>(?!\d).*)$`,
  "isu",
);

/**
 * The last year whose cases were all the Court of Justice's: its dockets had
 * no letter, `214/85`, until the General Court opened in 1989.
 */
const LAST_LETTERLESS_YEAR = 1988;

/**
 * An EU docket in the form {@link celexToCaseNumber} gives: a label in lower
 * case, or one that pads the case number, `c-0042/21 P-DEP`, reads as
 * `C-42/21 P-DEP`, and a docket from before the letters, `0214/85`, as
 * `C-214/85`.
 */
export const readEuDocket = (text: string): DocketReading | DocketRefusal => {
  const { court, num, year, rest } = EU_DOCKET.exec(text)?.groups ?? {};
  if (num === undefined || year === undefined || rest === undefined) {
    return { type: "refused", reason: "not_a_docket" };
  }
  if (court !== undefined) {
    return {
      type: "docket",
      docket: `${court.toUpperCase()}-${unpadded(num)}/${year}${rest}`,
    };
  }
  // Two digits name a year of the last century: no letterless docket is later.
  const full = year.length === 4 ? Number(year) : 1900 + Number(year);
  return full >= REGISTER_YEARS.C.first && full <= LAST_LETTERLESS_YEAR
    ? { type: "docket", docket: `C-${unpadded(num)}/${year}${rest}` }
    : { type: "refused", reason: "court_unstated" };
};
