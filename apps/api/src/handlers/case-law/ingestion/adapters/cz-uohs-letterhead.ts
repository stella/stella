/**
 * What a ÚOHS decision's letterhead states about the decision: the
 * proceeding's file number, the decision's own reference number ("číslo
 * jednací") and the issue date. The export is the cross-check.
 *
 * The export states the file number in `spisová_značka` and the reference
 * number in `číslo_jednací`. Older rows state only the file's serial ("S0245",
 * "0703"), some carry the file number in the reference field ("VZ/S0245/00"),
 * and some have the two fields swapped. The letterhead prints the reference,
 * and the reference opens with the file number ("Č. j. VZ/S9/05-152/1131/05-KV",
 * "Č. j.: ÚOHS-S16/2011/VZ-3716/…"). Each reading is cut to its file-number
 * head. A head counts only where the export vouches for its serial and year,
 * so a number the letterhead cites never becomes the decision's identity.
 */
import { panic } from "better-result";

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

/** The letterhead: the first characters of the decision's own text. */
export const CZ_UOHS_LETTERHEAD_SPAN = 1500;
/** Only the first lines can print the letterhead's reference. */
const LETTERHEAD_LINES = 12;
/** Only the first lines can end in the reference line's bare date. */
const REFERENCE_LINE_SPAN = 8;

/** A gap inside a line; text layers also split words with zero-width spaces. */
const H = String.raw`[\t\p{Zs}​]`;
const GAPS = new RegExp(`${H}+`, "gu");
const ZERO_WIDTH = /​/gu;
/**
 * The office prefix, with the hyphen some text layers print as U+2010, the
 * slash some letterheads print ("ÚOHS/V0094/2019/VZ-…") and the accent some
 * drop ("Č. j.:UOHS-S169/2008/KD-…").
 */
const OFFICE_PREFIX = "[ÚU]OHS[-‐/]";
const LEADING_OFFICE_PREFIX = new RegExp(`^${OFFICE_PREFIX}`, "u");

/** The agenda of an old-form file ("VZ", "OHS II"); the office's name is none. */
const AGENDA_LETTERS = String.raw`(?!ÚOHS)[A-ZÚ]{2,4}(?:${H}?[IVX]+|\d)?`;
const AGENDA = `(?<agenda>${AGENDA_LETTERS})`;
/**
 * A serial after its register: a number, a range ("059-070") or a Roman
 * part, and the further serials or ranges of a joined proceeding
 * ("S204,0379", "R059-070,075-078", "S9,249-336").
 */
// A lettered part ("R032-A") is any capital but R, which marks an appeal.
const SERIAL_NUMBERS = String.raw`\d+[A-Za-z]?(?:-(?:\d+|[IVX]+|[A-QS-Z](?![A-Za-z])))?(?:,${H}?[A-Z]?\d+(?:-\d+)?)*`;
/**
 * A file's serial opens with its register letter (S, R, V, ...), a numbered
 * appeal register ("2R") or both. A bare number is a reference number, never
 * a file.
 */
const SERIAL = String.raw`(?<serial>(?:\d${H}?)?[A-Z]${H}?${SERIAL_NUMBERS})`;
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
  String.raw`^(?:${AGENDA}/)?${SERIAL}(?<appeal>-R)?/${YEAR}(?:/${SECTION})?(?=$|[-–\s/,]|(?<=\p{L})\d)`,
  "u",
);
/** A serial as an export states it alone: the register letter may be left out. */
const STATED_SERIAL = new RegExp(
  String.raw`^(?<serial>(?:\d${H}?)?[A-Z]?${H}?${SERIAL_NUMBERS})`,
  "u",
);
/** The digits run to the first non-digit, so no two parts compete for one. */
const SERIAL_PARTS =
  /^(?<register>\dR|[A-Z]?)(?<digits>\d+)(?<rest>(?!\d).*)$/u;
const ZERO_PADDING = /^0+(?=\d)/u;
/** Separators after a reference, matched from the first of the run only. */
const TRAILING_SEPARATORS = /(?<![,;])[,;]+$/u;

