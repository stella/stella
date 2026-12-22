import type { LibraryCitationResolutionReason } from "./library";

/**
 * The format of a book in Markdown: what its reader, the upload check, the
 * import and the instructions for an author all go by. The reader enforces
 * these values; `docs/library-markdown-books.md` and the conversion prompt
 * print them.
 */

/** Text is read whole, so a book in Markdown is smaller than a document. */
export const LIBRARY_MARKDOWN_MAX_BYTES = 5 * 1024 * 1024;
/** Nesting past which a file is not a book but an attack on its reader. */
export const LIBRARY_MARKDOWN_MAX_NESTING = 48;
export const LIBRARY_IMPORT_MAX_FILES = 100;
export const LIBRARY_MARKDOWN_MAX_AUTHORS = 64;
export const LIBRARY_MARKDOWN_MAX_REFERENCES = 10_000;
/** How much of one front matter value is kept. */
export const LIBRARY_MARKDOWN_MAX_VALUE_LENGTH = 1024;
/** A book with more is wrong in one way many times; the count tells how many. */
export const LIBRARY_MARKDOWN_MAX_LISTED_LINKS = 200;

export const LIBRARY_MARKDOWN_MAX_SIZE_TEXT = `${String(LIBRARY_MARKDOWN_MAX_BYTES / 1024 ** 2)} MB`;

/** Every limit an author can meet, with what happens past it. */
export const LIBRARY_MARKDOWN_LIMITS = [
  {
    what: "Size of one Markdown file",
    limit: LIBRARY_MARKDOWN_MAX_SIZE_TEXT,
    past: "The file is refused; split the book into several files",
  },
  {
    what: "Files in one import",
    limit: String(LIBRARY_IMPORT_MAX_FILES),
    past: "The import is refused",
  },
  {
    what: "Lists, quotes and formatting inside one another",
    limit: `${String(LIBRARY_MARKDOWN_MAX_NESTING)} levels`,
    past: "The file is refused",
  },
  {
    what: "Names in `author`",
    limit: String(LIBRARY_MARKDOWN_MAX_AUTHORS),
    past: "Further names are left out",
  },
  {
    what: "Sources in `references`",
    limit: String(LIBRARY_MARKDOWN_MAX_REFERENCES),
    past: "Further sources are left out",
  },
  {
    what: "Characters in one front matter value",
    limit: String(LIBRARY_MARKDOWN_MAX_VALUE_LENGTH),
    past: "The rest of the value is left out",
  },
  {
    what: "Links the check lists for one file",
    limit: String(LIBRARY_MARKDOWN_MAX_LISTED_LINKS),
    past: "`truncated` is true; correct the listed ones and check again",
  },
] as const;

export const LIBRARY_FRONT_MATTER_FIELDS = [
  "title",
  "author",
  "edition",
  "issued",
  "publisher",
  "ISBN",
  "language",
  "law-as-of",
  "comments-on",
  "references",
] as const;
export type LibraryFrontMatterField =
  (typeof LIBRARY_FRONT_MATTER_FIELDS)[number];

/** The CSL item types of statutes, treaties and decisions. */
export const LIBRARY_LAW_REFERENCE_TYPES = [
  "bill",
  "legal_case",
  "legislation",
  "regulation",
  "treaty",
] as const;

type FieldGuide = { meaning: string; value: string };

/** What each field holds. Every one is optional. */
export const LIBRARY_FRONT_MATTER_GUIDE: Record<
  LibraryFrontMatterField,
  FieldGuide
