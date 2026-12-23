import { parseIntegerToken } from "@stll/agent-input/numeric-token";
import type { ReleasedCitationStyleId } from "@stll/api-contract/citation-styles";
import type { LibraryContributor } from "@stll/api-contract/library-contributors";
import type {
  BookSource,
  ContributorName,
  Edition,
  LiteraturePinpoint,
} from "@stll/citations/citation-source";
import type { CitationText } from "@stll/citations/citation-text";
import { formatCitation } from "@stll/citations/format-citation";
import type { CitationGap } from "@stll/citations/format-citation";

import type { LibraryPages } from "@/features/library/library-passage";

export type LibraryBook = {
  work: {
    title: string;
    contributors: readonly LibraryContributor[];
    language: string | null;
  };
  edition: {
    editionLabel: string | null;
    publicationYear: number | null;
    publisher: string | null;
    publicationPlace: string | null;
  };
};

/** "2", "2.", "2. vydání", "2nd edition", "2. Auflage": a number alone. */
const NUMBERED_EDITION_RE =
  /^(?<number>\d{1,3})(?:\.|st|nd|rd|th)?(?:\s*(?:vyd(?:ání|anie|\.)|wyd(?:anie|\.)|ed(?:ition|n|\.)|Aufl(?:age|\.)))?$/iu;

const editionOf = (label: string | null): Edition | null => {
  if (label === null) {
    return null;
  }
  const digits = NUMBERED_EDITION_RE.exec(label.trim())?.groups?.["number"];
  const number =
    digits === undefined
      ? null
      : parseIntegerToken(digits, { sign: "unsigned", min: 1 }).unwrapOr(null);
  return number === null
    ? { type: "label", label }
    : { type: "number", number };
};

const nameOf = ({ name }: LibraryContributor): ContributorName =>
  name.type === "unsplit" ? { type: "display-name", name: name.name } : name;

/** The book as the citation engine takes it: no style names a translator. */
export const citableBook = ({ edition, work }: LibraryBook): BookSource => ({
  type: "book",
  authors: work.contributors
    .filter(({ role }) => role === "author")
    .map(nameOf),
  editors: work.contributors
    .filter(({ role }) => role === "editor")
    .map(nameOf),
  title: work.title,
  shortTitle: null,
  edition: editionOf(edition.editionLabel),
  volume: null,
  publisher: edition.publisher,
  place: edition.publicationPlace,
  year: edition.publicationYear,
  language: work.language,
});

const pinpointOf = (pages: LibraryPages | null): LiteraturePinpoint | null =>
  pages === null
    ? null
    : {
        type: pages.type === "pdf" ? "pdf-page" : "page",
        range: pages.range,
      };

type CiteBookOptions = {
  book: LibraryBook;
  pages: LibraryPages | null;
  style: ReleasedCitationStyleId;
};

export type BookCitation = {
  text: CitationText;
  /** What the style asks for and the book's details do not say. */
  missing: readonly CitationGap[];
};

/** A first footnote to the book, at these pages; null where none exists. */
export const citeBook = ({
  book,
  pages,
  style,
}: CiteBookOptions): BookCitation | null => {
  const result = formatCitation({
    type: "literature",
    source: citableBook(book),
    pinpoint: pinpointOf(pages),
    form: { type: "footnote", note: { type: "first" } },
    style,
  });
  return result.type === "no-form"
    ? null
    : {
        text: result.citation,
        missing: result.type === "incomplete" ? result.missing : [],
      };
};
