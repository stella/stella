// parser-output-unchanged: the new docket prefix is read only in the separately versioned USA scope.
// parser-output-unchanged: a doubled prefix dot changes no stored output (measured 2026-12-09: every source's fixtures and 1,023 corpus decisions plus 454 stored payloads strip every extracted citation and docket alike).
// parser-output-unchanged: [case-law-citations] a doubled prefix dot extracts the same citations (measured 2026-12-09 over every source's fixtures and the sampled corpus decisions).
// parser-output-unchanged: [case-law-reviews] a doubled prefix dot extracts the same review outcomes (measured 2026-12-09 over every source's fixtures and the sampled corpus decisions).
import { normalizeUnicode } from "@stll/text-normalize";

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

/**
 * The prefixes as the stripper reads them: an abbreviation dot may be typed
 * twice or three times (`sygn.. I Ca 1/11`, `sp.. zn. 4 Tdo 1/20`), in every
 * prefix alike. Matching in running text keeps the single dot, so a doubled
 * dot never widens what the extractor captures.
 */
const STRIPPED_PREFIX_SOURCE = CITATION_PREFIX_SOURCE.replaceAll(
  /\\\.(\?)?/gu,
  (_dot: string, optional: string | undefined) =>
    optional === undefined ? String.raw`\.{1,3}` : String.raw`\.{0,3}`,
);

