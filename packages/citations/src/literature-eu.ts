import { panic } from "better-result";

import { createGaps, literatureDetails } from "./citation-details";
import type { Details, Gaps, LiteratureDetails } from "./citation-details";
import {
  draftOf,
  initialsOf,
  pagesOf,
  signedBy,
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
import { guideWordsFor } from "./eu-guide-words";
import type { GuideWords } from "./eu-guide-words";

/*
 * EU Interinstitutional Style Guide, section 5.9.4, in the edition of the
 * language of the work.
 */

const UNSIGNED = "5.9.4: the guide's own sample opens on the title";
const UNEDITED = "editors only where the book names some";
const SHORT_TITLE = "the full title also names the work";
const ENGLISH_EDITION = "the English edition of the guide serves any language";

const placeOf = (pinpoint: LiteraturePinpoint, words: GuideWords): string => {
  const { range } = pinpoint;
  switch (pinpoint.type) {
    case "page":
      return words.pages(range);
    case "pdf-page":
      return `PDF ${words.pages(range)}`;
    case "marginal-number":
    case "paragraph":
      return words.paragraphs(range);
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

/** Where a citation's gaps go, and the words it is written in. */
type Writing = { gaps: Gaps; words: GuideWords };

const writers = (
  names: readonly ContributorName[],
  { gaps, words }: Writing,
): string => words.names(names.map((name) => invertedName(name, gaps)));

const editorsOf = (
  names: readonly ContributorName[],
  writing: Writing,
): string => {
  const { one, several } = writing.words.editor;
  return `${writers(names, writing)} ${names.length === 1 ? one : several}`;
};

const editionOf = (
  book: Details<BookDetails>,
  { gaps, words }: Writing,
): string | null => {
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
  return edition.number === 1 ? null : words.edition(edition.number);
};

/** Title, edition, publisher, place and year, in the guide's order. */
const bookParts = (
  book: Details<BookDetails>,
  writing: Writing,
): CitationPart[] => {
  const { gaps, words } = writing;
  const year = gaps.require(book.year, "year");
  const volume = gaps.allow(book.volume, "only a work in volumes");
  const details = joinPresent(
    [
      volume === null ? null : words.bookVolume(volume),
      editionOf(book, writing),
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
  writing: Writing,
): CitationPart[] => {
  const { gaps, words } = writing;
  const editors = gaps.allow(book.editors, UNEDITED);
  return [
    joinPresent([writers(authors, writing), words.quoted(title)], ", "),
    `, ${words.within}`,
    editors === null ? null : `${editorsOf(editors, writing)}, `,
    ...bookParts(book, writing),
  ];
};

const NUMBERING = "5.9.4: a number, a date or a frequency";

const articleParts = (
  article: Details<ArticleSource>,
  writing: Writing,
): CitationPart[] => {
  const { gaps, words } = writing;
  const authors = gaps.allow(article.authors, UNSIGNED) ?? [];
  const volume = gaps.allow(article.volume, NUMBERING);
  const issue = gaps.allow(article.issue, NUMBERING);
  const year = gaps.require(article.year, "year");
  return [
    joinPresent([writers(authors, writing), words.quoted(article.title)], ", "),
    ", ",
    italic(article.journal),
    joinPresent(
      [
        volume === null ? null : `, ${words.volume(volume)}`,
        issue === null
          ? null
          : `, ${words.issue(issue, volume === null ? "alone" : "in-volume")}`,
        year === null ? null : `, ${String(year)}`,
      ],
      "",
    ),
  ];
};

const fullParts = (
  source: LiteratureDetails,
  writing: Writing,
): CitationPart[] => {
  const { gaps } = writing;
  switch (source.type) {
    case "article":
      return articleParts(source, writing);
    case "book": {
      const authors = gaps.allow(source.authors, UNSIGNED);
      // Where an author signs, the guide names no place for the editors.
      const editors =
        authors === null ? gaps.allow(source.editors, UNEDITED) : null;
      const by =
        editors === null
          ? writers(authors ?? [], writing)
          : editorsOf(editors, writing);
      return [by === "" ? null : `${by}, `, ...bookParts(source, writing)];
    }
    case "chapter":
      return partOfBook(
        {
          authors: gaps.allow(source.authors, UNSIGNED) ?? [],
          book: source.book,
          title: source.title,
        },
        writing,
      );
    case "commentary":
      return partOfBook(
        {
          authors: gaps.require(source.authors, "passage-author") ?? [],
          book: source.book,
          title: source.provision,
        },
        writing,
      );
    default:
      source satisfies never;
      return panic("Unhandled literature source");
  }
};

const shortTitleOf = (
  source: LiteratureDetails,
  { gaps, words }: Writing,
): CitationPart => {
  switch (source.type) {
    case "article":
      return words.quoted(
        gaps.allow(source.shortTitle, SHORT_TITLE) ?? source.title,
      );
    case "book":
      return italic(gaps.allow(source.shortTitle, SHORT_TITLE) ?? source.title);
    case "chapter":
      return words.quoted(source.title);
    case "commentary":
      return words.quoted(source.provision);
    default:
      source satisfies never;
      return panic("Unhandled literature source");
  }
};

/** The guide sets no repeated form: surnames and the title stay clear. */
const laterParts = (
  source: LiteratureDetails,
  writing: Writing,
): CitationPart[] => {
  const { gaps, words } = writing;
  const by = words.surnames(
    signedBy(source, gaps).map((name) => surnameOf(name, gaps)),
  );
  return [
    by === "" ? null : `${by}, `,
    shortTitleOf(source, writing),
    ...(source.type === "commentary"
      ? [
          `, ${words.within}`,
          italic(
            gaps.allow(source.book.shortTitle, SHORT_TITLE) ??
              source.book.title,
          ),
        ]
      : []),
  ];
};

const languageOf = (source: LiteratureDetails) =>
  source.type === "chapter" || source.type === "commentary"
    ? source.book.language
    : source.language;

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
  const words = guideWordsFor(gaps.allow(languageOf(details), ENGLISH_EDITION));
  const writing = { gaps, words };
  if (form.type === "bibliography") {
    const pages = pagesOf(details, gaps);
    return draftOf(
      [
        ...fullParts(details, writing),
        pages === null ? null : `, ${words.pages(pages)}`,
        ".",
      ],
      gaps,
    );
  }
  const parts =
    form.note.type === "first"
      ? fullParts(details, writing)
      : laterParts(details, writing);
  return draftOf(
    [...parts, pinpoint === null ? null : `, ${placeOf(pinpoint, words)}`],
    gaps,
  );
};
