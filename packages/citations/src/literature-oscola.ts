import { panic } from "better-result";

import {
  createGaps,
  englishOrdinal,
  initialsOf,
  isSpan,
  listed,
  nameInOrder,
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
  book: BookDetails,
  editorOf: string | null,
  gaps: Gaps,
): string => {
  const { edition } = book;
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
  const year = gaps.need(book.year, "year");
  const published = joined(
    [
      gaps.need(book.publisher, "publisher"),
      year === null ? null : String(year),
    ],
    " ",
  );
  const details = joined([editorOf, editionText, published], ", ");
  return details === "" ? "" : ` (${details})`;
};

const volumeOf = ({ volume }: BookDetails): string | null =>
  volume === null ? null : `, vol ${volume}`;

/** 3.3: "[2005] PL 440", "(2009) 72 MLR 554". */
const articleReport = (article: ArticleSource, gaps: Gaps): string => {
  const year = gaps.need(article.year, "year");
  const volume = joined(
    [article.volume, article.issue === null ? null : `(${article.issue})`],
    "",
  );
  const dated =
    article.volume === null ? `[${String(year)}]` : `(${String(year)})`;
  const journal = (article.journalAbbreviation ?? article.journal).replaceAll(
    ".",
    "",
  );
  return joined(
    [
      year === null ? null : dated,
      volume,
      journal,
      article.pages?.first ?? null,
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
  }: { book: BookDetails; title: string; writers: string },
  written: (name: ContributorName) => string,
  gaps: Gaps,
): CitationPart[] => [
  joined([writers, quoted(title)], ", "),
  " in ",
  book.editors.length === 0 ? null : `${editors(book.editors, written)}, `,
  italic(book.title),
  volumeOf(book),
  publication(book, null, gaps),
];

const fullParts = (
  source: LiteratureSource,
  written: (name: ContributorName) => string,
  gaps: Gaps,
): CitationPart[] => {
  switch (source.type) {
    case "article":
      return [
        joined([names(source.authors, written), quoted(source.title)], ", "),
        ` ${articleReport(source, gaps)}`,
      ];
    case "book": {
      const authored = source.authors.length > 0;
      const by = authored
        ? names(source.authors, written)
        : editors(source.editors, written);
      // 3.2.3: beside an author, the editor opens the publication details.
      const editorOf =
        authored && source.editors.length > 0
          ? `${names(source.editors, fullName)} ${source.editors.length === 1 ? "ed" : "eds"}`
          : null;
      return [
        by === "" ? null : `${by}, `,
        italic(source.title),
        volumeOf(source),
        publication(source, editorOf, gaps),
      ];
    }
    case "chapter":
      return partOfBook(
        {
          book: source.book,
          title: source.title,
          writers: names(source.authors, written),
        },
        fullName,
        gaps,
      );
    case "commentary": {
      if (source.authors.length === 0) {
        gaps.need(null, "passage-author");
      }
      return partOfBook(
        {
          book: source.book,
          title: source.provision,
          writers: names(source.authors, written),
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
const shortReference = (source: LiteratureSource, gaps: Gaps): CitationPart => {
  const people =
    source.type === "book" && source.authors.length === 0
      ? source.editors
      : source.authors;
  if (people.length > 0) {
    return names(people, (name) => surnameOf(name, gaps));
  }
  switch (source.type) {
    case "article":
      return quoted(source.shortTitle ?? source.title);
    case "book":
      return italic(source.shortTitle ?? source.title);
    case "chapter":
      return quoted(source.title);
    case "commentary":
      gaps.need(null, "passage-author");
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
  if (form.type === "bibliography") {
    const unattributed =
      source.authors.length === 0 &&
      !(source.type === "book" && source.editors.length > 0);
    const parts = fullParts(source, (name) => invertedName(name, gaps), gaps);
    return {
      parts: [unattributed ? UNATTRIBUTED : null, ...parts],
      missing: gaps.found(),
    };
  }
  const place = pinpoint === null ? null : placeOf(pinpoint);
  if (form.note.type !== "first") {
    return {
      parts: [
        shortReference(source, gaps),
        ` (n ${String(form.note.firstNote)})`,
        place === null ? null : ` ${place}`,
      ],
      missing: gaps.found(),
    };
  }
  // An article's own first page comes before the place, after a comma.
  const separator =
    source.type === "article" && source.pages !== null ? ", " : " ";
  return {
    parts: [
      ...fullParts(source, fullName, gaps),
      place === null ? null : `${separator}${place}`,
    ],
    missing: gaps.found(),
  };
};
