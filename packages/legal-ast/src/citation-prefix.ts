// parser-output-unchanged: the new docket prefix is read only in the separately versioned USA scope.
/**
 * The words a decision prints before a case number, in one place.
 *
 * The same case reaches a reader under several of them: a Czech judgment
 * writes "sp. zn. 4 Tdo 1323/2020" where it invokes the ruling and
 * "č. j. 4 Tdo 1323/2020-906" where it names the file, and both name the
 * same decision. Extraction stores whichever spelling it matched, so every
 * consumer that compares or locates a citation has to see past the prefix.
 *
 * Two lists would disagree: the extractor's dedup key strips the prefix to
 * decide that two mentions are one citation, and the reader strips it to
 * mark every mention in the text. A prefix known to one and not the other
 * splits one case into two keys, or leaves a mention unmarked.
 *
 * Every source below is case-insensitive by the caller's flag, not by its
 * own spelling: "Sygn. akt" opens a Polish document header and "sygn. akt"
 * runs in its prose.
 *
 * `č` is written `[čc]\p{Mn}*` because publishers serve it both precomposed
 * (U+010D) and decomposed (U+0063 U+030C), and nothing normalizes a
 * decision's text: without the mark the class reads a decomposed "č" as a
 * bare "c" and the prefix stops matching at the caron.
 */

/** Czech/Slovak file number: `č. j.`, `č.j.`, the contracted `čj.`. */
export const CZ_FILE_NUMBER_PREFIX_SOURCE = String.raw`[čc]\p{Mn}*\.?\s*j\.:?\s*`;

/** Czech/Slovak docket reference: `sp. zn.`, `sp.zn.:`, `sp. zn` (no dot). */
const CZ_DOCKET_PREFIX_SOURCE = String.raw`sp\.\s*zn\.?:?\s*`;

/** Czech senate docket reference, used for grand-panel numbers: `sen. zn.`. */
const CZ_SENATE_PREFIX_SOURCE = String.raw`sen\.\s*zn\.:?\s*`;

/** Slovak file number (číslo konania): `č. k.`, `č.k.`. */
const SK_FILE_NUMBER_PREFIX_SOURCE = String.raw`[čc]\p{Mn}*\.\s*k\.:?\s*`;

/** Polish docket reference: `sygn.`, `sygn. akt`, `sygn.: `, `sygn. akt:`. */
const PL_DOCKET_PREFIX_SOURCE = String.raw`sygn\.\s*(?::\s*)?(?:akt\.?:?\s*)?`;

/** Any citation prefix, as a regular-expression source with no captures. */
export const CITATION_PREFIX_SOURCE = `(?:${[
  CZ_DOCKET_PREFIX_SOURCE,
  CZ_SENATE_PREFIX_SOURCE,
  CZ_FILE_NUMBER_PREFIX_SOURCE,
  SK_FILE_NUMBER_PREFIX_SOURCE,
  PL_DOCKET_PREFIX_SOURCE,
].join("|")})`;

const LEADING_CITATION_PREFIX = new RegExp(
  String.raw`^${CITATION_PREFIX_SOURCE}(?<caseNumber>.+)`,
  "isu",
);

/**
 * The bare case number: the citation with its prefix removed.
 *
 * The dotAll flag is load-bearing. `citationText` is stored verbatim,
 * line-wrap newline included, and a `.+` without it stops at the break and
 * truncates the number.
 */
export const stripCitationPrefix = (text: string): string => {
  const trimmed = text.trim();
  const caseNumber =
    LEADING_CITATION_PREFIX.exec(trimmed)?.groups?.["caseNumber"];
  return caseNumber === undefined ? trimmed : caseNumber.trim();
};

/** Printed docket labels, ordered from the longer prefix to its short form. */
export const US_DOCKET_LABELS = [
  "D. C. Civil Action No.",
  "Civil Action No.",
  "Tax Ct. Nos.",
  "Tax Ct. No.",
  "U.S. Tax Ct. Nos.",
  "U.S. Tax Ct. No.",
  "MDL Docket No.",
  "Interference Nos.",
  "Interference No.",
  "Miscellaneous No.",
  "Bankruptcy No.",
  "Reexamination No.",
  "D. C. Nos.",
  "D. C. No.",
  "Docket Nos.",
  "Docket No.",
  "Appeal Nos.",
  "Appeal No.",
  "Criminal No.",
  "Case Nos.",
  "Case No.",
  "Civil Action",
  "Interference",
  "Reexamination",
  "Bankruptcy",
  "Dockets",
  "Docket",
  "Appeals",
  "Appeal",
  "Misc.",
  "Nos.",
  "No.",
] as const;

