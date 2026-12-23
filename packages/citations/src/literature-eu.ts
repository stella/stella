import { panic } from "better-result";

import { createGaps, literatureDetails } from "./citation-details";
import type { Details, Gaps, LiteratureDetails } from "./citation-details";
import {
  draftOf,
  englishOrdinal,
  initialsOf,
  isSpan,
  listed,
  pagesOf,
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

/* EU Interinstitutional Style Guide, section 5.9.4, in its English edition. */

const UNSIGNED = "5.9.4: the guide's own sample opens on the title";
const UNEDITED = "editors only where the book names some";
const SHORT_TITLE = "the full title also names the work";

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
  return joinPresent([surname, initials.join(" ")], ", ");
};

const writers = (names: readonly ContributorName[], gaps: Gaps): string =>
  listed(
    names.map((name) => invertedName(name, gaps)),
    "and",
  );

const editorsOf = (names: readonly ContributorName[], gaps: Gaps): string =>
  `${writers(names, gaps)} (${names.length === 1 ? "ed." : "eds"})`;

const editionOf = (book: Details<BookDetails>, gaps: Gaps): string | null => {
  const edition = gaps.allow(
    book.edition,
    "5.9.4: the edition where appropriate",
  );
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
const bookParts = (book: Details<BookDetails>, gaps: Gaps): CitationPart[] => {
  const year = gaps.require(book.year, "year");
  const volume = gaps.allow(book.volume, "only a work in volumes");
  const details = joinPresent(
    [
      volume === null ? null : `Vol. ${volume}`,
      editionOf(book, gaps),
      gaps.require(book.publisher, "publisher"),
      gaps.require(book.place, "place"),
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
    book: Details<BookDetails>;
    title: string;
  },
  gaps: Gaps,
): CitationPart[] => {
  const editors = gaps.allow(book.editors, UNEDITED);
  return [
    joinPresent([writers(authors, gaps), `‘${title}’`], ", "),
    ", in ",
    editors === null ? null : `${editorsOf(editors, gaps)}, `,
    ...bookParts(book, gaps),
  ];
};

const NUMBERING = "5.9.4: a number, a date or a frequency";

const articleParts = (
  article: Details<ArticleSource>,
  gaps: Gaps,
): CitationPart[] => {
  const authors = gaps.allow(article.authors, UNSIGNED) ?? [];
  const volume = gaps.allow(article.volume, NUMBERING);
  const issue = gaps.allow(article.issue, NUMBERING);
  const year = gaps.require(article.year, "year");
  return [
    joinPresent([writers(authors, gaps), `‘${article.title}’`], ", "),
    ", ",
    italic(article.journal),
    joinPresent(
      [
        volume === null ? null : `, Vol. ${volume}`,
        issue === null ? null : `, No ${issue}`,
        year === null ? null : `, ${String(year)}`,
      ],
      "",
    ),
  ];
};

const fullParts = (source: LiteratureDetails, gaps: Gaps): CitationPart[] => {
  switch (source.type) {
    case "article":
      return articleParts(source, gaps);
    case "book": {
      const authors = gaps.allow(source.authors, UNSIGNED);
      // Where an author signs, the guide names no place for the editors.
      const editors =
        authors === null ? gaps.allow(source.editors, UNEDITED) : null;
      const by =
        editors === null
          ? writers(authors ?? [], gaps)
          : editorsOf(editors, gaps);
      return [by === "" ? null : `${by}, `, ...bookParts(source, gaps)];
    }
    case "chapter":
      return partOfBook(
        {
          authors: gaps.allow(source.authors, UNSIGNED) ?? [],
          book: source.book,
          title: source.title,
        },
        gaps,
      );
    case "commentary":
      return partOfBook(
        {
          authors: gaps.require(source.authors, "passage-author") ?? [],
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

const shortTitleOf = (source: LiteratureDetails, gaps: Gaps): CitationPart => {
  switch (source.type) {
    case "article":
      return `‘${gaps.allow(source.shortTitle, SHORT_TITLE) ?? source.title}’`;
    case "book":
      return italic(gaps.allow(source.shortTitle, SHORT_TITLE) ?? source.title);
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
const laterParts = (source: LiteratureDetails, gaps: Gaps): CitationPart[] => {
  const people = signedBy(source, gaps);
  const by = listed(
    people.map((name) => surnameOf(name, gaps)),
    "and",
  );
  return [
    by === "" ? null : `${by}, `,
    shortTitleOf(source, gaps),
    ...(source.type === "commentary"
      ? [
          ", in ",
          italic(
            gaps.allow(source.book.shortTitle, SHORT_TITLE) ??
              source.book.title,
          ),
        ]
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
  const details = literatureDetails(source);
  if (form.type === "bibliography") {
    const pages = pagesOf(details, gaps);
    return draftOf(
      [
        ...fullParts(details, gaps),
        pages === null ? null : `, ${placeOf({ range: pages, type: "page" })}`,
        ".",
      ],
      gaps,
    );
  }
  const parts =
    form.note.type === "first"
      ? fullParts(details, gaps)
      : laterParts(details, gaps);
  return draftOf(
    [...parts, pinpoint === null ? null : `, ${placeOf(pinpoint)}`],
    gaps,
  );
};
