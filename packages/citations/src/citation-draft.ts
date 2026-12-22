import { panic } from "better-result";

import type {
  CitationGap,
  Details,
  Gaps,
  LiteratureDetails,
  Omission,
} from "./citation-details";
import type {
  ArticleSource,
  ContributorName,
  LocatorRange,
  NotePosition,
  Pinpoint,
} from "./citation-source";
import type { CitationPart } from "./citation-text";

/** A citation as far as its source allows, and what the rule still lacks. */
export type CitationDraft = {
  missing: readonly CitationGap[];
  /** What the source does not state and the rule lets go. */
  omitted: readonly Omission[];
  parts: readonly CitationPart[];
};

/** The draft of `parts`, with what `gaps` recorded while they were written. */
export const draftOf = (
  parts: readonly CitationPart[],
  gaps: Gaps,
): CitationDraft => ({
  missing: gaps.found(),
  omitted: gaps.omitted(),
  parts,
});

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
      gaps.miss("author-surname");
      return name.name;
    default:
      name satisfies never;
      return panic("Unhandled contributor name");
  }
};

/**
 * Who a later note names the work by: its authors, else a book's editors,
 * else nobody, and the title stands alone. A passage of a commentary is never
 * without an author.
 */
export const signedBy = (
  source: LiteratureDetails,
  gaps: Gaps,
): readonly ContributorName[] => {
  if (source.type === "commentary") {
    return gaps.require(source.authors, "passage-author") ?? [];
  }
  const authors = gaps.allow(
    source.authors,
    "a work nobody signs goes by its editors or its title",
  );
  if (authors !== null) {
    return authors;
  }
  return source.type === "book"
    ? (gaps.allow(source.editors, "a work nobody signs goes by its title") ??
        [])
    : [];
};

/** The pages a list of sources gives for a part of a larger work. */
export const pagesOf = (
  source: LiteratureDetails,
  gaps: Gaps,
): LocatorRange | null =>
  source.type === "article" || source.type === "chapter"
    ? gaps.require(source.pages, "pages")
    : null;

/**
 * The journal under its abbreviation. A title of one word has none to give
 * (Indigo Book R30.2.2); any other without one is a gap.
 */
export const journalOf = (
  article: Details<ArticleSource>,
  gaps: Gaps,
): string => {
  const abbreviation = article.journal.includes(" ")
    ? gaps.require(article.journalAbbreviation, "journal-abbreviation")
    : gaps.allow(
        article.journalAbbreviation,
        "a title of one word is not abbreviated",
      );
  return abbreviation ?? article.journal;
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
