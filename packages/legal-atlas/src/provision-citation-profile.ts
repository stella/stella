import { panic } from "better-result";
import * as v from "valibot";

import {
  CASE_LAW_JURISDICTIONS,
  type CaseLawJurisdiction,
} from "@stll/api-contract/case-law-jurisdictions";
import type { AppliedProvisionVersion } from "@stll/api-contract/provision-applied-version";
import { pushEach } from "@stll/collections";
import {
  type ListedAnchorScheme,
  provisionNumberingOf,
  type StatuteAnchorLevel,
  statuteSectionDesignatorOf,
} from "@stll/legal-ast/statute-anchor-scheme";
import { foldToAscii, normalizeUnicode } from "@stll/text-normalize";

/**
 * A jurisdiction profile: what a citation reader needs to know about a legal
 * culture, as data.
 *
 * A profile declares the vocabulary (section terms, subdivision terms,
 * connectors, collections), the act tables (aliases and titles), and the
 * publisher's anchor scheme, so a reader that consumes it needs no branch on
 * a country: adding a jurisdiction is a profile plus fixtures.
 *
 * Lists are in no significant order. A consumer that matches spellings orders
 * them itself (longest first), so a profile may list its terms in whatever
 * order reads best.
 */

/** Which top-level unit a number names. Acts use one or the other, not both. */
export const SECTION_UNITS = Object.freeze([
  "section",
  "article",
] as const) satisfies readonly StatuteAnchorLevel[];

export type SectionUnit = (typeof SECTION_UNITS)[number];

/**
 * Levels below the section, in the default nesting order (shallowest first).
 *
 * `paragraph` is a numbered `§` inside an article (`art. 98 § 1` of a Polish
 * code); a profile reads one only where its publisher's scheme names it.
 * `sentence` is recorded but never anchored: no publisher in scope gives a
 * sentence its own id, so a sentence anchor would be a link to nowhere. It is
 * still read, because dropping it would silently widen `§ 243c odst. 1 věty
 * první` into the whole subsection.
 */
export const SUBDIVISION_LEVELS = Object.freeze([
  "paragraph",
  "subsection",
  "letter",
  "point",
  "sentence",
] as const);

export type SubdivisionLevel = (typeof SUBDIVISION_LEVELS)[number];

/**
 * The subdivision levels a publisher anchor scheme actually addresses, each
 * one the scheme names a segment kind for.
 */
export const ANCHORED_SUBDIVISION_LEVELS = Object.freeze([
  "paragraph",
  "subsection",
  "letter",
  "point",
] as const) satisfies readonly (SubdivisionLevel & StatuteAnchorLevel)[];

/** An act's identity in a national collection. */
export type WorkIdentifier = {
  number: number;
  year: number;
  /** The collection's canonical spelling: `Sb.`, `Z. z.`, `Zb.`, `Ú. l.`. */
  collection: string;
};

/** The canonical work spelling used for provision identity and persistence. */
export const formatWorkIdentifier = ({
  number,
  year,
  collection,
}: WorkIdentifier): string => `${String(number)}/${String(year)} ${collection}`;

/**
 * How far a jurisdiction's provision citations are read.
 *
 * - `no-profile`: no profile; nothing reads its provision citations.
 * - `parses`: a profile exists and the extractor reads chains with it, but
 *   no live reader (the case-law provision filter, corpus query mentions,
 *   legislation names) and no writer consults it yet; `reason` says what it
 *   waits for.
 * - `admitted`: the live readers and the writers use the profile.
 *
 * Moving a jurisdiction to `admitted` is the launch decision for its
 * provision citations, taken here and nowhere else.
 */
export type ProvisionCitationAdmission = {
  /** The ISO day this jurisdiction's state was decided and written here. */
  statedOn: string;
} & (
  | { state: "no-profile"; reason: string; gap?: "gap:unverified" }
  | { state: "parses"; reason: string }
  | { state: "admitted" }
);

/**
 * Every case-law jurisdiction's admission: the one place that says which
 * jurisdictions have a profile and which of those the live readers and the
 * writers consult. The jurisdiction lists and types below are derived from
 * it, so no second list can disagree. Each entry is its own decision, with
 * its own reason and day; no entry is shared between jurisdictions, so a
 * new case-law jurisdiction does not compile until someone writes its state.
 */
export const PROVISION_CITATION_ADMISSION = {
  AUT: {
    state: "no-profile",
    reason: "AUT: no provision citation profile has been written.",
    statedOn: "2026-12-01",
  },
  BRA: {
    state: "no-profile",
    reason: "BRA: no provision citation profile has been written.",
    statedOn: "2026-12-01",
  },
  ESP: {
    state: "no-profile",
    gap: "gap:unverified",
    reason: "ESP: Spanish article and work identities await verification.",
    statedOn: "2026-12-19",
  },
  COE: {
    state: "no-profile",
    reason: "COE: no provision citation profile has been written.",
    statedOn: "2026-12-02",
  },
  CZE: { state: "admitted", statedOn: "2026-12-01" },
  EU: {
    state: "no-profile",
    reason:
      "EU: EU instruments are read by their own grammar (eu-provision-citations), not a national profile.",
    statedOn: "2026-12-01",
  },
  GBR: {
    state: "no-profile",
    reason: "GBR: no provision citation profile has been written.",
    statedOn: "2026-12-01",
  },
  HUN: {
    state: "no-profile",
    reason:
      "HUN: the profile is being written; it enters as parses with its own change.",
    statedOn: "2026-12-01",
  },
  ITA: {
    state: "no-profile",
    reason:
      "ITA: constitutional and statutory provision keys remain unverified.",
    statedOn: "2026-12-19",
  },
  POL: {
    state: "parses",
    reason:
      "POL: its citations are read; admission follows a measurement on Polish decisions.",
    statedOn: "2026-12-24",
  },
  SVK: { state: "admitted", statedOn: "2026-12-01" },
  USA: {
    state: "no-profile",
    reason:
      "USA: statutes are cited through the read-time US Code grammar; no national profile.",
    statedOn: "2026-12-01",
  },
} as const satisfies Record<CaseLawJurisdiction, ProvisionCitationAdmission>;

