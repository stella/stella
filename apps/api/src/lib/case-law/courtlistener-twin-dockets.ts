/**
 * The docket numbers a CourtListener docket string holds, and what two such
 * strings say about each other: they name two dockets (`numbersDiffer`), they
 * prove one (`docketsProveOne`), or neither.
 *
 * Terms are read first (`cutDocketTerms`) and bound to the numbers they date.
 * Whatever the string leaves open (which number a word belongs to, whether a
 * run is a number or a year, which of two terms dates a number) can keep two
 * dockets apart or leave them candidates; it is never evidence of one docket.
 *
 * A string is read in one pass, and what its numbers share is read once, so
 * reading a list of many numbers is linear in its length. Only the keys of
 * what was read are sorted.
 */

import { panic } from "better-result";

import { compareCodeUnit } from "@stll/collation";
import { sha256Hex } from "@stll/sha256/bun";
import { foldSearchMatchText } from "@stll/text-normalize";

import {
  cutDocketTerms,
  dateInParentheses,
  DOCKET_LABEL,
  type DocketTerm,
  isDocketLabel,
  isMonthWord,
  isSittingWord,
  isYearRun,
  monthOf,
  sittingTokens,
  TERM_PLACE,
  type TermSpan,
  YEAR_RUNS,
  yearRunsOf,
} from "@/api/lib/case-law/courtlistener-docket-terms";

/**
 * Hyphens and dashes in a docket number (soft hyphen, Unicode hyphens,
 * figure and en/em dashes, minus), read as "-".
 */
const DASH_RE = /[\u00AD\u2010-\u2015\u2212]/gu;

/**
 * Between the dockets of a consolidated caption ("Nos. 96-5612, 96-5613 and
 * 96-5614", "Nos. 14807,14808"). A comma between a digit and exactly three
 * digits may be a thousands separator ("No. 18,935"), so it is no boundary.
 * Puerto Rico prints "Nos. 4467 y 4480".
 */
const DOCKET_SEPARATOR_RE =
  /[;&]|(?<!\p{N}),|,(?!\p{N}{3}(?!\p{N}))|\band\b|(?<=\p{N}\s)y(?=\s\p{N})|(?<=\p{N})\.\s+(?=(?:\p{L}+\.?\s+){1,2}nos?\b)/u;

/**
 * Parentheses beside the number: a judge's initials ("99-2496 (GK)") or the
 * case's part in a consolidation ("07-2430-cv(L)"), which publishers print or
 * leave out, or words that tell dockets apart: a series ("96-123 (CR)"), a
 * port, a calendar.
 */
const DOCKET_SUFFIX_RE = /\([^)]*\)/gu;

/** "C.R." and "G.K.": letters that are one word without their dots. */
const DOTTED_LETTERS_RE = /(?<!\p{L})(?:\p{L}\.){2,}/gu;

/** Initials as printed: "GK", "RMU/GK", and "AJWx" with a magistrate's mark. */
const DOCKET_INITIALS_RE = /^\s*\p{Lu}{2,4}x?(?:[\s/-]+\p{Lu}{2,4}x?)*\s*$/u;

/** A case's part in a consolidation: lead, consolidated or cross-appeal. */
const DOCKET_ROLE_WORDS = new Set(["con", "consolidated", "l", "lead", "xap"]);

/** Series whose letters would otherwise read as initials. */
const DOCKET_SUFFIX_SERIES = new Set([
  "adm",
  "adv",
  "ap",
  "bk",
  "ca",
  "civ",
  "cr",
  "crim",
  "cv",
  "eq",
  "hc",
  "juv",
  "law",
  "mc",
  "mdl",
  "misc",
  "orig",
  "prob",
]);

/** Labels of one number. */
const DOCKET_ONE_LABELS: ReadonlySet<string> = new Set([
  DOCKET_LABEL.NO,
  DOCKET_LABEL.NUMBER,
]);
/** Labels of a list of numbers. */
const DOCKET_LIST_LABELS: ReadonlySet<string> = new Set([
  DOCKET_LABEL.NOS,
  DOCKET_LABEL.NUMBERS,
]);
/** Labels that tell the docket from a calendar number printed before it. */
const DOCKET_NAME_LABELS: ReadonlySet<string> = new Set([
  DOCKET_LABEL.DKT,
  DOCKET_LABEL.DOCKET,
  DOCKET_LABEL.DOCKETS,
]);

/** Labels of several numbers: a word before one heads all of them ("Civil Nos. 12, 13"). */
const DOCKET_PLURAL_LABELS: ReadonlySet<string> = new Set([
  DOCKET_LABEL.APPEALS,
  DOCKET_LABEL.CASES,
  DOCKET_LABEL.DOCKETS,
  ...DOCKET_LIST_LABELS,
]);

/** Words that close a list of numbers and name no series: "Nos. 12, 13, etc.". */
const DOCKET_LIST_WORDS = new Set(["al", "et", "etc"]);

/** Leading zeros of a digit run: "96-cv-01234" is "96-cv-1234". */
const DOCKET_LEADING_ZEROS_RE = /(?<!\p{N})0+(?=\p{N})/gu;

/** A printed number's words and digit runs; the comma of "18,935" stays in it. */
const DOCKET_PRINTED_RE = /[\p{L}\p{N},]+/gu;

/** Letters publishers print in several ways for one series. */
const DOCKET_LETTER_FORMS: ReadonlyMap<string, string> = new Map([
  ["civ", "cv"],
  ["civil", "cv"],
  ["consolidated", "consol"],
  ["crim", "cr"],
  ["criminal", "cr"],
  ["original", "orig"],
]);

/** A division before its colon: "1:96-cv-01234". */
const DOCKET_DIVISION_RE = /(?<![\p{L}\p{N}])(\p{N}{1,2}):(?=\p{N})/u;
/** A counter after a number: "30630_1". */
const DOCKET_COUNTER_RE = /_(\p{N}{1,2})\s*$/u;
/** Words apart from a number's last digit: "CR" in "13 CR". */
const DOCKET_TRAILING_WORDS_RE = /\p{N}\s+(\p{L}[^\p{N}]*)$/u;
/**
 * Two runs joined by a dash alone, which close a number: "45-46", "45-46 CR".
 * In "19185-7-II" the second is an inner part.
 */
const DOCKET_RANGE_JOINT_RE =
  /\p{N}\s*-\s*\p{N}+(?:[^\p{L}\p{N}-][^\p{N}]*)?$/u;
/**
 * Between two runs that no letter, dash, colon or underscore joins: "45/46",
 * "45 46", "140,142".
 */
const DOCKET_LIST_JOINT_RE = /(?<=\p{N})[^\p{L}\p{N}:_-]+(?=\p{N})/u;
/** A comma between thousands: "18,935". */
const DOCKET_THOUSANDS_RE = /(?<=\p{N}),(?=\p{N}{3}(?!\p{N}))/gu;
const DOCKET_RANGE_WORD_RE = /\b(?:to|through|thru)\b/u;
const DOCKET_RANGE_WORDS = new Set(["to", "through", "thru"]);
/** The most dockets one printed range is read as; a wider one is no range. */
const DOCKET_RANGE_MAX = 50;
/**
 * A year that closes a number after its letters: "529 CD 2016" is also printed
 * "529CD16", and "529 CD" of the year 2016. No court that prints its dockets
 * so sat in the 1700s: "2017AP1785" is number 1785.
 */
const DOCKET_CLOSING_YEAR_RE =
  /^(.*\p{N} ?\p{L}+ ?)((?:18|19|20)(\p{N}{2})) ?\.? ?$/u;
/** A year that opens a number: "2003-5120" is also printed "03-5120". */
const DOCKET_YEAR_RUN_RE = /^(?:18|19|20)\p{N}{2}$/u;

/**
 * The forms of one core that are read. A docket printing more of them is no
 * list of cases; what is not read here only keeps dockets apart.
 */
