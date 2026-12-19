/**
 * The terms and dates a docket string prints: "September Term, 1997", "Oct.
 * 1997", "O.T. 1997". They are found before any number is read and cut out of
 * the text, so a term reads the same before a number, after it or inside its
 * entry, with a comma or without one.
 *
 * Every function reads its text once, with a look ahead of a few words.
 */

/**
 * The term, or date, a docket prints beside its number. A court may number its
 * cases anew every term, so one number in two terms is two cases.
 */
export type DocketTerm = {
  readonly year: string;
  /** Its first three letters; null where none is printed. */
  readonly month: string | null;
};

/** Words that only announce a number; any other letters before it are its series ("CR", "Civ."). */
export const DOCKET_LABEL = {
  APPEAL: "appeal",
  APPEALS: "appeals",
  CASE: "case",
  CASES: "cases",
  DKT: "dkt",
  DOCKET: "docket",
  DOCKETS: "dockets",
  NO: "no",
  NOS: "nos",
  NUMBER: "number",
  NUMBERS: "numbers",
} as const;
const DOCKET_LABELS: ReadonlySet<string> = new Set(Object.values(DOCKET_LABEL));

export const isDocketLabel = (word: string): boolean => DOCKET_LABELS.has(word);

/** Words that name a sitting: the year beside one is shared by the court's whole term. */
const SITTING_WORDS = new Set([
  // "A.D. 1997" and "O.T. 1997", read as one word each (`sittingTokens`).
  "ad",
  "ot",
  "term",
  "terms",
  "session",
  "sessions",
  "sitting",
]);

const MONTH_WORDS = new Set([
  "january",
  "jan",
  "february",
  "feb",
  "march",
  "mar",
  "april",
  "apr",
  "may",
  "june",
  "jun",
  "july",
  "jul",
  "august",
  "aug",
  "september",
  "sept",
  "sep",
  "october",
  "oct",
  "november",
  "nov",
  "december",
  "dec",
]);

export const isSittingWord = (word: string): boolean => SITTING_WORDS.has(word);
export const isMonthWord = (word: string): boolean => MONTH_WORDS.has(word);
export const monthOf = (word: string): string => word.slice(0, 3);

const YEAR_RE = /^(?:1[789]|20)\p{N}{2}$/u;

/** 1700 to 2099. Such a run is a year only where its context says so. */
export const isYearRun = (run: string): boolean => YEAR_RE.test(run);

/** "A.D." and "O.T." as one word, and "Jan. T." as a month and a term. */
export const sittingTokens = (tokens: readonly string[]): string[] => {
  const read: string[] = [];
  for (const token of tokens) {
    const before = read.at(-1) ?? "";
    if (
      (before === "a" && token === "d") ||
      (before === "o" && token === "t")
    ) {
      read[read.length - 1] = `${before}${token}`;
    } else if (token === "t" && isMonthWord(before)) {
      read.push("term");
    } else {
      read.push(token);
    }
  }
  return read;
};

export const YEAR_RUNS = {
  /** The two years of one term: "1997-98". */
  YEARS: "years",
  /** A number of that year: "1997-123". */
  NUMBER: "number",
  /** Two digits may be the last year too: "1997-99", "1999-01". */
  EITHER: "either",
} as const;
type YearRuns = (typeof YEAR_RUNS)[keyof typeof YEAR_RUNS];

/** What a term's year and the run after it are. `last` is as printed, with its leading zeros. */
export const yearRunsOf = (first: string, last: string): YearRuns => {
  const year = Number(first);
  const end = Number(last);
  if (last.length !== 2 && last.length !== 4) {
    return YEAR_RUNS.NUMBER;
  }
  if (end === (last.length === 2 ? (year + 1) % 100 : year + 1)) {
    return YEAR_RUNS.YEARS;
  }
  return last.length === 2 || end > year ? YEAR_RUNS.EITHER : YEAR_RUNS.NUMBER;
};

const GAP = {
  /** Spaces and the dots of abbreviations. */
  SPACE: "space",
  COMMA: "comma",
  /** A dash, a colon, a slash, or a dot or comma between two digits. */
  GLUE: "glue",
  /** The start, or what ends an entry. */
  BREAK: "break",
} as const;
type Gap = (typeof GAP)[keyof typeof GAP];

type Word = {
  readonly text: string;
  readonly start: number;
  readonly end: number;
  /** What stands between it and the word before. */
  readonly gap: Gap;
};

const DIGIT_LAST_RE = /\p{N}$/u;
const DIGIT_FIRST_RE = /^\p{N}/u;
const HAS_DIGIT_RE = /\p{N}/u;
const DIGITS_RE = /^\p{N}+$/u;

const gapOf = (between: string, before: string, after: string): Gap => {
  if (
    (between === "." || between === ",") &&
    DIGIT_LAST_RE.test(before) &&
    DIGIT_FIRST_RE.test(after)
  ) {
    return GAP.GLUE;
  }
  if (/^[ .]*$/u.test(between)) {
    return GAP.SPACE;
  }
  if (/^[ .,]*$/u.test(between)) {
    return GAP.COMMA;
  }
  return /[,;&()]/u.test(between) ? GAP.BREAK : GAP.GLUE;
};