type AdmissionMap = Readonly<
  Record<string, { readonly state: ProvisionCitationAdmission["state"] }>
>;

/** The jurisdictions of an admission map that have a profile: `parses` or `admitted`. */
export type ProfiledIn<Map extends AdmissionMap> = {
  [Jurisdiction in keyof Map]: Map[Jurisdiction]["state"] extends "no-profile"
    ? never
    : Jurisdiction;
}[keyof Map];

/** The jurisdictions of an admission map that are `admitted`. */
export type AdmittedIn<Map extends AdmissionMap> = {
  [Jurisdiction in keyof Map]: Map[Jurisdiction]["state"] extends "admitted"
    ? Jurisdiction
    : never;
}[keyof Map];

type Admission = typeof PROVISION_CITATION_ADMISSION;

/**
 * The jurisdictions with a profile, admitted or not: for tools, tests and
 * offline measurement. No live reader and no writer may key by this; they
 * take `AdmittedProvisionJurisdiction`.
 */
export type ProfiledProvisionJurisdiction = ProfiledIn<Admission>;

/** The jurisdictions every live reader and every writer consults. */
export type AdmittedProvisionJurisdiction = AdmittedIn<Admission>;

/** The jurisdictions this build has a profile for, admitted or not, in corpus order. */
export const PROFILED_PROVISION_JURISDICTIONS: readonly ProfiledProvisionJurisdiction[] =
  CASE_LAW_JURISDICTIONS.filter(
    (jurisdiction): jurisdiction is ProfiledProvisionJurisdiction =>
      PROVISION_CITATION_ADMISSION[jurisdiction].state !== "no-profile",
  );

/** The admitted jurisdictions, in corpus order. */
export const ADMITTED_PROVISION_JURISDICTIONS: readonly AdmittedProvisionJurisdiction[] =
  CASE_LAW_JURISDICTIONS.filter(
    (jurisdiction): jurisdiction is AdmittedProvisionJurisdiction =>
      PROVISION_CITATION_ADMISSION[jurisdiction].state === "admitted",
  );

/**
 * Where a term stands against its value: before it (`§ 366`, `odst. 2`),
 * or after it (`366. §`, `(2) bekezdés`). A term printed after its value
 * may follow an ordinal period on a section number (`366. §`).
 */
export type TermPosition = "before-value" | "after-value";

/** `§`, `§§`, `čl.`, `Art.` — what introduces a provision number. */
export type SectionTermSpec = {
  /** The literal spelling, as the source writes it. */
  text: string;
  unit: SectionUnit;
  /** Before its value unless stated. */
  position?: TermPosition;
};

/** `odst.`, `písm.`, `bod`, `veta` — what introduces a value below the section. */
export type SubdivisionTermSpec = {
  text: string;
  level: SubdivisionLevel;
  /**
   * The units whose number this term may follow directly, and the only
   * place it is read. A spelling that is also a section term is this
   * subdivision only there: `§` straight after `art. 98` is a paragraph,
   * `§` anywhere else opens a section.
   */
  after?: readonly SectionUnit[];
  /** Before its value unless stated. */
  position?: TermPosition;
};

/**
 * How a level's value is spelled.
 *
 * - `digits`: `2`.
 * - `digits-suffix`: `2`, or an inserted unit `2a`.
 * - `digits-raised-letter-run`: `2`, or a unit inserted by letters or by a
 *   raised index: `2a`, `2aa`, `2¹`, `2¹a`. `2¹` is neither `2` nor `21`.
 * - `letters`: `a`, Czech `ch`.
 * - `letters-or-digits`: a lettered or a numbered item (`a`, `26`).
 * - `digits-or-words`: digits or a word (`2`, `první`), the sentence form.
 */
export type LevelValueShape =
  | "digits"
  | "digits-suffix"
  | "digits-raised-letter-run"
  | "letters"
  | "letters-or-digits"
  | "digits-or-words";

/**
 * A level's value: its shape, the closing marks it may carry (`)` of `a)`),
 * any one of them or none, and whether a Roman numeral may stand for its
 * number (`II. mondata`). A Roman value is read only in capitals or with a
 * closer, never as a lone lower-case word of the running text (`bod v`).
 *
 * `wrappers` are the marks a value must carry, as opening and closing pairs
 * (`(2)`, `/2/`, `[2]`); an empty opening mark is a closer the value must
 * carry (`a)`, `a.)`). A value is read only with one whole pair, so a bare
 * `a` (the article of `a pontja`) is never a value. A level states either
 * optional `closers` or required `wrappers`, not both.
 *
 * `refusesUnread` refuses a citation that names a unit of this level by
 * letters outside the shape (`lit. aa`, `lit. a i aa`); otherwise it is read
 * as what stands before them.
 */
export type LevelValueSpec = {
  shape: LevelValueShape;
  refusesUnread?: boolean;
  closers?: readonly string[];
  wrappers?: readonly (readonly [open: string, close: string])[];
  roman?: boolean;
};

/** How each level's value reads where a profile does not say otherwise. */
export const DEFAULT_LEVEL_VALUES = {
  paragraph: { shape: "digits" },
  subsection: { shape: "digits-suffix" },
  letter: { shape: "letters", closers: [")"] },
  point: { shape: "digits" },
  sentence: { shape: "digits-or-words" },
} as const satisfies Record<SubdivisionLevel, LevelValueSpec>;