const LABEL = String.raw`(?:Č\.?${H}?j\.?|Čj\.?|Číslo${H}jednací|Spisová${H}značka|sp\.${H}?zn\.)`;
/** The opening of a file reference: optional agenda, register and serial. */
const REFERENCE_OPENING = String.raw`(?:${AGENDA_LETTERS}/)?(?:\d${H}?)?[A-Z]${H}?\d`;
/**
 * A letterhead line that opens with the reference, labelled or not. Its
 * continuation after a spaced dash is a number or an officer's mark ("S
 * 40/99 - 890/99-210", "2R 11/02 – Hr"), never a word ("– rozhodnutí");
 * after a space alone, a document number ("S817,818,819/2014/VZ
 * 26112/2014/533/ZPr"), never a date or a place ("19. května", "Brno").
 */
const LETTERHEAD_REFERENCE = new RegExp(
  String.raw`^${H}*(?:(?<label>${LABEL}):?${H}*)?(?:${OFFICE_PREFIX})?(?<reference>${REFERENCE_OPENING}\S*(?:${H}[-–]${H}?[\d\p{Lu}]\S*|${H}\d+/\S+)*)`,
  "u",
);

type FileHead = {
  agenda: string | undefined;
  /** The serial as printed ("S 5", "S0245", "R131, 147"). */
  serial: string;
  /** The serial compared without zero padding or the S an export drops. */
  serialKey: string;
  /** Every serial of a joined proceeding, each compared as `serialKey`. */
  serialKeys: readonly string[];
  appeal: boolean;
  year: string;
  section: string | undefined;
  /** The head as the reference prints it, to tell where the reference goes on. */
  printed: string;
};

const cleaned = (value: string) =>
  value.replaceAll(ZERO_WIDTH, "").trim().replace(LEADING_OFFICE_PREFIX, "");

const serialPartOf = (part: string) => {
  const parts = SERIAL_PARTS.exec(part)?.groups;
  const digits = parts?.["digits"];
  return {
    register: parts?.["register"] ?? "",
    number:
      digits === undefined
        ? part
        : `${digits.replace(ZERO_PADDING, "")}${(parts?.["rest"] ?? "").toLowerCase()}`,
  };
};

const serialListOf = (serial: string) =>
  serial.replaceAll(GAPS, "").toUpperCase().split(",");

const serialPartsOf = (serial: string) =>
  serialPartOf(serialListOf(serial)[0] ?? "");

/**
 * The serials compared: the first keeps its register (S where the export
 * drops it), and a later serial printed without one shares the first's.
 */
const serialKeysOf = (serial: string): string[] => {
  const [first = { register: "", number: "" }, ...rest] =
    serialListOf(serial).map(serialPartOf);
  const register = first.register || "S";
  return [
    `${register}${first.number}`,
    ...rest.map((part) => `${part.register || register}${part.number}`),
  ];
};

const fileHeadOf = (reference: string): FileHead | undefined => {
  const match = FILE_HEAD.exec(cleaned(reference));
  const groups = match?.groups;
  if (match === null || groups === undefined) {
    return undefined;
  }
  const serial = groups["serial"] ?? "";
  const serialKeys = serialKeysOf(serial);
  return {
    agenda: groups["agenda"]?.replaceAll(GAPS, " "),
    serial,
    serialKey: serialKeys[0] ?? "",
    serialKeys,
    appeal: groups["appeal"] !== undefined,
    year: groups["year"] ?? "",
    section: groups["section"],
    printed: match[0],
  };
};

const fileNumberOf = (
  head: FileHead,
  { serial, appeal }: { serial: string; appeal: boolean },
): string =>
  `ÚOHS-${head.agenda === undefined ? "" : `${head.agenda}/`}${serial}${appeal ? "-R" : ""}/${head.year}${head.section === undefined ? "" : `/${head.section}`}`;

/** A four-digit year outranks two digits; a named agenda or section adds one. */
const fullness = (head: FileHead) =>
  (head.year.length === 4 ? 2 : 1) +
  (head.agenda !== undefined || head.section !== undefined ? 1 : 0);

/**
 * Two lists of serials name one file where the shorter opens the longer: a
 * reading may state a joined file by its first serial alone ("S9/2005" for
 * "S9,249/2005"), never by other serials ("S9,336/2005").
 */
