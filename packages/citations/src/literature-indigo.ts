import { panic } from "better-result";

import { createGaps, literatureDetails } from "./citation-details";
import type { Details, Gaps, LiteratureDetails } from "./citation-details";
import {
  draftOf,
  isSpan,
  journalOf,
  nameInOrder,
  repetitionOf,
  shortenedSpan,
  spanOf,
  surnameOf,
} from "./citation-draft";
import type { CitationDraft } from "./citation-draft";
import type {
  ArticleSource,
  BookDetails,
  CitationForm,
  ContributorName,
  LiteraturePinpoint,
  LiteratureSource,
} from "./citation-source";
import { italic, joinPresent } from "./citation-text";
import type { CitationPart } from "./citation-text";

/*
 * The Indigo Book, 2nd edition: R28 and R29 for books, R30 and R31 for
 * journals, R6.2 for short forms in footnotes.
 */

const UNSIGNED = "R30.2.4: without an author the title comes first";
const UNEDITED = "R28.2.5: editors only if the book names some";
const SHORT_TITLE = "the full title also names the work";

type Place = {
  text: string;
  /** Whether "at" introduces it after a short form (R6.2.2). */
  takesAt: boolean;
};

const placeOf = (pinpoint: LiteraturePinpoint): Place => {
  const { range } = pinpoint;
  switch (pinpoint.type) {
    case "page":
      return { takesAt: true, text: shortenedSpan(range, "-") };
    case "pdf-page":
      return {
        takesAt: true,
        text: `PDF ${isSpan(range) ? "pp." : "p."} ${shortenedSpan(range, "-")}`,
      };
    case "marginal-number":
    case "paragraph":
      return {
        takesAt: false,
        text: `${isSpan(range) ? "¶¶" : "¶"} ${spanOf(range, "-")}`,
      };
    default:
      pinpoint satisfies never;
      return panic("Unhandled literature pinpoint");
  }
};

/** R7.2: ordinals end in "2d" and "3d". */
const ordinal = (number: number): string => {
  const teens = number % 100;
  if (teens === 11 || teens === 12 || teens === 13) {
    return `${String(number)}th`;
  }
  const last = number % 10;
  if (last === 1) {
    return `${String(number)}st`;
  }
  return last === 2 || last === 3
    ? `${String(number)}d`
    : `${String(number)}th`;
};

/** R28.2.2: every author, "&" before the last and no comma before it. */
const listed = (names: readonly string[]): string =>
  names.length < 2
    ? names.join("")
    : `${names.slice(0, -1).join(", ")} & ${names.at(-1) ?? ""}`;

const writers = (names: readonly ContributorName[]): string =>
  listed(names.map(nameInOrder));

const editionOf = (book: Details<BookDetails>, gaps: Gaps): string | null => {
  const edition = gaps.allow(book.edition, "R28.1: edition if applicable");
  if (edition === null) {
    return null;
  }
  if (edition.type === "label") {
    return edition.label;
  }
  return edition.number === 1 ? null : `${ordinal(edition.number)} ed.`;
};

/** R28.2.5: "(Ariel Levy & Robert Atwan eds., 2d ed. 2015)". */
const publication = (book: Details<BookDetails>, gaps: Gaps): string => {
  const year = gaps.require(book.year, "year");
  const people = gaps.allow(book.editors, UNEDITED);
  const editors =
    people === null
      ? null
      : `${writers(people)} ${people.length === 1 ? "ed." : "eds."}`;
  const dated = joinPresent(
    [editionOf(book, gaps), year === null ? null : String(year)],
    " ",
  );
  const details = joinPresent([editors, dated], ", ");
  return details === "" ? "" : ` (${details})`;
};

const ENDS_IN_DIGIT_RE = /\d$/u;

/** R28.2.4, R5.1.1: bare after the title, unless the title ends in a number. */
const placeAfter = (title: string, place: Place | null): string | null => {
  if (place === null) {
    return null;
  }
  return place.takesAt && ENDS_IN_DIGIT_RE.test(title)
    ? `, at ${place.text}`
    : ` ${place.text}`;
};

const volumeOf = (book: Details<BookDetails>, gaps: Gaps): string | null => {
  const volume = gaps.allow(book.volume, "R28.1: volume if in a set");
  return volume === null ? null : `${volume} `;
};