/**
 * How a section number may be spelled beyond digits and a lower-case letter
 * suffix (`§ 72a`):
 *
 * - `book-colon`: a book before the number, `6:519`.
 * - `slash-capital`: a capital suffix after a slash, `263/A`.
 * - `superscript`: an inserted article's superscript, `385¹`, `385[1]`,
 *   `385^1`. A superscript printed flat (`3851`) cannot be told from a
 *   number, so it is read as the number it shows.
 * - `letter-run`: several letters where units were inserted among inserted
 *   ones, `30da`, `119zfma`.
 */
export type SectionNumberShape =
  "book-colon" | "letter-run" | "slash-capital" | "superscript";

/** A national collection and every spelling a court uses for it. */
export type CollectionSpec = {
  /** The spelling stored in a work identifier. */
  canonical: string;
  /** Every spelling accepted in text, including the canonical one. */
  spellings: readonly string[];
};

/**
 * The citing dates an entry is the default reading for.
 *
 * A recodification reuses a title: `občanský zákoník` defaults to 40/1964 Sb.
 * in a decision dated before 2014 and to 89/2012 Sb. from then. A window is a
 * default, not proof of identity: a later decision may discuss the earlier
 * law, so a consumer lets a citation that names its act (number, year) take
 * precedence over it. Both bounds are half-open ISO dates; an entry without
 * bounds applies at any date where no bounded entry of the same spelling
 * does, and to an undated decision. A consumer should not apply an entry to a
 * decision dated before the year its act was issued.
 */
export type CitedWindow = {
  citedFrom?: string;
  citedUntil?: string;
};

/**
 * The unit an act numbers its provisions by, `section` when an entry leaves
 * it out. A citation in the other unit (`§ 5 Listiny`) does not name it.
 */
type ActUnit = { unit?: SectionUnit };

/** An abbreviation that names one act. Matched case-sensitively. */
export type ActAliasSpec = CitedWindow &
  ActUnit & {
    spellings: readonly string[];
    identifier: WorkIdentifier;
  };

/** A title (or a declined form of one) that names one act. Case-insensitive. */
export type ActTitleSpec = CitedWindow &
  ActUnit & {
    spellings: readonly string[];
    identifier: WorkIdentifier;
  };

/**
 * A noun a short title opens with (`zákon o obětech trestných činů`) and the
 * forms a citing sentence declines it to (`§ 2 zákona o obětech …`). The
 * words after the head keep their form in every case, so a name stored in
 * the nominative is read in any case by declining the head alone.
 */
export type TitleHeadSpec = {
  nominative: string;
  forms: readonly string[];
};

type SuccessionOptions = {
  spellings: readonly string[];
  older: WorkIdentifier;
  /** The day the older act took effect, where later than its year of issue. */
  olderFrom?: string;
  newer: WorkIdentifier;
  /** The day the newer act took effect. */
  on: string;
};

/** The older act's entry: from its own start, where stated, until `on`. */
const olderEntry = ({
  older,
  olderFrom,
  on,
  spellings,
}: SuccessionOptions): ActTitleSpec => ({
  spellings,
  identifier: older,
  ...(olderFrom === undefined ? {} : { citedFrom: olderFrom }),
  citedUntil: on,
});

/**
 * A name two acts bore in turn: the older is the default reading until the
 * newer took effect, the newer from then. A citation that names its act
 * outright (`z roku 1965`, `č. 65/1965 Sb.`) identifies the older one after
 * the switch regardless.
 */
export const succession = (
  options: SuccessionOptions,
): readonly ActTitleSpec[] => [
  olderEntry(options),
  {
    spellings: options.spellings,
    identifier: options.newer,
    citedFrom: options.on,
  },
];

/**
 * A name whose older bearer is the default reading only for decisions dated
 * before the newer act took effect; the newer act carries no window. An
 * undated decision, and every decision after the switch, read the newer act
 * from the text rather than by date. Fits codes replaced long before the case
 * law read (`trestní zákon`: 86/1950 Sb. until 1962, then 140/1961 Sb.) and a
 * name courts only lent the older act informally (`daňový řád`). Use
 * `succession` where later decisions still discuss the older act under the
 * name.
 */
export const priorWindowed = (
  options: SuccessionOptions,
): readonly ActTitleSpec[] => [
  olderEntry(options),
  { spellings: options.spellings, identifier: options.newer },
];

/**
 * How long after an act takes over a name a decision still proves nothing of
 * which act the name means. Courts apply the older act to older facts for
 * years after the change, so a decision younger than this may discuss either.
 */
export const SHARED_NAME_TRANSITION_YEARS = 5;

export type LegalWritingName = {
  spellings: readonly string[];
  /** The newer act. */
  identifier: WorkIdentifier;
  /** The day it took effect. */
  citedFrom: string;
};

export type OneActName = {
  /** One spelling of the alias; its spacing and last period may vary. */
  spelling: string;
  /**
   * `ordinary_word`: also a common noun (`listiny`), so it names the act only
   * where nothing goes on after it.
   */
  kind: "name" | "ordinary_word";
};

/** What tells which bearer of a name shared by two acts a text means. */
export type SharedNameGrammar = {
  /** Words that say the law in force now is meant (`nyní § 12 …`). */
  currentLawWords: readonly string[];
  /** What stands before the page of a cited publication (`s. 12`). */
  pageTerms: readonly string[];
  /**
   * Names courts keep for the older act and legal writing gives to the newer
   * one too. The aliases carry the courts' use; a reader of books takes these
   * first.
   */
  inLegalWriting: readonly LegalWritingName[];
  /**
   * Aliases a book may be linked by when it is about another act: each names
   * one act only, and was read beside provisions in books before it was added.
   */
  ofOneAct: readonly OneActName[];
  /**
   * How a state or a union closes its name in the genitive, or that name
   * itself: after an act's name it says whose act is meant.
   */
  stateGenitives: readonly string[];
  /** How a word begins that says an older wording is meant (`tehdy`). */
  olderLawStems: readonly string[];
};

