import { panic } from "better-result";

import type {
  ContributorName,
  LocatorRange,
  NotePosition,
  Pinpoint,
} from "./citation-source";
import type { CitationPart } from "./citation-text";

/** The details a rule asks for that a source may not state. */
export type CitationGap =
  | "act-kind"
  | "act-number"
  | "advocate-general"
  | "author-surname"
  | "case-name"
  | "case-number"
  | "code-publisher"
  | "code-year"
  | "court-abbreviation"
  | "date"
  | "decision-type"
  | "ecli"
  | "first-page"
  | "formation"
  | "gazette"
  | "journal-volume"
  | "passage-author"
  | "place"
  | "publisher"
  | "year";

/** A citation as far as its source allows, and what the rule still lacks. */
export type CitationDraft = {
  missing: readonly CitationGap[];
  parts: readonly CitationPart[];
};

export type Gaps = {
  found: () => readonly CitationGap[];
  /** The value itself, recorded as missing when the source has none. */
  need: <T>(value: T | null, gap: CitationGap) => T | null;
};

export const createGaps = (): Gaps => {
  const missing = new Set<CitationGap>();
  return {
    found: () => [...missing],
    need: (value, gap) => {
      if (value === null) {
        missing.add(gap);
      }
      return value;
    },
  };
};

export const isSpan = ({ first, last }: LocatorRange): boolean =>
  first !== last;

export const spanOf = (
  { first, last }: LocatorRange,
  separator: string,
): string => (first === last ? first : `${first}${separator}${last}`);

const DIGITS_RE = /^\d+$/u;

/**
 * A page span whose end keeps only its last two digits where the rest repeat
 * (OSCOLA 1.3, Indigo Book R5.1.2): "530–31", "799–801", "1240–41".
 */
export const shortenedSpan = (
  { first, last }: LocatorRange,
  separator: string,
): string => {
  const kept = last.slice(-2);
  const repeats =
    DIGITS_RE.test(first) &&
    DIGITS_RE.test(last) &&
    first.length === last.length &&
    last.length > 2 &&
    first !== last &&
    first.slice(0, -2) === last.slice(0, -2);
  return repeats
    ? `${first}${separator}${kept}`
    : spanOf({ first, last }, separator);
};

const samePinpoint = (left: Pinpoint, right: Pinpoint): boolean => {
  if (left.type === "provision" || right.type === "provision") {
    return (
      left.type === "provision" &&
      right.type === "provision" &&
      left.label === right.label
    );
  }
  return (
    left.type === right.type &&
    left.range.first === right.range.first &&
    left.range.last === right.range.last
  );
};

/**
 * How a note right after the source's own can lean on it. Naming no place
 * after a note that named one would point at the earlier place, so such a
 * note identifies the source again.
 */
export type Repetition = "another-place" | "none" | "same-place";

export const repetitionOf = (
  note: NotePosition,
  pinpoint: Pinpoint | null,
): Repetition => {
  if (note.type !== "next") {
    return "none";
  }
  const previous = note.previousPinpoint;
  if (pinpoint === null) {
    return previous === null ? "same-place" : "none";
  }
  return previous !== null && samePinpoint(previous, pinpoint)
    ? "same-place"
    : "another-place";
};

/** The surname a list or a later note files an author under. */
export const surnameOf = (name: ContributorName, gaps: Gaps): string => {
  switch (name.type) {
    case "person":
      return name.family;
    case "organization":
      return name.name;
    case "display-name":
      gaps.need(null, "author-surname");
      return name.name;
    default:
      name satisfies never;
      return panic("Unhandled contributor name");
  }
};

/** The name as its title page prints it. */
export const nameInOrder = (name: ContributorName): string =>
  name.type === "person" ? `${name.given} ${name.family}`.trim() : name.name;

const INITIAL_SEPARATOR_RE = /\s+|\.(?!-)/u;

/** The initials of given names, a hyphenated name keeping its hyphen. */
export const initialsOf = (given: string): string[] =>
  given
    .split(INITIAL_SEPARATOR_RE)
    .filter((name) => name !== "" && name !== "-")
    .map((name) =>
      name
        .split("-")
        .map((part) => part.at(0) ?? "")
        .filter((part) => part !== "")
        .join("-"),
    );

/** "A", "A and B", "A, B and C". */
export const listed = (
  names: readonly string[],
  conjunction: string,
): string =>
  names.length < 2
    ? names.join("")
    : `${names.slice(0, -1).join(", ")} ${conjunction} ${names.at(-1) ?? ""}`;

/**
 * Parties that stand in too many cases to name one (Indigo Book R15.2.3):
 * a later note takes the other side's name.
 */
const COMMON_PARTY_RE =
  /^(?:R|HMRC|Commission|Council|Commissioner|State|People|Commonwealth|United States|U\.S\.|(?:State|People|Commonwealth|City|County) of .+)$/u;
const PARTIES_RE = / v\.? /u;

/** The name later notes call a case by. */
export const shortCaseName = (name: string): string => {
  const [first = name, second] = name.split(PARTIES_RE);
  return second !== undefined && COMMON_PARTY_RE.test(first) ? second : first;
};

export const capitalized = (text: string): string =>
  `${text.slice(0, 1).toUpperCase()}${text.slice(1)}`;

const TEENS_FROM = 11;
const TEENS_TO = 13;

/** "2nd", "3rd", "11th", as OSCOLA and general English write them. */
export const englishOrdinal = (number: number): string => {
  const teens = number % 100;
  if (teens >= TEENS_FROM && teens <= TEENS_TO) {
    return `${String(number)}th`;
  }
  switch (number % 10) {
    case 1:
      return `${String(number)}st`;
    case 2:
      return `${String(number)}nd`;
    case 3:
      return `${String(number)}rd`;
    default:
      return `${String(number)}th`;
  }
};
