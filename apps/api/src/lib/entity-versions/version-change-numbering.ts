/**
 * The number a paragraph starts with, and whether it only moved. Numbers
 * shift by themselves when a clause comes or goes, and telling each one would
 * bury the edits. Yet "1.5 % of the price" starts with digits too: a number
 * counts as moved only where, in both versions, it stands in a series that
 * counts on around it. Anything else is text, and is told.
 */

import { parseIntegerToken } from "@stll/agent-input/numeric-token";
import { UI_LOCALES } from "@stll/locales/languages";
import { Temporal } from "@stll/time";

/** "3.", "3.2", "(3)", "(8a)", "(iv)", "b)", "ch)", "Article 5." */
const LABEL =
  /^(?<word>§|Čl\.|Článek|Article|Art\.|Section)?\s*(?:(?<levels>\d+(?:\.\d+)+)\.?|(?<single>\d+|[IVXLC]+)(?<mark>[.)])|(?<open>\()?(?<letter>ch|\p{Ll})\)|\((?:(?<inner>\d+)(?<suffix>\p{Ll}{0,2})|(?<letters>\p{Ll}{2}|[ivxlc]+))\))\s+/u;

const ROMAN_DIGITS: ReadonlyMap<string, number> = new Map([
  ["i", 1],
  ["v", 5],
  ["x", 10],
  ["l", 50],
  ["c", 100],
]);

const romanValue = (text: string): number | null => {
  let value = 0;
  let largest = 0;
  for (const letter of text.toLowerCase().split("").toReversed()) {
    const digit = ROMAN_DIGITS.get(letter);
    if (digit === undefined) {
      return null;
    }
    value += digit < largest ? -digit : digit;
    largest = Math.max(largest, digit);
  }
  return value;
};

/** Every month of the languages a document may be in, as a date writes it. */
const MONTHS: ReadonlySet<string> = new Set(
  UI_LOCALES.flatMap((language) =>
    Array.from({ length: 12 }, (_, month) => {
      const date = Temporal.PlainDate.from({
        year: 2025,
        month: month + 1,
        day: 1,
      }).toZonedDateTime("UTC").epochMilliseconds;
      return [
        { month: "long" } as const,
        { day: "numeric", month: "long" } as const,
      ].flatMap((shape) =>
        new Intl.DateTimeFormat(language, { ...shape, timeZone: "UTC" })
          .formatToParts(date)
          .filter(({ type }) => type === "month")
          .map(({ value }) => value.toLowerCase()),
      );
    }).flat(),
  ),
);

export const isMonthName = (word: string) => MONTHS.has(word.toLowerCase());

/** What follows the number of an amount, a rate or a date. */
const startsWithUnit = (rest: string) =>
  /^[\p{Sc}%‰‱°\d]/u.test(rest) ||
  isMonthName(/^\p{L}+/u.exec(rest)?.[0] ?? "");

/** "1.1.2025", "01.02", "1.500": a date or an amount, never a level. */
const isLevels = (parts: readonly string[]) =>
  parts.every(
    (part, at) => part.length < 3 && (at === 0 || !/^0\d/u.test(part)),
  ) && parts[0]?.startsWith("0") !== true;

type Role = "heading" | "body";

/** Lines that count on from one another: 3., 4., 5. */
type Run = { start: string; length: number };

/** "Section 1.1" may be a reference; "§ 5." and "5." are not. */
type Opening = "word" | "sign";

export type ParagraphNumber = {
  /** As the paragraph shows it, with the space after it. */
  text: string;
  /** How it is written; numbers written differently do not count on. */
  shape: string;
  kind: "digits" | "letters" | "fixed";
  opening: Opening;
  /** "5.2" is 5 and 2; "(b)" is b. */
  parts: readonly string[];
};

/** What the text starts with, if that can be a number at all. */
export const paragraphNumber = (text: string): ParagraphNumber | null => {
  const match = LABEL.exec(text);
  const groups = match?.groups;
  if (match === null || groups === undefined) {
    return null;
  }
  const [shown] = match;
  const word = groups["word"] ?? "";
  const opening: Opening = /^\p{L}/u.test(word) ? "word" : "sign";
  const rest = text.slice(shown.length);
  const { inner, letter, letters, levels, mark, open, single, suffix } = groups;
  if (levels !== undefined) {
    const parts = levels.split(".");
    return isLevels(parts) && !startsWithUnit(rest)
      ? {
          text: shown,
          shape: `${word}|levels|${parts.length}`,
          kind: "digits",
          opening,
          parts,
        }
      : null;
  }
  if (single !== undefined) {
    const roman = /\d/u.test(single) ? null : romanValue(single);
    return word === "" && startsWithUnit(rest)
      ? null
      : {
          text: shown,
          shape: `${word}|${roman === null ? "digits" : "roman"}|${mark ?? ""}`,
          kind: "digits",
          opening,
          parts: [roman === null ? single : String(roman)],
        };
  }
  if (inner !== undefined) {
    return startsWithUnit(rest)
      ? null
      : {
          text: shown,
          shape: `${word}|inner|${suffix ?? ""}`,
          kind: suffix === "" ? "digits" : "fixed",
          opening,
          parts: [inner],
        };
  }
  return {
    text: shown,
    shape: `${word}|letters|${open !== undefined || letters !== undefined ? "()" : ")"}`,
    kind: "letters",
    opening,
    parts: [letter ?? letters ?? ""],
  };
};