/** Explicit version language; generic as-amended wording has no entry. */
export type VersionGrammar = {
  dateStatements: readonly {
    prefix: string;
    relation: Extract<
      AppliedProvisionVersion,
      { type: "stated_date" }
    >["relation"];
  }[];
  amendmentPrefixes: readonly string[];
  /**
   * How a word begins that says a provision was changed (`novelizace`,
   * `doplněn`): an act number after it names the act that changed the
   * provision, not the one the provision is in.
   */
  amendmentStems: readonly string[];
  /**
   * Phrases that cite an act as amended to date (`ve znění pozdějších
   * předpisů`); like a date or an amendment, they follow the act's name.
   */
  currentVersionMarkers: readonly string[];
  /** Inflected month spellings, mapped to calendar month numbers. */
  monthNames: Readonly<Record<string, number>>;
};

/**
 * The designators a canonical citation is written with, one per unit and
 * level: the profile's term lists carry every spelling in no order, so the
 * canonical one is named here rather than picked from them.
 */
export type CitationTerms = {
  readonly section: string;
  readonly article: string;
  /** A paragraph in an article, where the profile reads one. */
  readonly paragraph?: string;
  readonly subsection: string;
  readonly letter: string;
  readonly point: string;
};

export type AmendingClauseSpec = {
  /** The words that open the clause. */
  openers: readonly string[];
  /**
   * The nouns an amending act is itself called by (`nowela`): every act named
   * after one is an act it amends, and a citation that names no other is
   * refused.
   */
  amendingActNouns?: readonly string[];
  /**
   * How such a noun tells a time instead: one of `prepositions` right before
   * it, and before the act at most one of `actLinks`. `art. 98 po noweli do
   * k.p.c.` is the code's article after the amendment.
   */
  amendmentTime?: {
    prepositions: readonly string[];
    actLinks: readonly string[];
  };
  /** How a word naming an act begins: what makes it an amendment of one. */
  amendedActStems: readonly string[];
  /**
   * Whether a citation that names an act only inside this clause (`ustawy o
   * zmianie ustawy - Kodeks karny`) is refused; otherwise it is read as that
   * act.
   */
  refusesAmendedAct?: boolean;
};

export type JurisdictionProfile = {
  versionGrammar: VersionGrammar;
  sharedNameGrammar: SharedNameGrammar;
  jurisdiction: ProfiledProvisionJurisdiction;
  /** BCP-47 primary subtag of the language the profile's vocabulary is in. */
  language: string;
  citationTerms: CitationTerms;
  /**
   * The words that put a bare year as a version of the act (`stav k roku
   * 2021`, `ve znění z 2012`). A year after anything else is a number, and a
   * number after the first provision names a further one.
   */
  versionYearLeadIns: readonly string[];
  sectionTerms: readonly SectionTermSpec[];
  subdivisionTerms: readonly SubdivisionTermSpec[];
  /**
   * The order the publisher nests subdivision levels in, shallowest first:
   * every level once. It is the order an anchor names them in. Unless stated,
   * `SUBDIVISION_LEVELS`; a Polish point sits above its letter
   * (`pkt 2 lit. a`, `pint_2-lett_a`).
   */
  subdivisionOrder?: readonly SubdivisionLevel[];
  /** Value spellings per level, over `DEFAULT_LEVEL_VALUES`. */
  levelValues?: Readonly<Partial<Record<SubdivisionLevel, LevelValueSpec>>>;
  /** Section number spellings beyond digits and a suffix; none unless stated. */
  sectionNumberShapes?: readonly SectionNumberShape[];
  /** `,` and `;` are always connectors; these are the word-shaped ones. */
  enumerationConnectors: readonly string[];
  /** Word-shaped range connectors. Dashes are always range connectors. */
  rangeConnectors: readonly string[];
  /** "and following": recorded as an open range, never expanded. */
  andFollowingMarkers: readonly string[];
  collections: readonly CollectionSpec[];
  /**
   * Lowercase or issuer-name phrases that may stand between a provision and
   * the act it belongs to without breaking the pairing. Everything else that
   * is capitalised does break it.
   */
  actLeadIns: readonly string[];
  aliases: readonly ActAliasSpec[];
  titles: readonly ActTitleSpec[];
  /** Heads of short titles, with every declined form including the nominative. */
  titleHeads: readonly TitleHeadSpec[];
  /**
   * How a title states the clause that only amends other acts (`a o změně
   * některých zákonů`). Courts print the name before it.
   */
  amendingClause: AmendingClauseSpec;
  /** Ordinal words a sentence reference uses, mapped to their digit. */
  ordinalWords: Readonly<Record<string, string>>;
  /**
   * Tokens that end in a period without ending a sentence. Without these the
   * segmenter cuts `zákona č. 99/1963 Sb., občanský soudní řád` into pieces and
   * the act never reaches the provision that cites it.
   */
  sentenceAbbreviations: readonly string[];
  /** A two-digit year at or above this is last century (`96` -> 1996). */
  twoDigitYearPivot: number;
  /** No collection has an act older than this; anything earlier is not an act. */
  earliestYear: number;
  /** How far past a provision the act it belongs to may sit, in characters. */
  maxActGapChars: number;
  /**
   * The publisher's anchor scheme a provision path renders in, so a profile
   * cannot mint a segment its publisher's scheme would read otherwise.
   */
  anchor: ListedAnchorScheme;
};

/** How a profile spells one level's value. */
export const levelValueOf = (
  profile: Pick<JurisdictionProfile, "levelValues">,
  level: SubdivisionLevel,
): LevelValueSpec =>
  profile.levelValues?.[level] ?? DEFAULT_LEVEL_VALUES[level];