const sameSerials = (left: readonly string[], right: readonly string[]) => {
  const [shorter, longer] =
    left.length <= right.length ? [left, right] : [right, left];
  return shorter.every((key, index) => longer[index] === key);
};

/** Four-digit years compare in full; a two-digit year by its last digits. */
const sameYear = (left: string, right: string) =>
  left.length === 4 && right.length === 4
    ? left === right
    : left.slice(-2) === right.slice(-2);

const sameFile = (left: FileHead, right: FileHead) =>
  sameSerials(left.serialKeys, right.serialKeys) &&
  sameYear(left.year, right.year);

/** What the export's file-number field states. */
type StatedFileNumber =
  | { type: "file"; head: FileHead }
  | {
      type: "serial";
      /** The register letter, or "" where the export leaves it out ("0096"). */
      register: string;
      number: string;
      printed: string;
    }
  | { type: "reference"; value: string }
  | { type: "none" };

const statedFileNumberOf = (stated: string): StatedFileNumber => {
  const head = fileHeadOf(stated);
  if (head !== undefined) {
    return { type: "file", head };
  }
  // A number with slashes that is no file head is a reference number.
  if (stated.includes("/")) {
    return { type: "reference", value: stated };
  }
  const serial = STATED_SERIAL.exec(stated)?.groups?.["serial"];
  return serial === undefined
    ? { type: "none" }
    : { type: "serial", ...serialPartsOf(serial), printed: serial };
};

/**
 * Whether a head names the serial the export states. A serial stated without
 * its register letter ("0096") names that number in any register.
 */
const namesStatedSerial = (
  head: FileHead,
  stated: Extract<StatedFileNumber, { type: "serial" }>,
): boolean => {
  const { register, number } = serialPartsOf(head.serial);
  return (
    number === stated.number &&
    (stated.register === "" || (register || "S") === stated.register)
  );
};

type LetterheadReference = {
  reference: string;
  head: FileHead;
  /** The line names the reference ("Č. j.:"), so it is no wrapped sentence. */
  labelled: boolean;
};

/**
 * A sentence ending in an opened citation ("… řízení sp. zn. ÚOHS-", "…
 * usnesením č. j."): the next line goes on with the sentence's reference. A
 * letterhead's own label, alone on its line ("Č. j.", "Spisová značka
 * ÚOHS-"), follows no word, so the line under it is the letterhead's.
 */
const OPEN_CITATION = new RegExp(
  String.raw`\p{L}{2}[,.;]?${H}+(?:(?:${LABEL}|č\.${H}?j\.):?(?:${H}*${OFFICE_PREFIX})?|${OFFICE_PREFIX})${H}*$`,
  "u",
);
const LEADING_LABEL = new RegExp(String.raw`^${H}*${LABEL}:?`, "u");

const opensCitation = (line: string) =>
  OPEN_CITATION.test(line.replace(LEADING_LABEL, ""));

/**
 * Every reference the letterhead's lines open with, in order. A line that
 * goes on with a sentence cited in the line before is none.
 */
const letterheadReferences = (
  body: string | undefined,
): LetterheadReference[] =>
  (body ?? "")
    .slice(0, CZ_UOHS_LETTERHEAD_SPAN)
    .replaceAll(ZERO_WIDTH, "")
    .split("\n")
    .slice(0, LETTERHEAD_LINES)
    .flatMap((line, index, lines) => {
      const groups = opensCitation(lines[index - 1] ?? "")
        ? undefined
        : LETTERHEAD_REFERENCE.exec(line)?.groups;
      const reference = groups?.["reference"]?.replace(TRAILING_SEPARATORS, "");
      const head = reference === undefined ? undefined : fileHeadOf(reference);
      return reference === undefined || head === undefined
        ? []
        : [{ reference, head, labelled: groups?.["label"] !== undefined }];
    });

/** `/2018/HS` in `R0003/2018/HS-31751/…`, `/2012` in `S538/2012VZ-1786/…`. */
const EXPORT_FILE_NUMBER_TAIL = /^\/\d{4}(?:\/\p{Lu}+)?/u;
const STATES_FULL_YEAR = /\/\d{4}(?:\/|$)/u;