const isNextLetter = (before: string, after: string): boolean => {
  const roman = romanValue(before);
  if (roman !== null && romanValue(after) === roman + 1) {
    return true;
  }
  // Czech and Slovak lists count "ch" between h and i; others do not.
  if (before === "ch" || after === "ch") {
    return before === "h" || after === "i";
  }
  if (before.length === 2 && after.length === 2) {
    return isNextLetter(before.slice(1), after.slice(1));
  }
  if (before.length !== 1 || after.length !== 1) {
    return before === "z" && after === "aa";
  }
  const step = (after.codePointAt(0) ?? 0) - (before.codePointAt(0) ?? 0);
  // Other alphabets skip a letter now and then, as Russian lists skip ё.
  return step === 1 || (step === 2 && !/[a-z]/u.test(before));
};

const valueOf = (part: string | undefined): number | null =>
  parseIntegerToken(part, { sign: "unsigned" }).unwrapOr(null);

const isNextValue = (before: string | undefined, after: string | undefined) => {
  const value = valueOf(before);
  return value !== null && valueOf(after) === value + 1;
};

const isNext = (before: ParagraphNumber, after: ParagraphNumber): boolean => {
  const last = after.parts.length - 1;
  return (
    before.parts.slice(0, last).join(".") ===
      after.parts.slice(0, last).join(".") &&
    (after.kind === "letters"
      ? isNextLetter(before.parts[last] ?? "", after.parts[last] ?? "")
      : after.kind === "digits" &&
        isNextValue(before.parts[last], after.parts[last]))
  );
};

/** What one version's order of numbers says about one of them. */
type NumberPlace = {
  number: ParagraphNumber;
  role: Role;
  /** Counted among lines of its role, and among all lines. */
  runs: readonly [Run, Run];
  /** "5.2" stands under "5.": its clause is one more of its series. */
  isUnderParent: boolean;
};

export type NumberedLine = { number: ParagraphNumber | null; role: Role };

export type DocumentNumbering = {
  placeOf: (line: number) => NumberPlace | null;
  hasShape: (shape: string) => boolean;
};

export const numberingOf = (
  lines: readonly NumberedLine[],
): DocumentNumbering => {
  const latest = new Map<string, { number: ParagraphNumber; run: Run }>();
  const shapes = new Set<string>();
  /** The last digits seen at each depth, whatever marks them. */
  const above = new Map<number, string>();

  const countIn = (key: string, number: ParagraphNumber): Run => {
    const last = latest.get(key);
    const run =
      last !== undefined && isNext(last.number, number)
        ? last.run
        : { start: number.parts.at(-1) ?? "", length: 0 };
    run.length += 1;
    latest.set(key, { number, run });
    return run;
  };

  const places = lines.map(({ number, role }): NumberPlace | null => {
    if (number === null) {
      return null;
    }
    const { kind, parts, shape } = number;
    shapes.add(shape);
    const place: NumberPlace = {
      number,
      role,
      runs: [countIn(`${role}:${shape}`, number), countIn(`:${shape}`, number)],
      isUnderParent:
        parts.length > 1 &&
        above.get(parts.length - 1) === parts.slice(0, -1).join("."),
    };
    if (kind === "digits") {
      above.set(parts.length, parts.join("."));
    }
    return place;
  });
  return {
    placeOf: (line) => places[line] ?? null,
    hasShape: (shape) => shapes.has(shape),
  };
};

/** A number with two neighbours that count on around it is no accident. */
const SERIES_FROM = 3;
const HEADING_SERIES_FROM = 2;

const runLength = ({ runs: [inRole, inAll] }: NumberPlace) =>
  Math.max(inRole.length, inAll.length);

/** "1. Price": the one clause left is still the first of its series. */
const isFirstClause = ({ number, runs }: NumberPlace) =>
  number.parts.length === 1 && runs[0].start === "1";

const isInSeries = (place: NumberPlace): boolean =>
  place.role === "heading"
    ? place.runs[0].length >= HEADING_SERIES_FROM || isFirstClause(place)
    : place.number.opening === "sign" &&
      runLength(place) + (place.isUnderParent ? 1 : 0) >= SERIES_FROM;

/** "2.1" under "2." became "3.1" under "3.": the clause moved, not the
 *  paragraph. */
const hasMovedWithClause = (was: NumberPlace, is: NumberPlace): boolean =>
  was.isUnderParent &&
  is.isUnderParent &&
  was.number.opening === "sign" &&
  was.number.parts.at(-1) === is.number.parts.at(-1);

/** "(b)" is never a figure, so less proof will do: both lists start alike, or
 *  one alone has no list to contradict it. */
const hasLetterMoved = (was: NumberPlace, is: NumberPlace): boolean =>
  was.runs.some((run, at) => {
    const other = is.runs[at];
    return (
      other !== undefined &&
      (run.start === other.start || (run.length === 1 && other.length === 1))
    );
  });

/** Whether the two numbers of one unchanged paragraph differ only because
 *  the paragraphs around it came, went or moved. */
export const isRenumbered = (was: NumberPlace, is: NumberPlace): boolean => {
  if (was.number.shape !== is.number.shape || was.number.kind === "fixed") {
    return false;
  }
  return (
    (isInSeries(was) && isInSeries(is)) ||
    (was.number.kind === "letters"
      ? hasLetterMoved(was, is)
      : hasMovedWithClause(was, is))
  );
};

/**
 * Whether a typed list lost its numbers as one, or got them: the other
 * version types none of its kind, as where Word numbers the list by itself.
 */
export const isTypedList = (
  typed: NumberPlace,
  other: DocumentNumbering,
): boolean =>
  !other.hasShape(typed.number.shape) &&
  (typed.isUnderParent || typed.number.parts.length === 1) &&
  (typed.role === "heading" || typed.number.opening === "sign") &&
  typed.runs.some((run) => run.length > 1 && /^(?:[1ai]|а)$/u.test(run.start));