/** The order a profile's publisher nests subdivision levels in. */
export const subdivisionOrderOf = (
  profile: Pick<JurisdictionProfile, "subdivisionOrder">,
): readonly SubdivisionLevel[] =>
  profile.subdivisionOrder ?? SUBDIVISION_LEVELS;

/**
 * The key two spellings share when a reader cannot tell them apart: readers
 * match a term case-insensitively with its final period optional, and look
 * a section term up ASCII-folded, so `čl.`, `cl.` and `ČL` are one spelling.
 */
/**
 * A spelling as a reader matches it: folded to ASCII, lower case, without a
 * final period. Two spellings with one key are one term.
 */
const spellingKey = (text: string) =>
  foldToAscii(normalizeUnicode(text.trim(), "NFC"))
    .toLowerCase()
    .replace(/\.$/u, "");

/**
 * Every list of spellings a reader compiles into a pattern or matches text
 * against, by name. Exported for the test that walks a profile's strings, so
 * a new list cannot be left out of the blank check.
 */
export const spellingLists = (
  profile: JurisdictionProfile,
): Readonly<Record<string, readonly string[]>> => ({
  sectionTerms: profile.sectionTerms.map(({ text }) => text),
  subdivisionTerms: profile.subdivisionTerms.map(({ text }) => text),
  enumerationConnectors: profile.enumerationConnectors,
  rangeConnectors: profile.rangeConnectors,
  andFollowingMarkers: profile.andFollowingMarkers,
  versionYearLeadIns: profile.versionYearLeadIns,
  actLeadIns: profile.actLeadIns,
  collections: profile.collections.flatMap(({ spellings }) => spellings),
  aliases: profile.aliases.flatMap(({ spellings }) => spellings),
  titles: profile.titles.flatMap(({ spellings }) => spellings),
  titleHeads: profile.titleHeads.flatMap(({ forms }) => forms),
  currentVersionMarkers: profile.versionGrammar.currentVersionMarkers,
  amendmentPrefixes: profile.versionGrammar.amendmentPrefixes,
  amendmentStems: profile.versionGrammar.amendmentStems,
  currentLawWords: profile.sharedNameGrammar.currentLawWords,
  pageTerms: profile.sharedNameGrammar.pageTerms,
  inLegalWriting: profile.sharedNameGrammar.inLegalWriting.flatMap(
    ({ spellings }) => spellings,
  ),
  ofOneAct: profile.sharedNameGrammar.ofOneAct.map(({ spelling }) => spelling),
  stateGenitives: profile.sharedNameGrammar.stateGenitives,
  olderLawStems: profile.sharedNameGrammar.olderLawStems,
  dateStatements: profile.versionGrammar.dateStatements.map(
    ({ prefix }) => prefix,
  ),
  amendingClauseOpeners: profile.amendingClause.openers,
  amendingActNouns: profile.amendingClause.amendingActNouns ?? [],
  amendmentTimePrepositions:
    profile.amendingClause.amendmentTime?.prepositions ?? [],
  amendmentTimeActLinks: profile.amendingClause.amendmentTime?.actLinks ?? [],
  amendedActStems: profile.amendingClause.amendedActStems,
  monthNames: Object.keys(profile.versionGrammar.monthNames),
  ordinalWords: Object.keys(profile.ordinalWords),
  citationTerms: Object.values(profile.citationTerms),
  sentenceAbbreviations: profile.sentenceAbbreviations,
  levelValueClosers: Object.values(profile.levelValues ?? {}).flatMap(
    (spec) => spec.closers ?? [],
  ),
  // An opening mark may be empty (a closer the value must carry); a closing
  // mark may not.
  levelValueWrapperCloses: Object.values(profile.levelValues ?? {}).flatMap(
    (spec) => (spec.wrappers ?? []).map(([, close]) => close),
  ),
});

/**
 * The lists that hold a blank entry: it would compile to an empty branch,
 * which matches everywhere. Part of `provisionProfileProblems`.
 */
export const blankSpellingProblems = (
  profile: JurisdictionProfile,
): readonly string[] =>
  Object.entries(spellingLists(profile)).flatMap(([list, spellings]) =>
    spellings.some((spelling) => spelling.trim() === "")
      ? [`${list}: a blank spelling`]
      : [],
  );

/**
 * Separators of the designator parts the profile reads, where they could
 * make two designators one anchor or an anchor unreadable: each must be one
 * mark (no letter or digit), distinct from the others and from the scheme's
 * segment separator. A plain letter suffix (`72a`) needs none. They shape
 * anchors only; a printed citation uses the profile's own forms.
 */
const designatorProblems = (profile: JurisdictionProfile): string[] => {
  const shapes = new Set(profile.sectionNumberShapes);
  const scheme = profile.anchor;
  const separators = statuteSectionDesignatorOf(scheme);
  const used = [
    ...(shapes.has("book-colon")
      ? [["bookSeparator", separators.bookSeparator] as const]
      : []),
    ...(shapes.has("slash-capital")
      ? [["suffixSeparator", separators.suffixSeparator] as const]
      : []),
    ...(shapes.has("superscript")
      ? [["superscriptSeparator", separators.superscriptSeparator] as const]
      : []),
  ];
  const problems: string[] = [];
  for (const [name, separator] of used) {
    if (separator.length !== 1 || /[\p{L}\p{N}]/u.test(separator)) {
      problems.push(`anchor: ${name} must be a single mark`);
    }
    if (
      separator !== "" &&
      // The kind separator may recur inside a value (`arti_385_1`): the
      // kind's prefix is cut off before the value is read.
      (separator.includes(scheme.segmentSeparator) ||
        scheme.segmentSeparator.includes(separator))
    ) {
      problems.push(`anchor: ${name} meets the scheme's segment separator`);
    }
  }
  if (new Set(used.map(([, separator]) => separator)).size !== used.length) {
    problems.push("anchor: two designator separators are the same");
  }
  if (
    provisionNumberingOf(scheme) !== "raised" &&
    SUBDIVISION_LEVELS.some(
      (level) =>
        levelValueOf(profile, level).shape === "digits-raised-letter-run",
    )
  ) {
    problems.push("levelValues: a raised index the anchor scheme cannot spell");
  }
  return problems;
};

