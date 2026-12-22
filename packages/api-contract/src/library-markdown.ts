import {
  LIBRARY_EDITION_LABEL_MAX_LENGTH,
  LIBRARY_LANGUAGE_MAX_LENGTH,
  LIBRARY_PUBLICATION_YEAR_MAX,
  LIBRARY_PUBLICATION_YEAR_MIN,
  LIBRARY_PUBLISHER_MAX_LENGTH,
  LIBRARY_STATED_ADDRESS_MAX_LENGTH,
  LIBRARY_WORK_AUTHOR_MAX_LENGTH,
  LIBRARY_WORK_AUTHORS_MAX_COUNT,
  LIBRARY_WORK_TITLE_MAX_LENGTH,
  type LibraryCitationResolutionReason,
} from "./library";

/**
 * The format of a book in Markdown: what its reader, the upload check, the
 * import and the instructions for an author all go by. The reader enforces
 * these values; `docs/library-markdown-books.md` and the conversion prompt
 * print them.
 */

/** Text is read whole, so a book in Markdown is smaller than a document. */
export const LIBRARY_MARKDOWN_MAX_MEGABYTES = 5;
export const LIBRARY_MARKDOWN_MAX_BYTES =
  LIBRARY_MARKDOWN_MAX_MEGABYTES * 1024 * 1024;
/** Nesting past which a file is not a book but an attack on its reader. */
export const LIBRARY_MARKDOWN_MAX_NESTING = 48;
export const LIBRARY_IMPORT_MAX_FILES = 100;
export const LIBRARY_MARKDOWN_MAX_REFERENCES = 10_000;
/** The key and the title of a listed source. */
export const LIBRARY_REFERENCE_TEXT_MAX_LENGTH = 1024;
/** A book with more is wrong in one way many times; the count tells how many. */
export const LIBRARY_MARKDOWN_MAX_LISTED_LINKS = 200;
export const LIBRARY_MARKDOWN_MAX_LISTED_PROBLEMS = 200;

export const LIBRARY_MARKDOWN_MAX_SIZE_TEXT = `${String(LIBRARY_MARKDOWN_MAX_MEGABYTES)} MB`;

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
    what: "Sources in `references`",
    limit: String(LIBRARY_MARKDOWN_MAX_REFERENCES),
    past: "Further sources are not used; the check names the first of them",
  },
  {
    what: "Fields and sources the check lists as unusable for one file",
    limit: String(LIBRARY_MARKDOWN_MAX_LISTED_PROBLEMS),
    past: "Correct the listed ones and check again",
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

/**
 * What each field holds. Every one is optional; one that is present is used as
 * written or reported, never cut or left out in silence.
 */
export const LIBRARY_FRONT_MATTER_GUIDE: Record<
  LibraryFrontMatterField,
  FieldGuide
> = {
  title: {
    meaning: "The title of the book",
    value: `Text of up to ${String(LIBRARY_WORK_TITLE_MAX_LENGTH)} characters`,
  },
  author: {
    meaning: "The authors",
    value: `A name of up to ${String(LIBRARY_WORK_AUTHOR_MAX_LENGTH)} characters, or \`family\` and \`given\`; a list for several, up to ${String(LIBRARY_WORK_AUTHORS_MAX_COUNT)}`,
  },
  edition: {
    meaning: "The edition",
    value: `Text of up to ${String(LIBRARY_EDITION_LABEL_MAX_LENGTH)} characters`,
  },
  issued: {
    meaning: "The year or day of publication",
    value: `\`YYYY\`, \`YYYY-MM\` or \`YYYY-MM-DD\`, from ${String(LIBRARY_PUBLICATION_YEAR_MIN)} to ${String(LIBRARY_PUBLICATION_YEAR_MAX)}`,
  },
  publisher: {
    meaning: "The publisher",
    value: `Text of up to ${String(LIBRARY_PUBLISHER_MAX_LENGTH)} characters`,
  },
  ISBN: {
    meaning: "The ISBN",
    value: "10 or 13 digits with a correct check digit",
  },
  language: {
    meaning: "The language",
    value: `A code such as \`cs\` or \`de\`, up to ${String(LIBRARY_LANGUAGE_MAX_LENGTH)} characters`,
  },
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
    value: `A list of \`id\` (required, each only once), \`type\`, \`title\` and \`URL\` or \`ECLI\`; the key and the title have up to ${String(LIBRARY_REFERENCE_TEXT_MAX_LENGTH)} characters, the address up to ${String(LIBRARY_STATED_ADDRESS_MAX_LENGTH)}; for the law, \`type\` is ${LIBRARY_LAW_REFERENCE_TYPES.map((type) => `\`${type}\``).join(", ")}`,
  },
};

type LawAddressGuide = {
  source: string;
  /** How a text names this source, so that the address can be built from it. */
  named: string;
  /** The kind the address reader answers with. */
  kind: "decision" | "eu_act" | "national_act";
  address: string;
  /** Whether a held text answers for the target, or the link is only kept. */
  check: "looked_up" | "kept";
  /** What to add for one provision of each kind, and for the text of one day. */
  provisions: readonly { fragment: string; named: string }[];
  wording: { address: string; day: string } | null;
};

/** The addresses of the law that are understood; the acts are invented. */
export const LIBRARY_LAW_ADDRESSES: readonly LawAddressGuide[] = [
  {
    source: "Czech act",
    named: "zákon č. 12/2090 Sb.",
    kind: "national_act",
    address: "https://www.e-sbirka.cz/eli/cz/sb/2090/12",
    check: "looked_up",
    provisions: [
      { fragment: "#par_2-odst_1-pism_a", named: "§ 2 odst. 1 písm. a)" },
    ],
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
    check: "looked_up",
    provisions: [
      {
        fragment: "#paragraf-2.odsek-1.pismeno-a",
        named: "§ 2 ods. 1 písm. a)",
      },
    ],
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
    check: "kept",
    provisions: [
      { fragment: "#art_6.par_1.pt_f", named: "Article 6(1)(f)" },
      { fragment: "#rct_47", named: "recital 47" },
      { fragment: "#anx_IV", named: "Annex IV" },
    ],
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
    check: "looked_up",
    provisions: [],
    wording: null,
  },
];

/**
 * EU acts whose number does not give the year first or in full; the address
 * always does. Since 2015 every number is written as the address has it.
 */
export const LIBRARY_EU_OLD_NUMBERS = [
  {
    order: "directives put the year first",
    named: "93/13/EHS",
    address: "http://data.europa.eu/eli/dir/1993/13/oj",
  },
  {
    order: "regulations put it second",
    named: "Regulation (EEC) No 1408/71",
    address: "http://data.europa.eu/eli/reg/1971/1408/oj",
  },
] as const;

export const LIBRARY_EU_OLD_NUMBERS_RULE = `The address of an EU act has the full year first. In numbers from before 2015, ${LIBRARY_EU_OLD_NUMBERS.map(({ order, named, address }) => `${order} ("${named}": \`${address}\`)`).join(" and ")}.`;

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