const DOCKET_FORMS_MAX = 50;

/** Text longer than this stands in a key as its digest. */
const DOCKET_KEY_LENGTH = 64;

const shortKey = (text: string): string =>
  text.length > DOCKET_KEY_LENGTH ? sha256Hex(text) : text;

/** The terms of a docket or a number: their months by year, "" for none printed. */
type TermIndex = ReadonlyMap<string, ReadonlySet<string>>;

const NO_MONTH = "";

const termIndexOf = (terms: Iterable<DocketTerm>): TermIndex => {
  const index = new Map<string, Set<string>>();
  for (const { month, year } of terms) {
    const months = index.get(year) ?? new Set<string>();
    months.add(month ?? NO_MONTH);
    index.set(year, months);
  }
  return index;
};

/** Whether `index` holds a term that may be `term`. */
const holdsTerm = (index: TermIndex, { month, year }: DocketTerm): boolean => {
  const months = index.get(year);
  return (
    months !== undefined &&
    (month === null || months.has(NO_MONTH) || months.has(month))
  );
};

const termsOfIndex = (index: TermIndex): DocketTerm[] =>
  [...index].flatMap(([year, months]) =>
    Array.from(months, (month) => ({
      month: month === NO_MONTH ? null : month,
      year,
    })),
  );

const termsAgree = (left: DocketTerm, right: DocketTerm): boolean =>
  left.year === right.year &&
  (left.month === null || right.month === null || left.month === right.month);

/** A number's letters, shared by every number of a list. */
type DocketLetters = {
  readonly key: string;
  readonly words: ReadonlySet<string>;
};

/**
 * One docket number without the marks publishers print or leave out: its
 * digit runs (`core`), the division before a colon ("1:96-cv-01234"), the
 * counter after an underscore ("30630_1"), its letters ("Civ.", "cv", a
 * judge's initials) and its term. Two forms may be one docket
 * when their cores are equal and what both print beside them does not
 * conflict (`mayBeOneDocket`). That makes a pair a candidate and nothing
 * more: a miscellaneous and a regular number, or two divisions' numbers, can
 * be two cases, so only equal numbers as printed (`docketsProveOne`) are
 * evidence of one.
 */
type DocketForm = {
  /** Equal for equal forms. */
  readonly key: string;
  readonly core: string;
  readonly division: string | null;
  readonly counter: string | null;
  readonly letters: DocketLetters;
  readonly term: DocketTerm | null;
};

/** What dates the printings of one number. */
type NumberDates = {
  readonly terms: TermIndex;
  /** One of them prints no term. */
  readonly isUndated: boolean;
};

/**
 * The docket numbers a docket string holds. Each entry of a consolidated
 * caption is one number: its tokens with the labels ("No.", "Docket"),
 * initials in parentheses and the leading zeros of each digit run dropped,
 * and the remaining tokens joined by "-". Other words in parentheses
 * ("(CR)", "(Civ. A.)") are a series mark, as if printed after a comma,
 * unless they stand inside the number. A trailing "_1" stays part of the
 * number: across a whole edition's dockets, dropping it joins more distinct
 * dockets of one court than it joins copies.
 * So "Docket No. 96-05612", "96–5612" and "96 5612" are one number, while
 * "1:96-cv-01234" and "1:96-cv-01235", "CR 96-123" and "CA 96-123", or
 * "18,935" and "18,936" are not. "18,935" and "18-935" may be one docket and
 * are not one number. Where the string labels an entry "Docket"
 * or a list "Dockets", its other entries are calendar numbers ("No. 160,
 * Docket 30630") and do not count. An entry without a digit is no number:
 * its words, when they are no label or "etc.", are a series mark ("No. 12,
 * Civil", "No. 9, Orig.").
 * Sitting and month words are one too ("No. 12, January Term", "No. 12,
 * Mar"), unless a year follows them.
 *
 * A reading with a competitor proves nothing and tells nothing apart: such a
 * number is not `certain`, and each of its readings is an alternative of
 * `printed` or, where it may be no number at all, only one of `readings`.
 *
 * A number of a list takes nothing from its neighbours. The words before a
 * plural label head the list and belong to all of it ("Civil Nos. 12, 13");
 * a number with a lead of its own there ("Civil Nos. 12, A-13") may be under
 * the heading or not, so it is ambiguous. Any other word belongs to the number
 * it stands beside ("Nos. WD 12, 13", "Nos. 12, 13 (CR)"); whether the others
 * share it is not said, so they are ambiguous. So is a number with fewer parts
 * than another of its list: in "75-7061, 7092" the second may be 75-7092. And
 * so are two runs under a plural label that may be two dockets: "Nos. 45-46"
 * and "Nos. 45/46" are number 45-46, or 45 and 46.
 *
 * A term is cut out before the numbers are read, wherever it stands: "No. 45
 * September Term 1997", "No. 45, September Term, 1997" and "1997 Term, No.
 * 45" print one number and one term. A year without a sitting or month word
 * is a term beside a label ("1997, No. 45", "No. 45 1997"). Elsewhere it is a
 * number or a date ("45, 1997", "Nos. 45, 46, 1997", and "1997, Docket No.
 * 45", where it may be a calendar number), unless its own label's numbers have
 * another term ("Nos. 45, 1997, September Term 2001"). The term of the numbers
 * beside such a year is not known. The same holds for a month and a year with
 * no other number ("MAR 1839"), and for a lone four-digit run ("1999"): whole
 * courts file hundreds of dockets as "1999".
 * A term alone ("Jan. T., 1921", "A.D. 1997", "October Term, 1997-98") is no
 * number, while "January Term, 1997-123" is number 123 of 1997 and keeps its
 * term as a mark.
 */
export type DocketNumbers = {
  /** Equal for two strings that print the same numbers and terms. */
  readonly key: string;
  /** The numbers as printed that are evidence, each with its terms. */
  readonly certain: ReadonlyMap<string, NumberDates>;
  /** `certain`, the runs that may be a number or a year, and what is ambiguous. */
  readonly possible: ReadonlySet<string>;
  /** Each number the string prints for sure, with all it may be read as. */
  readonly printed: readonly PrintedNumber[];
  /**
   * By core: the forms of `printed` and every other number the string may
   * stand for: a calendar number, a run that may be a year. At most
   * `DOCKET_FORMS_MAX` for one core.
   */
  readonly readings: ReadonlyMap<string, ReadonlyMap<string, DocketForm>>;
  /** Every term and date printed, also beside no number. */
  readonly terms: TermIndex;
  /** The runs that may be a year or a number, as years. */
  readonly openTerms: TermIndex;
};

/**
 * What a printed number may be: one of its alternatives. Each holds one docket,
 * or all those of a range.
 */
type PrintedNumber = {
  /** Equal for numbers with equal alternatives. */
  readonly key: string;
  readonly alternatives: readonly (readonly DocketForm[])[];
};

/** Words of a docket number split into the number and the terms beside it. */
type PrintedWords = {
  readonly number: readonly string[];
  readonly terms: readonly string[];
};

/**
 * A term without a year is a mark wherever it stands: "January Term 12" and
 * "12, January Term" carry the same one.
 */
const printedWordsOf = (tokens: readonly string[]): PrintedWords => {
  const number: string[] = [];
  const terms: string[] = [];
  for (const token of tokens) {
    if (isDocketLabel(token)) {
      continue;
    }
    if (!isSittingWord(token)) {
      number.push(token);
      continue;
    }
    const month = number.at(-1) ?? "";
    if (isMonthWord(month)) {
      number.pop();
      terms.push(`${month}-${token}`);
    } else {
      terms.push(token);
    }
  }
  return { number, terms };
};

const digitRunsOf = (text: string): string[] => text.match(/\p{N}+/gu) ?? [];
const letterRunsOf = (text: string): string[] => text.match(/\p{L}+/gu) ?? [];
const hasDigit = (text: string): boolean => /\p{N}/u.test(text);