/**
 * Whether `mark` occurs in `stem` where it could close a value: at its
 * start, or after a letter or a digit.
 */
const closesInside = (stem: string, mark: string): boolean => {
  for (
    let at = stem.indexOf(mark);
    at !== -1;
    at = stem.indexOf(mark, at + 1)
  ) {
    // The whole code point before the mark: a letter outside the basic
    // plane is two UTF-16 units, and its low half alone is no letter.
    const before = Array.from(stem.slice(0, at)).at(-1) ?? "";
    if (at === 0 || /[\p{L}\p{N}]/u.test(before)) {
      return true;
    }
  }
  return false;
};

/** The level values that may be a single letter. */
const LETTER_VALUE_SHAPES = {
  digits: false,
  "digits-suffix": false,
  "digits-raised-letter-run": false,
  letters: true,
  "letters-or-digits": true,
  "digits-or-words": true,
} as const satisfies Record<LevelValueShape, boolean>;

/** What separates provisions in a list or a range, whatever the profile says. */
const LIST_SEPARATORS = [",", ";", "-", "–", "—"] as const;

/**
 * Level values whose marks a reader could misread, each refused at load:
 *
 * - optional closers and required wrappers on one level (whether a mark is
 *   required would be undecided), or a level stating wrappers it leaves empty;
 * - a mark with a letter, a digit or a space: it could begin or end a value
 *   (`(1` before `2` reads `12` as `2`);
 * - an opening mark that begins another opening mark of the level: which
 *   pair a text opens would depend on the text after it;
 * - a mark that begins a term, a connector or an and-following marker, or
 *   holds a list separator: a printed list or range would read differently;
 * - a slash opening a value that may be a letter, where a section number that
 *   follows its term may carry a letter after a slash (`§ 1 /a)` reads as
 *   section `1/A`);
 * - one wrapper on two levels where a level has no term to tell them apart.
 */
const wrapperProblems = (profile: JurisdictionProfile): string[] => {
  const termTexts = [
    ...profile.sectionTerms.map(({ text }) => text),
    ...profile.subdivisionTerms.map(({ text }) => text),
  ];
  const termCount = termTexts.length;
  const words = [
    ...termTexts,
    ...profile.enumerationConnectors,
    ...profile.rangeConnectors,
    ...profile.andFollowingMarkers,
  ];
  // Keyed by name: the level values' record keys are plain strings.
  const levelsWithTerms = new Set<string>(
    profile.subdivisionTerms.map(({ level }) => level),
  );
  const levels = Object.entries(profile.levelValues ?? {});
  const slashSuffix =
    new Set(profile.sectionNumberShapes).has("slash-capital") &&
    profile.sectionTerms.some(({ position }) => position !== "after-value");
  const problems = levels.flatMap(([level, spec]) => {
    const wrappers = spec.wrappers;
    if (wrappers === undefined) {
      return [];
    }
    const marks = wrappers
      .flatMap(([open, close]) => [open, close])
      .filter((mark) => mark !== "");
    const opens = wrappers.flatMap(([open]) => (open === "" ? [] : [open]));
    return [
      ...(spec.closers === undefined
        ? []
        : [`levelValues: ${level} states both closers and wrappers`]),
      ...(wrappers.length === 0
        ? [`levelValues: ${level} states no wrapper`]
        : []),
      ...(wrappers.some(([open]) => open !== "" && open.trim() === "")
        ? [`levelValues: ${level} has a wrapper opening with spaces only`]
        : []),
      ...(marks.some((mark) => /[\p{L}\p{N}\s]/u.test(mark))
        ? [
            `levelValues: ${level} has a wrapper mark with a letter, a digit or a space`,
          ]
        : []),
      ...(opens.some((open) =>
        opens.some((other) => other !== open && other.startsWith(open)),
      )
        ? [`levelValues: ${level} has a wrapper opening that begins another`]
        : []),
      ...(slashSuffix &&
      LETTER_VALUE_SHAPES[spec.shape] &&
      opens.some((open) => open.startsWith("/"))
        ? [
            `levelValues: ${level} opens a letter with the slash of a section suffix`,
          ]
        : []),
      ...marks.flatMap((mark) => {
        const met = [
          ...words.filter((word) => word.startsWith(mark)),
          ...LIST_SEPARATORS.filter((separator) => mark.includes(separator)),
        ];
        return met.length === 0
          ? []
          : [
              `levelValues: ${level} has a wrapper mark "${mark}" that meets "${met.join('", "')}"`,
            ];
      }),
    ];
  });
  // Marks and terms are matched in the reader's normal form: one it would
  // change could never match what it reads.
  const changedByNormalising = (text: string) =>
    normalizeUnicode(text, "NFC") !== text;
  for (const [level, spec] of levels) {
    const marks = [
      ...(spec.wrappers ?? []).flatMap(([open, close]) => [open, close]),
      ...(spec.closers ?? []),
    ].filter((mark) => mark !== "");
    if (marks.some(changedByNormalising)) {
      problems.push(
        `levelValues: ${level} has a mark the reader's normalisation changes`,
      );
    }
    // A mark inside a term could close a value read from the term itself
    // (`a) pont)`), but only where what comes before it could end a value:
    // a letter or a digit, or the text before the term. A mark after a
    // sign no value holds (`§.-a`) closes nothing. A term's own final
    // period is the reader's optional period, never part of a value.
    for (const term of words.slice(0, termCount)) {
      const stem = term.endsWith(".") ? term.slice(0, -1) : term;
      const held = marks.filter((mark) => closesInside(stem, mark));
      if (held.length > 0) {
        problems.push(
          `levelValues: the term "${term}" holds ${level}'s mark "${held.join('", "')}"`,
        );
      }
    }
  }
  // A subdivision term that begins one of another level is read in its
  // place (`pont` inside `pont)`): the reader takes the first term that
  // matches, whatever follows it.
  for (const term of profile.subdivisionTerms) {
    for (const other of profile.subdivisionTerms) {
      if (
        other.level !== term.level &&
        other.text.length > term.text.length &&
        other.text.toLowerCase().startsWith(term.text.toLowerCase())
      ) {
        problems.push(
          `subdivisionTerms: "${term.text}" (${term.level}) begins "${other.text}" (${other.level})`,
        );
      }
    }
  }
  const changedTerms = words.slice(0, termCount).filter(changedByNormalising);
  if (changedTerms.length > 0) {
    problems.push(
      `terms: "${changedTerms.join('", "')}" change under the reader's normalisation`,
    );
  }
  // One wrapper on two levels: only terms tell their values apart.
  for (const [index, [level, spec]] of levels.entries()) {
    for (const [otherLevel, otherSpec] of levels.slice(index + 1)) {
      const shared = (spec.wrappers ?? []).some(([open, close]) =>
        (otherSpec.wrappers ?? []).some(
          ([otherOpen, otherClose]) =>
            otherOpen === open && otherClose === close,
        ),
      );
      if (
        shared &&
        !(levelsWithTerms.has(level) && levelsWithTerms.has(otherLevel))
      ) {
        problems.push(
          `levelValues: ${level} and ${otherLevel} share a wrapper no term tells apart`,
        );
      }
    }
  }
  return problems;
};