const wordsOf = (text: string): Word[] => {
  const words: Word[] = [];
  for (const match of text.matchAll(/[\p{L}\p{N}]+/gu)) {
    const [word] = match;
    const before = words.at(-1);
    words.push({
      end: match.index + word.length,
      gap:
        before === undefined
          ? GAP.BREAK
          : gapOf(text.slice(before.end, match.index), before.text, word),
      start: match.index,
      text: word,
    });
  }
  return words;
};

/** Where the sitting words from `from` on end; `from` itself where none stands. */
const sittingsEnd = (
  words: readonly Word[],
  from: number,
  isAfterMonth: boolean,
): number => {
  let at = from;
  for (let word = words[at]; word !== undefined; word = words[at]) {
    const next = words[at + 1];
    if (at > from && word.gap !== GAP.SPACE && word.gap !== GAP.COMMA) {
      break;
    }
    if (
      isSittingWord(word.text) ||
      (word.text === "t" && isAfterMonth && at === from)
    ) {
      at += 1;
    } else if (
      next?.gap === GAP.SPACE &&
      isSittingWord(`${word.text}${next.text}`) &&
      word.text.length === 1
    ) {
      at += 2;
    } else {
      break;
    }
  }
  return at;
};

/** The year that stands at `at`, "of" before it or not; null where none does. */
const yearAt = (words: readonly Word[], at: number): number | null => {
  const first = words[at];
  const isOf = first?.text === "of" && first.gap === GAP.SPACE;
  const place = isOf ? at + 1 : at;
  const word = words[place];
  return word !== undefined &&
    isYearRun(word.text) &&
    (word.gap === GAP.SPACE || word.gap === GAP.COMMA)
    ? place
    : null;
};

/** The most words read after a year to see whether it opens a number. */
const WORDS_AHEAD = 3;

/**
 * Where the date whose year stands at `at` ends, its second year included;
 * null where the year opens a number: "1997-123", "1997 CV 123".
 */
const dateEnd = (words: readonly Word[], at: number): number | null => {
  const year = words[at]?.text ?? "";
  const second = words[at + 1];
  let end = at + 1;
  if (second?.gap === GAP.GLUE && DIGITS_RE.test(second.text)) {
    if (yearRunsOf(year, second.text) !== YEAR_RUNS.YEARS) {
      return null;
    }
    end += 1;
  }
  for (const word of words.slice(end, end + WORDS_AHEAD)) {
    if (
      word.gap === GAP.COMMA ||
      word.gap === GAP.BREAK ||
      word.text === "and" ||
      isDocketLabel(word.text)
    ) {
      return end;
    }
    if (HAS_DIGIT_RE.test(word.text)) {
      return null;
    }
  }
  return end;
};

/** Whether a label follows within two words: "1997 No. 45", "1997 Civil No. 45". */
const opensLabel = (words: readonly Word[], at: number): boolean => {
  for (const word of words.slice(at + 1, at + 1 + WORDS_AHEAD)) {
    if (word.gap !== GAP.SPACE || HAS_DIGIT_RE.test(word.text)) {
      return false;
    }
    if (isDocketLabel(word.text)) {
      return true;
    }
  }
  return false;
};

/** Only spaces, dots and suffix places, or one comma, part a number and its year. */
const BEFORE_PLAIN_YEAR_RE = /^(?:(?:[ .]|\(\))+|,)$/u;

/**
 * Whether the year at `at` stands right after a number and closes its entry:
 * "45 1997", "45,1997". Such a year reads as after a comma and a space.
 */
const isPlainYearAfterNumber = (
  text: string,
  words: readonly Word[],
  at: number,
): boolean => {
  const before = words[at - 1];
  const word = words[at];
  const next = words[at + 1];
  return (
    before !== undefined &&
    word !== undefined &&
    isYearRun(word.text) &&
    HAS_DIGIT_RE.test(before.text) &&
    BEFORE_PLAIN_YEAR_RE.test(text.slice(before.end, word.start)) &&
    (next === undefined ||
      next.gap === GAP.COMMA ||
      next.gap === GAP.BREAK ||
      next.text === "and" ||
      (next.gap === GAP.SPACE && isDocketLabel(next.text)))
  );
};

/** A term cut out of a docket string. */
export type TermSpan = {
  readonly term: DocketTerm;
  /**
   * A month and a year without a sitting word may be a series and a number:
   * "MAR 1839". This is how it is printed; null beside a sitting word.
   */
  readonly maybeNumber: string | null;
};

/** A span and the place of the word after it. */
type SpanRead = { readonly end: number; readonly span: TermSpan };