const DOCKET_LABEL_SEPARATORS = {
  ". ": {
    pattern: String.raw`\.?\s*`,
    // A dotted abbreviation followed by a space has the same old key as
    // the undotted, spaced form. A compact dot remains part of that key.
    legacy: [" ", ".", ""],
  },
  ".": { pattern: String.raw`\.?`, legacy: [".", ""] },
  " ": { pattern: String.raw`\.?\s+`, legacy: [" "] },
} as const;

const labelSeparator = (token: string) => {
  switch (token) {
    case ". ":
    case ".":
    case " ":
      return DOCKET_LABEL_SEPARATORS[token];
    default:
      return { pattern: token, legacy: [token] };
  }
};
const DOCKET_LABEL_TOKEN = /\. |\.| |[\p{L}]+/gu;
const labelTokens = (label: string) =>
  [...label.matchAll(DOCKET_LABEL_TOKEN)].map(({ 0: token }) =>
    labelSeparator(token),
  );

const US_DOCKET_LABEL_SOURCE = US_DOCKET_LABELS.map((label) =>
  labelTokens(label)
    .map(({ pattern }) => pattern)
    .join(""),
).join("|");

const legacyLabelSpellings = (label: string) => {
  let spellings = [""];
  for (const { legacy } of labelTokens(label)) {
    spellings = spellings.flatMap((prefix) =>
      legacy.map((separator) => prefix + separator),
    );
  }
  return spellings;
};

/** Indexed pre-normalization label forms, modulo the old whitespace and dot folding. */
export const US_DOCKET_LEGACY_LABEL_SPELLINGS = [
  ...new Set(US_DOCKET_LABELS.flatMap(legacyLabelSpellings)),
];
export const US_DOCKET_PREFIX_SOURCE = String.raw`(?:${US_DOCKET_LABEL_SOURCE})(?:\s*[:,;]\s*|\s*\.\s*|\s*)(?=(?:[\p{L}]+[\p{Pd}]\s*)?\p{Nd})`;
const LEADING_US_DOCKET_LABEL = new RegExp(
  String.raw`^(?:\(\s*)?${US_DOCKET_PREFIX_SOURCE}`,
  "iu",
);

type DocketLabel = { type: "docket-label"; value: string };

type PrintedDocket = {
  original: string;
  number: string;
  qualifier?: DocketLabel;
  rangeEndQualifier?: DocketLabel;
};

const labelOf = (prefix: string): DocketLabel => ({
  type: "docket-label",
  value: prefix.replace(/^\(\s*|[:,;]\s*$/gu, "").trim(),
});
const RANGE_CONNECTOR = /(?<=\s)(?:to|thru|through|\p{Pd})\s+/iu;

export const readPrintedDocket = (text: string): PrintedDocket => {
  const original = text.trim();
  const prefix = LEADING_US_DOCKET_LABEL.exec(original)?.[0] ?? "";
  const numberWithRangeLabel = original
    .slice(prefix.length)
    .replace(/^(?<bare>\p{Nd}+(?:,\p{Nd}{3})*)\)$/u, "$<bare>")
    .replace(/(?<=\p{Nd})\.$/u, "");
  const range = RANGE_CONNECTOR.exec(numberWithRangeLabel);
  const endStart = range === null ? 0 : range.index + range[0].length;
  const endLabel =
    range === null
      ? ""
      : (LEADING_US_DOCKET_LABEL.exec(
          numberWithRangeLabel.slice(endStart),
        )?.[0] ?? "");
  return {
    original,
    number:
      endLabel === ""
        ? numberWithRangeLabel
        : numberWithRangeLabel.slice(0, endStart) +
          numberWithRangeLabel.slice(endStart + endLabel.length),
    ...(prefix === "" ? {} : { qualifier: labelOf(prefix) }),
    ...(endLabel === "" ? {} : { rangeEndQualifier: labelOf(endLabel) }),
  };
};

/** Read the bare docket behind these labels for any supplied text. */
export const stripUsDocketPrefix = (text: string): string =>
  readPrintedDocket(text).number;
