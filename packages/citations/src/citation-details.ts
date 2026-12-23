import { panic } from "better-result";

import type {
  BookDetails,
  CitableStatute,
  DecisionSource,
  LiteratureSource,
} from "./citation-source";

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
  | "journal-abbreviation"
  | "journal-volume"
  | "language"
  | "pages"
  | "passage-author"
  | "place"
  | "publisher"
  | "year";

const STATED = Symbol("stated");

/**
 * A detail a source may leave unstated. Its value is readable only through
 * `Gaps`, so a formatter that uses it also says what its absence means.
 */
export type Detail<T> = {
  readonly field: string;
  readonly [STATED]: T | null;
};

/** A source with every detail it may leave unstated behind `Gaps`. */
export type Details<Source> = {
  readonly [Field in keyof Source]: null extends Source[Field]
    ? Detail<NonNullable<Source[Field]>>
    : Source[Field] extends readonly unknown[]
      ? Detail<Source[Field]>
      : Source[Field] extends BookDetails
        ? Details<BookDetails>
        : Source[Field];
};

type LiteratureDetailsOf<Source> = Source extends LiteratureSource
  ? Details<Source>
  : never;
export type LiteratureDetails = LiteratureDetailsOf<LiteratureSource>;

/** A detail left out on purpose, with the rule that lets it go. */
export type Omission = { field: string; rule: string };

export type Gaps = {
  /** The detail where the source states it, else null under `rule`. */
  allow: <T>(detail: Detail<T>, rule: string) => T | null;
  found: () => readonly CitationGap[];
  miss: (gap: CitationGap) => void;
  /** A value worked out from the source, a gap where that failed. */
  need: <T>(value: T | null, gap: CitationGap) => T | null;
  omitted: () => readonly Omission[];
  /** The detail where the source states it, else null and a gap. */
  require: <T>(detail: Detail<T>, gap: CitationGap) => T | null;
};

export const createGaps = (): Gaps => {
  const missing = new Set<CitationGap>();
  const omissions: Omission[] = [];
  const need: Gaps["need"] = (value, gap) => {
    if (value === null) {
      missing.add(gap);
    }
    return value;
  };
  return {
    allow: (detail, rule) => {
      const value = detail[STATED];
      if (value === null) {
        omissions.push({ field: detail.field, rule });
      }
      return value;
    },
    found: () => [...missing],
    miss: (gap) => {
      missing.add(gap);
    },
    need,
    omitted: () => omissions,
    require: (detail, gap) => need(detail[STATED], gap),
  };
};

const stated = <T>(field: string, value: T | null): Detail<T> => ({
  field,
  [STATED]: value,
});

const statedNames = <T>(
  field: string,
  names: readonly T[],
): Detail<readonly T[]> => stated(field, names.length === 0 ? null : names);

export const decisionDetails = (
  source: DecisionSource,
): Details<DecisionSource> => ({
  ...source,
  decisionDate: stated("decisionDate", source.decisionDate),
  decisionType: stated("decisionType", source.decisionType),
  ecli: stated("ecli", source.ecli),
  formation: stated("formation", source.formation),
  name: stated("name", source.name),
  shortName: stated("shortName", source.shortName),
});

export const statuteDetails = (
  source: CitableStatute,
): Details<CitableStatute> => ({
  ...source,
  asOf: stated("asOf", source.asOf),
  gazette: stated("gazette", source.gazette),
  kind: stated("kind", source.kind),
  number: stated("number", source.number),
});

const bookDetails = (book: BookDetails): Details<BookDetails> => ({
  edition: stated("edition", book.edition),
  editors: statedNames("editors", book.editors),
  language: stated("language", book.language),
  place: stated("place", book.place),
  publisher: stated("publisher", book.publisher),
  shortTitle: stated("shortTitle", book.shortTitle),
  title: book.title,
  volume: stated("volume", book.volume),
  year: stated("year", book.year),
});

export const literatureDetails = (
  source: LiteratureSource,
): LiteratureDetails => {
  const authors = statedNames("authors", source.authors);
  switch (source.type) {
    case "article":
      return {
        ...source,
        authors,
        issue: stated("issue", source.issue),
        journalAbbreviation: stated(
          "journalAbbreviation",
          source.journalAbbreviation,
        ),
        language: stated("language", source.language),
        pages: stated("pages", source.pages),
        shortTitle: stated("shortTitle", source.shortTitle),
        volume: stated("volume", source.volume),
        year: stated("year", source.year),
      };
    case "book":
      return { ...bookDetails(source), authors, type: source.type };
    case "chapter":
      return {
        authors,
        book: bookDetails(source.book),
        pages: stated("pages", source.pages),
        title: source.title,
        type: source.type,
      };
    case "commentary":
      return {
        authors,
        book: bookDetails(source.book),
        provision: source.provision,
        type: source.type,
      };
    default:
      source satisfies never;
      return panic("Unhandled literature source");
  }
};