/**
 * The file number the export alone gives: the stated value, with the year
 * and section the export's reference prints right after that value.
 */
const exportFileNumber = (stated: string, listed: string): string => {
  if (STATES_FULL_YEAR.test(stated) || !listed.startsWith(`${stated}/`)) {
    return `ÚOHS-${stated}`;
  }
  const tail = EXPORT_FILE_NUMBER_TAIL.exec(listed.slice(stated.length))?.[0];
  return `ÚOHS-${stated}${tail ?? ""}`;
};

type CzUohsIdentity = {
  /**
   * The proceeding's file number: the fullest vouched reading, else what the
   * export alone gives.
   */
  fileNumber: string;
  /**
   * The decision's reference numbers, without the office prefix: the one its
   * letterhead prints first, then the export's where they differ.
   */
  referenceNumbers: readonly string[];
};

/**
 * The file number from the export and the letterhead. An export value is a
 * reading where the export's file-number field vouches for its serial and
 * year (or, where that field states a reference number or nothing, the
 * export's reference stands alone). The first letterhead reference naming
 * the same file joins them; where the field states only a serial and no
 * export reading has a year, the serial vouches for it. The fuller reading
 * wins and keeps the export's serial spelling, so every decision of one file
 * keeps one spelling; on a tie the export's reading stays.
 */
/** The export's readings its file-number field vouches for. */
const vouchedExportHeads = (
  stated: StatedFileNumber,
  fromListing: FileHead | undefined,
): FileHead[] =>
  [
    ...(stated.type === "file" ? [stated.head] : []),
    ...(fromListing === undefined ? [] : [fromListing]),
  ].filter((head) => {
    switch (stated.type) {
      case "file":
        return sameFile(head, stated.head);
      case "serial":
        return namesStatedSerial(head, stated);
      case "reference":
      case "none":
        return head === fromListing;
      default: {
        stated satisfies never;
        return panic(`Unhandled stated file number: ${String(stated)}`);
      }
    }
  });

/**
 * The first letterhead reference naming the export's file, and the export
 * readings that stand with it.
 */
const letterheadReading = ({
  stated,
  fromListing,
  accepted,
  candidates,
}: {
  stated: StatedFileNumber;
  fromListing: FileHead | undefined;
  accepted: FileHead[];
  candidates: LetterheadReference[];
}): { accepted: FileHead[]; fromDocument?: LetterheadReference } => {
  // A serial alone vouches for a letterhead year only when every letterhead
  // reference of that serial prints the same year: a serial repeats yearly.
  const serialOnly =
    stated.type === "serial"
      ? candidates.filter(({ head }) => namesStatedSerial(head, stated))
      : [];
  const serialYearAgreed = serialOnly.every(({ head }) =>
    sameFile(head, serialOnly[0]?.head ?? head),
  );
  for (const candidate of candidates) {
    if (
      accepted.length > 0
        ? accepted.every((head) => sameFile(head, candidate.head))
        : serialYearAgreed && serialOnly.includes(candidate)
    ) {
      return { accepted, fromDocument: candidate };
    }
    // An export serial with a typo is outvoted where the letterhead and the
    // export's own reference name the same file.
    if (
      accepted.length === 0 &&
      fromListing !== undefined &&
      sameFile(fromListing, candidate.head)
    ) {
      return { accepted: [fromListing], fromDocument: candidate };
    }
  }
  return { accepted };
};

/** The fullest reading; the letterhead's only where strictly fuller. */
const fullestReading = (
  accepted: FileHead[],
  documentHead: FileHead | undefined,
): FileHead | undefined => {
  let best: FileHead | undefined;
  for (const head of accepted) {
    if (best === undefined || fullness(head) > fullness(best)) {
      best = head;
    }
  }
  return documentHead !== undefined &&
    (best === undefined || fullness(documentHead) > fullness(best))
    ? documentHead
    : best;
};

