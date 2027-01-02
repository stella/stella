/**
 * The number a paragraph starts with, and whether it only moved. Numbers
 * shift by themselves when a clause comes or goes, and telling each one would
 * bury the edits. Yet "1.5 % of the price" starts with digits too: a number
 * counts as moved only where the lines around it, in both versions, count on
 * from the same start. Anything else is text, and is told.
 */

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

/** What follows the number of an amount, a rate or a date. */
const startsWithUnit = (rest: string) =>
  /^[\p{Sc}%‰‱°\d]/u.test(rest) ||
  MONTHS.has((/^\p{L}+/u.exec(rest)?.[0] ?? "").toLowerCase());

/** "1.1.2025", "01.02", "1.500": a date or an amount, never a level. */
const isLevels = (parts: readonly string[]) =>
  parts.every(
    (part, at) => part.length < 3 && (at === 0 || !/^0\d/u.test(part)),
  ) && parts[0]?.startsWith("0") !== true;

type Role = "heading" | "body";

/** Lines that count on from one another: 3., 4., 5. */
type Run = { start: string; length: number };

export type ParagraphNumber = {
  /** As the paragraph shows it, with the space after it. */
  text: string;
  /** How it is written; numbers written differently do not count on. */
  shape: string;
  kind: "digits" | "letters" | "fixed";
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
  const rest = text.slice(shown.length);
  const { inner, letter, letters, levels, mark, open, single, suffix } = groups;
  if (levels !== undefined) {
    const parts = levels.split(".");
    return isLevels(parts) && !startsWithUnit(rest)
      ? {
          text: shown,
          shape: `${word}|levels|${parts.length}`,
          kind: "digits",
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
          parts: [inner],
        };
  }
  return {
    text: shown,
    shape: `${word}|letters|${open !== undefined || letters !== undefined ? "()" : ")"}`,
    kind: "letters",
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

const isNext = (before: ParagraphNumber, after: ParagraphNumber): boolean => {
  const last = after.parts.length - 1;
  return (
    before.parts.slice(0, last).join(".") ===
      after.parts.slice(0, last).join(".") &&
    (after.kind === "letters"
      ? isNextLetter(before.parts[last] ?? "", after.parts[last] ?? "")
      : after.kind === "digits" &&
        Number(after.parts[last]) === Number(before.parts[last]) + 1)
  );
};

/** What one version's order of numbers says about one of them. */
type NumberPlace = {
  number: ParagraphNumber;
  /** Counted among lines of its role, and among all lines. */
  runs: readonly Run[];
  /** "5.2" stands under "5.", or under 5.1 after the last 4.x. */
  parent: "above" | "counted" | "none";
};

export type NumberedLine = { number: ParagraphNumber | null; role: Role };

export type DocumentNumbering = {
  placeOf: (line: number) => NumberPlace | null;
  hasShape: (shape: string) => boolean;
};

const parentOf = ({ parts }: ParagraphNumber) => parts.slice(0, -1).join(".");

export const numberingOf = (
  lines: readonly NumberedLine[],
): DocumentNumbering => {
  const latest = new Map<string, { number: ParagraphNumber; run: Run }>();
  const shapes = new Set<string>();
  /** The last digits seen at each depth, whatever marks them. */
  const above = new Map<number, string>();
  /** Per shape: the parent counted last, and whether all so far counted on. */
  const parents = new Map<string, { parent: string; isCounted: boolean }>();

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

  const parentPlace = (number: ParagraphNumber): NumberPlace["parent"] => {
    const depth = number.parts.length;
    if (depth === 1) {
      return "none";
    }
    const parent = parentOf(number);
    const known = parents.get(number.shape);
    const grand = number.parts.slice(0, -2).join(".");
    const own = Number(number.parts.at(-2));
    const isCounted =
      known === undefined
        ? own <= 1
        : known.isCounted &&
          (known.parent === parent ||
            known.parent === [grand, own - 1].filter(String).join("."));
    parents.set(number.shape, { parent, isCounted });
    if (above.get(depth - 1) === parent) {
      return "above";
    }
    return isCounted ? "counted" : "none";
  };

  const places = lines.map(({ number, role }): NumberPlace | null => {
    if (number === null) {
      return null;
    }
    shapes.add(number.shape);
    const place = {
      number,
      runs: [
        countIn(`${role}:${number.shape}`, number),
        countIn(`:${number.shape}`, number),
      ],
      parent: parentPlace(number),
    };
    if (number.kind === "digits") {
      above.set(number.parts.length, number.parts.join("."));
    }
    return place;
  });
  return {
    placeOf: (line) => places[line] ?? null,
    hasShape: (shape) => shapes.has(shape),
  };
};

const isFirst = ({ start }: Run) => /^[01]$/u.test(start);

/** Enough of a list that its start is no accident. */
const LONG_RUN = 3;

const hasRunMoved = (was: Run, is: Run, place: NumberPlace): boolean => {
  if (place.number.kind === "letters") {
    // "(b)" is never a figure; one alone has no list to contradict it.
    return was.start === is.start || (was.length === 1 && is.length === 1);
  }
  return (
    (isFirst(was) && isFirst(is)) ||
    (place.number.parts.length === 1 &&
      was.start === is.start &&
      Math.min(was.length, is.length) >= LONG_RUN)
  );
};

/** Whether the two numbers of one unchanged paragraph differ only because
 *  the paragraphs around it came, went or moved. */
export const isRenumbered = (was: NumberPlace, is: NumberPlace): boolean => {
  if (was.number.shape !== is.number.shape || was.number.kind === "fixed") {
    return false;
  }
  const hasSameParent = parentOf(was.number) === parentOf(is.number);
  return (
    (hasSameParent || (was.parent !== "none" && is.parent !== "none")) &&
    was.runs.some((run, at) => {
      const other = is.runs[at];
      return other !== undefined && hasRunMoved(run, other, is);
    })
  );
};

/**
 * A typed number the other version lacks is no edit where that version types
 * none of its kind: Word numbers the same list there by itself.
 */
export const isNumberedByItself = (
  typed: NumberPlace,
  other: DocumentNumbering,
): boolean =>
  !other.hasShape(typed.number.shape) &&
  (typed.parent !== "none" || typed.number.parts.length === 1) &&
  typed.runs.some((run) => run.length > 1 && /^(?:[01ai]|а)$/u.test(run.start));
