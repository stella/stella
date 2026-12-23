import type { Temporal } from "@stll/time";

import type { DecisionCitationInput } from "./national-decision";

/** One place or an unbroken run of places, as the source numbers them. */
export type LocatorRange = { first: string; last: string };

/** A page number printed in the source. */
type PagePinpoint = { type: "page"; range: LocatorRange };

/** A page counted from the start of a PDF file; never a printed page. */
type PdfPagePinpoint = { type: "pdf-page"; range: LocatorRange };

/** A paragraph the source numbers itself. */
type ParagraphPinpoint = { type: "paragraph"; range: LocatorRange };

/** A commentary's marginal number (Randnummer, marginální číslo). */
type MarginalNumberPinpoint = { type: "marginal-number"; range: LocatorRange };

/** A provision as its own act writes it: "§ 2913 odst. 1", "s 15(1)(b)". */
export type ProvisionPinpoint = { type: "provision"; label: string };

export type DecisionPinpoint =
  PagePinpoint | ParagraphPinpoint | PdfPagePinpoint;
export type LiteraturePinpoint =
  MarginalNumberPinpoint | PagePinpoint | ParagraphPinpoint | PdfPagePinpoint;

export type ContributorName =
  | { type: "person"; given: string; family: string }
  | { type: "organization"; name: string }
  /** A name stored as one string, whose surname is therefore unknown. */
  | { type: "display-name"; name: string };

export type Edition =
  | { type: "number"; number: number }
  /** An edition the book words itself: "2nd edition, revised". */
  | { type: "label"; label: string };

export type DecisionSource = Omit<
  DecisionCitationInput,
  "paragraph" | "pincite"
> & {
  /** The bench, where a style prints it; null when the record is silent. */
  formation: "chamber" | "committee" | "grand-chamber" | null;
  /** The name later notes use; null derives it from the parties. */
  shortName: string | null;
};

/** What a Czech or Slovak act is, which its citation declines. */
export type StatuteKind =
  "act" | "constitutional-act" | "decree" | "government-regulation";

/** Where the Official Journal of the European Union printed an act. */
export type OfficialJournalReference = {
  series: "C" | "L";
  publishedOn: Temporal.PlainDate;
  place:
    | { type: "page"; issue: string; page: string }
    /** Since 1 October 2023 each act is an issue of its own. */
    | { type: "act"; number: string };
};

export type CitableStatute = {
  country: string;
  eli: string;
  kind: StatuteKind | null;
  /** "89/2012 Sb.", "17 U.S.C."; null where the title identifies the act. */
  number: string | null;
  gazette: OfficialJournalReference | null;
  title: string;
  /** The day whose text is cited; null cites the act without a day. */
  asOf: Temporal.PlainDate | null;
};

/** What a title page says of a book, whoever wrote the part cited. */
export type BookDetails = {
  title: string;
  shortTitle: string | null;
  editors: readonly ContributorName[];
  edition: Edition | null;
  volume: string | null;
  publisher: string | null;
  place: string | null;
  year: number | null;
  /** BCP 47 tag of the text; the edition is named in the book's language. */
  language: string | null;
};

export type BookSource = BookDetails & {
  type: "book";
  authors: readonly ContributorName[];
};

export type ChapterSource = {
  type: "chapter";
  authors: readonly ContributorName[];
  title: string;
  /** The pages the contribution fills in the book. */
  pages: LocatorRange | null;
  book: BookDetails;
};

/** One author's passage in a commentary: the unit commentaries are cited by. */
export type CommentarySource = {
  type: "commentary";
  /** Who wrote the passage; empty when only the volume's editors are known. */
  authors: readonly ContributorName[];
  /** The provision commented on: "§ 2913". */
  provision: string;
  book: BookDetails;
};

export type ArticleSource = {
  type: "article";
  authors: readonly ContributorName[];
  title: string;
  shortTitle: string | null;
  journal: string;
  journalAbbreviation: string | null;
  volume: string | null;
  issue: string | null;
  year: number | null;
  pages: LocatorRange | null;
  language: string | null;
};

export type LiteratureSource =
  ArticleSource | BookSource | ChapterSource | CommentarySource;

/** A source with the only places in it that can be pointed at. */
export type Cited =
  | {
      type: "decision";
      source: DecisionSource;
      pinpoint: DecisionPinpoint | null;
    }
  | {
      type: "literature";
      source: LiteratureSource;
      pinpoint: LiteraturePinpoint | null;
    }
  | {
      type: "statute";
      source: CitableStatute;
      pinpoint: ProvisionPinpoint | null;
    };

export type Pinpoint = NonNullable<Cited["pinpoint"]>;

/** Where a footnote stands among the notes that cite the same source. */
export type NotePosition =
  | { type: "first" }
  /** The note right after one that cites this source alone. */
  | {
      type: "next";
      /** The number of the note with the full citation. */
      firstNote: number;
      previousPinpoint: Pinpoint | null;
    }
  | { type: "later"; firstNote: number };

export type CitationForm =
  { type: "footnote"; note: NotePosition } | { type: "bibliography" };
