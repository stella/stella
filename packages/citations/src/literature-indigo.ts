import { panic } from "better-result";

import {
  createGaps,
  isSpan,
  nameInOrder,
  repetitionOf,
  shortenedSpan,
  spanOf,
  surnameOf,
} from "./citation-draft";
import type { CitationDraft, Gaps } from "./citation-draft";
import type {
  ArticleSource,
  BookDetails,
  CitationForm,
  ContributorName,
  LiteraturePinpoint,
  LiteratureSource,
} from "./citation-source";
import { italic, joined } from "./citation-text";
import type { CitationPart } from "./citation-text";

/*
 * The Indigo Book, 2nd edition: R28 and R29 for books, R30 and R31 for
 * journals, R6.2 for short forms in footnotes.
 */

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

const editionOf = ({ edition }: BookDetails): string | null => {
  if (edition === null) {
    return null;
  }
  if (edition.type === "label") {
    return edition.label;
  }
  return edition.number === 1 ? null : `${ordinal(edition.number)} ed.`;
};

/** R28.2.5: "(Ariel Levy & Robert Atwan eds., 2d ed. 2015)". */
const publication = (book: BookDetails, gaps: Gaps): string => {
  const year = gaps.need(book.year, "year");
  const editors =
    book.editors.length === 0
      ? null
      : `${writers(book.editors)} ${book.editors.length === 1 ? "ed." : "eds."}`;
  const dated = joined(
    [editionOf(book), year === null ? null : String(year)],
    " ",
  );
  const details = joined([editors, dated], ", ");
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

const partOfBook = (
  {
    authors,
    book,
    title,
  }: {
    authors: readonly ContributorName[];
    book: BookDetails;
    title: string;
  },
  place: Place | null,
  gaps: Gaps,
): CitationPart[] => [
  authors.length === 0 ? null : `${writers(authors)}, `,
  italic(title),
  ", in ",
  book.volume === null ? null : `${book.volume} `,
  italic(book.title),
  placeAfter(book.title, place),
  publication(book, gaps),
];

const articleParts = (
  article: ArticleSource,
  place: Place | null,
  gaps: Gaps,
): CitationPart[] => {
  const volume = gaps.need(article.volume, "journal-volume");
  const first = gaps.need(article.pages?.first ?? null, "first-page");
  const year = gaps.need(article.year, "year");
  return [
    article.authors.length === 0 ? null : `${writers(article.authors)}, `,
    italic(article.title),
    ", ",
    joined(
      [volume, article.journalAbbreviation ?? article.journal, first],
      " ",
    ),
    place === null ? null : `, ${place.text}`,
    year === null ? null : ` (${String(year)})`,
  ];
};

const fullParts = (
  source: LiteratureSource,
  place: Place | null,
  gaps: Gaps,
): CitationPart[] => {
  switch (source.type) {
    case "article":
      return articleParts(source, place, gaps);
    case "book":
      return [
        source.volume === null ? null : `${source.volume} `,
        source.authors.length === 0 ? null : `${writers(source.authors)}, `,
        italic(source.title),
        placeAfter(source.title, place),
        publication(source, gaps),
      ];
    case "chapter":
      return partOfBook(source, place, gaps);
    case "commentary":
      if (source.authors.length === 0) {
        gaps.need(null, "passage-author");
      }
      return partOfBook(
        {
          authors: source.authors,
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
const shortReference = (source: LiteratureSource, gaps: Gaps): CitationPart => {
  const [first] = source.authors;
  if (first !== undefined) {
    return source.authors.length > NAMED_AUTHORS
      ? `${surnameOf(first, gaps)} et al.`
      : listed(source.authors.map((name) => surnameOf(name, gaps)));
  }
  switch (source.type) {
    case "article":
    case "book":
      return italic(source.shortTitle ?? source.title);
    case "chapter":
      return italic(source.title);
    case "commentary":
      gaps.need(null, "passage-author");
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
  if (note.type === "first") {
    return { parts: fullParts(source, place, gaps), missing: gaps.found() };
  }
  const at =
    place === null ? null : `${place.takesAt ? "at " : ""}${place.text}`;
  const repetition = repetitionOf(note, pinpoint);
  if (repetition !== "none") {
    return {
      parts: [
        italic("Id."),
        repetition === "same-place" || at === null ? null : ` ${at}`,
      ],
      missing: [],
    };
  }
  return {
    parts: [
      shortReference(source, gaps),
      ", ",
      italic("supra"),
      ` note ${String(note.firstNote)}`,
      at === null ? null : `, ${at}`,
    ],
    missing: gaps.found(),
  };
};