/** An entry that prints a number, a mark, or nothing that counts. */
type TextEntry = {
  readonly kind: "text";
  /** The words before its first digit. */
  readonly leadTokens: readonly string[];
  /** Those up to its last plural label: the heading of a list. */
  readonly headTokens: readonly string[];
  /** Its lead touches the digits: "CS03-07134". */
  readonly isGlued: boolean;
  /** Its text from the first digit on; "" without one. */
  readonly own: string;
  readonly ownTokens: readonly string[];
  readonly runs: readonly string[];
  /** A word that is no label stands after its first digit. */
  readonly hasWordAfter: boolean;
  readonly labels: readonly string[];
  /** Marks in parentheses before the first digit, and after it. */
  readonly marksBefore: readonly string[];
  readonly marksAfter: readonly string[];
};

type DocketEntry =
  TextEntry | { readonly kind: "term"; readonly term: DocketTerm };

const tokensOf = (text: string, word: RegExp): string[] =>
  sittingTokens(text.replaceAll(DOCKET_LEADING_ZEROS_RE, "").match(word) ?? []);

/** Stands for a suffix while the string is split into entries. */
const SUFFIX_PLACE = "()";

const textEntryOf = (entry: string, marks: readonly string[]): TextEntry => {
  const firstDigit = entry.search(/\p{N}/u);
  const printedLead = firstDigit === -1 ? entry : entry.slice(0, firstDigit);
  const before = printedLead.split(SUFFIX_PLACE).length - 1;
  const lead = printedLead.replaceAll(SUFFIX_PLACE, " ");
  const own =
    firstDigit === -1
      ? ""
      : entry.slice(firstDigit).replaceAll(SUFFIX_PLACE, " ");
  const leadTokens = tokensOf(lead, /[\p{L}\p{N}]+/gu);
  const ownTokens = tokensOf(own, /[\p{L}\p{N}]+/gu);
  return {
    hasWordAfter: letterRunsOf(own).some(
      (word) => !isDocketLabel(word) && !DOCKET_RANGE_WORDS.has(word),
    ),
    headTokens: leadTokens.slice(
      0,
      leadTokens.findLastIndex((word) => DOCKET_PLURAL_LABELS.has(word)) + 1,
    ),
    // "No.12" and "No12" print a label either way.
    isGlued:
      own !== "" &&
      /\p{L}$/u.test(lead) &&
      !isDocketLabel(leadTokens.at(-1) ?? ""),
    kind: "text",
    labels: [...leadTokens, ...ownTokens].filter(isDocketLabel),
    leadTokens,
    marksAfter: marks.slice(before).filter((mark) => mark !== ""),
    marksBefore: marks.slice(0, before).filter((mark) => mark !== ""),
    own,
    ownTokens,
    runs: digitRunsOf(ownTokens.join(" ")),
  };
};

/**
 * The words a suffix adds to the number. Only initials and a part in a
 * consolidation add none: any other word may be a series, known or not.
 */
const suffixWordsOf = (inner: string): string[] => {
  const printed = inner.replaceAll(DOTTED_LETTERS_RE, (letters) =>
    letters.replaceAll(".", ""),
  );
  const words = foldSearchMatchText(printed).match(/[\p{L}\p{N}]+/gu) ?? [];
  const telling = DOCKET_INITIALS_RE.test(printed)
    ? words.filter((word) => DOCKET_SUFFIX_SERIES.has(word))
    : words.filter((word) => !DOCKET_ROLE_WORDS.has(word));
  return telling.filter((word) => !DOCKET_LIST_WORDS.has(word));
};

/** The nearest character from `at` on, in steps, that is no space or dash. */
const isDigitBeside = (text: string, at: number, step: 1 | -1): boolean => {
  let place = at;
  while (/[\s-]/u.test(text.charAt(place))) {
    place += step;
  }
  return hasDigit(text.charAt(place));
};

/** The string without its parentheses, each read or left as a `SUFFIX_PLACE`. */
const readSuffixes = (
  docket: string,
): { readonly text: string; readonly marks: readonly string[] } => {
  const marks: string[] = [];
  const pieces: string[] = [];
  let copied = 0;
  // A parenthesis that nothing closes is no suffix.
  const closed = docket.slice(0, docket.lastIndexOf(")") + 1);
  for (const { 0: suffix, index } of closed.matchAll(DOCKET_SUFFIX_RE)) {
    const end = index + suffix.length;
    const inner = suffix.slice(1, -1);
    const isInside =
      isDigitBeside(docket, index - 1, -1) && isDigitBeside(docket, end, 1);
    const words = suffixWordsOf(inner);
    const date = isInside ? null : dateInParentheses(foldedOf(inner));
    pieces.push(docket.slice(copied, index));
    copied = end;
    if (date !== null) {
      pieces.push(` , ${date} , `);
    } else if (isInside && !words.some(isDocketLabel)) {
      // "96 (Civ.) 123" prints it inside the number.
      pieces.push(` ${words.join(" ")} `);
    } else {
      pieces.push(SUFFIX_PLACE);
      marks.push(words.join("-"));
    }
  }
  pieces.push(docket.slice(copied));
  return { marks, text: pieces.join("") };
};

const foldedOf = (text: string): string =>
  foldSearchMatchText(text).replaceAll(/\s+/gu, " ");

type ReadDocket = {
  readonly entries: readonly DocketEntry[];
  readonly hasSuffixMark: boolean;
};

const docketEntriesOf = (docket: string): ReadDocket => {
  const { marks, text } = readSuffixes(
    docket.replaceAll(DASH_RE, "-").replaceAll(/[[\]]/gu, " "),
  );
  const read = cutDocketTerms(foldedOf(text));
  const parts = read.text.split(DOCKET_SEPARATOR_RE);
  const isTerm = (part: string): boolean => part.trim() === TERM_PLACE;
  // "MAR 1839" beside no other number may be one itself.
  const hasNumber = parts.some((part) => !isTerm(part) && hasDigit(part));
  let mark = 0;
  let span = 0;
  const entries = parts.map((part): DocketEntry => {
    if (isTerm(part)) {
      const cut: TermSpan | undefined = read.spans[span];
      span += 1;
      if (cut !== undefined && (hasNumber || cut.maybeNumber === null)) {
        return { kind: "term", term: cut.term };
      }
      return textEntryOf(cut?.maybeNumber ?? "", []);
    }
    const count = part.split(SUFFIX_PLACE).length - 1;
    const own = marks.slice(mark, mark + count);
    mark += count;
    return textEntryOf(part, own);
  });
  return { entries, hasSuffixMark: marks.some((each) => each !== "") };
};

const ENTRY_ROLE = {
  NUMBER: "number",
  YEAR: "year",
  /** Nothing says which: no number of the string is evidence beside it. */
  EITHER: "either",
} as const;
type EntryRole = (typeof ENTRY_ROLE)[keyof typeof ENTRY_ROLE];

const YEAR_RUNS_ROLE = {
  [YEAR_RUNS.YEARS]: ENTRY_ROLE.YEAR,
  [YEAR_RUNS.NUMBER]: ENTRY_ROLE.NUMBER,
  [YEAR_RUNS.EITHER]: ENTRY_ROLE.EITHER,
} as const;

/** What the entries around one say about it. */
type EntryContext = {
  /** The last label before it announces one number, or a list of them. */
  readonly lastLabel: "list" | "one" | null;
  readonly isFirstNumber: boolean;
  /** The numbers of its scope have a term in words (`termedScopesOf`). */
  readonly hasTerm: boolean;
  /** The next entry with a digit. */
  readonly next: TextEntry | null;
};

const isNumberedEntry = (entry: DocketEntry): entry is TextEntry =>
  entry.kind === "text" && entry.runs.length > 0;

