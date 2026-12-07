/**
 * A ÚOHS decision's identity as its own document prints it, with the
 * publisher's export as the cross-check: the proceeding's file number, the
 * decision's own reference number ("číslo jednací") and the issue date in the
 * letterhead.
 *
 * The export states the file number in `spisová_značka` and the reference
 * number in `číslo_jednací`, but older rows state only the file's serial
 * ("S0245", "0703") and some carry the file number in the reference field
 * ("VZ/S0245/00") or the two fields swapped. The document prints the
 * reference in its letterhead, and the reference opens with the file number
 * ("Č. j. VZ/S9/05-152/1131/05-KV", "Č. j.: ÚOHS-S16/2011/VZ-3716/…"). Each
 * reading is cut to its file-number head; a head counts only where it names
 * the serial and year the export states, so a number cited in the letterhead
 * never becomes the decision's identity.
 */
import { CZ_PROFILE } from "@stll/legal-atlas/cz-provision-citation-profile";
import {
  printedDateOf,
  type PrintedMonthNames,
} from "@stll/legal-atlas/printed-date";

/** The two numbers the export lists for a decision. */
export type CzUohsListedNumbers = {
  spisová_značka: string;
  číslo_jednací: string;
};

// Text layers also split words with zero-width spaces.
const HORIZONTAL = String.raw`[\t\p{Zs}​]`;
const AGENDA = String.raw`(?<agenda>[A-ZÚ]{2,4}(?:${HORIZONTAL}?[IVX]+|\d)?)`;
// A file's serial opens with its register letter (S, R, V, ...), a numbered
// appeal register ("2R") or both; a bare number is a reference number, never
// a file. A joined proceeding lists its serials ("S204,0379").
const SERIAL = String.raw`(?<serial>(?:\d${HORIZONTAL}?)?[A-Z]${HORIZONTAL}?\d+[A-Za-z]?(?:-(?:\d+|[IVX]+))?(?:,${HORIZONTAL}?[A-Z]?\d+)*)`;
const YEAR = String.raw`(?<year>(?:19|20)\d\d|\d\d)`;
const SECTION = String.raw`(?<section>[A-Z][A-Za-z]{0,2}|\d\d)`;
/**
 * The file number at the head of a reference: an optional agenda
 * ("VZ/S9/05"), the serial, an appeal mark ("S 245-R/00"), the year in two or
 * four digits and, after it, the section ("S16/2011/VZ"). What follows (set
 * off by a hyphen, a dash, a space, a slash or a comma, or after section
 * letters by nothing: "R4/2016/VZ29770/…") is the document's own number.
 */
const FILE_HEAD = new RegExp(
  String.raw`^(?:${AGENDA}/)?${SERIAL}(?:-R)?/${YEAR}(?:/${SECTION})?(?=$|[-–\s/,]|(?<=\p{L})\d)`,
  "u",
);
const LABEL = String.raw`(?:[Čč]\.?${HORIZONTAL}?j\.?|Čj\.?|Číslo${HORIZONTAL}jednací|Spisová${HORIZONTAL}značka|sp\.${HORIZONTAL}?zn\.)`;
/** The office prefix, with the hyphen some text layers print as U+2010. */
const OFFICE_PREFIX = "ÚOHS[-‐]";
/** A file reference: optional agenda, then the register letter and serial. */
const REFERENCE_OPENING = String.raw`(?:[A-ZÚ]{2,4}(?:${HORIZONTAL}?[IVX]+|\d)?/)?(?:\d${HORIZONTAL}?)?[A-Z]${HORIZONTAL}?\d`;
const LETTERHEAD_REFERENCE = new RegExp(
  String.raw`(?:^|${LABEL}:?${HORIZONTAL}*)(?:${OFFICE_PREFIX})?(?<reference>(?:[A-ZÚ]{2,4}(?:${HORIZONTAL}?[IVX]+|\d)?/)?(?:\d${HORIZONTAL}?)?[SR]${HORIZONTAL}?\d+[A-Za-z]?\S*(?:${HORIZONTAL}[-–]${HORIZONTAL}?\S+)*)`,
  "u",
);
/** The letterhead is the document's first lines. */
const LETTERHEAD_LINES = 12;
const LETTERHEAD_SPAN = 1500;