/**
 * Whether a reader compiled from the term `text` reads the spelling
 * `printed`: the same letters in any case, or the term without the final
 * period it may drop (`odst.` reads `odst`). A term without a period never
 * reads one.
 */
export const termReads = (text: string, printed: string): boolean => {
  const term = text.toLowerCase();
  const spelling = printed.toLowerCase();
  return (
    term === spelling || (term.endsWith(".") && term.slice(0, -1) === spelling)
  );
};

/**
 * Citation terms a printed citation could not be read back with: one the
 * profile reads no unit or level by. Checked only where the profile reads
 * that unit or level at all.
 */
const citationTermProblems = (profile: JurisdictionProfile): string[] => {
  const terms = profile.citationTerms;
  const printed: readonly (readonly [
    string,
    string | undefined,
    readonly { text: string }[],
  ])[] = [
    [
      "section",
      terms.section,
      profile.sectionTerms.filter(({ unit }) => unit === "section"),
    ],
    [
      "article",
      terms.article,
      profile.sectionTerms.filter(({ unit }) => unit === "article"),
    ],
    [
      "paragraph",
      terms.paragraph,
      profile.subdivisionTerms.filter(({ level }) => level === "paragraph"),
    ],
    [
      "subsection",
      terms.subsection,
      profile.subdivisionTerms.filter(({ level }) => level === "subsection"),
    ],
    [
      "letter",
      terms.letter,
      profile.subdivisionTerms.filter(({ level }) => level === "letter"),
    ],
    [
      "point",
      terms.point,
      profile.subdivisionTerms.filter(({ level }) => level === "point"),
    ],
  ];
  return printed.flatMap(([name, text, read]) =>
    text === undefined ||
    read.length === 0 ||
    read.some((term) => termReads(term.text, text))
      ? []
      : [
          `citationTerms: the ${name} term "${text}" is not one the profile reads`,
        ],
  );
};

/** Spellings one reader cannot tell apart but the profile gives two meanings. */
const termProblems = <Term extends { text: string }>(
  list: string,
  terms: readonly Term[],
  meaning: (term: Term) => string,
): string[] => {
  const problems: string[] = [];
  const seen = new Map<string, string>();
  for (const term of terms) {
    const key = spellingKey(term.text);
    if (key === "") {
      continue;
    }
    const earlier = seen.get(key);
    if (earlier !== undefined && earlier !== meaning(term)) {
      problems.push(
        `${list}: "${term.text}" means both ${earlier} and ${meaning(term)}`,
      );
    }
    seen.set(key, meaning(term));
  }
  return problems;
};

/**
 * What makes a profile unreadable, or nothing: a reader built from it must
 * fail at load rather than read citations wrongly.
 *
 * - The order names every subdivision level exactly once, so no level drops
 *   out of an anchor and none is named twice.
 * - A section term opens every citation, so there is at least one.
 * - No spelling is blank or means two things within one term list.
 * - The anchor scheme gives every level a kind of its own, so a segment
 *   reads back as one level.
 */