/** By entry: its scope, which is all from one label to the next. */
const scopesOf = (entries: readonly DocketEntry[]): number[] => {
  let scope = 0;
  return entries.map((entry) => {
    if (entry.kind === "text" && entry.labels.length > 0) {
      scope += 1;
    }
    return scope;
  });
};

/**
 * The scopes whose numbers all have one printed term: it stands before the
 * first of them or after the last. A docket prints its terms before the
 * numbers they date, or after them, as its first one shows, so in "No. 33
 * September Term 2001; Nos. 45, 1997" the term is that of 33 alone. One
 * between two numbers of a scope is not said to date both.
 */
const termedScopesOf = (
  entries: readonly DocketEntry[],
  scopes: readonly number[],
): ReadonlySet<number> => {
  const termed = new Set<number>();
  const isLeading =
    entries.findIndex(({ kind }) => kind === "term") <
    entries.findIndex(isNumberedEntry);
  let previous: number | null = null;
  let isTermOpen = false;
  for (const [at, entry] of entries.entries()) {
    if (entry.kind === "term") {
      isTermOpen = true;
    } else if (isNumberedEntry(entry)) {
      const scope = scopes[at] ?? panic("An entry has no scope");
      const dated = isLeading ? scope : previous;
      if (isTermOpen && scope !== previous && dated !== null) {
        termed.add(dated);
      }
      isTermOpen = false;
      previous = scope;
    }
  }
  if (isTermOpen && previous !== null) {
    termed.add(previous);
  }
  return termed;
};

/** Whether a word names a series, as letters of a number do. */
const isSeriesWord = (word: string): boolean =>
  DOCKET_SUFFIX_SERIES.has(word) || DOCKET_LETTER_FORMS.has(word);

/** What an entry's digits are. */
const roleOf = (
  { isGlued, labels, leadTokens, own, ownTokens, runs }: TextEntry,
  { hasTerm, isFirstNumber, lastLabel, next }: EntryContext,
): EntryRole => {
  const [first = ""] = runs;
  if (labels.length > 0 || isGlued) {
    return ENTRY_ROLE.NUMBER;
  }
  // "january term 1997-98": a term, two runs and no other word.
  if (
    runs.length === 2 &&
    isYearRun(first) &&
    leadTokens.some(isSittingWord) &&
    leadTokens.every((word) => isSittingWord(word) || isMonthWord(word)) &&
    ownTokens.length === 2
  ) {
    return YEAR_RUNS_ROLE[yearRunsOf(first, digitRunsOf(own).at(-1) ?? "")];
  }
  if (runs.length !== 1 || !isYearRun(first) || !ownTokens.includes(first)) {
    return ENTRY_ROLE.NUMBER;
  }
  const isBare = leadTokens.length === 0 && ownTokens.length === 1;
  if (lastLabel === "one") {
    // "No. 45, Boston 1997" prints a date; "No. 45, CR 1997" may be two dockets.
    return [...leadTokens, ...ownTokens].some(isSeriesWord)
      ? ENTRY_ROLE.EITHER
      : ENTRY_ROLE.YEAR;
  }
  if (lastLabel === "list") {
    // Like the year that closes a number, it is none of the 1700s.
    return isBare && !hasTerm && DOCKET_YEAR_RUN_RE.test(first)
      ? ENTRY_ROLE.EITHER
      : ENTRY_ROLE.NUMBER;
  }
  if (!isBare && leadTokens.some(isMonthWord)) {
    return ENTRY_ROLE.EITHER;
  }
  if (!isFirstNumber) {
    return ENTRY_ROLE.EITHER;
  }
  if (!isBare) {
    return ENTRY_ROLE.NUMBER;
  }
  if (next !== null && next.labels.length > 0) {
    // "1905, Docket 93-7480" may open with a calendar number or a year.
    return next.labels.some((label) => DOCKET_NAME_LABELS.has(label))
      ? ENTRY_ROLE.EITHER
      : ENTRY_ROLE.YEAR;
  }
  // "1839, September Term, 1997": the term is the other one.
  return hasTerm ? ENTRY_ROLE.NUMBER : ENTRY_ROLE.EITHER;
};

/** The role of each entry's digits; null for a term and an entry without any. */
const rolesOf = (
  entries: readonly DocketEntry[],
  scopes: readonly number[],
): (EntryRole | null)[] => {
  const termedScopes = termedScopesOf(entries, scopes);
  const nextNumbers: (TextEntry | null)[] = [];
  let next: TextEntry | null = null;
  for (const entry of entries.toReversed()) {
    nextNumbers.push(next);
    if (isNumberedEntry(entry)) {
      next = entry;
    }
  }
  nextNumbers.reverse();
  let lastLabel: EntryContext["lastLabel"] = null;
  let isFirstNumber = true;
  return entries.map((entry, at) => {
    if (entry.kind === "term") {
      return null;
    }
    const role =
      entry.runs.length === 0
        ? null
        : roleOf(entry, {
            hasTerm: termedScopes.has(scopes[at] ?? -1),
            isFirstNumber,
            lastLabel,
            next: nextNumbers[at] ?? null,
          });
    for (const label of entry.labels) {
      if (DOCKET_ONE_LABELS.has(label)) {
        lastLabel = "one";
      } else if (DOCKET_LIST_LABELS.has(label)) {
        lastLabel = "list";
      }
    }
    isFirstNumber &&= role === null;
    return role;
  });
};

/** The terms printed beside each other, with no number between them. */
type TermGroup = DocketTerm[];

/** What a group of terms says of the numbers it dates. */
type GroupDate = {
  readonly term: DocketTerm | null;
  /** Its terms disagree, so it says nothing of them. */
  readonly isConflict: boolean;
};

const UNDATED: GroupDate = { isConflict: false, term: null };

const groupDateOf = (group: TermGroup): GroupDate => {
  const months = new Set(
    group.flatMap(({ month }) => (month === null ? [] : [month])),
  );
  const years = new Set(group.map(({ year }) => year));
  const [year] = years;
  if (year === undefined) {
    return UNDATED;
  }
  return years.size > 1 || months.size > 1
    ? { isConflict: true, term: null }
    : { isConflict: false, term: { month: [...months].at(0) ?? null, year } };
};

/** The term an entry prints: its own, or a year that is one. */
const printedTermOf = (
  entry: DocketEntry,
  role: EntryRole | null,
): DocketTerm | null => {
  if (entry.kind === "term") {
    return entry.term;
  }
  const [year] = entry.runs;
  return role === ENTRY_ROLE.YEAR && year !== undefined
    ? { month: null, year }
    : null;
};

/**
 * The year a run is that may be a number instead: "1997" in "45, 1997". In
 * "January Term, 1999-01" only the second run is open: the term is its own
 * either way (`ReadNumber.ownTerm`).
 */
const openTermOf = (
  entry: DocketEntry,
  role: EntryRole | null,
): DocketTerm | null => {
  if (entry.kind === "term" || role !== ENTRY_ROLE.EITHER) {
    return null;
  }
  const [year, ...others] = entry.runs;
  return year === undefined || others.length > 0 ? null : { month: null, year };
};

/**
 * The scopes whose numbers an open year may date: its own or, where that has
 * no other number ("1997, Docket No. 45"), any of them.
 */
const undatedScopesOf = (
  roles: readonly (EntryRole | null)[],
  scopes: readonly number[],
): ReadonlySet<number> => {
  const scopesWith = (wanted: EntryRole): ReadonlySet<number> =>
    new Set(scopes.filter((_, at) => roles[at] === wanted));
  const open = scopesWith(ENTRY_ROLE.EITHER);
  return open.isSubsetOf(scopesWith(ENTRY_ROLE.NUMBER))
    ? open
    : new Set(scopes);
};

/**
 * By entry: the date of the number it prints. A docket prints its terms
 * before the numbers they date, or after them, as its first one shows. Those
 * after the last number date it either way.
 */