type FileHead = {
  text: string;
  serial: string;
  year: string;
  fullYear: boolean;
  namesAgenda: boolean;
};

const withoutOfficePrefix = (value: string) =>
  value.trim().replace(new RegExp(`^${OFFICE_PREFIX}`, "u"), "");

/** A serial compared without spacing, zero padding or the S an export drops. */
const serialKey = (serial: string): string => {
  const first =
    serial
      .replaceAll(new RegExp(HORIZONTAL, "gu"), "")
      .toUpperCase()
      .split(",")[0] ?? "";
  const parts = /^(\dR|[A-Z]?)0*(\d+)(.*)$/u.exec(first);
  return parts === null
    ? first
    : `${parts[1] || "S"}${parts[2]}${(parts[3] ?? "").toLowerCase()}`;
};

const fileHeadOf = (reference: string): FileHead | undefined => {
  const match = FILE_HEAD.exec(withoutOfficePrefix(reference));
  const groups = match?.groups;
  if (match === null || groups === undefined) {
    return undefined;
  }
  const year = groups["year"] ?? "";
  return {
    text: match[0].replace(/\/+$/u, ""),
    serial: serialKey(groups["serial"] ?? ""),
    year: year.slice(-2),
    fullYear: year.length === 4,
    namesAgenda:
      groups["agenda"] !== undefined || groups["section"] !== undefined,
  };
};

/** A four-digit year outranks two digits; a named agenda or section adds one. */
const fullness = (head: FileHead) =>
  (head.fullYear ? 2 : 1) + (head.namesAgenda ? 1 : 0);

const STATES_FULL_YEAR = /\/(?:19|20)\d\d(?:\/|$)/u;

/**
 * The serial the export states, or `null` when it states none to check
 * against. A value that is no serial at all (a reference number in the wrong
 * field) vouches for no reading.
 */
const statedSerial = (stated: string): string | null | "none" => {
  const match = new RegExp(`^${SERIAL}`, "u").exec(withoutOfficePrefix(stated));
  if (match?.groups?.["serial"] !== undefined) {
    return serialKey(match.groups["serial"]);
  }
  return /^\d/u.test(withoutOfficePrefix(stated)) ? "none" : null;
};

/** The reference the letterhead prints for the decision, when it has one. */
export const czUohsLetterheadReference = (
  body: string | undefined,
): string | undefined => {
  if (body === undefined) {
    return undefined;
  }
  for (const line of body
    .slice(0, LETTERHEAD_SPAN)
    .split("\n")
    .slice(0, LETTERHEAD_LINES)) {
    const reference = LETTERHEAD_REFERENCE.exec(line)?.groups?.["reference"];
    if (reference !== undefined && fileHeadOf(reference) !== undefined) {
      return reference.trim().replace(/[,;]+$/u, "");
    }
  }
  return undefined;
};

type CzUohsIdentity = {
  /** The proceeding's file number, or undefined when no reading names it. */
  fileNumber: string | undefined;
  /**
   * The decision's reference numbers, without the office prefix: the one its
   * letterhead prints first, then the export's where they differ.
   */
  referenceNumbers: readonly string[];
};

/**
 * The file number from the letterhead and from the export's reference, each
 * checked against the export's serial and year. The fuller reading wins; on a
 * tie the export's spelling stays, so every decision of one file keeps one
 * spelling. The document's reference is the decision's own number when it
 * runs past the file number.
 */
