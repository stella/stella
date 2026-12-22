// parser-output-unchanged: list operations retain element order, numeric bounds and predicate ordering.
/**
 * What two printed docket strings say of each other: that they name one
 * docket, that they name two, or nothing.
 *
 * Publishers print dockets in endless ways, and most of them have a second
 * reading: a range or a number, a year or a number, a heading or a series. So
 * evidence comes only from a small closed grammar, read whole:
 *
 *   singular   := label core [term]  or  term label core
 *   plural     := plural label list
 *   unlabelled := core [term]  or  core "_1"  or  list
 *   list       := item [, item ...] [and item]
 *   item       := core  or  core "to" core, the ends of a range
 *   calendared := "No." or "Nos." list, "Docket" or "Dockets" list
 *   district   := [label] number district year, as in "605 EDA 2018"
 *   appeal     := [label] "DA" year-number, as in "DA 12-0468"
 *   bare       := a number with a thousands comma, or with a check digit
 *
 * with one closing full stop allowed, except after "_1". A core is digits and
 * letters, joined by hyphens; a thousands group counts under "No.", or where it
 * is the whole string. The items of a list stand between ", " or "; ", the last
 * also after "and" or "&". The numbers between the ends of a range are not
 * printed: they prove nothing, and a string with a range tells nothing apart
 * but by its series.
 * A label may name a series: "Civ. No. 3268" and "Crim. No. 3268" are two
 * dockets of one court.
 * A string with anything else in it is outside the grammar, and neither proves
 * nor tells apart.
 *
 * One more thing is proof, also outside the grammar: both copies print the same
 * text, which holds no date, and opens with a docket label (`sharedTextOf`) or
 * holds a number long enough to need none (`tellingTextOf`).
 *
 * Labels and the letters of a number come from closed lists
 * (`courtlistener-docket-codes.ts`). Any other word, such as a heading or its
 * abbreviation, leaves the string unread both ways.
 *
 * A string is split into tokens once (`tokensOf`). All that follows reads the
 * tokens in order and never goes back, so the time grows with the length alone.
 *
 * Two copies that both print a docket merge on such a proof alone
 * (`docketsForbidMerge`), also where one prints words and no number. Companion
 * cases share their opinion and its parties, so a party both texts name never
 * stands in for a docket that is not read.
 *
 * Each digit group is read once, when its docket is parsed (`DigitGroup`), and
 * everything two dockets say of each other comes from that one reading.
 *
 * An equal docket shows one case, never one decision: a case has orders,
 * opinions and rehearings under one docket, so the caller decides on the text.
 *
 * `TwinDocket.numbers` only chooses which pairs are compared at all. It is no
 * evidence.
 */

import { panic } from "better-result";

import { compareCodeUnit } from "@stll/collation";
import { pushEach } from "@stll/collections";

import {
  CLOSING_CODES,
  COMPANION_LABELS,
  DISTRICT_CODES,
  DOCKET_LABELS,
  DOCKET_MARKS,
  FILE_LABELS,
  FILE_WORD,
  FOLLOWING_CODES,
  INNER_CODES,
  LABEL_WORDS_MAX,
  NUMBER_LABELS,
  OPENING_CODES,
  SELF_EVIDENT_OPENING_CODES,
  SERIES_LABELS,
  SERIES_SPELLINGS,
  SPACED_CODES,
  UNLABELLED_CODES,
} from "@/api/lib/case-law/courtlistener-docket-codes";

/**
 * "mark" is ASCII punctuation. "other" is no letter, no plain digit and no such
 * mark: a fraction, a raised digit, a sign.
 */
type TokenKind = "dash" | "digits" | "mark" | "other" | "space" | "word";
type Token = { readonly kind: TokenKind; readonly text: string };

/** Hyphens, dashes, the minus sign and the soft hyphen. */
const DASHES: ReadonlySet<string> = new Set(
  "-\u00AD\u2010\u2011\u2012\u2013\u2014\u2015\u2212",
);

const kindOf = (char: string): TokenKind => {
  if (char >= "0" && char <= "9") {
    return "digits";
  }
  if (DASHES.has(char)) {
    return "dash";
  }
  if (char.trim() === "") {
    return "space";
  }
  if (char.toLowerCase() !== char.toUpperCase()) {
    return "word";
  }
  return char <= "\u007F" ? "mark" : "other";
};

/**
 * The one pass over the characters. Digits and letters are joined into runs,
 * white space and dashes into one each, so two printings that differ in those
 * or in case have the same tokens.
 */
const tokensOf = (printed: string): readonly Token[] => {
  const tokens: { kind: TokenKind; text: string }[] = [];
  for (const char of printed.toLowerCase()) {
    const kind = kindOf(char);
    const last = tokens.at(-1);
    switch (kind) {
      case "digits":
      case "word":
        if (last?.kind === kind) {
          last.text += char;
        } else {
          tokens.push({ kind, text: char });
        }
        break;
      case "dash":
      case "space":
        if (last?.kind !== kind) {
          tokens.push({ kind, text: kind === "dash" ? "-" : " " });
        }
        break;
      case "mark":
      case "other":
        tokens.push({ kind, text: char });
        break;
      default:
        kind satisfies never;
        return panic("A token of no kind");
    }
  }
  if (tokens.at(-1)?.kind === "space") {
    tokens.pop();
  }
  return tokens.at(0)?.kind === "space" ? tokens.slice(1) : tokens;
};

/** Reads tokens from left to right and never goes back. */
class TokenReader {
  readonly #tokens: readonly Token[];
  #at = 0;

  constructor(tokens: readonly Token[]) {
    this.#tokens = tokens;
  }

  // Methods, not getters: what they say changes with every token taken.
  position(): number {
    return this.#at;
  }

  isDone(): boolean {
    return this.#at >= this.#tokens.length;
  }