const datesOf = (
  terms: readonly (DocketTerm | null)[],
  roles: readonly (EntryRole | null)[],
): ReadonlyMap<number, GroupDate> => {
  const isNumberAt = (at: number): boolean =>
    (roles[at] ?? null) !== null && terms[at] === null;
  const places = [...roles.keys()];
  const firstNumber = places.findIndex(isNumberAt);
  const lastNumber = places.findLastIndex(isNumberAt);
  const firstTerm = terms.findIndex((term) => term !== null);
  const isLeading = firstTerm !== -1 && firstTerm < firstNumber;
  const groups = new Map<number, TermGroup>();
  let group: TermGroup = [];
  // The last entry read opens a group if what comes next does not join it.
  let isClosed = false;
  for (const at of places) {
    const term = terms[at] ?? null;
    if (term !== null) {
      if (isLeading && isClosed && at < lastNumber) {
        group = [];
      }
      isClosed = !isLeading;
      group.push(term);
    } else if (isNumberAt(at)) {
      if (!isLeading && isClosed) {
        group = [];
      }
      isClosed = isLeading;
      groups.set(at, group);
    }
  }
  const dates = new Map<TermGroup, GroupDate>();
  return new Map(
    Array.from(groups, ([at, each]) => {
      const date = dates.get(each) ?? groupDateOf(each);
      dates.set(each, date);
      return [at, date];
    }),
  );
};

const LIST_KIND = {
  /** One number after "Docket"; what follows it may be a docket or not. */
  DOCKET: "docket",
  DOCKETS: "dockets",
  OTHER: "other",
} as const;
type ListKind = (typeof LIST_KIND)[keyof typeof LIST_KIND];

type ListedNumber = {
  readonly entry: TextEntry;
  readonly date: GroupDate;
  readonly role: EntryRole;
};

/** The numbers from one label, or one lead, up to the next. */
type DocketList = {
  readonly kind: ListKind;
  /** The label it stands under (`scopesOf`). */
  readonly scope: number;
  /** That label announces several numbers. */
  readonly isPlural: boolean;
  readonly numbers: ListedNumber[];
};

const listKindOf = (labels: readonly string[]): ListKind => {
  if (labels.includes(DOCKET_LABEL.DOCKETS)) {
    return LIST_KIND.DOCKETS;
  }
  if (!labels.includes(DOCKET_LABEL.DOCKET)) {
    return LIST_KIND.OTHER;
  }
  return labels.some((label) => DOCKET_LIST_LABELS.has(label))
    ? LIST_KIND.DOCKETS
    : LIST_KIND.DOCKET;
};

/** The marks an entry without a number prints: "Civil" in "No. 12, Civil". */
const marksOf = ({
  leadTokens,
  marksAfter,
  marksBefore,
  ownTokens,
}: TextEntry): string[] => {
  const words = [...leadTokens, ...ownTokens].filter(
    (word) =>
      !hasDigit(word) && !isDocketLabel(word) && !DOCKET_LIST_WORDS.has(word),
  );
  return [words.join("-"), ...marksBefore, ...marksAfter].filter(
    (mark) => mark !== "",
  );
};

/** The marks an entry of their own prints beside a list. */
type MarksBeside = {
  readonly before: readonly string[];
  readonly after: readonly string[];
};

const NO_MARKS: MarksBeside = { after: [], before: [] };

type DocketLists = {
  readonly lists: readonly DocketList[];
  readonly beside: ReadonlyMap<DocketList, MarksBeside>;
  /** The marks of the string, those between two numbers included. */
  readonly markCount: number;
  /** The scopes whose label has a word before it: "Civil" in "Civil Nos. 12, A-13". */
  readonly headedScopes: ReadonlySet<number>;
};

type ListsOptions = {
  readonly entries: readonly DocketEntry[];
  readonly roles: readonly (EntryRole | null)[];
  readonly scopes: readonly number[];
  readonly dates: ReadonlyMap<number, GroupDate>;
};

/** Whether an entry's label has a word or a mark before it. */
const opensHeading = ({ leadTokens, marksBefore }: TextEntry): boolean =>
  marksBefore.length > 0 ||
  leadTokens
    .slice(0, leadTokens.findLastIndex(isDocketLabel) + 1)
    .some((word) => !isDocketLabel(word));

/** A mark in an entry without a number, and the list its own label opens. */
type LooseMark = {
  readonly at: number;
  readonly labelled: DocketList | null;
  readonly mark: string;
};

/** The marks before the first number, after the last and beside a label, by list. */
const marksBesideOf = (
  numbered: readonly DocketList[],
  loose: readonly LooseMark[],
  dates: ReadonlyMap<number, GroupDate>,
): ReadonlyMap<DocketList, MarksBeside> => {
  const numbersAt = [...dates.keys()];
  const firstNumber = numbersAt.at(0) ?? Number.POSITIVE_INFINITY;
  const lastNumber = numbersAt.at(-1) ?? -1;
  const beside = new Map<DocketList, { before: string[]; after: string[] }>();
  for (const { at, labelled, mark } of loose) {
    // A labelled entry without a number opens its list, so it stands before.
    let list = labelled;
    if (at < firstNumber) {
      list = numbered.at(0) ?? null;
    } else if (at > lastNumber) {
      list = numbered.at(-1) ?? null;
    }
    if (list !== null) {
      const marks = beside.get(list) ?? { after: [], before: [] };
      marks[at > lastNumber ? "after" : "before"].push(mark);
      beside.set(list, marks);
    }
  }
  return beside;
};

const docketListsOf = ({
  dates,
  entries,
  roles,
  scopes,
}: ListsOptions): DocketLists => {
  const lists: DocketList[] = [];
  const headedScopes = new Set<number>();
  const loose: LooseMark[] = [];
  for (const [at, entry] of entries.entries()) {
    if (entry.kind === "term") {
      continue;
    }
    const role = roles[at] ?? null;
    const isNumber = role !== null && role !== ENTRY_ROLE.YEAR;
    const isLabelled = entry.labels.length > 0;
    const hasLead = entry.leadTokens.some((word) => !isDocketLabel(word));
    const scope = scopes[at] ?? panic("An entry has no scope");
    const current = lists.at(-1);
    let list = current;
    if (list === undefined || isLabelled || (isNumber && hasLead)) {
      const inherited =
        current?.kind === LIST_KIND.DOCKETS
          ? LIST_KIND.DOCKETS
          : LIST_KIND.OTHER;
      list = {
        isPlural: isLabelled
          ? entry.labels.some((label) => DOCKET_PLURAL_LABELS.has(label))
          : (current?.isPlural ?? false),
        kind: isLabelled ? listKindOf(entry.labels) : inherited,
        numbers: [],
        scope,
      };
      lists.push(list);
    }
    if (isLabelled && opensHeading(entry)) {
      headedScopes.add(scope);
    }
    if (isNumber) {
      list.numbers.push({ date: dates.get(at) ?? UNDATED, entry, role });
      continue;
    }
    for (const mark of marksOf(entry)) {
      loose.push({ at, labelled: isLabelled ? list : null, mark });
    }
  }
  const numbered = lists.filter(({ numbers }) => numbers.length > 0);
  return {
    beside: marksBesideOf(numbered, loose, dates),
    headedScopes,
    lists: numbered,
    markCount: loose.length,
  };
};

/** A mark or a word of its own after the number: "13 (CR)", "13 CR". */
const hasTrailingWord = ({ marksAfter, own }: TextEntry): boolean => {
  const [, words = ""] = DOCKET_TRAILING_WORDS_RE.exec(own) ?? [];
  return (
    marksAfter.length > 0 ||
    letterRunsOf(words).some(
      (word) => !isDocketLabel(word) && !DOCKET_LIST_WORDS.has(word),
    )
  );
};