export const provisionProfileProblems = (
  profile: JurisdictionProfile,
): readonly string[] => {
  const problems: string[] = [...blankSpellingProblems(profile)];
  const order = subdivisionOrderOf(profile);
  const missing = SUBDIVISION_LEVELS.filter((level) => !order.includes(level));
  if (missing.length > 0) {
    problems.push(`subdivisionOrder: missing ${missing.join(", ")}`);
  }
  if (new Set(order).size !== order.length) {
    problems.push("subdivisionOrder: a level is named twice");
  }
  if (profile.sectionTerms.length === 0) {
    problems.push("sectionTerms: none");
  }
  pushEach(problems, [
    ...termProblems("sectionTerms", profile.sectionTerms, ({ unit }) => unit),
    ...termProblems(
      "subdivisionTerms",
      profile.subdivisionTerms,
      ({ level }) => level,
    ),
  ]);
  const { kinds } = profile.anchor;
  for (const term of profile.subdivisionTerms) {
    if (term.level === "paragraph" && kinds.paragraph === undefined) {
      problems.push(
        `subdivisionTerms: "${term.text}" names a paragraph the anchor scheme has no kind for`,
      );
    }
    // A paragraph is a `§` inside an article: read anywhere else, a
    // section's own `§` (`§ 2 § 3`) would be taken for one.
    if (term.level === "paragraph" && term.after?.join(",") !== "article") {
      problems.push(
        `subdivisionTerms: "${term.text}" names a paragraph read other than straight after an article`,
      );
    }
    if (term.after?.length === 0) {
      problems.push(`subdivisionTerms: "${term.text}" follows no unit`);
    }
  }
  pushEach(problems, [
    ...designatorProblems(profile),
    ...wrapperProblems(profile),
    ...citationTermProblems(profile),
  ]);
  const levelKinds = ANCHORED_SUBDIVISION_LEVELS.flatMap((level) => {
    const kind = kinds[level];
    return kind === undefined ? [] : [kind];
  });
  if (new Set(levelKinds).size !== levelKinds.length) {
    problems.push("anchor: two subdivision levels share a kind");
  }
  // A paragraph is read only after an article, never at the head of a
  // path, so it may share the kind a top-level section is filed under
  // (`para_14`, `arti_98-para_1`); every other level may not.
  const unitKinds = new Set(SECTION_UNITS.map((unit) => kinds[unit]));
  const headlessKinds = ANCHORED_SUBDIVISION_LEVELS.flatMap((level) => {
    const kind = kinds[level];
    return level === "paragraph" || kind === undefined ? [] : [kind];
  });
  if (headlessKinds.some((kind) => unitKinds.has(kind))) {
    problems.push("anchor: a subdivision level shares a section unit's kind");
  }
  return problems;
};

/** A type every part of which is read-only; a pattern stays a pattern. */
export type DeepReadonly<T> = T extends RegExp
  ? T
  : // A tuple stays a tuple (a wrapper's `[open, close]`).
    T extends readonly [unknown, ...unknown[]]
    ? { readonly [Index in keyof T]: DeepReadonly<T[Index]> }
    : T extends readonly (infer Item)[]
      ? readonly DeepReadonly<Item>[]
      : T extends object
        ? { readonly [Key in keyof T]: DeepReadonly<T[Key]> }
        : T;

/** The profiles `readableProfile` made, by identity. */
const READABLE = new WeakSet<object>();

/**
 * Where a value is not plain data: an accessor, a function, or an object
 * other than a plain object, an array or a pattern. Null where it is.
 */
const notPlainData = (value: unknown, path: string): string | null => {
  if (typeof value === "function") {
    return `${path} is a function`;
  }
  if (value instanceof RegExp) {
    // A global or sticky pattern keeps state between reads.
    return value.global || value.sticky
      ? `${path} is a stateful pattern`
      : null;
  }
  if (typeof value !== "object" || value === null) {
    return null;
  }
  const prototype: unknown = Object.getPrototypeOf(value);
  if (
    !Array.isArray(value) &&
    prototype !== Object.prototype &&
    prototype !== null
  ) {
    return `${path} is not a plain object`;
  }
  for (const [key, descriptor] of Object.entries(
    Object.getOwnPropertyDescriptors(value),
  )) {
    if (!("value" in descriptor)) {
      return `${path}.${key} is an accessor`;
    }
    const inner = notPlainData(descriptor.value, `${path}.${key}`);
    if (inner !== null) {
      return inner;
    }
  }
  return null;
};

/** Freeze every object, array and pattern of a fresh copy. */
const deepFreeze = (value: unknown): void => {
  if (typeof value !== "object" || value === null) {
    return;
  }
  Object.freeze(value);
  for (const child of Object.values(value)) {
    deepFreeze(child);
  }
};

const readableProfileSchema = v.pipe(
  v.custom<DeepReadonly<JurisdictionProfile>>(
    (input) =>
      typeof input === "object" && input !== null && READABLE.has(input),
  ),
  v.brand("ReadableProfile"),
);

/**
 * A profile `readableProfile` made. The check is a runtime fact: any other
 * object, a spread of a checked profile included, is one it did not make,
 * and readers that take this type refuse it.
 */
export type ReadableProfile = v.InferOutput<typeof readableProfileSchema>;

/** Whether `profile` is one `readableProfile` checked: one identity lookup. */
export const isReadableProfile = (profile: object): boolean =>
  READABLE.has(profile);

/**
 * A checked copy of the profile: its own plain data, deep-frozen and
 * recorded, so nothing a caller holds is the object readers accept and
 * nothing a caller does later changes it. Panics naming every problem, or
 * where the profile is not plain data (an accessor, a function, a class
 * instance). A profile this made is returned as it is.
 */
export const readableProfile = (
  profile: JurisdictionProfile,
): ReadableProfile => {
  if (READABLE.has(profile)) {
    return v.parse(readableProfileSchema, profile);
  }
  const shape = notPlainData(profile, "profile");
  if (shape !== null) {
    return panic(
      // The rejected object is not read again: an accessor may throw.
      `A provision profile is not plain data: ${shape}`,
    );
  }
  // The order a profile leaves to the default is fixed into the copy, so
  // the copy alone says how it reads.
  const copy = {
    ...structuredClone(profile),
    subdivisionOrder: [...subdivisionOrderOf(profile)],
  };
  const problems = provisionProfileProblems(copy);
  if (problems.length > 0) {
    return panic(
      `Provision profile ${profile.jurisdiction} is unreadable: ${problems.join("; ")}`,
    );
  }
  deepFreeze(copy);
  READABLE.add(copy);
  return v.parse(readableProfileSchema, copy);
};
