import { panic } from "better-result";

import {
  createGaps,
  englishOrdinal,
  initialsOf,
  isSpan,
  listed,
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

/* EU Interinstitutional Style Guide, section 5.9.4, in its English edition. */

const placeOf = (pinpoint: LiteraturePinpoint): string => {
  const { range } = pinpoint;
  switch (pinpoint.type) {
    case "page":
      return `${isSpan(range) ? "pp." : "p."} ${spanOf(range, "-")}`;
    case "pdf-page":
      return `PDF ${isSpan(range) ? "pp." : "p."} ${spanOf(range, "-")}`;
    case "marginal-number":
    case "paragraph":
      return isSpan(range)
        ? `paragraphs ${spanOf(range, " to ")}`
        : `paragraph ${range.first}`;
    default:
      pinpoint satisfies never;
      return panic("Unhandled literature pinpoint");
  }
};

/** "Butcher, J." */
const invertedName = (name: ContributorName, gaps: Gaps): string => {
  const surname = surnameOf(name, gaps);
  if (name.type !== "person") {
    return surname;
  }
  const initials = initialsOf(name.given).map(
    (initial) => `${initial.replace("-", ".-")}.`,
  );
  return joined([surname, initials.join(" ")], ", ");
};

const writers = (names: readonly ContributorName[], gaps: Gaps): string =>
  listed(
    names.map((name) => invertedName(name, gaps)),
    "and",
  );

const editorsOf = (names: readonly ContributorName[], gaps: Gaps): string =>
  `${writers(names, gaps)} (${names.length === 1 ? "ed." : "eds"})`;

const editionOf = ({ edition }: BookDetails): string | null => {
  if (edition === null) {
    return null;
  }
  if (edition.type === "label") {
    return edition.label;
  }
  return edition.number === 1
    ? null
    : `${englishOrdinal(edition.number)} edition`;
};

/** Title, edition, publisher, place and year, in the guide's order. */
const bookParts = (book: BookDetails, gaps: Gaps): CitationPart[] => {
  const year = gaps.need(book.year, "year");
  const details = joined(
    [
      book.volume === null ? null : `Vol. ${book.volume}`,
      editionOf(book),
      gaps.need(book.publisher, "publisher"),
      gaps.need(book.place, "place"),
      year === null ? null : String(year),
    ],
    ", ",
  );
  return [italic(book.title), details === "" ? null : `, ${details}`];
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
  gaps: Gaps,
): CitationPart[] => [
  joined([writers(authors, gaps), `‘${title}’`], ", "),
  ", in ",
  book.editors.length === 0 ? null : `${editorsOf(book.editors, gaps)}, `,
  ...bookParts(book, gaps),
];

const articleParts = (article: ArticleSource, gaps: Gaps): CitationPart[] => {
  const year = gaps.need(article.year, "year");
  return [
    joined([writers(article.authors, gaps), `‘${article.title}’`], ", "),
    ", ",
    italic(article.journal),
    joined(
      [
        article.volume === null ? null : `, Vol. ${article.volume}`,
        article.issue === null ? null : `, No ${article.issue}`,
        year === null ? null : `, ${String(year)}`,
      ],
      "",
    ),
  ];
};

const fullParts = (source: LiteratureSource, gaps: Gaps): CitationPart[] => {
  switch (source.type) {
    case "article":
      return articleParts(source, gaps);
    case "book": {
      const by =
        source.authors.length === 0 && source.editors.length > 0
          ? editorsOf(source.editors, gaps)
          : writers(source.authors, gaps);
      return [by === "" ? null : `${by}, `, ...bookParts(source, gaps)];
    }
    case "chapter":
      return partOfBook(source, gaps);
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
        gaps,
      );
    default:
      source satisfies never;
      return panic("Unhandled literature source");
  }
};

const shortTitleOf = (source: LiteratureSource): CitationPart => {
  switch (source.type) {
    case "article":
      return `‘${source.shortTitle ?? source.title}’`;
    case "book":
      return italic(source.shortTitle ?? source.title);
    case "chapter":
      return `‘${source.title}’`;
    case "commentary":
      return `‘${source.provision}’`;
    default:
      source satisfies never;
      return panic("Unhandled literature source");
  }
};

/** The guide sets no repeated form: surnames and the title stay clear. */
const laterParts = (source: LiteratureSource, gaps: Gaps): CitationPart[] => {
  const people =
    source.type === "book" && source.authors.length === 0
      ? source.editors
      : source.authors;
  if (source.type === "commentary" && people.length === 0) {
    gaps.need(null, "passage-author");
  }
  const by = listed(
    people.map((name) => surnameOf(name, gaps)),
    "and",
  );
  return [
    by === "" ? null : `${by}, `,
    shortTitleOf(source),
    ...(source.type === "commentary"
      ? [", in ", italic(source.book.shortTitle ?? source.book.title)]
      : []),
  ];
};

export const euLiterature = ({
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
    const pages = source.type === "article" ? source.pages : null;
    const parts = [
      ...fullParts(source, gaps),
      pages === null ? null : `, ${placeOf({ range: pages, type: "page" })}`,
      ".",
    ];
    return { parts, missing: gaps.found() };
  }
  const parts =
    form.note.type === "first"
      ? fullParts(source, gaps)
      : laterParts(source, gaps);
  return {
    parts: [...parts, pinpoint === null ? null : `, ${placeOf(pinpoint)}`],
    missing: gaps.found(),
  };
};