/**
 * The lists of a scope that a word beside another of its lists may reach: one
 * heading them all ("Civil Nos. 12, A-13"), or one after the last ("Nos. 12,
 * A-13 (Civil)"), unless a number has its own there.
 */
const isInReachOf = ({
  headedScopes,
  lists,
}: DocketLists): ((list: DocketList, number: ListedNumber) => boolean) => {
  const firsts = new Map<number, DocketList>();
  const lasts = new Map<number, DocketList>();
  for (const list of lists) {
    if (!firsts.has(list.scope)) {
      firsts.set(list.scope, list);
    }
    lasts.set(list.scope, list);
  }
  return (list, { entry }) => {
    const last = lasts.get(list.scope);
    const closing = last?.numbers.at(-1)?.entry;
    return (
      (headedScopes.has(list.scope) && firsts.get(list.scope) !== list) ||
      (last !== list &&
        closing !== undefined &&
        hasTrailingWord(closing) &&
        !hasTrailingWord(entry))
    );
  };
};

/** The words a number carries; read once for those of a list that carry the same. */
type Naming = {
  /** The words before the number, and their joint with it. */
  readonly prefix: string;
  readonly isGlued: boolean;
  /** The marks after it, and their joint with it. */
  readonly suffix: string;
  readonly hasMarks: boolean;
  readonly letters: DocketLetters;
  /** The words before the number end in a sitting, with this month or none. */
  readonly sitting: { readonly month: string | null } | null;
};

/** A label beside a number names no series; as a mark ("(Appeal)") it does. */
const lettersOf = (
  tokens: readonly string[],
  marks: readonly string[],
): DocketLetters => {
  const letters = new Set(
    [
      ...tokens
        .flatMap(letterRunsOf)
        .filter(
          (word) => !isDocketLabel(word) && !DOCKET_RANGE_WORDS.has(word),
        ),
      ...marks.flatMap((mark) => mark.split("-")),
    ].map((word) => DOCKET_LETTER_FORMS.get(word) ?? word),
  );
  return {
    key: shortKey([...letters].toSorted(compareCodeUnit).join(" ")),
    words: letters,
  };
};

const sittingBefore = (
  tokens: readonly string[],
): { month: string | null } | null => {
  const last = tokens.findLastIndex((token) => !isSittingWord(token));
  if (last === tokens.length - 1) {
    return null;
  }
  const word = tokens[last] ?? "";
  return { month: isMonthWord(word) ? monthOf(word) : null };
};

/** How a number is named that prints `entry`'s words and carries `marks`. */
const namingOf = (
  entry: Pick<TextEntry, "isGlued" | "leadTokens" | "ownTokens">,
  marks: readonly string[],
): Naming => {
  const lead = printedWordsOf(entry.leadTokens);
  const own = printedWordsOf(entry.ownTokens);
  const words = lead.number.join("-");
  const joint = words === "" || entry.isGlued ? "" : "-";
  const suffixes = [...new Set([...marks, ...lead.terms, ...own.terms])];
  const suffix = shortKey(suffixes.toSorted(compareCodeUnit).join("-"));
  return {
    hasMarks: marks.length > 0,
    isGlued: entry.isGlued,
    letters: lettersOf([...entry.leadTokens, ...entry.ownTokens], marks),
    prefix: `${shortKey(words)}${joint}`,
    sitting: entry.isGlued ? null : sittingBefore(entry.leadTokens),
    suffix: suffix === "" ? "" : `-${suffix}`,
  };
};

/** One number with the words that belong to it. */
type BoundNumber = {
  readonly number: ListedNumber;
  readonly naming: Naming;
  /** Another word of the string may belong to it, or a part of it is left out. */
  readonly isAmbiguous: boolean;
};

/**
 * Binds a list's words to its numbers. A number takes nothing from another:
 * only the heading belongs to all. Where every number between the first and
 * the last is bare, the words before the list stand beside the first and
 * those after it beside the last, and the numbers they may also belong to are
 * ambiguous. In any other list each keeps what it prints, and all are
 * ambiguous beside a word that may be shared.
 */
const boundNumbersOf = (
  { numbers }: DocketList,
  beside: MarksBeside,
): BoundNumber[] => {
  const first = numbers.at(0)?.entry;
  const last = numbers.at(-1)?.entry;
  if (first === undefined || last === undefined) {
    return [];
  }
  const { after, before } = beside;
  if (numbers.length === 1) {
    const marks = [
      ...first.marksBefore,
      ...first.marksAfter,
      ...before,
      ...after,
    ];
    const naming = namingOf(first, marks);
    return numbers.map((number) => ({ isAmbiguous: false, naming, number }));
  }
  const partCounts = partCountsOf(numbers);
  let mostParts = 0;
  for (const count of partCounts) {
    mostParts = Math.max(mostParts, count);
  }
  const isIncomplete = (at: number): boolean =>
    (partCounts[at] ?? 0) < mostParts;
  const isShared = numbers.every(
    ({ entry }) =>
      !entry.hasWordAfter &&
      (entry === first || entry.marksBefore.length === 0) &&
      (entry === last || entry.marksAfter.length === 0),
  );
  if (!isShared) {
    const hasLead =
      first.leadTokens.some((word) => !isDocketLabel(word)) ||
      first.marksBefore.length > 0 ||
      before.length > 0 ||
      after.length > 0;
    return numbers.map((number, at) => {
      const { entry } = number;
      return {
        isAmbiguous:
          hasLead ||
          isIncomplete(at) ||
          (entry.marksAfter.length === 0 && !entry.hasWordAfter),
        naming: namingOf(entry, [...entry.marksBefore, ...entry.marksAfter]),
        number,
      };
    });
  }
  const hasHeading = first.headTokens.length > 0;
  const heading = hasHeading ? before : [];
  const leadMarks = [...(hasHeading ? [] : before), ...first.marksBefore];
  const trailMarks = [...last.marksAfter, ...after];
  const hasLead =
    leadMarks.length > 0 ||
    first.leadTokens
      .slice(first.headTokens.length)
      .some((word) => !isDocketLabel(word));
  const bare = { isGlued: false, leadTokens: first.headTokens, ownTokens: [] };
  const firstNaming = namingOf(first, [...heading, ...leadMarks]);
  const bareNaming = namingOf(bare, heading);
  const lastNaming = namingOf(bare, [...heading, ...trailMarks]);
  return numbers.map((number, at) => {
    const [isFirst, isLast] = [at === 0, at === numbers.length - 1];
    let naming = bareNaming;
    if (isFirst) {
      naming = firstNaming;
    } else if (isLast) {
      naming = lastNaming;
    }
    return {
      isAmbiguous:
        (hasLead && !isFirst) ||
        (trailMarks.length > 0 && !isLast) ||
        isIncomplete(at),
      naming,
      number,
    };
  });
};

/**
 * The parts each number of a list prints: 2 in "75-7061", 1 in "7092". Both
 * ends of a range ("7092-95", "75-7061 to 75-7063") are one part.
 */
const partCountsOf = (numbers: readonly ListedNumber[]): number[] =>
  numbers.map(({ entry: { own } }) => {
    const [from = ""] = own
      .replace(DOCKET_COUNTER_RE, " ")
      .replaceAll(DOCKET_THOUSANDS_RE, "")
      .split(DOCKET_RANGE_WORD_RE);
    const runs = digitRunsOf(from);
    const [start = ""] = runs.slice(-2);
    // A start of one or two digits, or a year, is a part: "90-95", "1997-98".
    const isRange =
      runs.length > 1 &&
      start.length > 2 &&
      !isYearRun(start) &&
      docketRangeOf(from, true).length > 0;
    return isRange ? runs.length - 1 : runs.length;
  });

const withoutLeadingZeros = (run: string): string =>
  run.replace(/^0+(?=\p{N})/u, "");