export const czUohsIdentity = (
  record: CzUohsListedNumbers,
  body: string | undefined,
): CzUohsIdentity => {
  const statedValue = cleaned(record.spisová_značka);
  const stated = statedFileNumberOf(statedValue);
  const listed = cleaned(record.číslo_jednací);
  const fromListing = fileHeadOf(listed);
  const candidates = letterheadReferences(body);
  const { accepted, fromDocument } = letterheadReading({
    stated,
    fromListing,
    accepted: vouchedExportHeads(stated, fromListing),
    candidates,
  });
  const best = fullestReading(accepted, fromDocument?.head);
  // The serial keeps the export's spelling ("S005" over a printed "S 5"); a
  // serial only the letterhead spells loses the gaps its text layer prints.
  // An appeal mark comes only from the export, so an appeal decision's
  // letterhead ("S 245-R/00") keeps the file its siblings name.
  const exportHead = accepted.find(
    (head) => head.serialKey === best?.serialKey,
  );
  const exportSerial =
    exportHead?.serial ??
    (stated.type === "serial" && stated.register !== ""
      ? stated.printed
      : best?.serial.replaceAll(GAPS, ""));
  // The decision's own reference runs past its file number. A line stating the
  // file number alone ("Spisová značka: …") may come before the labelled line
  // that prints it ("Č. j.: …"); a later unlabelled one may be a sentence
  // wrapped onto its line ("… usnesením č. j. ÚOHS-\nS426/2014/VZ-11837/…").
  const ownReference =
    fromDocument === undefined
      ? undefined
      : candidates
          .slice(candidates.indexOf(fromDocument))
          .find(
            (candidate) =>
              (candidate === fromDocument || candidate.labelled) &&
              sameFile(candidate.head, fromDocument.head) &&
              candidate.reference.length > candidate.head.printed.length + 1,
          )?.reference;
  // The export's own values stay: its reference, and a reference number its
  // file-number field states. A value that is only a file number names no
  // single document.
  const exportReferences = [
    listed,
    ...(stated.type === "reference" || stated.type === "file"
      ? [statedValue]
      : []),
  ].filter((value) => value !== "" && fileHeadOf(value)?.printed !== value);
  return {
    fileNumber:
      best === undefined
        ? exportFileNumber(statedValue, listed)
        : fileNumberOf(best, {
            serial: exportSerial ?? best.serial,
            appeal: exportHead?.appeal ?? false,
          }),
    referenceNumbers: [
      ...new Set([
        ...(ownReference === undefined ? [] : [ownReference]),
        ...exportReferences,
      ]),
    ],
  };
};

/**
 * Month words as letterheads print them: the genitive every printed date
 * reads, and the nominative older letterheads use ("14. únor 2000").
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
/** Text layers split the digits of a date ("2 9. 0 2. 2 0 2 4"). */
const NUMERIC_DATE = String.raw`(?<day>\d(?:${H}*\d)?)${H}*\.${H}*(?<month>\d(?:${H}*\d)?)${H}*\.${H}*(?<year>(?:1${H}*9|2${H}*0)${H}*\d${H}*\d)`;
const WORDED_DATE = String.raw`(?<wordDay>\d{1,2})${H}*\.${H}*(?<wordMonth>${MONTH_WORDS})\.?${H}*(?<wordYear>(?:19|20)\d\d)`;
const ISO_DATE = String.raw`(?<isoYear>(?:19|20)\d\d)-(?<isoMonth>\d\d)-(?<isoDay>\d\d)`;
/**
 * A date that goes on into a number ("2022/162") is none; a numeric one, whose
 * digits may be spaced, also not where a spaced digit follows ("2 0 2 2 3").
 */
const DATE = String.raw`(?:${NUMERIC_DATE}(?!${H}+\d)|${WORDED_DATE}|${ISO_DATE})(?![\p{L}\p{N}/]|\.\d)`;
/** Letter-spaced type opens gaps inside a word ("VBrně d ne"). */
const spaced = (word: string) => Array.from(word).join(`${H}?`);
const DNE = spaced("dne");
const CITY = `(?:${spaced("Brně")}|${spaced("Praze")})`;
/**
 * The place: "V Brně", "V Praze", or the city alone, never after a lowercase
 * "v" of running text, even one that ends the line before it ("soudu v\nBrně
 * dne …"), and never inside a word.
 */