/** "Joan Placeholder, ": nothing for a work nobody signs. */
const by = (authors: readonly ContributorName[] | null): string | null =>
  authors === null ? null : `${writers(authors)}, `;

const partOfBook = (
  {
    authors,
    book,
    title,
  }: {
    authors: readonly ContributorName[] | null;
    book: Details<BookDetails>;
    title: string;
  },
  place: Place | null,
  gaps: Gaps,
): CitationPart[] => [
  by(authors),
  italic(title),
  ", in ",
  volumeOf(book, gaps),
  italic(book.title),
  placeAfter(book.title, place),
  publication(book, gaps),
];

const articleParts = (
  article: Details<ArticleSource>,
  place: Place | null,
  gaps: Gaps,
): CitationPart[] => {
  const volume = gaps.require(article.volume, "journal-volume");
  const pages = gaps.require(article.pages, "first-page");
  const year = gaps.require(article.year, "year");
  return [
    by(gaps.allow(article.authors, UNSIGNED)),
    italic(article.title),
    ", ",
    joinPresent([volume, journalOf(article, gaps), pages?.first ?? null], " "),
    place === null ? null : `, ${place.text}`,
    year === null ? null : ` (${String(year)})`,
  ];
};

const fullParts = (
  source: LiteratureDetails,
  place: Place | null,
  gaps: Gaps,
): CitationPart[] => {
  switch (source.type) {
    case "article":
      return articleParts(source, place, gaps);
    case "book":
      return [
        volumeOf(source, gaps),
        by(gaps.allow(source.authors, UNSIGNED)),
        italic(source.title),
        placeAfter(source.title, place),
        publication(source, gaps),
      ];
    case "chapter":
      return partOfBook(
        {
          authors: gaps.allow(source.authors, UNSIGNED),
          book: source.book,
          title: source.title,
        },
        place,
        gaps,
      );
    case "commentary":
      return partOfBook(
        {
          authors: gaps.require(source.authors, "passage-author"),
          book: source.book,
          title: source.provision,
        },
        place,
        gaps,
      );
    default:
      source satisfies never;
      return panic("Unhandled literature source");
  }
};

const NAMED_AUTHORS = 2;

/** R29.2: the surnames; a work without an author goes by its title. */
const shortReference = (
  source: LiteratureDetails,
  gaps: Gaps,
): CitationPart => {
  const authors =
    source.type === "commentary"
      ? gaps.require(source.authors, "passage-author")
      : gaps.allow(source.authors, UNSIGNED);
  const first = authors?.at(0);
  if (authors !== null && first !== undefined) {
    return authors.length > NAMED_AUTHORS
      ? `${surnameOf(first, gaps)} et al.`
      : listed(authors.map((name) => surnameOf(name, gaps)));
  }
  switch (source.type) {
    case "article":
    case "book":
      return italic(gaps.allow(source.shortTitle, SHORT_TITLE) ?? source.title);
    case "chapter":
      return italic(source.title);
    case "commentary":
      return italic(source.provision);
    default:
      source satisfies never;
      return panic("Unhandled literature source");
  }
};

/** Footnotes only: the guide has no form for a bibliography. */
export const indigoLiterature = ({
  note,
  pinpoint,
  source,
}: {
  note: Extract<CitationForm, { type: "footnote" }>["note"];
  pinpoint: LiteraturePinpoint | null;
  source: LiteratureSource;
}): CitationDraft => {
  const gaps = createGaps();
  const place = pinpoint === null ? null : placeOf(pinpoint);
  const details = literatureDetails(source);
  if (note.type === "first") {
    return draftOf(fullParts(details, place, gaps), gaps);
  }
  const at =
    place === null ? null : `${place.takesAt ? "at " : ""}${place.text}`;
  const repetition = repetitionOf(note, pinpoint);
  if (repetition !== "none") {
    return draftOf(
      [
        italic("Id."),
        repetition === "same-place" || at === null ? null : ` ${at}`,
      ],
      gaps,
    );
  }
  return draftOf(
    [
      shortReference(details, gaps),
      ", ",
      italic("supra"),
      ` note ${String(note.firstNote)}`,
      at === null ? null : `, ${at}`,
    ],
    gaps,
  );
};