> = {
  title: { meaning: "The title of the book", value: "Text" },
  author: {
    meaning: "The authors",
    value: "A name, or `family` and `given`; a list for several",
  },
  edition: { meaning: "The edition", value: "Text" },
  issued: {
    meaning: "The year or day of publication",
    value: "`YYYY`, `YYYY-MM` or `YYYY-MM-DD`",
  },
  publisher: { meaning: "The publisher", value: "Text" },
  ISBN: { meaning: "The ISBN", value: "Text" },
  language: { meaning: "The language", value: "A code such as `cs` or `de`" },
  "law-as-of": {
    meaning: "The day of the law the book describes",
    value: "`YYYY-MM-DD`",
  },
  "comments-on": {
    meaning: "The act a commentary explains",
    value: "The address of the act",
  },
  references: {
    meaning: "Sources with a short key, as Zotero exports them in CSL form",
    value: `A list of \`id\`, \`type\`, \`title\` and \`URL\` or \`ECLI\`; for the law, \`type\` is ${LIBRARY_LAW_REFERENCE_TYPES.map((type) => `\`${type}\``).join(", ")}`,
  },
};

type LawAddressGuide = {
  source: string;
  /** How a text names this source, so that the address can be built from it. */
  named: string;
  /** The kind the address reader answers with. */
  kind: "decision" | "eu_act" | "national_act";
  address: string;
  /** What to add for one provision, and for the text of one day. */
  provision: { fragment: string; named: string } | null;
  wording: { address: string; day: string } | null;
};

/** The addresses whose target is looked up; the acts are invented. */
export const LIBRARY_LAW_ADDRESSES: readonly LawAddressGuide[] = [
  {
    source: "Czech act",
    named: "zákon č. 12/2090 Sb.",
    kind: "national_act",
    address: "https://www.e-sbirka.cz/eli/cz/sb/2090/12",
    provision: {
      fragment: "#par_2-odst_1-pism_a",
      named: "§ 2 odst. 1 písm. a)",
    },
    wording: {
      address: "https://www.e-sbirka.cz/eli/cz/sb/2090/12/2090-01-01",
      day: "2090-01-01",
    },
  },
  {
    source: "Slovak act",
    named: "zákon č. 34/2090 Z. z.",
    kind: "national_act",
    address: "https://www.slov-lex.sk/eli/sk/zz/2090/34",
    provision: {
      fragment: "#paragraf-2.odsek-1.pismeno-a",
      named: "§ 2 ods. 1 písm. a)",
    },
    wording: {
      address: "https://www.slov-lex.sk/eli/sk/zz/2090/34/20900101",
      day: "2090-01-01",
    },
  },
  {
    source: "EU act; `reg`, `dir` or `dec`",
    named: "Regulation (EU) 2090/1",
    kind: "eu_act",
    address: "http://data.europa.eu/eli/reg/2090/1/oj",
    provision: { fragment: "#art_6.par_1.pt_f", named: "Article 6(1)(f)" },
    wording: {
      address: "http://data.europa.eu/eli/reg/2090/1/2090-01-01",
      day: "2090-01-01",
    },
  },
  {
    source: "Decision with an ECLI",
    named: "ECLI:CZ:NS:2090:1.TDO.1.2090.1",
    kind: "decision",
    address: "ecli:ECLI:CZ:NS:2090:1.TDO.1.2090.1",
    provision: null,
    wording: null,
  },
];

/** What the author does about a link that was not confirmed. */
export const LIBRARY_LINK_REASON_GUIDE: Record<
  LibraryCitationResolutionReason,
  string
> = {
  address_not_understood: "Use the address from the official portal",
  reference_not_found: "Add the key to `references`, or correct it",
  provision_not_found: "Check the provision and the day",
  no_text_on_date: "Check the date; there is no text of the act for that day",
  act_not_held: "Check the address; the act may be missing from the database",
  decision_not_held:
    "Check the ECLI; the decision may be missing from the database",
  not_checked: "Nothing; no text is held to check this source against",
};

/**
 * A whole small book that shows every link form. The act, the decision, the
 * people and the publisher are invented.
 */
export const LIBRARY_MARKDOWN_EXAMPLE = `---
title: Zákon o fiktivních lodích. Komentář
author:
  - { family: Vymyšlená, given: Jana }
edition: 2. vydání
issued: 2091
publisher: Vzorové nakladatelství
language: cs
law-as-of: 2091-01-01
comments-on: https://www.e-sbirka.cz/eli/cz/sb/2090/12
references:
  - id: lode
    type: legislation
    title: zákon o fiktivních lodích
    URL: https://www.e-sbirka.cz/eli/cz/sb/2090/12
  - id: lode-puvodni
    type: legislation
    title: zákon o fiktivních lodích, původní znění
    URL: https://www.e-sbirka.cz/eli/cz/sb/2090/12/2090-01-01
---

# Úvod

Kniha popisuje [zákon o fiktivních lodích](https://www.e-sbirka.cz/eli/cz/sb/2090/12).

# § 1 Plavidla

Plavidlo je loď, viz [§ 2 odst. 1](https://www.e-sbirka.cz/eli/cz/sb/2090/12#par_2-odst_1).
Dříve platilo jiné vymezení [@lode-puvodni, § 1].[^1]

# § 2 Posádka

Posádka má kapitána [@lode, § 2 odst. 1]. Soud to potvrdil v
[rozsudku o prázdné lodi](ecli:ECLI:CZ:NS:2090:1.TDO.1.2090.1).

[^1]: Srov. [nařízení o plavidlech](http://data.europa.eu/eli/reg/2090/1/oj).`;
