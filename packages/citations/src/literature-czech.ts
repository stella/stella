import { panic } from "better-result";

import {
  createGaps,
  englishOrdinal,
  initialsOf,
  isSpan,
  repetitionOf,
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
 * ISO 690 as Czech legal writing uses it: the citation samples of the Prague
 * law faculty ("Vzory citací") and the author guide of Časopis pro právní
 * vědu a praxi.
 */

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
  return joined([surname.toLocaleUpperCase("cs"), initials.join(" ")], ", ");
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
  editors: readonly ContributorName[],
  gaps: Gaps,
): string | null =>
  editors.length === 0
    ? null
    : `${invertedNames(editors, gaps)} ${editors.length === 1 ? "(ed.)" : "(eds.)"}. `;

/** An edition and an issue are named in the language of the document. */
const DOCUMENT_TERMS = {
  cs: {
    edition: (number: number) => `${String(number)}. vyd.`,
    issue: "č.",
    volume: "roč.",
  },
  de: {
    edition: (number: number) => `${String(number)}. Auflage`,
    issue: "Nr.",
    volume: "Jhrg.",
  },
  en: {
    edition: (number: number) => `${englishOrdinal(number)} edition`,
    issue: "No.",
    volume: "Vol.",
  },
} as const;

const termsOf = (language: string | null) => {
  const base = language?.split("-").at(0)?.toLowerCase();
  return base === "de" || base === "en"
    ? DOCUMENT_TERMS[base]
    : DOCUMENT_TERMS.cs;
};

const editionOf = ({ edition, language }: BookDetails): string | null => {
  if (edition === null) {
    return null;
  }
  if (edition.type === "label") {
    return edition.label;
  }
  // The first edition goes without saying.
  return edition.number === 1
    ? null
    : termsOf(language).edition(edition.number);
};

/** `*Státověda*. 5. vyd. Praha: Nakladatel, 2011`. */
const bookParts = (book: BookDetails, gaps: Gaps): CitationPart[] => {
  const edition = editionOf(book);
  const place = gaps.need(book.place, "place");
  const publisher = gaps.need(book.publisher, "publisher");
  const year = gaps.need(book.year, "year");
  const imprint = joined(
    [joined([place, publisher], ": "), year === null ? null : String(year)],
    ", ",
  );
  return [
    italic(book.title),
    book.volume === null ? null : `. sv. ${book.volume}`,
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
  { book, names, title }: { book: BookDetails; names: string; title: string },
  gaps: Gaps,
): CitationPart[] => [
  ...namesThen(names),
  title,
  ". ",
  "In: ",
  editorsOf(book.editors, gaps),
  ...bookParts(book, gaps),
];

const articleParts = (article: ArticleSource, gaps: Gaps): CitationPart[] => {
  const terms = termsOf(article.language);
  const year = gaps.need(article.year, "year");
  return [
    ...namesThen(invertedNames(article.authors, gaps)),
    article.title,
    ". ",
    italic(article.journal),
    joined(
      [
        year === null ? null : `, ${String(year)}`,
        article.volume === null ? null : `, ${terms.volume} ${article.volume}`,
        article.issue === null ? null : `, ${terms.issue} ${article.issue}`,
      ],
      "",
    ),
  ];
};

const fullParts = (source: LiteratureSource, gaps: Gaps): CitationPart[] => {
  switch (source.type) {
    case "article":
      return articleParts(source, gaps);
    case "book":
      return [
        ...(source.authors.length === 0
          ? [editorsOf(source.editors, gaps)]
          : namesThen(invertedNames(source.authors, gaps))),
        ...bookParts(source, gaps),
      ];
    case "chapter":
      return inBook(
        {
          book: source.book,
          names: invertedNames(source.authors, gaps),
          title: source.title,
        },
        gaps,
      );
    case "commentary": {
      if (source.authors.length === 0) {
        gaps.need(null, "passage-author");
      }
      return inBook(
        {
          book: source.book,
          names: invertedNames(source.authors, gaps),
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
const laterParts = (source: LiteratureSource, gaps: Gaps): CitationPart[] => {
  switch (source.type) {
    case "article":
      return [
        namedThen(surnames(source.authors, gaps)),
        source.shortTitle ?? source.title,
      ];
    case "book":
      return [
        namedThen(
          surnames(
            source.authors.length === 0 ? source.editors : source.authors,
            gaps,
          ),
        ),
        italic(source.shortTitle ?? source.title),
      ];
    case "chapter":
      return [namedThen(surnames(source.authors, gaps)), source.title];
    case "commentary": {
      if (source.authors.length === 0) {
        gaps.need(null, "passage-author");
      }
      return [
        namedThen(surnames(source.authors, gaps)),
        source.provision,
        ". In: ",
        italic(source.book.shortTitle ?? source.book.title),
      ];
    }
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
  if (form.type === "bibliography") {
    const pages = source.type === "article" ? source.pages : null;
    return {
      parts: [
        ...fullParts(source, gaps),
        pages === null ? null : `, s. ${spanOf(pages, "–")}`,
        ".",
      ],
      missing: gaps.found(),
    };
  }
  const repetition = repetitionOf(form.note, pinpoint);
  if (repetition !== "none") {
    return {
      parts: ["Tamtéž", repetition === "same-place" ? null : place],
      missing: [],
    };
  }
  const parts =
    form.note.type === "first"
      ? fullParts(source, gaps)
      : laterParts(source, gaps);
  return { parts: [...parts, place], missing: gaps.found() };
};
