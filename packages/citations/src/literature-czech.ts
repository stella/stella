import { panic } from "better-result";

import { createGaps, literatureDetails } from "./citation-details";
import type { Details, Gaps, LiteratureDetails } from "./citation-details";
import {
  draftOf,
  englishOrdinal,
  initialsOf,
  isSpan,
  pagesOf,
  repetitionOf,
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

/*
 * ISO 690 as Czech legal writing uses it: the citation samples of the Prague
 * law faculty ("Vzory citací") and the author guide of Časopis pro právní
 * vědu a praxi.
 */

const UNSIGNED = "ISO 690: a work nobody signs opens on its title";
const UNEDITED = "editors only where the book names some";
const SHORT_TITLE = "the full title also names the work";

const placeOf = (pinpoint: LiteraturePinpoint): string => {
  const { range } = pinpoint;
  const span = spanOf(range, "–");
  switch (pinpoint.type) {
    case "page":
      return `s. ${span}`;
    case "pdf-page":
      return `s. ${span} PDF`;
    case "paragraph":
      return `${isSpan(range) ? "body" : "bod"} ${span}`;
    case "marginal-number":
      return `marg. č. ${span}`;
    default:
      pinpoint satisfies never;
      return panic("Unhandled literature pinpoint");
  }
};

/** "FILIP, J.": the surname in capitals, then the initials. */
const invertedName = (name: ContributorName, gaps: Gaps): string => {
  const surname = surnameOf(name, gaps);
  if (name.type !== "person") {
    return surname;
  }
  const initials = initialsOf(name.given).map(
    (initial) => `${initial.replace("-", ".-")}.`,
  );
  return joinPresent(
    [surname.toLocaleUpperCase("cs"), initials.join(" ")],
    ", ",
  );
};

const LISTED_AUTHORS = 3;

const invertedNames = (
  names: readonly ContributorName[],
  gaps: Gaps,
): string => {
  const [first] = names;
  return first !== undefined && names.length > LISTED_AUTHORS
    ? `${invertedName(first, gaps)} a kol.`
    : names.map((name) => invertedName(name, gaps)).join(", ");
};

const editorsOf = (
  editors: readonly ContributorName[] | null,
  gaps: Gaps,
): string | null =>
  editors === null
    ? null
    : `${invertedNames(editors, gaps)} ${editors.length === 1 ? "(ed.)" : "(eds.)"}. `;

/**
 * An edition, a volume and an issue are named in the language of the document;
 * Slovak shares the Czech words.
 */
const DOCUMENT_TERMS = {
  cs: {
    bookVolume: "Sv.",
    edition: (number: number) => `${String(number)}. vyd.`,
    issue: "č.",
    volume: "roč.",
  },
  de: {
    bookVolume: "Bd.",
    edition: (number: number) => `${String(number)}. Auflage`,
    issue: "Nr.",
    volume: "Jhrg.",
  },
  en: {
    bookVolume: "Vol.",
    edition: (number: number) => `${englishOrdinal(number)} edition`,
    issue: "No.",
    volume: "Vol.",
  },
} as const;

const LANGUAGE_OF_TERMS = new Map([
  ["cs", "cs"],
  ["de", "de"],
  ["en", "en"],
  ["sk", "cs"],
] as const);

type DocumentTerms = (typeof DOCUMENT_TERMS)[keyof typeof DOCUMENT_TERMS];

/** Czech words stand in for a language without a list, and say so by a gap. */
const termsOf = (
  { language }: Pick<Details<BookDetails>, "language">,
  gaps: Gaps,
): DocumentTerms => {
  const base = gaps
    .require(language, "language")
    ?.split("-")
    .at(0)
    ?.toLowerCase();
  for (const [code, terms] of LANGUAGE_OF_TERMS) {
    if (code === base) {
      return DOCUMENT_TERMS[terms];
    }
  }
  gaps.miss("language");
  return DOCUMENT_TERMS.cs;
};

const editionOf = (book: Details<BookDetails>, gaps: Gaps): string | null => {
  const edition = gaps.allow(
    book.edition,
    "only the second and later editions are named",
  );
  if (edition === null) {
    return null;
  }
  if (edition.type === "label") {
    return edition.label;
  }
  // The first edition goes without saying.
  return edition.number === 1
    ? null
    : termsOf(book, gaps).edition(edition.number);
};

/** `*Státověda*. Sv. 1. 5. vyd. Praha: Nakladatel, 2011`. */
const bookParts = (book: Details<BookDetails>, gaps: Gaps): CitationPart[] => {
  const volume = gaps.allow(book.volume, "only a work in volumes");
  const edition = editionOf(book, gaps);
  const place = gaps.require(book.place, "place");
  const publisher = gaps.require(book.publisher, "publisher");
  const year = gaps.require(book.year, "year");
  const imprint = joinPresent(
    [
      joinPresent([place, publisher], ": "),
      year === null ? null : String(year),
    ],
    ", ",
  );
  return [
    italic(book.title),
    volume === null ? null : `. ${termsOf(book, gaps).bookVolume} ${volume}`,
    edition === null ? null : ". ",
    edition,
    imprint === "" ? null : ". ",
    imprint,
  ];
};

/** "SKŘEJPEK, ": the names of a later note, before the title. */
const namedThen = (names: string): string => (names === "" ? "" : `${names}, `);

/** "FILIP, J. ": the period of an initial is also the one after the names. */
const namesThen = (names: string): CitationPart[] =>
  names === "" ? [] : [names, ". "];

const inBook = (
  {
    book,
    names,
    title,
  }: { book: Details<BookDetails>; names: string; title: string },
  gaps: Gaps,
): CitationPart[] => [
  ...namesThen(names),
  title,
  ". ",
  "In: ",
  editorsOf(gaps.allow(book.editors, UNEDITED), gaps),
  ...bookParts(book, gaps),
];

const NUMBERING = "a journal may number its volumes or its issues alone";

const articleParts = (
  article: Details<ArticleSource>,
  gaps: Gaps,
): CitationPart[] => {
  const authors = gaps.allow(article.authors, UNSIGNED) ?? [];
  const year = gaps.require(article.year, "year");
  const volume = gaps.allow(article.volume, NUMBERING);
  const issue =
    volume === null
      ? gaps.require(article.issue, "journal-volume")
      : gaps.allow(article.issue, NUMBERING);
  const terms =
    volume === null && issue === null ? null : termsOf(article, gaps);
  return [
    ...namesThen(invertedNames(authors, gaps)),
    article.title,
    ". ",
    italic(article.journal),
    joinPresent(
      [
        year === null ? null : `, ${String(year)}`,
        volume === null || terms === null
          ? null
          : `, ${terms.volume} ${volume}`,
        issue === null || terms === null ? null : `, ${terms.issue} ${issue}`,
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
      return [
        ...(authors === null
          ? [editorsOf(gaps.allow(source.editors, UNEDITED), gaps)]
          : namesThen(invertedNames(authors, gaps))),
        ...bookParts(source, gaps),
      ];
    }
    case "chapter": {
      const authors = gaps.allow(source.authors, UNSIGNED) ?? [];
      return inBook(
        {
          book: source.book,
          names: invertedNames(authors, gaps),
          title: source.title,
        },
        gaps,
      );
    }
    case "commentary": {
      const authors = gaps.require(source.authors, "passage-author") ?? [];
      return inBook(
        {
          book: source.book,
          names: invertedNames(authors, gaps),
          title: source.provision,
        },
        gaps,
      );
    }
    default:
      source satisfies never;
      return panic("Unhandled literature source");
  }
};

const surnames = (names: readonly ContributorName[], gaps: Gaps): string => {
  const [first] = names;
  const listedSurnames = names.map((name) =>
    name.type === "person"
      ? surnameOf(name, gaps).toLocaleUpperCase("cs")
      : surnameOf(name, gaps),
  );
  return first !== undefined && names.length > LISTED_AUTHORS
    ? `${listedSurnames.at(0) ?? ""} a kol.`
    : listedSurnames.join(", ");
};

/** "SKŘEJPEK, Lex et Ius": the form that stays clear with several works. */
const laterParts = (source: LiteratureDetails, gaps: Gaps): CitationPart[] => {
  const by = namedThen(surnames(signedBy(source, gaps), gaps));
  switch (source.type) {
    case "article":
      return [by, gaps.allow(source.shortTitle, SHORT_TITLE) ?? source.title];
    case "book":
      return [
        by,
        italic(gaps.allow(source.shortTitle, SHORT_TITLE) ?? source.title),
      ];
    case "chapter":
      return [by, source.title];
    case "commentary":
      return [
        by,
        source.provision,
        ". In: ",
        italic(
          gaps.allow(source.book.shortTitle, SHORT_TITLE) ?? source.book.title,
        ),
      ];
    default:
      source satisfies never;
      return panic("Unhandled literature source");
  }
};

export const czechLiterature = ({
  form,
  pinpoint,
  source,
}: {
  form: CitationForm;
  pinpoint: LiteraturePinpoint | null;
  source: LiteratureSource;
}): CitationDraft => {
  const gaps = createGaps();
  const place = pinpoint === null ? "" : `, ${placeOf(pinpoint)}`;
  const details = literatureDetails(source);
  if (form.type === "bibliography") {
    const pages = pagesOf(details, gaps);
    return draftOf(
      [
        ...fullParts(details, gaps),
        pages === null ? null : `, s. ${spanOf(pages, "–")}`,
        ".",
      ],
      gaps,
    );
  }
  const repetition = repetitionOf(form.note, pinpoint);
  if (repetition !== "none") {
    return draftOf(
      ["Tamtéž", repetition === "same-place" ? null : place],
      gaps,
    );
  }
  const parts =
    form.note.type === "first"
      ? fullParts(details, gaps)
      : laterParts(details, gaps);
  return draftOf([...parts, place], gaps);
};