const docketCoreOf = (runs: readonly string[]): string =>
  runs
    .map((run, at) =>
      withoutLeadingZeros(
        at === 0 && runs.length > 1 && DOCKET_YEAR_RUN_RE.test(run)
          ? run.slice(2)
          : run,
      ),
    )
    .join("-");

/** "1214-16" ends in 1216; "90-5" is the fifth docket of 1990. */
const wholeEndOf = (start: string, end: string): string =>
  start.length > 2 && end.length < start.length
    ? start.slice(0, -end.length) + end
    : end;

/**
 * The dockets that runs of a plural label name where no letter or dash joins
 * them ("Nos. 45/46", "Nos. 75-7061/7062"), each as it is printed and
 * with the part it may leave out. None for a single number.
 */
const docketListingsOf = (own: string, isPlural: boolean): string[][][] => {
  const [first = [], ...others] = own
    .split(DOCKET_LIST_JOINT_RE)
    .map(digitRunsOf);
  const start = first.at(-1);
  if (!isPlural || start === undefined || others.length === 0) {
    return [];
  }
  const whole = others.map((runs) => {
    const [end = "", ...more] = runs;
    return more.length > 0
      ? runs
      : [...first.slice(0, -1), wholeEndOf(start, end)];
  });
  return [
    [first, ...others],
    [first, ...whole],
  ];
};

/** The dockets a range names ("Nos. 76-1214 to 76-1221", "Nos. 45-46"). */
const docketRangeOf = (own: string, isPlural: boolean): string[][] => {
  const split = own.split(DOCKET_RANGE_WORD_RE).map(digitRunsOf);
  const [from = [], to = []] = split;
  const runs = digitRunsOf(own);
  const isJoined = isPlural && DOCKET_RANGE_JOINT_RE.test(own);
  const ends =
    split.length === 2
      ? { first: from, last: to.at(-1) }
      : { first: isJoined ? runs.slice(0, -1) : [], last: runs.at(-1) };
  const start = ends.first.at(-1);
  if (start === undefined || ends.last === undefined) {
    return [];
  }
  const end = wholeEndOf(start, ends.last);
  const span = Number(end) - Number(start);
  if (!(span > 0 && span <= DOCKET_RANGE_MAX)) {
    return split.length === 2 ? [from, to] : [];
  }
  const prefix = ends.first.slice(0, -1);
  return Array.from({ length: span + 1 }, (_, at) => [
    ...prefix,
    String(Number(start) + at),
  ]);
};

const docketFormOf = (
  runs: readonly string[],
  parts: Omit<DocketForm, "core" | "key">,
): DocketForm => {
  const { counter, division, letters, term } = parts;
  const core = docketCoreOf(runs);
  return {
    counter,
    core,
    division,
    key: [core, division, counter, letters.key, term?.year, term?.month].join(
      "|",
    ),
    letters,
    term,
  };
};

const printedNumberOf = (
  alternatives: readonly (readonly DocketForm[])[],
): PrintedNumber => {
  const distinct = new Map(
    alternatives
      .filter((forms) => forms.length > 0)
      .map((forms) => [forms.map(({ key }) => key).join(" "), forms]),
  );
  return {
    alternatives: [...distinct.values()],
    key: [...distinct.keys()].join(";"),
  };
};

type ReadNumber = {
  /** As printed. */
  readonly form: DocketForm;
  /** All it may stand for, `form` first. */
  readonly printed: PrintedNumber;
  /** The term its own words give it: "January Term, 1997-123". */
  readonly ownTerm: DocketTerm | null;
  /** "45-46" or "45/46" under a plural label, which may be two dockets. */
  readonly mayBeSeveral: boolean;
};

const readNumberOf = (
  { date, entry }: ListedNumber,
  { isGlued, letters, sitting }: Naming,
  isPlural: boolean,
): ReadNumber => {
  const { own } = entry;
  const [year = ""] = entry.runs;
  const ownTerm =
    sitting !== null && isYearRun(year) ? { month: sitting.month, year } : null;
  const printedTerm = ownTerm ?? date.term;
  const division = isGlued ? null : DOCKET_DIVISION_RE.exec(own);
  const counter = DOCKET_COUNTER_RE.exec(own);
  const markOf = (match: RegExpExecArray | null): string | null => {
    const mark = match?.[1];
    return mark === undefined ? null : withoutLeadingZeros(mark);
  };
  const marks = { counter: markOf(counter), division: markOf(division) };
  const formOf = (
    runs: readonly string[],
    term: DocketTerm | null = printedTerm,
  ): DocketForm => docketFormOf(runs, { ...marks, letters, term });
  const undivided =
    division === null ? own : own.replace(DOCKET_DIVISION_RE, " ");
  const bare = undivided.replace(DOCKET_COUNTER_RE, " ");
  const bareRuns = digitRunsOf(bare);
  const closing = DOCKET_CLOSING_YEAR_RE.exec(bare);
  const [, beforeYear = "", closingYear = "", shortYear = ""] = closing ?? [];
  const form = formOf(bareRuns);
  const range = docketRangeOf(bare, isPlural);
  const listings = docketListingsOf(bare, isPlural);
  return {
    form,
    mayBeSeveral:
      listings.length > 0 ||
      (range.length > 0 && !DOCKET_RANGE_WORD_RE.test(bare)),
    ownTerm,
    printed: printedNumberOf([
      [form],
      [formOf(digitRunsOf(own))],
      [formOf(digitRunsOf(bare.replaceAll(DOCKET_THOUSANDS_RE, "")))],
      ...[range, ...listings].map((several) =>
        several.map((runs) => formOf(runs)),
      ),
      // "January Term, 1997-123" is also "No. 123, January Term, 1997".
      ownTerm !== null && bareRuns.length > 1
        ? [formOf(bareRuns.slice(1), ownTerm)]
        : [],
      ...(closing === null
        ? []
        : [
            // Both keep the whole year: "2008AP1845" is never "2008AP2045".
            digitRunsOf(`${beforeYear}${shortYear}`),
            digitRunsOf(beforeYear),
          ].map((runs) => [
            formOf(runs, printedTerm ?? { month: null, year: closingYear }),
          ])),
    ]),
  };
};

/** The entries as read, so that only equal printings have an equal one. */
const printingKeyOf = (entries: readonly DocketEntry[]): string =>
  sha256Hex(
    entries
      .map((entry) =>
        entry.kind === "term"
          ? `${entry.term.month ?? ""} ${entry.term.year}`
          : [
              entry.marksBefore,
              [...entry.leadTokens, ...entry.ownTokens],
              entry.marksAfter,
            ]
              .map((part) => part.join(" "))
              .join("|"),
      )
      .join(";"),
  );

type DocketKeyParts = Pick<
  DocketNumbers,
  "openTerms" | "printed" | "readings" | "terms"
>;

const termLinesOf = (terms: TermIndex): string[] =>
  termsOfIndex(terms).map(({ month, year }) => `${year} ${month ?? ""}`);

const docketKeyOf = ({
  openTerms,
  printed,
  readings,
  terms,
}: DocketKeyParts): string =>
  sha256Hex(
    JSON.stringify(
      [
        printed.map(({ key }) => key),
        [...readings.values()].flatMap((forms) => [...forms.keys()]),
        termLinesOf(terms),
        termLinesOf(openTerms),
      ].map((part) => [...new Set(part)].toSorted(compareCodeUnit)),
    ),
  );

