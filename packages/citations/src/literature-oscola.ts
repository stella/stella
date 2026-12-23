import { panic } from "better-result";

import { createGaps, literatureDetails } from "./citation-details";
import type { Details, Gaps, LiteratureDetails } from "./citation-details";
import {
  draftOf,
  englishOrdinal,
  initialsOf,
  isSpan,
  journalOf,
  listed,
  nameInOrder,
  shortenedSpan,
  signedBy,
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

/** 3.1.1. */
const UNSIGNED = "a work nobody signs opens on its title";
const UNEDITED = "3.2.4: editors only where the book names some";
const SHORT_TITLE = "the full title also names the work";

/* OSCOLA, 5th edition, part 3; section numbers in the comments are its own. */

/** 3.1.3: a page stands alone, everything else is named. */
const placeOf = (pinpoint: LiteraturePinpoint): string => {
  const { range } = pinpoint;
  switch (pinpoint.type) {
    case "page":
      return shortenedSpan(range, "–");
    case "pdf-page":
      return `PDF ${isSpan(range) ? "pp" : "p"} ${shortenedSpan(range, "–")}`;
    case "marginal-number":
    case "paragraph":
      return `${isSpan(range) ? "paras" : "para"} ${spanOf(range, "–")}`;
    default:
      pinpoint satisfies never;
      return panic("Unhandled literature pinpoint");
  }
};

const INITIALS_RE = /^(?:\p{Lu}\.?[\s-]*)+$/u;

/** 3.1.1: the name as printed, its initials unspaced and unpointed. */
const fullName = (name: ContributorName): string =>
  name.type === "person" && INITIALS_RE.test(name.given)
    ? `${initialsOf(name.given).join("")} ${name.family}`
    : nameInOrder(name).replaceAll(".", "");

/** 1.7: "Fisher E" in a bibliography. */
const invertedName = (name: ContributorName, gaps: Gaps): string =>
  name.type === "person"
    ? `${name.family} ${initialsOf(name.given).join("")}`
    : surnameOf(name, gaps);

const LISTED_AUTHORS = 3;

const names = (
  people: readonly ContributorName[],
  written: (name: ContributorName) => string,
): string => {
  const [first] = people;
  return first !== undefined && people.length > LISTED_AUTHORS
    ? `${written(first)} and others`
    : listed(people.map(written), "and");
};

const editors = (
  people: readonly ContributorName[],
  written: (name: ContributorName) => string,
): string =>
  people.length === 0
    ? ""
    : `${names(people, written)} (${people.length === 1 ? "ed" : "eds"})`;

/** 3.2.1: "(2nd edn, OUP 2015)", the first edition left unsaid. */
const publication = (
  book: Details<BookDetails>,
  editorOf: string | null,
  gaps: Gaps,
): string => {
  const edition = gaps.allow(
    book.edition,
    "3.2.1: only an edition other than the first",
  );
  const editionText = (() => {
    if (edition === null) {
      return null;
    }
    if (edition.type === "label") {
      return edition.label;
    }
    return edition.number === 1
      ? null
      : `${englishOrdinal(edition.number)} edn`;
  })();
  const year = gaps.require(book.year, "year");
  const published = joinPresent(
    [
      gaps.require(book.publisher, "publisher"),
      year === null ? null : String(year),
    ],
    " ",
  );
  const details = joinPresent([editorOf, editionText, published], ", ");
  return details === "" ? "" : ` (${details})`;
};

const volumeOf = (book: Details<BookDetails>, gaps: Gaps): string | null => {
  const volume = gaps.allow(book.volume, "3.2.1: only a work in volumes");
  return volume === null ? null : `, vol ${volume}`;
};

const FULL_STOP_RE = /\./gu;

/**
 * 3.3: "[2005] PL 440", "(2009) 72 MLR 554". An issue is given only where
 * every issue starts at page one, which no record says, so it is left out.
 */
const articleReport = (article: Details<ArticleSource>, gaps: Gaps): string => {
  const year = gaps.require(article.year, "year");
  const volume = gaps.allow(
    article.volume,
    "3.3: the year in square brackets identifies the volume",
  );
  const pages = gaps.require(article.pages, "first-page");
  const dated = volume === null ? `[${String(year)}]` : `(${String(year)})`;
  return joinPresent(
    [
      year === null ? null : dated,
      volume,
      journalOf(article, gaps).replaceAll(FULL_STOP_RE, ""),
      pages?.first ?? null,
    ],
    " ",
  );
};

const quoted = (title: string): string => `‘${title}’`;

const partOfBook = (
  {
    book,
    title,
    writers,
  }: { book: Details<BookDetails>; title: string; writers: string },
  written: (name: ContributorName) => string,
  gaps: Gaps,
): CitationPart[] => {
  const people = gaps.allow(book.editors, UNEDITED) ?? [];
  return [
    joinPresent([writers, quoted(title)], ", "),
    " in ",
    people.length === 0 ? null : `${editors(people, written)}, `,
    italic(book.title),
    volumeOf(book, gaps),
    publication(book, null, gaps),
  ];
};

const fullParts = (
  source: LiteratureDetails,
  written: (name: ContributorName) => string,
  gaps: Gaps,
): CitationPart[] => {
  switch (source.type) {
    case "article": {
      const authors = gaps.allow(source.authors, UNSIGNED) ?? [];
      return [
        joinPresent([names(authors, written), quoted(source.title)], ", "),
        ` ${articleReport(source, gaps)}`,
      ];
    }
    case "book": {
      const authors = gaps.allow(source.authors, UNSIGNED) ?? [];
      const people = gaps.allow(source.editors, UNEDITED) ?? [];
      const authored = authors.length > 0;
      const by = authored ? names(authors, written) : editors(people, written);
      // 3.2.3: beside an author, the editor opens the publication details.
      const editorOf =
        authored && people.length > 0
          ? `${names(people, fullName)} ${people.length === 1 ? "ed" : "eds"}`
          : null;
      return [
        by === "" ? null : `${by}, `,
        italic(source.title),
        volumeOf(source, gaps),
        publication(source, editorOf, gaps),
      ];
    }
    case "chapter": {
      const authors = gaps.allow(source.authors, UNSIGNED) ?? [];
      return partOfBook(
        {
          book: source.book,
          title: source.title,
          writers: names(authors, written),
        },
        fullName,
        gaps,
      );
    }
    case "commentary": {
      const authors = gaps.require(source.authors, "passage-author") ?? [];
      return partOfBook(
        {
          book: source.book,
          title: source.provision,
          writers: names(authors, written),
        },
        fullName,
        gaps,
      );
    }
    default:
      source satisfies never;
      return panic("Unhandled literature source");
  }
};

/** 1.2.1: the surname; a work without one goes by its title. */
const shortReference = (
  source: LiteratureDetails,
  gaps: Gaps,
): CitationPart => {
  const people = signedBy(source, gaps);
  if (people.length > 0) {
    return names(people, (name) => surnameOf(name, gaps));
  }
  switch (source.type) {
    case "article":
      return quoted(gaps.allow(source.shortTitle, SHORT_TITLE) ?? source.title);
    case "book":
      return italic(gaps.allow(source.shortTitle, SHORT_TITLE) ?? source.title);
    case "chapter":
      return quoted(source.title);
    case "commentary":
      return quoted(source.provision);
    default:
      source satisfies never;
      return panic("Unhandled literature source");
  }
};

/** 1.7: a double em dash opens the entry of an unattributed work. */
const UNATTRIBUTED = "\u2014\u2014 ";

export const oscolaLiterature = ({
  form,
  pinpoint,
  source,
}: {
  form: CitationForm;
  pinpoint: LiteraturePinpoint | null;
  source: LiteratureSource;
}): CitationDraft => {
  const gaps = createGaps();
  const details = literatureDetails(source);
  if (form.type === "bibliography") {
    const unattributed =
      source.authors.length === 0 &&
      !(source.type === "book" && source.editors.length > 0);
    const parts = fullParts(details, (name) => invertedName(name, gaps), gaps);
    return draftOf([unattributed ? UNATTRIBUTED : null, ...parts], gaps);
  }
  const place = pinpoint === null ? null : placeOf(pinpoint);
  if (form.note.type !== "first") {
    return draftOf(
      [
        shortReference(details, gaps),
        ` (n ${String(form.note.firstNote)})`,
        place === null ? null : ` ${place}`,
      ],
      gaps,
    );
  }
  // An article's own first page comes before the place, after a comma.
  const separator =
    source.type === "article" && source.pages !== null ? ", " : " ";
  return draftOf(
    [
      ...fullParts(details, fullName, gaps),
      place === null ? null : `${separator}${place}`,
    ],
    gaps,
  );
};