/** "Oct. 1997" whose month stands at `at`. */
const monthYearAt = (words: readonly Word[], at: number): SpanRead | null => {
  const month = words[at]?.text ?? "";
  const place = isMonthWord(month) ? yearAt(words, at + 1) : null;
  const end = place === null ? null : dateEnd(words, place);
  if (place === null || end === null) {
    return null;
  }
  const year = words[place]?.text ?? "";
  return {
    end,
    span: {
      maybeNumber: `${month} ${year}`,
      term: { month: monthOf(month), year },
    },
  };
};

/** "1997 September Term" whose year stands at `at`, and not "1839 September Term, 1997". */
const yearSittingAt = (words: readonly Word[], at: number): SpanRead | null => {
  const year = words[at]?.text ?? "";
  const next = words[at + 1];
  if (next?.gap !== GAP.SPACE) {
    return null;
  }
  const hasMonth = isMonthWord(next.text);
  const sitting =
    hasMonth && words[at + 2]?.gap === GAP.SPACE ? at + 2 : at + 1;
  const end = sittingsEnd(words, sitting, hasMonth);
  return end > sitting && yearAt(words, end) === null
    ? {
        end,
        span: {
          maybeNumber: null,
          term: { month: hasMonth ? monthOf(next.text) : null, year },
        },
      }
    : null;
};

/** Stands for a term in the text it was cut from, as an entry of its own. */
export const TERM_PLACE = "[]";

/**
 * Cuts every term out of `text`, which is folded, holds no bracket and prints
 * one space at a time. A term whose year opens a number ("January Term,
 * 1997-123") is that number's own and stays, as the words before it. A plain
 * year stays too, set off by commas from the number or label beside it.
 */
export const cutDocketTerms = (
  text: string,
): { readonly text: string; readonly spans: readonly TermSpan[] } => {
  const words = wordsOf(text);
  const pieces: string[] = [];
  const spans: TermSpan[] = [];
  let copied = 0;
  const copyUntil = (place: number) => {
    pieces.push(text.slice(copied, place));
    copied = place;
  };
  /** Cuts the words from `from` to `to`. */
  const cut = (from: number, to: number, span: TermSpan) => {
    copyUntil(words[from]?.start ?? copied);
    pieces.push(`, ${TERM_PLACE} , `);
    copied = words[to - 1]?.end ?? copied;
    spans.push(span);
  };
  let at = 0;
  for (let word = words[at]; word !== undefined; word = words[at]) {
    const isAfterLabel =
      word.gap === GAP.SPACE && isDocketLabel(words[at - 1]?.text ?? "");
    const isMonth = isMonthWord(word.text);
    const month = isMonth ? monthOf(word.text) : null;
    const next = words[at + 1];
    const from = isMonth && next?.gap === GAP.SPACE ? at + 1 : at;
    const end = sittingsEnd(words, from, isMonth);
    // "September Term, 1997"
    if (end > from) {
      const place = yearAt(words, end);
      const year = words[place ?? -1];
      if (place === null || year === undefined) {
        at = end;
        continue;
      }
      const after = dateEnd(words, place);
      if (after === null) {
        copyUntil(word.start);
        const isOpening = word.gap === GAP.COMMA || word.gap === GAP.BREAK;
        const sitting = sittingTokens(
          words.slice(at, end).map((each) => each.text),
        );
        pieces.push(
          isAfterLabel || isOpening ? "" : ", ",
          `${sitting.join(" ")} `,
        );
        copied = year.start;
        at = place + 1;
        continue;
      }
      cut(at, after, { maybeNumber: null, term: { month, year: year.text } });
      at = after;
      continue;
    }
    const isYear =
      !isAfterLabel && word.gap !== GAP.GLUE && isYearRun(word.text);
    const dated = isYear ? yearSittingAt(words, at) : null;
    const read = isAfterLabel ? null : (dated ?? monthYearAt(words, at));
    if (read !== null) {
      cut(at, read.end, read.span);
      at = read.end;
      continue;
    }
    // "No. 45 1997" is "No. 45, 1997".
    const isAfterNumber = isPlainYearAfterNumber(text, words, at);
    if (isAfterNumber) {
      copyUntil(word.start);
      pieces.push(", ");
    }
    // "1997 No. 45" is "1997, No. 45".
    if (
      (isAfterNumber || (isYear && word.gap !== GAP.SPACE)) &&
      opensLabel(words, at)
    ) {
      copyUntil(word.end);
      pieces.push(",");
    }
    at += 1;
  }
  pieces.push(text.slice(copied));
  return { spans, text: pieces.join("") };
};

const YEAR_ALONE_RE = /^ ?((?:1[789]|20)\p{N}{2}) ?\.? ?$/u;

/**
 * `text`, the folded words of a parenthesis, as a term of its own where it
 * prints a date and nothing else: "(2016)", "(O. T. 1993)". Null otherwise.
 */
export const dateInParentheses = (text: string): string | null => {
  const year = YEAR_ALONE_RE.exec(text)?.[1];
  if (year !== undefined) {
    return `ad ${year}`;
  }
  const read = cutDocketTerms(text);
  return read.spans.length === 1 &&
    read.text.replaceAll(/[ ,.]/gu, "") === TERM_PLACE
    ? text
    : null;
};