  /** Also before one closing full stop. */
  isAtEnd(): boolean {
    return (
      this.isDone() ||
      (this.peek() === "." && this.#at + 1 === this.#tokens.length)
    );
  }

  peek(ahead = 0): string {
    return this.#tokens[this.#at + ahead]?.text ?? "";
  }

  next(): Token {
    const token = this.#tokens[this.#at];
    this.#at += 1;
    return token ?? panic("Read past the last token");
  }

  take(text: string): boolean {
    const isNext = !this.isDone() && this.peek() === text;
    this.#at += isNext ? 1 : 0;
    return isNext;
  }

  /** What the next word stands for in a closed table; null where it is not there. */
  takeFrom<Value>(table: ReadonlyMap<string, Value>): Value | null {
    const value = table.get(this.peek());
    if (value === undefined) {
      return null;
    }
    this.#at += 1;
    return value;
  }

  /** The digits and words joined by a dash or by nothing. Empty where none begins here. */
  takeJoined(): readonly Token[] {
    const isPart = (at: number) => {
      const kind = this.#tokens[at]?.kind;
      return kind === "digits" || kind === "word";
    };
    const start = this.#at;
    while (
      isPart(this.#at) ||
      (this.#at > start &&
        this.#tokens[this.#at]?.kind === "dash" &&
        isPart(this.#at + 1))
    ) {
      this.#at += 1;
    }
    return this.#tokens.slice(start, this.#at);
  }
}

/** The most words and digit runs of one number; "2:07-cr-00123-ABC-1" has five after its colon. */
const CORE_PARTS_MAX = 8;
/** The most numbers of a list that are read: two lists are compared number by number. */
const LIST_MAX = 50;
/** Digits a number needs to prove a docket without a label or a hyphen: fewer may be a year, a calendar number or an entry of an order list. */
const BARE_DIGITS_MIN = 5;

/** One digit group of a docket number: an office, a year, a number. */
type DigitGroup = {
  /** With its zeros: the printed width tells what may be a year. */
  readonly printed: string;
  /** Without its leading zeros, which are padding. */
  readonly value: string;
  /**
   * "short" for two printed digits, "long" for four that are a year up to the
   * one after the decision. "0096" is neither, and "2034" is a number in 1993.
   */
  readonly year: "long" | "short" | null;
};

type DocketCore = {
  /** Every part by its value, up to case and the spelling of a series. */
  readonly name: string;
  /** The name with the year that opens it in full. Null where none does, or its century is not known (`fullYearOf`). */
  readonly fullName: string | null;
  readonly groups: readonly DigitGroup[];
  /** The letters before each group, and after the last. */
  readonly letters: readonly (readonly string[])[];
  /** Whether it is surely a docket number: labelled, or telling by itself (`tellsOneCase`). */
  readonly isNamed: boolean;
  /** The group that tells it from the other numbers of its court (`numberOf`). */
  readonly number: string;
};

/** A docket string inside the grammar. */
type DocketReading = {
  /** As printed: in their order, and twice where printed twice. */
  readonly cores: readonly DocketCore[];
  /**
   * The calendar numbers printed before the dockets (`calendaredReadingOf`);
   * empty for any other form. A court gives them out anew, so they never prove.
   */
  readonly calendar: readonly DocketCore[];
  /**
   * Whether two of its numbers are the ends of a range (`isRange`). What lies
   * between is not printed, so the string tells no other docket apart.
   */
  readonly hasRange: boolean;
  /** The series its label names (`SERIES_LABELS`), apart from the letters of a core. */
  readonly series: string | null;
  /** The term, up to punctuation and the spelling of its month (`takeTerm`). */
  readonly term: string | null;
};

export type TwinDocket = {
  /** Two dockets of one key are candidates of each other, and of the same others. */
  readonly key: string;
  /**
   * The numbers the string prints, for choosing pairs to compare. Empty where
   * it prints none but years: such a copy may be of any docket.
   */
  readonly numbers: ReadonlySet<string>;
  /** Null outside the grammar. */
  readonly reading: DocketReading | null;
  /** Null where an equal text proves nothing (`sharedTextOf`). */
  readonly sameText: string | null;
  /** The same for a text that needs no docket label (`tellingTextOf`). */
  readonly tellingText: string | null;
};

const withoutLeadingZeros = (run: string): string => {
  let zeros = 0;
  while (zeros < run.length - 1 && run[zeros] === "0") {
    zeros += 1;
  }
  return run.slice(zeros);
};

/** Digits of one width compare as their numbers do; letters come after them. */
const isWithin = (run: string, first: string, last: string): boolean =>
  run.length === first.length && first <= run && run <= last;

/** Whether digits have the shape of a year: enough to leave a string unread, never evidence. */
const isYear = (run: string): boolean => isWithin(run, "1700", "2099");
const isMonth = (run: string): boolean =>
  isWithin(run.padStart(2, "0"), "01", "12");
/** A day or a month. */
const isDay = (run: string): boolean =>
  isWithin(run.padStart(2, "0"), "01", "31");

/** The centuries of `isYear`, the latest first. */
const CENTURIES = ["20", "19", "18", "17"] as const;

/** The last year a docket may be of where its decision has no date: no limit, so it tells no century. */
const LAST_YEAR_UNKNOWN = "2099";

/**
 * A year in full. A short one is the last up to `lastYear` that ends in it: in
 * a decision of 2007, "06" is 2006 and "96" is 1996. Null for what is no year,
 * and for a short one where the year of the decision is not known.
 */
const fullYearOf = (
  { printed, year }: DigitGroup,
  lastYear: string,
): string | null => {
  if (year === "long") {
    return printed;
  }
  if (year === null || lastYear === LAST_YEAR_UNKNOWN) {
    return null;
  }
  const years = CENTURIES.map((century) => `${century}${printed}`);
  return years.find((full) => full <= lastYear) ?? null;
};

/** `lastYear` is the one after the decision: no docket is of a later year. */
const digitGroupOf = (printed: string, lastYear: string): DigitGroup => {
  const value = withoutLeadingZeros(printed);
  if (printed.length === 2) {
    return { printed, value, year: "short" };
  }
  const isLong = isYear(printed) && printed <= lastYear;
  return { printed, value, year: isLong ? "long" : null };
};

/**
 * The run that names a docket among others: the longest after the year or
 * the office that opens it ("06-1207", "1-88-1727"), and the last of equals.
 */
const numberOf = (runs: readonly string[]): string => {
  // "012P06" is "12P06": what opens a number is read without its zeros.
  const [first = panic("A docket number without digits"), ...rest] =
    runs.map(withoutLeadingZeros);
  const opens = rest.length > 0 && (first.length === 2 || isYear(first));
  let longest = opens ? "" : first;
  for (const run of rest) {
    longest = run.length >= longest.length ? run : longest;
  }
  return longest;
};

/**
 * Whether two groups may be one: the same number, or a year with and without
 * its century. "06" may stand for 2006 and for 1906; two printed centuries are
 * two years. Only equal names are proof (`isOneName`).
 */
const mayBeOneGroup = (left: DigitGroup, right: DigitGroup): boolean =>
  left.value === right.value ||
  (left.year !== null &&
    right.year !== null &&
    left.year !== right.year &&
    left.printed.slice(-2) === right.printed.slice(-2));

/**
 * Whether a number without a label is a docket's: a group of three or more
 * digits that is no year. "10-2020" heads the orders of many cases.
 */
const tellsOneCase = (groups: readonly DigitGroup[]): boolean =>
  groups.some(({ printed, year }) => printed.length > 2 && year === null);

const digitRunsOf = (parts: readonly Token[]): string[] =>
  parts.filter(({ kind }) => kind === "digits").map(({ text }) => text);

const wordsOf = (parts: readonly Token[]): string[] =>
  parts.filter(({ kind }) => kind === "word").map(({ text }) => text);

const hasLetters = (parts: readonly Token[]): boolean =>
  parts.some(({ kind }) => kind === "word");

/**
 * The letters before each digit run and after the last, as the lists spell
 * them: one place more than there are runs.
 */
const lettersOf = (parts: readonly Token[]): [string[], ...string[][]] => {
  let place: string[] = [];
  const places: [string[], ...string[][]] = [place];
  for (const { kind, text } of parts) {
    if (kind === "digits") {
      place = [];
      places.push(place);
    } else if (kind === "word") {
      place.push(SERIES_SPELLINGS.get(text) ?? text);
    }
  }
  return places;
};

/**
 * Whether every code of a number is listed for its place. "Calendar-456" and
 * "Cal-123" say themselves that they are no dockets, "NN-XXXXX-23" hides one,
 * "Sept-97" is a date, and "No12" in a list is a label of its own.
 */
const areCodesListed = (letters: readonly (readonly string[])[]): boolean =>
  letters.every((codes, at) => {
    const later = at === letters.length - 1 ? CLOSING_CODES : INNER_CODES;
    const listed = at === 0 ? OPENING_CODES : later;
    return codes.every((code) => listed.has(code));
  });

/** "5-12-97" and "1997-05-12", by their runs. */
const isWholeDate = ([
  first = "",
  second = "",
  third = "",
  ...others
]: readonly string[]): boolean =>
  others.length === 0 &&
  isDay(second) &&
  ((isDay(first) && (third.length === 2 || isYear(third))) ||
    (isYear(first) && isDay(third)));

/**
 * Whether a number is a day, with or without a code at either end: "10-19-2020",
 * "10-19-2020-A". A code between its groups makes it a number: "5D03-27".
 */
const namesDay = (
  runs: readonly string[],
  letters: readonly (readonly string[])[],
): boolean =>
  isWholeDate(runs) &&
  letters.slice(1, -1).every((codes) => codes.length === 0);

type CoreOptions = { readonly isLabelled: boolean; readonly lastYear: string };

const coreOf = (
  parts: readonly Token[],
  { isLabelled, lastYear }: CoreOptions,
): DocketCore | null => {
  const runs = digitRunsOf(parts);
  const letters = lettersOf(parts);
  if (
    runs.length === 0 ||
    runs.length + letters.flat().length > CORE_PARTS_MAX ||
    !areCodesListed(letters) ||
    // A label makes no docket of a day: "Docket 10-19-2020".
    namesDay(runs, letters)
  ) {
    return null;
  }
  const groups = runs.map((run) => digitGroupOf(run, lastYear));
  const nameOf = (values: readonly string[]): string =>
    letters
      .flatMap((codes, at) => {
        const value = values[at];
        return value === undefined ? codes : [...codes, value];
      })
      .join("-");
  const values = groups.map(({ value }) => value);
  const [opening, ...others] = groups;
  // Only what opens a longer number is its year: "96-21" is number 21.
  const fullYear =
    opening === undefined || others.length === 0
      ? null
      : fullYearOf(opening, lastYear);
  const isLong =
    parts.some(({ kind }) => kind === "dash") ||
    runs.reduce((digits, run) => digits + run.length, 0) >= BARE_DIGITS_MIN;
  const opensAsDocket = letters[0].every((code) =>
    SELF_EVIDENT_OPENING_CODES.has(code),
  );
  return {
    fullName: fullYear === null ? null : nameOf([fullYear, ...values.slice(1)]),
    groups,
    isNamed: isLabelled || (isLong && opensAsDocket && tellsOneCase(groups)),
    letters,
    name: nameOf(values),
    number: numberOf(runs),
  };
};

/**
 * Two cores of one class say the same of every other: each group by its value
 * and by the year it may be, the letters in each place, and the full name.
 */
const classOf = ({ fullName, groups, letters }: DocketCore): string =>
  [
    groups.map(({ value, year }) => `${year ?? ""}${value}`),
    ...letters,
    [fullName ?? ""],
  ]
    .map((parts) => parts.join("-"))
    .join("/");

// The tests below only leave a string unread, so they take every year shape for
// a year, also one past the decision.

/** "45-46" may be two dockets or one; after a year, "96-332" is number 332 of 1996. */
const mayBeRange = (parts: readonly Token[]): boolean => {
  const [first = "", last, ...others] = digitRunsOf(parts);
  if (last === undefined || others.length > 0 || hasLetters(parts)) {
    return false;
  }
  return (
    (first.length !== 2 && !isYear(first)) ||
    (first.length === last.length && first < last)
  );
};

/**
 * A year, also with letters ("1997-A"), a date, or the years of a term
 * ("1997-98"): no number without a label.
 */
const mayBeDate = (parts: readonly Token[]): boolean => {
  const runs = digitRunsOf(parts);
  const [first = "", second, ...others] = runs;
  if (second === undefined) {
    return isYear(first);
  }
  if (hasLetters(parts)) {
    return false;
  }
  // "1997-1998" runs from year to year, "2007-1821" is a number of 2007.
  const isYears =
    others.length === 0 &&
    isYear(first) &&
    (second.length === 2 || (isYear(second) && first < second));
  return isYears || isWholeDate(runs);
};

/** A number that no label names: it must have one reading by itself. */
const isPlainNumber = (parts: readonly Token[]): boolean =>
  !mayBeRange(parts) && !mayBeDate(parts);

const TERM = "term";
const SEASONS = ["spring", "summer", "fall", "autumn", "winter"];
const MONTHS = [
  ...["january", "february", "march", "april", "may", "june", "july"],
  ...["august", "september", "october", "november", "december"],
];
/** What a term is named by: a season, or a month by its first three letters. */
const PERIODS: ReadonlyMap<string, string> = new Map([
  ...SEASONS.map((season) => [season, season] as const),
  ...MONTHS.map((month) => [month, month.slice(0, 3)] as const),
  ...MONTHS.map((month) => [month.slice(0, 3), month.slice(0, 3)] as const),
  ["sept", "sep"],
]);

const opensTerm = (word: string): boolean => word === TERM || PERIODS.has(word);

/** A year up to `lastYear`: after the decision it is a number. */
const takeYear = (reader: TokenReader, lastYear: string): string | null => {
  const year = reader.peek();
  return isYear(year) && year <= lastYear && reader.take(year) ? year : null;
};

/**
 * "Sept. Term, 1997" and "September Term 1997" are one term, "Fall Term 1997"
 * another. Null where what begins as a term is none.
 */
const takeTerm = (reader: TokenReader, lastYear: string): string | null => {
  const words: string[] = [];
  const period = reader.takeFrom(PERIODS);
  if (period !== null) {
    words.push(period);
    reader.take(".");
    reader.take(",");
    if (!reader.take(" ")) {
      return null;
    }
  }
  if (reader.take(TERM)) {
    words.push(TERM);
    reader.take(",");
    if (!reader.take(" ") || (reader.take("of") && !reader.take(" "))) {
      return null;
    }
  } else if (period === null || SEASONS.includes(period)) {
    return null;
  }
  const year = takeYear(reader, lastYear);
  return year === null ? null : [...words, year].join(" ");
};

type Label = {
  readonly count: "many" | "one";
  /** Whether it says "No.", under which "21,000" is one number. */
  readonly isNumbered: boolean;
  readonly series: string | null;
};

/**
 * "Civ." or "File" where "No." follows, and the series it names. Before
 * anything else the word is no label, and is left in place.
 */
const takeSeries = (reader: TokenReader): string | null => {
  const point = reader.peek(1) === "." ? 1 : 0;
  const space = reader.peek(1 + point) === " " ? 1 : 0;
  if (!NUMBER_LABELS.has(reader.peek(1 + point + space))) {
    return null;
  }
  const series = reader.takeFrom(SERIES_LABELS);
  if (series !== null || reader.take(FILE_WORD)) {
    reader.take(".");
    reader.take(" ");
  }
  return series;
};

/** "Docket", "No.", "Case No.", "Civ. No." and their plurals, also attached: "No123". */
const takeLabel = (reader: TokenReader): Label | null => {
  const series = takeSeries(reader);
  const file = reader.takeFrom(FILE_LABELS);
  if (file !== null) {
    reader.take(".");
    reader.take(" ");
  }
  const number = reader.takeFrom(NUMBER_LABELS);
  if (number !== null) {
    reader.take(".");
    reader.take(" ");
  }
  const count = number ?? file;
  return count === null ? null : { count, isNumbered: number !== null, series };
};

const isThreeDigits = (text: string): boolean => isWithin(text, "000", "999");

/** "21,000" as the one run it is; null where no thousands group stands here. */
const takeThousands = (reader: TokenReader): readonly Token[] | null => {
  const first = reader.peek();
  const isGrouped =
    !first.startsWith("0") &&
    isThreeDigits(first.padStart(3, "0")) &&
    reader.peek(1) === "," &&
    isThreeDigits(reader.peek(2));
  if (!isGrouped) {
    return null;
  }
  let { text } = reader.next();
  while (isThreeDigits(reader.peek(1)) && reader.take(",")) {
    text += reader.next().text;
  }
  return [{ kind: "digits", text }];
};

type ListOptions = CoreOptions & Pick<DocketReading, "series">;

const RANGE_WORDS: ReadonlySet<string> = new Set(["through", "thru", "to"]);

const takeRangeWord = (reader: TokenReader): boolean =>
  reader.peek() === " " &&
  RANGE_WORDS.has(reader.peek(1)) &&
  reader.peek(2) === " " &&
  [" ", reader.peek(1), " "].every((part) => reader.take(part));

/** "71-1110 to 71-1112": two numbers alike up to their last group, which rises. */
const isRange = (first: DocketCore, last: DocketCore): boolean => {
  const [from, to] = [first.groups.at(-1), last.groups.at(-1)];
  const opening = ({ groups, letters }: DocketCore): string =>
    JSON.stringify([letters, groups.slice(0, -1).map(({ value }) => value)]);
  return (
    from !== undefined &&
    to !== undefined &&
    opening(first) === opening(last) &&
    (from.value.length < to.value.length ||
      isWithin(to.value, from.value, to.value)) &&
    from.value !== to.value
  );
};

/** A list after its first number, up to the end of the string. */
const listOf = (
  reader: TokenReader,
  first: readonly Token[],
  options: ListOptions,
): DocketReading | null => {
  const cores: DocketCore[] = [];
  let item = first;
  let isLast = false;
  let hasRange = false;
  for (let count = 1; count <= LIST_MAX; count += 1) {
    // Also under a label: a list may hold a range, and close with its year.
    const core = isPlainNumber(item) ? coreOf(item, options) : null;
    if (core === null) {
      return null;
    }
    cores.push(core);
    if (takeRangeWord(reader)) {
      const end = reader.takeJoined();
      const last = isPlainNumber(end) ? coreOf(end, options) : null;
      if (last === null || !isRange(core, last)) {
        return null;
      }
      cores.push(last);
      hasRange = true;
    }
    if (reader.isAtEnd()) {
      const { series } = options;
      return { calendar: [], cores, hasRange, series, term: null };
    }
    if (isLast) {
      return null;
    }
    const isSemicolon = reader.take(";");
    const hasMark = isSemicolon || reader.take(",");
    if (!reader.take(" ")) {
      return null;
    }
    isLast = !isSemicolon && (reader.take("and") || reader.take("&"));
    if (isLast ? !reader.take(" ") : !hasMark) {
      return null;
    }
    item = reader.takeJoined();
  }
  return null;
};

/**
 * "10242_1": one publisher's file name for number 10242, the only form it
 * prints. Any other count may be of something else, so it leaves the string
 * unread.
 */
const COPY_MARK = "_";
const COPY_COUNT = "1";

/** Whether no copy mark follows, or the one that is read, which is taken. */
const takeCopyMark = (reader: TokenReader): boolean =>
  !reader.take(COPY_MARK) || (reader.take(COPY_COUNT) && reader.isDone());

/**
 * The string by the grammar; null where it is not read whole. How it begins
 * chooses its form, and what that form leaves is read in no other.
 */
const readingOf = (
  tokens: readonly Token[],
  lastYear: string,
): DocketReading | null => {
  const reader = new TokenReader(tokens);
  let term: string | null = null;
  if (opensTerm(reader.peek())) {
    term = takeTerm(reader, lastYear);
    if (!reader.take(",") && !reader.take(".")) {
      reader.take(";");
    }
    if (term === null || !reader.take(" ")) {
      return null;
    }
  }
  const label = takeLabel(reader);
  if (term !== null && label?.count !== "one") {
    return null;
  }
  const series = label?.series ?? null;
  const options = { isLabelled: label !== null, lastYear, series };
  const thousands =
    label?.count === "one" && label.isNumbered ? takeThousands(reader) : null;
  const number = thousands ?? reader.takeJoined();
  if (label === null && !takeCopyMark(reader)) {
    return null;
  }
  const comma = reader.peek() === "," ? 1 : 0;
  const isTermNext =
    reader.peek(comma) === " " && opensTerm(reader.peek(comma + 1));
  if (label === null ? !isTermNext : label.count === "many") {
    return listOf(reader, number, options);
  }
  if (label === null && !isPlainNumber(number)) {
    return null;
  }
  if (!reader.isAtEnd()) {
    reader.take(",");
    if (term !== null || !reader.take(" ")) {
      return null;
    }
    // Only under a label: "45, 1997" alone may be two numbers.
    term = isTermNext ? takeTerm(reader, lastYear) : takeYear(reader, lastYear);
    if (term === null || !reader.isAtEnd()) {
      return null;
    }
  }
  const core = coreOf(number, options);
  return core === null
    ? null
    : { calendar: [], cores: [core], hasRange: false, series, term };
};

/**
 * "605 EDA 2018": appeal 605 of one district and year. The three name a docket
 * by themselves, and the number is the first, also where it looks like a year.
 * Null for any other form.
 */
const districtReadingOf = (
  tokens: readonly Token[],
  lastYear: string,
): DocketReading | null => {
  const reader = new TokenReader(tokens);
  const series = takeLabel(reader)?.series ?? null;
  const [number, district] = [reader.peek(), reader.peek(2)];
  if (
    !/^[0-9]+$/u.test(number) ||
    reader.peek(1) !== " " ||
    !DISTRICT_CODES.has(district) ||
    reader.peek(3) !== " "
  ) {
    return null;
  }
  for (const part of [number, " ", district, " "]) {
    reader.take(part);
  }
  const year = takeYear(reader, lastYear);
  if (year === null || !reader.isAtEnd()) {
    return null;
  }
  const value = withoutLeadingZeros(number);
  const core = {
    fullName: null,
    groups: [
      { printed: number, value, year: null },
      digitGroupOf(year, lastYear),
    ],
    isNamed: true,
    letters: [[], [district], []],
    name: [value, district, year].join("-"),
    number: value,
  };
  return { calendar: [], cores: [core], hasRange: false, series, term: null };
};

/** "DA 12-0468": a year in two digits and a number in four. */
const APPEAL_CODE = "da";
const APPEAL_NUMBER = /^[0-9]{2}-[0-9]{4}$/u;

/**
 * The one form "da" opens. The only court that prints it numbers all its cases
 * in one sequence, so a copy that leaves the code out names the same docket.
 * Null for any other form, also for another code before such a number.
 */
const appealReadingOf = (
  tokens: readonly Token[],
  lastYear: string,
): DocketReading | null => {
  const reader = new TokenReader(tokens);
  const label = takeLabel(reader);
  if (
    label?.count === "many" ||
    !reader.take(APPEAL_CODE) ||
    !reader.take(" ")
  ) {
    return null;
  }
  const number = reader.takeJoined();
  if (
    !reader.isAtEnd() ||
    !APPEAL_NUMBER.test(digitRunsOf(number).join("-")) ||
    hasLetters(number) ||
    printsDate(tokens)
  ) {
    return null;
  }
  const core = coreOf(number, { isLabelled: true, lastYear });
  const series = label?.series ?? null;
  return core === null
    ? null
    : { calendar: [], cores: [core], hasRange: false, series, term: null };
};

/**
 * "63230-8": a long number and its check digit. A range cut short looks the
 * same, and then too only a copy that prints the same digits proves it.
 */
const hasCheckDigit = (parts: readonly Token[]): boolean => {
  const [number = "", digit, ...others] = digitRunsOf(parts);
  return (
    number.length >= BARE_DIGITS_MIN &&
    digit?.length === 1 &&
    others.length === 0 &&
    !hasLetters(parts)
  );
};

/**
 * "28,821" or "63230-8" as the whole string: one number, where the same digits
 * among others may be two ("28,821, 30"). Null for any other form.
 */
const bareReadingOf = (
  tokens: readonly Token[],
  lastYear: string,
): DocketReading | null => {
  const reader = new TokenReader(tokens);
  const thousands = takeThousands(reader);
  const number = thousands ?? reader.takeJoined();
  if (!reader.isAtEnd() || (thousands === null && !hasCheckDigit(number))) {
    return null;
  }
  const core = coreOf(number, { isLabelled: false, lastYear });
  return core === null
    ? null
    : {
        calendar: [],
        cores: [core],
        hasRange: false,
        series: null,
        term: null,
      };
};

/** A few digits alone: where a court prints calendar numbers, it may be one. */
const mayBeCalendarNumber = ({ groups, letters }: DocketCore): boolean =>
  groups.length === 1 &&
  groups.every(({ value }) => value.length < BARE_DIGITS_MIN) &&
  letters.every((codes) => codes.length === 0);

/**
 * "No. 707, Docket 71-1025": case 71-1025, heard as number 707 of a calendar.
 * Null for any other form.
 */
const calendaredReadingOf = (
  tokens: readonly Token[],
  lastYear: string,
): DocketReading | null => {
  const at = tokens.findIndex(
    ({ text }) => text === "docket" || text === "dockets",
  );
  if (
    !NUMBER_LABELS.has(tokens[0]?.text ?? "") ||
    tokens[at - 2]?.text !== "," ||
    tokens[at - 1]?.text !== " "
  ) {
    return null;
  }
  const calendar = readingOf(tokens.slice(0, at - 2), lastYear);
  const docket = readingOf(tokens.slice(at), lastYear);
  return calendar?.term === null &&
    docket?.term === null &&
    calendar.cores.every(mayBeCalendarNumber)
    ? {
        ...docket,
        calendar: calendar.cores,
        hasRange: calendar.hasRange || docket.hasRange,
      }
    : null;
};

/** Digits and letters that nothing separates, and what stands before them. */
type Chunk = {
  /** The digits that open it, as in "2020" and "2020A". Null where letters do, or more digits follow. */
  readonly run: string | null;
  /** The one token before it; "" where there is none or more than one. */
  readonly gap: string;
};

const chunksOf = (tokens: readonly Token[]): readonly Chunk[] => {
  const chunks: { run: string | null; gap: string }[] = [];
  let gap: string[] = [];
  let isInside = false;
  for (const { kind, text } of tokens) {
    const last = chunks.at(-1);
    if (kind !== "digits" && kind !== "word") {
      gap.push(text);
      isInside = false;
    } else if (isInside && last !== undefined) {
      last.run = kind === "digits" ? null : last.run;
    } else {
      chunks.push({
        gap: gap.length === 1 ? (gap[0] ?? "") : "",
        run: kind === "digits" ? text : null,
      });
      gap = [];
      isInside = true;
    }
  }
  return chunks;
};

/**
 * Whether a month stands beside its year, or a whole date: "10-2020", "1/2019",
 * "5/12/97". No decision year bounds the year here: beside other words "10-2020"
 * is a month also in a decision of 1997, whose date may be wrong. Alone it is
 * read by the grammar, where "04-2039" is a number of 2004.
 */
const printsDate = (tokens: readonly Token[]): boolean => {
  const chunks = chunksOf(tokens);
  const isTight = (gap: string | undefined) => gap === "-" || gap === "/";
  const isJoint = (gap: string | undefined) => isTight(gap) || gap === ".";
  return chunks.some(({ gap, run }, at) => {
    const before = chunks[at - 1];
    if (run === null || !before?.run) {
      return false;
    }
    if (
      (isMonth(before.run) && isYear(run)) ||
      (isYear(before.run) && isMonth(run))
    ) {
      return true;
    }
    if (!isJoint(gap)) {
      return false;
    }
    const first = chunks[at - 2]?.run ?? "";
    if (isJoint(before.gap) && isWholeDate([first, before.run, run])) {
      return true;
    }
    // "10/97", where it is no part of a longer number.
    return (
      isDay(before.run) &&
      (run.length === 2 || isYear(run)) &&
      !isTight(before.gap) &&
      !isTight(chunks[at + 1]?.gap)
    );
  });
};

type LabelRead = {
  /** What the last words are: the label of a docket, of something beside it, or none. */
  readonly kind: "companion" | "docket" | "none";
  readonly words: number;
};

/** The longest listed label that begins at one word. */
const longestLabelAt = (
  words: readonly string[],
  at: number,
): LabelRead | null => {
  const phrase = words.slice(at, at + LABEL_WORDS_MAX);
  while (phrase.length > 0) {
    const text = phrase.join(" ");
    if (DOCKET_LABELS.has(text)) {
      return { kind: "docket", words: phrase.length };
    }
    if (COMPANION_LABELS.has(text)) {
      return { kind: "companion", words: phrase.length };
    }
    phrase.pop();
  }
  return null;
};

/**
 * What the words before a number make of it, after what the number before them
 * is (null before the first). Null where a word is on no list. "No." alone
 * names no case: in "Motion No. 12 and No. 13" both are motions, up to the next
 * label that names a case.
 */
const labelOf = (
  words: readonly string[],
  before: LabelRead["kind"] | null,
): LabelRead["kind"] | null => {
  let kind: LabelRead["kind"] = before === "companion" ? before : "none";
  let at = 0;
  while (at < words.length) {
    const label = longestLabelAt(words, at);
    const word = words[at] ?? "";
    if (label !== null) {
      const isBare = label.words === 1 && NUMBER_LABELS.has(word);
      kind = isBare && kind === "companion" ? kind : label.kind;
      at += label.words;
    } else if (
      before !== null &&
      (word === "and" || FOLLOWING_CODES.has(word))
    ) {
      kind = kind === "companion" ? kind : "none";
      at += 1;
    } else {
      return null;
    }
  }
  return kind;
};

/** Joined tokens as the number in them, and the words that are no part of it. */
type JoinedParts = {
  readonly before: readonly Token[];
  readonly number: readonly Token[];
  readonly after: readonly Token[];
};

const joinedPartsOf = (parts: readonly Token[]): JoinedParts => {
  const last = parts.findLastIndex(({ kind }) => kind === "digits");
  if (last === -1) {
    return { after: [], before: parts, number: [] };
  }
  const label = parts[0]?.text ?? "";
  const isAttached =
    parts[1]?.kind === "digits" &&
    (NUMBER_LABELS.has(label) || FILE_LABELS.has(label));
  const start = isAttached ? 1 : 0;
  // "06-3107-cv" closes with a code, "No. 2-Supreme Court" goes on in words.
  const closing =
    lettersOf(parts).at(-1) ?? panic("No place after the last digit run");
  const isClosed = closing.every((code) => CLOSING_CODES.has(code));
  const end = isClosed ? parts.length : last + 1;
  return {
    after: parts.slice(end),
    before: parts.slice(0, start),
    number: parts.slice(start, end),
  };
};

/**
 * The text two copies must share to prove one docket by it alone. It opens with
 * a label, every word and code in it is listed, it holds no date, and a number
 * stands right under a docket label. Null for any other: a heading or a date is
 * printed for many cases.
 */
const sharedTextOf = (tokens: readonly Token[]): string | null => {
  if (printsDate(tokens)) {
    return null;
  }
  const reader = new TokenReader(tokens);
  let words: string[] = [];
  let label: LabelRead["kind"] | null = null;
  let isProof = false;
  const addWords = (parts: readonly Token[]) => {
    for (const { kind, text } of parts) {
      if (kind === "word") {
        words.push(text);
      }
    }
  };
  while (!reader.isDone()) {
    const joined = reader.takeJoined();
    if (joined.length === 0) {
      const { kind, text } = reader.next();
      if (kind === "other" || (kind === "mark" && !DOCKET_MARKS.has(text))) {
        return null;
      }
      continue;
    }
    const { after, before, number } = joinedPartsOf(joined);
    addWords(before);
    if (number.length === 0) {
      continue;
    }
    const opensBare = label === null && words.length === 0;
    label = labelOf(words, label);
    if (label === null || opensBare || !areCodesListed(lettersOf(number))) {
      return null;
    }
    isProof ||= label === "docket" && !mayBeDate(number);
    words = [];
    addWords(after);
  }
  const isReadWhole = labelOf(words, label) !== null && words.at(-1) !== "and";
  return isProof && isReadWhole
    ? tokens.map(({ text }) => text).join("")
    : null;
};

/**
 * Whether the digit groups of one number tell a case without a label: enough
 * digits, and a group of three or more that is no year.
 */
const tellsUnlabelled = (runs: readonly string[]): boolean =>
  runs.reduce((digits, run) => digits + run.length, 0) >= BARE_DIGITS_MIN &&
  runs.some((run) => run.length > 2 && !isYear(run));

/** The marks inside a number: "1:96-cv-01234", "100332/12", "Civ. 12345". */
const INNER_MARKS: ReadonlySet<string> = new Set([":", "/", "."]);

/** One number with its letters, also after a thousands comma: "42,317-KA". */
const takeNumber = (reader: TokenReader): readonly Token[] => {
  const thousands = takeThousands(reader);
  if (thousands === null) {
    return reader.takeJoined();
  }
  return reader.peek() === "-"
    ? [...thousands, reader.next(), ...reader.takeJoined()]
    : thousands;
};

/** The text without a full stop that closes a word or the string: "Ind. No." is "Ind No.", "C.A." is not "CA". */
const textWithoutPoints = (tokens: readonly Token[]): string =>
  tokens
    .filter(({ text }, at) => {
      const next = tokens[at + 1];
      return text !== "." || (next !== undefined && next.kind !== "space");
    })
    .map(({ text }) => text)
    .join("")
    .trim();

/**
 * The text two copies must share to prove one docket without a docket label:
 * "2017 CA 0959", "DA 07-0549". What `sharedTextOf` leaves out is left out here
 * too: dates, unlisted words and the numbers of companions. One number in it
 * must tell a case by itself (`tellsUnlabelled`), so lists of calendar numbers
 * and headings say nothing. The label that opens it and the full stops after its
 * words may differ.
 */
const tellingTextOf = (tokens: readonly Token[]): string | null => {
  if (printsDate(tokens)) {
    return null;
  }
  const reader = new TokenReader(tokens);
  const opening = takeLabel(reader);
  const rest = tokens.slice(reader.position());
  let label: LabelRead["kind"] | null = opening === null ? null : "docket";
  let words: string[] = [];
  let runs: string[] = [];
  let isJoint = false;
  const telling: string[][] = [];
  const close = () => {
    if (label !== "companion" && tellsUnlabelled(runs)) {
      telling.push(runs);
    }
    runs = [];
  };
  // Whether the words are letters of the number: what opens it, or stands in it.
  const areCodes = () => {
    const listed = runs.length === 0 ? UNLABELLED_CODES : SPACED_CODES;
    return (
      words.length > 0 &&
      words.every((word) => listed.has(SERIES_SPELLINGS.get(word) ?? word))
    );
  };
  while (!reader.isDone()) {
    const joined = takeNumber(reader);
    if (joined.length === 0) {
      const { kind, text } = reader.next();
      if (kind === "other" || (kind === "mark" && !DOCKET_MARKS.has(text))) {
        return null;
      }
      isJoint = INNER_MARKS.has(text);
      if (kind === "mark" && !isJoint) {
        close();
      }
      continue;
    }
    const { after, before, number } = joinedPartsOf(joined);
    pushEach(words, wordsOf(before));
    if (number.length === 0) {
      continue;
    }
    if (!areCodes()) {
      const kind = labelOf(words, label);
      if (kind === null) {
        return null;
      }
      if (words.length > 0 || !isJoint) {
        close();
      }
      label = kind;
    }
    const letters = lettersOf(number);
    const isOpened =
      runs.length > 0 ||
      label === "docket" ||
      letters[0].every((code) => UNLABELLED_CODES.has(code));
    // Letters that go on after the number are words: "No. 2-Supreme Court".
    if (!isOpened || !areCodesListed(letters) || after.length > 0) {
      return null;
    }
    pushEach(runs, digitRunsOf(number));
    label ??= "none";
    words = [];
    isJoint = false;
  }
  close();
  const isReadWhole = labelOf(words, label) !== null && words.at(-1) !== "and";
  return telling.length > 0 && isReadWhole
    ? `${opening?.series ?? ""}=${textWithoutPoints(rest)}`
    : null;
};

/**
 * The numbers of a string outside the grammar, lone years left out. What may
 * be a date is read as a number here: "1-02-2039" is number 2039 of 2002, and
 * without a number it would be a candidate of its whole block.
 */
const looseNumbersOf = (tokens: readonly Token[]): Set<string> => {
  const numbers = new Set<string>();
  let runs: string[] = [];
  const close = () => {
    const [first = "", ...others] = runs;
    if (others.length > 0 || (first !== "" && !isYear(first))) {
      numbers.add(numberOf(runs));
    }
    runs = [];
  };
  for (const [at, { kind, text }] of tokens.entries()) {
    const before = tokens[at - 1];
    const after = tokens[at + 1];
    const isInNumber = before?.kind === "digits" && after?.kind === "digits";
    if (kind === "digits") {
      const isThousands =
        before?.text === "," && runs.length > 0 && isThreeDigits(text);
      runs.push(isThousands ? `${runs.pop() ?? ""}${text}` : text);
    } else if (text === ":" && isInNumber) {
      // "1:96-cv-01234": the division says nothing of the case.
      runs = runs.length === 1 && before.text.length <= 2 ? [] : runs;
    } else if (text === "," && isInNumber && isThreeDigits(after.text)) {
      continue;
    } else if (kind === "space" || (kind === "mark" && text !== "_")) {
      close();
    }
  }
  close();
  return numbers;
};

/**
 * Null where the cluster's docket prints nothing but marks. `decisionYear`
 * bounds what may be a year (`DigitGroup.year`); null where the decision has no
 * date.
 */
export const twinDocketOf = (
  docketNumber: string | null,
  decisionYear: number | null,
): TwinDocket | null => {
  const tokens = tokensOf(docketNumber ?? "");
  const isBlank = tokens.every(
    ({ kind }) => kind === "dash" || kind === "mark" || kind === "space",
  );
  if (isBlank) {
    return null;
  }
  const lastYear =
    decisionYear === null ? LAST_YEAR_UNKNOWN : `${decisionYear + 1}`;
  const sameText = sharedTextOf(tokens);
  const tellingText = tellingTextOf(tokens);
  const reading =
    calendaredReadingOf(tokens, lastYear) ??
    districtReadingOf(tokens, lastYear) ??
    appealReadingOf(tokens, lastYear) ??
    bareReadingOf(tokens, lastYear) ??
    readingOf(tokens, lastYear);
  if (reading === null) {
    const numbers = looseNumbersOf(tokens);
    const key = `?${[...numbers].toSorted(compareCodeUnit).join(" ")}`;
    return { key, numbers, reading, sameText, tellingText };
  }
  const { calendar, cores, hasRange, series } = reading;
  const classesOf = (printed: readonly DocketCore[]) =>
    printed.map(classOf).toSorted(compareCodeUnit).join(" ");
  const heard = calendar.length === 0 ? "" : `${classesOf(calendar)}, `;
  const form = hasRange ? "to" : "";
  const key = `=${series ?? ""}=${form}=${heard}${classesOf(cores)}`;
  // With the calendar's: a copy may print its calendar number alone.
  const numbers = new Set([...calendar, ...cores].map(({ number }) => number));
  return { key, numbers, reading, sameText, tellingText };
};

const isInOrderWithin = (
  few: readonly string[],
  many: readonly string[],
): boolean => {
  let at = 0;
  for (const each of many) {
    at += each === few[at] ? 1 : 0;
  }
  return at === few.length;
};

/**
 * The letters of one place in two dockets. What one copy leaves out says
 * nothing; "CR" and "CA" are two series.
 */
const mayBeOneWording = (
  left: readonly string[],
  right: readonly string[],
): boolean =>
  isInOrderWithin(left, right) ||
  isInOrderWithin(right, left) ||
  // "C.A." and "CA".
  left.join("") === right.join("");

/**
 * Two numbers that may be one: groups that may be one (`mayBeOneGroup`), where
 * one copy may leave out letters or a suffix ("06-3107", "06-3107-cv"), never
 * print others in the same place. A prefix of one and a suffix of the other
 * ("CV-96-123", "96-123-ABC") are two places.
 */
const mayBeOneNumber = (left: DocketCore, right: DocketCore): boolean => {
  const [shorter, longer] =
    left.groups.length <= right.groups.length ? [left, right] : [right, left];
  return (
    shorter.groups.every((group, at) => {
      const other = longer.groups[at];
      return other !== undefined && mayBeOneGroup(group, other);
    }) &&
    shorter.letters.every((words, at) =>
      mayBeOneWording(
        words,
        longer.letters[at] ?? panic("The longer number has fewer places"),
      ),
    )
  );
};

/**
 * Whether one copy prints calendar numbers apart from its dockets, and the
 * other a number that may be of either kind: "No. 707, Docket 71-1025" and
 * "707". Which kind it is, nothing shows.
 */
const isKindUnclear = (left: DocketReading, right: DocketReading): boolean => {
  const isApart = left.calendar.length > 0;
  return (
    isApart !== right.calendar.length > 0 &&
    (isApart ? right : left).cores.some(mayBeCalendarNumber)
  );
};

/** A term or a series both copies print is one; a copy may leave its own out. */
const mayBeOneScope = (left: string | null, right: string | null): boolean =>
  left === null || right === null || left === right;

/**
 * Whether two dockets are certainly not one: both are inside the grammar, and
 * their labels name two series, or each prints a number that can be none of the
 * other's. Where one copy's numbers may all be among the other's, it may be a
 * copy of a consolidated caption.
 */
export const docketsDiffer = (
  left: TwinDocket | null,
  right: TwinDocket | null,
): boolean => {
  if (
    !left?.reading ||
    !right?.reading ||
    left.key === right.key ||
    isKindUnclear(left.reading, right.reading)
  ) {
    return false;
  }
  if (!mayBeOneScope(left.reading.series, right.reading.series)) {
    return true;
  }
  if (left.reading.hasRange || right.reading.hasRange) {
    return false;
  }
  const [ours, theirs] = [left.reading.cores, right.reading.cores];
  return (
    ours.some((one) => !theirs.some((other) => mayBeOneNumber(one, other))) &&
    theirs.some((one) => !ours.some((other) => mayBeOneNumber(one, other)))
  );
};

/**
 * One number as printed, or with its year in full. Both are compared: copies
 * filed in two years may read one short year as two.
 */
const isOneName = (left: DocketCore, right: DocketCore): boolean =>
  left.name === right.name ||
  (left.fullName !== null && left.fullName === right.fullName);

/**
 * One copy's numbers all among the other's, in their order and each for one of
 * them. "named" where at least one is surely a docket number in either copy
 * (`DocketCore.isNamed`), null where one is missing.
 */
const sharedNumbersOf = (
  ours: readonly DocketCore[],
  theirs: readonly DocketCore[],
): "named" | "unnamed" | null => {
  const [few, many] =
    ours.length <= theirs.length ? [ours, theirs] : [theirs, ours];
  let matched = 0;
  let isNamed = false;
  for (const core of many) {
    const next = few[matched];
    if (next !== undefined && isOneName(next, core)) {
      matched += 1;
      isNamed ||= next.isNamed || core.isNamed;
    }
  }
  if (matched < few.length) {
    return null;
  }
  return isNamed ? "named" : "unnamed";
};

/**
 * Whether two dockets are certainly one: the same text (`sharedTextOf`,
 * `tellingTextOf`), or docket numbers that are shared and named
 * (`sharedNumbersOf`), in no two terms and under no two series. Calendar numbers
 * never prove. Where both copies print them, they must be shared too.
 */
export const docketsProveOne = (
  left: TwinDocket | null,
  right: TwinDocket | null,
): boolean => {
  if (left === null || right === null) {
    return false;
  }
  if (
    (left.sameText !== null && left.sameText === right.sameText) ||
    (left.tellingText !== null && left.tellingText === right.tellingText)
  ) {
    return true;
  }
  if (
    left.reading === null ||
    right.reading === null ||
    !mayBeOneScope(left.reading.term, right.reading.term) ||
    !mayBeOneScope(left.reading.series, right.reading.series) ||
    isKindUnclear(left.reading, right.reading)
  ) {
    return false;
  }
  // No numbers are among any others, so one copy may leave its calendar out.
  const { calendar, cores } = left.reading;
  return (
    sharedNumbersOf(calendar, right.reading.calendar) !== null &&
    sharedNumbersOf(cores, right.reading.cores) === "named"
  );
};

/**
 * Whether two dockets rule a merge out, whatever else the copies share: both
 * print a docket, and nothing proves them one. Companion cases share their
 * opinion, its parties and often most of the docket, so what is left unread
 * here ("Calendar 12, Docket 101", "Docket 12, Calendar 101"; "Div. A",
 * "Div. B, No. 123") may be what tells them apart. Only a copy that prints
 * none says nothing.
 */
export const docketsForbidMerge = (
  left: TwinDocket | null,
  right: TwinDocket | null,
): boolean => left !== null && right !== null && !docketsProveOne(left, right);

/** Whether a docket says too little to leave any other out (`TwinDocket.numbers`). */
export const printsNoNumber = (docket: TwinDocket | null): boolean =>
  docket === null || docket.numbers.size === 0;

/**
 * Whether two dockets are compared at all: they share a printed number and do
 * not differ, or one prints no number. Two printings that share none may still
 * be one docket, and that merge is missed.
 */
export const areDocketCandidates = (
  left: TwinDocket | null,
  right: TwinDocket | null,
): boolean =>
  left === null ||
  right === null ||
  printsNoNumber(left) ||
  printsNoNumber(right) ||
  (!left.numbers.isDisjointFrom(right.numbers) && !docketsDiffer(left, right));