const PLACE = String.raw`(?:(?<!\p{L})V${H}*${CITY}|(?<!(?:^|[^\p{L}])v\s*)(?<!\p{L})(?:${CITY}|Brno|Praha))(?:${H}*${DNE})?`;
/**
 * The labelled date: "Datum, místo 12. 10. 2026, Brno".
 */
const LABELLED_DATE = new RegExp(
  String.raw`Datum,\s*místo\s+${DATE}\s*,\s*Brno`,
  "u",
);
/**
 * What may stand between a letterhead reference and its place: numbers,
 * marks, an officer's name ("2R 11/02 – Hr", "…/02-če", "210 če", "…/ŠMr
 * Mrňová") and a second label ("Číslo jednací", "sp. zn."), never a word of
 * three letters or more opening in lower case after a space, which is
 * running text ("účastník").
 */
const REFERENCE_REST = String.raw`(?:${LABEL}|(?!(?<=${H})\p{Ll}\p{L}{2})[^\n]){0,80}?`;
/**
 * The place opens its line, or follows the reference that opens it, labelled
 * or not ("Č. j.: ÚOHS-R0003/2018/HS-31751/310/MHf Brno 1. listopadu 2018",
 * "Spisová značka: ÚOHS-R0145/2024/VZ Číslo jednací: … Brno 1. 10. 2024"),
 * with only the reference's own words between. Text layers drop the gaps between this
 * line's words ("V Brnědne2. srpna 2012", "Brno21.ledna2013"), so none is
 * required. A place in running text ("Citované rozhodnutí … V Brně dne …",
 * "Č. j.: S 12/01 účastník …, Praha 4. 5. 2001") is not the letterhead's.
 */
const PLACED_DATE = new RegExp(
  String.raw`^${H}*(?:(?:${LABEL}:?|${OFFICE_PREFIX}|(?=${REFERENCE_OPENING}))${REFERENCE_REST})?${PLACE}${H}*(?::${H}*)?${DATE}`,
  "mu",
);
/**
 * "Brno" right after a labelled office reference that opens its line, after
 * the title at most ("ROZHODNUTÍ Číslo jednací: ÚOHS-37007/2024/163 Brno 1.
 * 10. 2024"), the date possibly on the next line ("… Brno:\n1. 10. 2024"). A
 * reference inside running text ("Citované rozhodnutí Č. j.: …") is cited.
 * The "V Brně dne" form keeps its date on its own line.
 */
const LABELLED_REFERENCE_DATE = new RegExp(
  String.raw`^${H}*(?:ROZHODNUTÍ${H}+)?${LABEL}:?\s*${OFFICE_PREFIX}\S+\s*Brno(?:${H}*:)?\s*${DATE}`,
  "mu",
);
/**
 * A reference line ending in its bare date ("S 40/99 - 890/99-210 19. května
 * 1999"): the date follows a number of the reference. One after "dne",
 * spaced or glued to the number ("210dne"), or after a word ("ze dne …", "z
 * …") is a date the line cites.
 */
const REFERENCE_LINE_DATE = new RegExp(
  String.raw`^${H}*(?:${LABEL}:?${H}*)?(?:${OFFICE_PREFIX})?${REFERENCE_OPENING}(?:(?!${DNE})[^\n]){0,140}?\d(?:(?!${DNE})\S)*${H}+${DATE}${H}*$`,
  "mu",
);

const withoutGaps = (value: string | undefined) => value?.replaceAll(GAPS, "");

/**
 * The issue date the letterhead prints: labelled, beside its place ("V Brně
 * dne 9. března 2005", "V Praze dne 14.2.2000", "Brno: 8. července 2015"), or
 * at the end of the reference line when the place is left out. A date with no
 * place (a legal-force stamp above the letterhead, "zahájeném dne …" in the
 * body) is never the issue date.
 */
export const czUohsLetterheadDate = (text: string): string | undefined => {
  const head = text.slice(0, CZ_UOHS_LETTERHEAD_SPAN);
  const groups = (
    LABELLED_DATE.exec(head) ??
    PLACED_DATE.exec(head) ??
    LABELLED_REFERENCE_DATE.exec(head) ??
    REFERENCE_LINE_DATE.exec(
      head.split("\n").slice(0, REFERENCE_LINE_SPAN).join("\n"),
    )
  )?.groups;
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