export const czUohsIdentity = (
  record: CzUohsListedNumbers,
  body: string | undefined,
): CzUohsIdentity => {
  const stated = withoutOfficePrefix(record.spisová_značka);
  const listed = withoutOfficePrefix(record.číslo_jednací);
  const serial = statedSerial(stated);
  // A file-number field holding a reference number (the two fields swapped)
  // leaves the export's reference field to name the file.
  const fromListing = fileHeadOf(
    serial !== "none" && STATES_FULL_YEAR.test(stated) ? stated : listed,
  );
  const printed = czUohsLetterheadReference(body);
  const fromDocument = printed === undefined ? undefined : fileHeadOf(printed);
  let readings = [fromDocument, fromListing].filter(
    (head): head is FileHead =>
      head !== undefined && (serial === null || head.serial === serial),
  );
  // An export serial with a typo is outvoted when the letterhead and the
  // export's own reference agree on serial and year.
  if (
    readings.length === 0 &&
    fromDocument !== undefined &&
    fromListing !== undefined &&
    fromDocument.serial === fromListing.serial &&
    fromDocument.year === fromListing.year
  ) {
    readings = [fromDocument, fromListing];
  }
  if (new Set(readings.map(({ year }) => year)).size > 1) {
    readings =
      fromListing !== undefined && readings.includes(fromListing)
        ? [fromListing]
        : [];
  }
  let best: FileHead | undefined;
  for (const head of readings) {
    if (
      best === undefined ||
      fullness(head) > fullness(best) ||
      (fullness(head) === fullness(best) && head === fromListing)
    ) {
      best = head;
    }
  }
  const ownReference =
    printed !== undefined &&
    fromDocument !== undefined &&
    readings.includes(fromDocument) &&
    withoutOfficePrefix(printed).length > fromDocument.text.length + 1
      ? withoutOfficePrefix(printed)
      : undefined;
  // The export's own values are kept: its reference, and a reference number
  // it states in the file-number field. A value that is only a file number
  // names no single document.
  const exportReferences = [
    listed,
    ...(serial === "none" ? [stated] : []),
  ].filter((value) => value !== "" && fileHeadOf(value)?.text !== value);
  return {
    fileNumber: best === undefined ? undefined : `ÚOHS-${best.text}`,
    referenceNumbers: [
      ...new Set([
        ...(ownReference === undefined ? [] : [ownReference]),
        ...exportReferences,
      ]),
    ],
  };
};

/**
 * Month words as the letterheads print them: the genitive every printed
 * date reads, and the nominative older letterheads use ("14. únor 2000").
 */
const NOMINATIVE_MONTHS = [
  "leden",
  "únor",
  "březen",
  "duben",
  "květen",
  "červen",
  "červenec",
  "srpen",
  "září",
  "říjen",
  "listopad",
  "prosinec",
] as const;
const LETTERHEAD_MONTHS: PrintedMonthNames = {
  ...Object.fromEntries(
    NOMINATIVE_MONTHS.map((month, index) => [month, index + 1]),
  ),
  ...CZ_PROFILE.versionGrammar.monthNames,
};
// Headings print a month capitalised or in capitals; the place stays
// case-sensitive, so a lowercase "v Brně dne" in running text is no place.
const MONTH_WORDS = Object.keys(LETTERHEAD_MONTHS)
  .flatMap((month) => [
    month,
    `${month.charAt(0).toLocaleUpperCase("cs")}${month.slice(1)}`,
    month.toLocaleUpperCase("cs"),
  ])
  .toSorted((left, right) => right.length - left.length)
  .join("|");