const LEADING_CITATION_PREFIX = new RegExp(
  String.raw`^${STRIPPED_PREFIX_SOURCE}(?<caseNumber>.+)`,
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

/** Ordered printed forms. Only plain labels may classify a free-text query. */
const US_DOCKET_LABELS_BY_USE = [
  { label: "D. C. Civil Action No.", use: "printed" },
  { label: "Civil Action No.", use: "query" },
  { label: "Tax Ct. Nos.", use: "printed" },
  { label: "Tax Ct. No.", use: "printed" },
  { label: "U.S. Tax Ct. Nos.", use: "printed" },
  { label: "U.S. Tax Ct. No.", use: "printed" },
  { label: "MDL Docket No.", use: "printed" },
  { label: "Interference Nos.", use: "printed" },
  { label: "Interference No.", use: "printed" },
  { label: "Miscellaneous No.", use: "printed" },
  { label: "Bankruptcy No.", use: "printed" },
  { label: "Reexamination No.", use: "printed" },
  { label: "D. C. Nos.", use: "printed" },
  { label: "D. C. No.", use: "printed" },
  { label: "Docket Nos.", use: "printed" },
  { label: "Docket No.", use: "query" },
  { label: "Appeal Nos.", use: "printed" },
  { label: "Appeal No.", use: "printed" },
  { label: "Criminal No.", use: "printed" },
  { label: "Case Nos.", use: "printed" },
  { label: "Case No.", use: "query" },
  { label: "Civil Action", use: "printed" },
  { label: "Interference", use: "printed" },
  { label: "Reexamination", use: "printed" },
  { label: "Bankruptcy", use: "printed" },
  { label: "Dockets", use: "query" },
  { label: "Docket", use: "query" },
  { label: "Appeals", use: "printed" },
  { label: "Appeal", use: "printed" },
  { label: "Misc.", use: "printed" },
  { label: "Nos.", use: "query" },
  { label: "No.", use: "query" },
] as const;
export const US_DOCKET_LABELS = US_DOCKET_LABELS_BY_USE.map(
  ({ label }) => label,
);

const labelPattern = (label: string) =>
  label.replaceAll(/\. |\.| /gu, (token) => {
    switch (token) {
      case ". ":
        return String.raw`\.?\s*`;
      case ".":
        return String.raw`\.?`;
      default:
        return String.raw`\.?\s+`;
    }
  });

const NUMBER_TOKEN_SOURCE = String.raw`(?=\S*\p{Nd})\S+`;
const docketPrefixSource = (labels: readonly string[]) => {
  const separated = labels.map(labelPattern).join("|");
  const glued = labels
    .filter((label) => label.endsWith("."))
    .map((label) => String.raw`${labelPattern(label.slice(0, -1))}\.`)
    .join("|");
  return String.raw`(?:(?:${separated})(?:[:,;])?\s+|(?:${glued}))(?=${NUMBER_TOKEN_SOURCE})`;
};

export const US_DOCKET_PREFIX_SOURCE = docketPrefixSource(US_DOCKET_LABELS);
export const US_QUERY_DOCKET_PREFIX_SOURCE = docketPrefixSource(
  US_DOCKET_LABELS_BY_USE.filter(({ use }) => use === "query").map(
    ({ label }) => label,
  ),
);
const LEADING_US_DOCKET_LABEL = new RegExp(
  String.raw`^(?:\(\s*)?${US_DOCKET_PREFIX_SOURCE}`,
  "iu",
);
const CHAINED_DOCKET_LABEL = new RegExp(
  String.raw`(?:${US_DOCKET_LABELS.map(labelPattern).join("|")}),\s*`,
  "iuy",
);
const NUMBER_TOKEN_AT_START = new RegExp(`^${NUMBER_TOKEN_SOURCE}`, "u");

const docketLabelPrefixOf = (value: string): string => {
  const direct = LEADING_US_DOCKET_LABEL.exec(value)?.[0];
  if (direct !== undefined) {
    return direct;
  }
  const start = /^\(\s*/u.exec(value)?.[0].length ?? 0;
  CHAINED_DOCKET_LABEL.lastIndex = start;
  let end = start;
  while (CHAINED_DOCKET_LABEL.test(value)) {
    end = CHAINED_DOCKET_LABEL.lastIndex;
  }
  return end > start && NUMBER_TOKEN_AT_START.test(value.slice(end))
    ? value.slice(0, end)
    : "";
};

const MISCELLANEOUS_LABEL = String.raw`misc\.?`;
const MISCELLANEOUS_DOCKET_SUFFIX = new RegExp(
  String.raw`(?:,\s*|(?<=\s))${MISCELLANEOUS_LABEL}$`,
  "iu",
);
const ORIGINAL_DOCKET_LABEL = String.raw`orig(?:inal|\.)?`;
const POSTFIX_DOCKET_LABEL = new RegExp(
  `^(?:${MISCELLANEOUS_LABEL}|${ORIGINAL_DOCKET_LABEL})$`,
  "iu",
);

export const isPostfixDocketLabel = (value: string): boolean =>
  POSTFIX_DOCKET_LABEL.test(value.trim());
const PARENTHETICAL_DOCKET_SUFFIX = /\([^()]*\)$/u;
const ORIGINAL_DOCKET = new RegExp(
  String.raw`^(?:\d{2}o(?<electronic>\d{1,4})|(?<printed>\d{1,4}),?\s+${ORIGINAL_DOCKET_LABEL})$`,
  "iu",
);
const RANGE_CONNECTOR = /(?<=\s)(?:to|thru|through|\p{Pd})\s+/iu;
const TRAILING_DOCKET_PERIOD =
  /(?<docketEnd>[\p{Nd})]|\p{Pd} *[ivxlcdm]+)\.$/iu;

const withoutDocketWrapper = (value: string): string => {
  if (!value.startsWith("(")) {
    return value;
  }
  let depth = 0;
  for (const { 0: character, index } of value.matchAll(/[()]/gu)) {
    depth += character === "(" ? 1 : -1;
    if (depth === 0) {
      const after = value.slice(index + 1);
      return after === "" || after === "."
        ? value.slice(1, index).trim()
        : value;
    }
  }
  return value;
};

type DocketLabel = { type: "docket-label"; value: string };
type DocketSuffix = { type: "docket-suffix"; value: string };
type PrintedDocket = {
  original: string;
  number: string;
  key: string;
  originalJurisdictionNumber?: string;
  endpointNumbers?: readonly [string, string];
  qualifier?: DocketLabel;
  rangeEndQualifier?: DocketLabel;
  suffixQualifiers: readonly (DocketLabel | DocketSuffix)[];
};

const labelOf = (prefix: string): DocketLabel => ({
  type: "docket-label",
  value: prefix.replace(/^\(\s*|[:,;]\s*$/gu, "").trim(),
});

export const readPrintedDocket = (text: string): PrintedDocket => {
  const original = text.trim();
  const unwrapped = withoutDocketWrapper(original);
  const prefix = docketLabelPrefixOf(unwrapped);
  let number = unwrapped
    .slice(prefix.length)
    .replace(/^(?<bare>\p{Nd}+(?:,\p{Nd}{3})*)\)$/u, "$<bare>")
    .replace(TRAILING_DOCKET_PERIOD, "$<docketEnd>");
  const suffixQualifiers: (DocketLabel | DocketSuffix)[] = [];
  for (;;) {
    const suffix = PARENTHETICAL_DOCKET_SUFFIX.exec(number);
    const misc = MISCELLANEOUS_DOCKET_SUFFIX.exec(number);
    const match = suffix ?? misc;
    if (match === null || !/\p{Nd}/u.test(number.slice(0, match.index))) {
      break;
    }
    suffixQualifiers.unshift(
      suffix === null
        ? labelOf(match[0].replace(/^,?\s*/u, ""))
        : { type: "docket-suffix", value: match[0] },
    );
    number = number.slice(0, match.index).trimEnd();
    if (suffix !== null) {
      number = number.replace(/\p{Pd}$/u, "").trimEnd();
    }
    number = number.replace(TRAILING_DOCKET_PERIOD, "$<docketEnd>");
  }
  const range = RANGE_CONNECTOR.exec(number);
  const endStart = range === null ? 0 : range.index + range[0].length;
  const endLabel =
    range === null ? "" : docketLabelPrefixOf(number.slice(endStart));
  if (endLabel !== "") {
    number =
      number.slice(0, endStart) + number.slice(endStart + endLabel.length);
  }
  const firstEndpoint =
    range === null
      ? ""
      : number.slice(0, range.index).trimEnd().replace(/,$/u, "");
  const lastEndpoint = range === null ? "" : number.slice(endStart).trimStart();
  const endpointNumbers: readonly [string, string] = [
    firstEndpoint,
    lastEndpoint,
  ];
  const keyNumber = normalizeUnicode(number, "NFC").replace(
    /[\uFF10-\uFF19]/gu,
    (digit) => normalizeUnicode(digit, "NFKC"),
  );
  const originalDocket = ORIGINAL_DOCKET.exec(keyNumber)?.groups;
  const originalNumber =
    originalDocket?.["electronic"] ?? originalDocket?.["printed"];
  const key =
    originalNumber === undefined
      ? keyNumber
          .replace(/\u00ad/gu, "")
          .replace(/[\p{Pd}\u2212]/gu, "-")
          .replace(/\s+/gu, " ")
          .replace(/ ?([-/:,]) ?/gu, "$1")
          .toLowerCase()
      : `${originalNumber.replace(/^0+(?=\d)/u, "")} orig`;
  return {
    original,
    number,
    key,
    ...(endpointNumbers.every((endpoint) => /\p{Nd}/u.test(endpoint))
      ? { endpointNumbers }
      : {}),
    ...(originalNumber === undefined
      ? {}
      : { originalJurisdictionNumber: originalNumber }),
    ...(prefix === "" ? {} : { qualifier: labelOf(prefix) }),
    ...(endLabel === "" ? {} : { rangeEndQualifier: labelOf(endLabel) }),
    suffixQualifiers,
  };
};