/** Null when the string holds neither a number nor a term. */
export const docketNumbersOf = (
  docket: string | null,
): DocketNumbers | null => {
  if (docket === null) {
    return null;
  }
  const { entries, hasSuffixMark } = docketEntriesOf(docket);
  const scopes = scopesOf(entries);
  const roles = rolesOf(entries, scopes);
  const entryTerms = entries.map((entry, at) =>
    printedTermOf(entry, roles[at] ?? null),
  );
  const docketLists = docketListsOf({
    dates: datesOf(entryTerms, roles),
    entries,
    roles,
    scopes,
  });
  const { beside, lists, markCount } = docketLists;
  const isInReach = isInReachOf(docketLists);
  const undatedScopes = undatedScopesOf(roles, scopes);
  const firstDocket = lists.findIndex(({ kind }) => kind !== LIST_KIND.OTHER);
  const printing = printingKeyOf(entries);
  const certain = new Map<
    string,
    { terms: DocketTerm[]; isUndated: boolean }
  >();
  const possible = new Set<string>();
  const printed = new Map<string, PrintedNumber>();
  const readings = new Map<string, Map<string, DocketForm>>();
  const addReading = (form: DocketForm): void => {
    const sameCore = readings.get(form.core) ?? new Map<string, DocketForm>();
    if (sameCore.size < DOCKET_FORMS_MAX) {
      sameCore.set(form.key, form);
    }
    readings.set(form.core, sameCore);
  };
  // A run that may date the numbers beside it leaves their term open.
  const hasOpenTerm = roles.includes(ENTRY_ROLE.EITHER);
  const allTerms = entryTerms.filter((term) => term !== null);
  for (const [listAt, list] of lists.entries()) {
    const marks = beside.get(list) ?? NO_MARKS;
    const isStray = marks.before.length + marks.after.length < markCount;
    const isUndated = undatedScopes.has(list.scope);
    for (const [nth, bound] of boundNumbersOf(list, marks).entries()) {
      const { naming, number } = bound;
      const { date, entry, role } = number;
      const read = readNumberOf(
        isUndated ? { ...number, date: UNDATED } : number,
        naming,
        list.isPlural,
      );
      const { form, ownTerm } = read;
      for (const each of read.printed.alternatives.flat()) {
        addReading(each);
      }
      if (ownTerm !== null) {
        allTerms.push(ownTerm);
      }
      // A calendar number before the docket is only a reading.
      if (listAt < firstDocket) {
        continue;
      }
      // So is a run that may be a year.
      if (role !== ENTRY_ROLE.EITHER) {
        printed.set(read.printed.key, read.printed);
      }
      const isAfterDocket =
        firstDocket !== -1 &&
        (list.kind === LIST_KIND.OTHER ||
          (list.kind === LIST_KIND.DOCKET && nth > 0));
      const name = `${naming.prefix}${printedWordsOf(
        tokensOf(entry.own, DOCKET_PRINTED_RE),
      ).number.join("-")}${naming.suffix}`;
      if (
        bound.isAmbiguous ||
        read.mayBeSeveral ||
        isInReach(list, number) ||
        isStray ||
        isAfterDocket ||
        (ownTerm === null && date.isConflict) ||
        (hasSuffixMark && !naming.hasMarks)
      ) {
        // It proves nothing, and only the same printing holds it.
        possible.add(`?${name} in ${printing}`);
        continue;
      }
      possible.add(name);
      if (hasOpenTerm) {
        continue;
      }
      const dates = certain.get(name) ?? { isUndated: false, terms: [] };
      if (form.term === null) {
        dates.isUndated = true;
      } else {
        dates.terms.push(form.term);
      }
      certain.set(name, dates);
    }
  }
  if (possible.size === 0 && allTerms.length === 0) {
    return null;
  }
  const parts = {
    openTerms: termIndexOf(
      entries
        .map((entry, at) => openTermOf(entry, roles[at] ?? null))
        .filter((term) => term !== null),
    ),
    printed: [...printed.values()],
    readings,
    terms: termIndexOf(allTerms),
  };
  return {
    ...parts,
    certain: new Map(
      Array.from(certain, ([name, { isUndated, terms }]) => [
        name,
        { isUndated, terms: termIndexOf(terms) },
      ]),
    ),
    key: docketKeyOf(parts),
    possible,
  };
};

const oneHoldsTheOther = (
  left: ReadonlySet<string>,
  right: ReadonlySet<string>,
): boolean => left.isSubsetOf(right) || right.isSubsetOf(left);

/** Compares two numbers' letters, each two sets of them once. */
const lettersComparison = () => {
  const compared = new Map<string, boolean>();
  return (left: DocketLetters, right: DocketLetters): boolean => {
    if (left.key === right.key) {
      return true;
    }
    const key = `${left.key}\u0000${right.key}`;
    const known = compared.get(key);
    if (known !== undefined) {
      return known;
    }
    const mayBeOne = oneHoldsTheOther(left.words, right.words);
    compared.set(key, mayBeOne);
    return mayBeOne;
  };
};

type LettersAgree = ReturnType<typeof lettersComparison>;

const mayBeOneDocket = (
  [left, right]: readonly [DocketForm, DocketForm],
  lettersAgree: LettersAgree,
): boolean => {
  const agree = (mark: "counter" | "division"): boolean =>
    left[mark] === null || right[mark] === null || left[mark] === right[mark];
  return (
    left.core === right.core &&
    agree("division") &&
    agree("counter") &&
    (left.term === null ||
      right.term === null ||
      termsAgree(left.term, right.term)) &&
    lettersAgree(left.letters, right.letters)
  );
};

/**
 * Two copies that print terms and share none, not even as a year that may be
 * a number.
 */
const termsDiffer = (left: DocketNumbers, right: DocketNumbers): boolean => {
  const sharesNone = (one: TermIndex, other: TermIndex): boolean =>
    !termsOfIndex(one).some((term) => holdsTerm(other, term));
  return (
    left.terms.size > 0 &&
    right.terms.size > 0 &&
    sharesNone(left.terms, right.terms) &&
    sharesNone(left.terms, right.openTerms) &&
    sharesNone(right.terms, left.openTerms)
  );
};

/**
 * Both copies print a docket number, and on neither side may every number
 * printed be one the other copy stands for, in any of its readings: two
 * dockets. Sharing one number is not enough: the cases of one list share some
 * of them. Copies whose terms differ are two dockets too, also where one
 * prints no number.
 * Blocking, its count of the pairs it keeps apart and the verdict all ask
 * this one question.
 */
export const numbersDiffer = (
  left: DocketNumbers | null,
  right: DocketNumbers | null,
): boolean => {
  if (left === null || right === null || left.key === right.key) {
    return false;
  }
  if (termsDiffer(left, right)) {
    return true;
  }
  const lettersAgree = lettersComparison();
  const mayHold = (whole: DocketNumbers, form: DocketForm): boolean =>
    whole.readings
      .get(form.core)
      ?.values()
      .some((reading) => mayBeOneDocket([form, reading], lettersAgree)) ??
    false;
  const within = (part: DocketNumbers, whole: DocketNumbers): boolean =>
    part.printed.every(({ alternatives }) =>
      alternatives.some((forms) => forms.every((form) => mayHold(whole, form))),
    );
  return !within(left, right) && !within(right, left);
};

/**
 * Every certain number of `part` is one of `whole`, in the same term. A term
 * only one copy prints says nothing.
 */
const certainWithin = (part: DocketNumbers, whole: DocketNumbers): boolean =>
  part.certain.entries().every(([name, { terms }]) => {
    const other = whole.certain.get(name);
    return (
      other !== undefined &&
      (other.isUndated ||
        termsOfIndex(terms).every((term) => holdsTerm(other.terms, term)))
    );
  });

/**
 * Positive evidence: both copies print a certain docket number, one copy's
 * certain numbers are all among the other's, and so are its unsure runs. A
 * shared year beside two different numbers is none. The numbers are compared
 * as printed: forms that may be one docket ("Misc. No. 12" and "12") are
 * candidates, never evidence.
 */
export const docketsProveOne = (
  left: DocketNumbers | null,
  right: DocketNumbers | null,
): boolean =>
  left !== null &&
  right !== null &&
  left.certain.size > 0 &&
  right.certain.size > 0 &&
  (certainWithin(left, right) || certainWithin(right, left)) &&
  oneHoldsTheOther(left.possible, right.possible);