const NUMERIC_DATE = String.raw`(?<day>\d${HORIZONTAL}?\d?)${HORIZONTAL}*\.${HORIZONTAL}*(?<month>\d${HORIZONTAL}?\d?)${HORIZONTAL}*\.${HORIZONTAL}*(?<year>(?:19|20)${HORIZONTAL}?\d${HORIZONTAL}?\d)`;
const WORDED_DATE = String.raw`(?<wordDay>\d{1,2})${HORIZONTAL}*\.${HORIZONTAL}*(?<wordMonth>${MONTH_WORDS})\.?${HORIZONTAL}*(?<wordYear>(?:19|20)\d\d)`;
const ISO_DATE = String.raw`(?<isoYear>(?:19|20)\d\d)-(?<isoMonth>\d\d)-(?<isoDay>\d\d)`;
const DATE = String.raw`(?:${NUMERIC_DATE}|${WORDED_DATE}|${ISO_DATE})(?![\d/])`;
/** Letter-spaced type can open gaps inside a word ("VBrně d ne"). */
const spaced = (word: string) => [...word].join(`${HORIZONTAL}?`);
const DNE = spaced("dne");
const PLACE = String.raw`(?:(?:V${HORIZONTAL}*)?(?:${spaced("Brně")}|${spaced("Praze")})|Brno|Praha)(?:${HORIZONTAL}*${DNE})?`;
/**
 * The place opens its line, or follows the reference that opens it
 * (labelled or not). Text layers drop the gaps between the words of this
 * line ("V Brnědne2. srpna 2012", "Brno21.ledna2013"), so none is required.
 * A place in running text ("Citované rozhodnutí … V Brně dne …") is not the
 * letterhead's.
 */
const PLACED_DATE = new RegExp(
  String.raw`^${HORIZONTAL}*(?:(?:${LABEL}:?${HORIZONTAL}*|(?:${OFFICE_PREFIX})?(?=${REFERENCE_OPENING}))[^\n]{0,80}?${HORIZONTAL}*)?${PLACE}${HORIZONTAL}*:?${HORIZONTAL}*${DATE}`,
  "mu",
);
/** A reference line ending in the bare date: "S 40/99 - 890/99-210 19. května 1999". */
// The line opens with the reference; a date after "dne" ("ze dne …") is one
// the reference line cites, not its own.
const REFERENCE_LINE_DATE = new RegExp(
  String.raw`^${HORIZONTAL}*(?:${LABEL}:?${HORIZONTAL}*)?(?:${OFFICE_PREFIX})?${REFERENCE_OPENING}(?:(?!dne)[^\n]){0,140}?${HORIZONTAL}+${DATE}${HORIZONTAL}*$`,
  "mu",
);
const REFERENCE_LINE_SPAN = 8;

const HORIZONTAL_GAPS = new RegExp(HORIZONTAL, "gu");
const withoutGaps = (value: string | undefined) =>
  value?.replaceAll(HORIZONTAL_GAPS, "");

/**
 * The issue date the letterhead prints beside its place ("V Brně dne 9.
 * března 2005", "V Praze dne 14.2.2000", "Brno: 8. července 2015"), or at the
 * end of the reference line when the place is left out. A date with no place
 * (a legal-force stamp above the letterhead, "zahájeném dne …" in the body)
 * is never the issue date.
 */
export const czUohsPlacedIssueDate = (body: string): string | undefined => {
  const head = body.slice(0, LETTERHEAD_SPAN);
  const match =
    PLACED_DATE.exec(head) ??
    REFERENCE_LINE_DATE.exec(
      head.split("\n").slice(0, REFERENCE_LINE_SPAN).join("\n"),
    );
  const groups = match?.groups;
  if (groups === undefined) {
    return undefined;
  }
  // The shared reader checks the day exists in its month.
  return printedDateOf(
    {
      day: withoutGaps(groups["day"] ?? groups["isoDay"] ?? groups["wordDay"]),
      month: withoutGaps(groups["month"] ?? groups["isoMonth"]),
      monthName: groups["wordMonth"]?.toLocaleLowerCase("cs"),
      year: withoutGaps(
        groups["year"] ?? groups["isoYear"] ?? groups["wordYear"],
      ),
    },
    LETTERHEAD_MONTHS,
  );
};
