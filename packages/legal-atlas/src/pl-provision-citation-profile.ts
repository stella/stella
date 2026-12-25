/**
 * Poland: Dziennik Ustaw, Sejm ELI anchors.
 *
 * An article (`art.`) is the top unit of a statute and a code; a code divides
 * an article into paragraphs (`art. 98 § 1`), any other statute into passages
 * (`art. 25 ust. 1`). A regulation's top unit is the paragraph itself
 * (`§ 14 ust. 3`), so `§` opens a section everywhere except straight after an
 * article's number. A point sits above a letter (`pkt 2 lit. a`).
 *
 * An inserted article carries a raised index (`art. 385¹`). A footnote call
 * beside a number carries a raised bracket (`art. 54²⁾` is article 54), which
 * the reader drops; an index printed flat (`art. 3851`) cannot be told from a
 * number and is read as printed.
 *
 * An act is identified by its position in the gazette of its year
 * (`Dz. U. z 1964 r. Nr 16, poz. 93`): the position is the identifier's
 * number, never the issue (`Nr 16`).
 */

import {
  POLISH_CODES,
  POLISH_GAZETTES,
} from "@stll/api-contract/statute-identity";
import { PL_SEJM_ANCHORS } from "@stll/legal-ast/statute-anchor-scheme";

import { succession } from "./provision-citation-profile";
import type {
  ActTitleSpec,
  JurisdictionProfile,
  WorkIdentifier,
} from "./provision-citation-profile";

const JOURNAL_OF_LAWS = POLISH_GAZETTES.DU.abbreviation;

const dzu = (position: number, year: number): WorkIdentifier => ({
  number: position,
  year,
  collection: JOURNAL_OF_LAWS,
});

/** An act numbered by articles, and what courts call it. */
type NamedAct = {
  identifier: WorkIdentifier;
  abbreviations: readonly string[];
  titles: readonly string[];
  /**
   * The day the act took its name over from an earlier act. Without `older`
   * the earlier bearer is not listed, and a citation from before that day
   * names no act.
   */
  since?: { on: string; older?: WorkIdentifier };
};

/** `kpc` as courts print it: `k.p.c.`, `k. p. c.`, `kpc`. */
const spelledInitials = (initials: string): readonly string[] => {
  const letters = Array.from(initials, (letter) => `${letter}.`);
  return [letters.join(""), letters.join(" "), initials];
};

const codeNames = ({
  act: { position, year },
  initials,
  names,
}: (typeof POLISH_CODES)[keyof typeof POLISH_CODES]): NamedAct => ({
  identifier: dzu(position, year),
  abbreviations: initials === null ? [] : spelledInitials(initials),
  titles: names,
});

/** The day the acts introducing the 1997 criminal codes repealed the 1969 ones. */
const CRIMINAL_RECODIFICATION = "1998-09-01";

const INTRODUCING_HEADS = [
  "przepisy wprowadzające",
  "przepisów wprowadzających",
  "przepisach wprowadzających",
  "przep. wprow.",
] as const;

/**
 * The act that introduced a code names the code in its own title. It is
 * listed so that its provisions are never read as the code's.
 */
const introducing = (
  { abbreviations, titles, since }: NamedAct,
  identifier: WorkIdentifier,
): NamedAct => ({
  identifier,
  abbreviations: [],
  titles: INTRODUCING_HEADS.flatMap((head) =>
    [...titles, ...abbreviations].map((name) => `${head} ${name}`),
  ),
  // The act that introduced the earlier code is not listed.
  ...(since === undefined ? {} : { since: { on: since.on } }),
});

const CONSTITUTION: NamedAct = {
  ...codeNames(POLISH_CODES.constitution),
  titles: [
    ...POLISH_CODES.constitution.names,
    "Konstytucja",
    "Konstytucji",
    "Konstytucję",
    "Konstytucją",
  ],
  since: { on: "1997-10-17" },
};

const CIVIL_CODE = codeNames(POLISH_CODES.civilCode);
const CIVIL_PROCEDURE = codeNames(POLISH_CODES.civilProcedure);
const FAMILY_CODE = codeNames(POLISH_CODES.familyCode);
const LABOUR_CODE = codeNames(POLISH_CODES.labourCode);

const CRIMINAL_CODE: NamedAct = {
  ...codeNames(POLISH_CODES.criminalCode),
  since: { on: CRIMINAL_RECODIFICATION, older: dzu(94, 1969) },
};

const CRIMINAL_PROCEDURE: NamedAct = {
  ...codeNames(POLISH_CODES.criminalProcedure),
  since: { on: CRIMINAL_RECODIFICATION, older: dzu(96, 1969) },
};

const PENALTY_ENFORCEMENT_CODE: NamedAct = {
  identifier: dzu(557, 1997),
  abbreviations: spelledInitials("kkw"),
  titles: ["Kodeks karny wykonawczy", "Kodeksu karnego wykonawczego"],
  since: { on: CRIMINAL_RECODIFICATION, older: dzu(98, 1969) },
};

const FISCAL_CRIMINAL_CODE: NamedAct = {
  identifier: dzu(930, 1999),
  abbreviations: spelledInitials("kks"),
  titles: ["Kodeks karny skarbowy", "Kodeksu karnego skarbowego"],
};

const PETTY_OFFENCES_CODE: NamedAct = {
  identifier: dzu(114, 1971),
  // Without periods `kw` is also a square metre (`m kw.`).
  abbreviations: ["k.w.", "k. w."],
  titles: ["Kodeks wykroczeń", "Kodeksu wykroczeń"],
};

const PETTY_OFFENCES_PROCEDURE: NamedAct = {
  identifier: dzu(1148, 2001),
  abbreviations: [...spelledInitials("kpw"), ...spelledInitials("kpsw")],
  titles: [
    "Kodeks postępowania w sprawach o wykroczenia",
    "Kodeksu postępowania w sprawach o wykroczenia",
  ],
  since: { on: "2001-10-17", older: dzu(116, 1971) },
};

const ARTICLE_ACTS: readonly NamedAct[] = [
  CONSTITUTION,
  CIVIL_CODE,
  introducing(CIVIL_CODE, dzu(94, 1964)),
  CIVIL_PROCEDURE,
  introducing(CIVIL_PROCEDURE, dzu(297, 1964)),
  FAMILY_CODE,
  introducing(FAMILY_CODE, dzu(60, 1964)),
  LABOUR_CODE,
  introducing(LABOUR_CODE, dzu(142, 1974)),
  codeNames(POLISH_CODES.administrativeProcedure),
  codeNames(POLISH_CODES.commercialCompanies),
  CRIMINAL_CODE,
  introducing(CRIMINAL_CODE, dzu(554, 1997)),
  CRIMINAL_PROCEDURE,
  introducing(CRIMINAL_PROCEDURE, dzu(556, 1997)),
  PENALTY_ENFORCEMENT_CODE,
  FISCAL_CRIMINAL_CODE,
  introducing(FISCAL_CRIMINAL_CODE, dzu(931, 1999)),
  PETTY_OFFENCES_CODE,
  introducing(PETTY_OFFENCES_CODE, dzu(115, 1971)),
  PETTY_OFFENCES_PROCEDURE,
  introducing(PETTY_OFFENCES_PROCEDURE, dzu(1149, 2001)),
  {
    identifier: dzu(926, 1997),
    abbreviations: ["o.p.", "o. p."],
    titles: ["Ordynacja podatkowa", "Ordynacji podatkowej"],
  },
  {
    identifier: dzu(1270, 2002),
    abbreviations: spelledInitials("ppsa"),
    titles: [
      "Prawo o postępowaniu przed sądami administracyjnymi",
      "Prawa o postępowaniu przed sądami administracyjnymi",
    ],
  },
];

const readings = (
  { identifier, since }: NamedAct,
  spellings: readonly string[],
): readonly ActTitleSpec[] => {
  if (since === undefined) {
    return [{ spellings, identifier }];
  }
  const { older, on } = since;
  return older === undefined
    ? [{ spellings, identifier, citedFrom: on }]
    : succession({ spellings, older, newer: identifier, on });
};

/** One spelling list of every act above, as entries of an article act. */
const articleEntries = (
  list: "abbreviations" | "titles",
): readonly ActTitleSpec[] =>
  ARTICLE_ACTS.filter((act) => act[list].length > 0)
    .flatMap((act) => readings(act, act[list]))
    .map((entry) => ({ ...entry, unit: "article" }));

const PARAGRAPH_SPELLINGS = [
  "§",
  "par.",
  "paragraf",
  "paragrafu",
  "paragrafie",
] as const;

export const PL_PROFILE = {
  jurisdiction: "POL",
  language: "pl",
  citationTerms: {
    section: "§",
    article: "art.",
    paragraph: "§",
    subsection: "ust.",
    letter: "lit.",
    point: "pkt",
  },
  versionYearLeadIns: [
    "roku",
    "r.",
    // The preposition is no letter: `lit. a o.p., w roku 2020`.
    "w roku",
    "w r.",
    "od roku",
    "od r.",
    "do roku",
    "do r.",
    "po roku",
    "po r.",
    "w brzmieniu",
    "według stanu na",
    "stan na",
    "z",
  ],
  sharedNameGrammar: {
    currentLawWords: ["obecnie", "aktualnie", "teraz", "dziś"],
    pageTerms: ["s.", "str."],
    inLegalWriting: [],
    ofOneAct: [],
    stateGenitives: [
      "republiki",
      "unii",
      "królestwa",
      "federacji",
      "konfederacji",
      "Czech",
      "Słowacji",
      "Niemiec",
      "Austrii",
      "Ukrainy",
      "Litwy",
      "Węgier",
      "Francji",
      "Szwajcarii",
    ],
    olderLawStems: [
      "wówczas",
      "uprzedni",
      "poprzedni",
      "ówczesn",
      "pierwotn",
      "w brzmieniu do",
      "w brzmieniu sprzed",
      "w brzmieniu obowiązującym do",
      "w brzmieniu obowiązującym przed",
      // The bare stem would also be read in "dotychczasowe orzecznictwo".
      "dotychczasowe brzmienie",
      "dotychczasowego brzmienia",
      "dotychczasowym brzmieniu",
      "przed nowelizacj",
      "sprzed nowelizacji",
      "przed wejściem w życie",
      // The bare stem would also be read in "uchylony wyrok".
      "uchylony przepis",
      "uchylonego przepisu",
      "uchylonym przepisie",
      "po uchyleniu przepisu",
    ],
  },
  versionGrammar: {
    // The shared date reader asks for a period after the day, which Polish
    // prints only in a numeric date (`31.12.2015`, but `31 grudnia 2015`).
    dateStatements: [
      { prefix: "w brzmieniu obowiązującym do", relation: "until" },
      { prefix: "w brzmieniu obowiązującym do dnia", relation: "until" },
      { prefix: "w brzmieniu obowiązującym od", relation: "from" },
      { prefix: "w brzmieniu obowiązującym od dnia", relation: "from" },
      { prefix: "w brzmieniu obowiązującym w dniu", relation: "on" },
      { prefix: "w brzmieniu obowiązującym na dzień", relation: "on" },
      { prefix: "według stanu prawnego na", relation: "on" },
      { prefix: "według stanu prawnego na dzień", relation: "on" },
      { prefix: "według stanu na", relation: "on" },
      { prefix: "według stanu na dzień", relation: "on" },
    ],
    amendmentPrefixes: ["w brzmieniu nadanym ustawą"],
    amendmentStems: ["nowel", "zmienion", "dodan", "uchylon", "nadan"],
    currentVersionMarkers: [
      "z późniejszymi zmianami",
      "z późn. zm.",
      "ze zmianami",
      "ze zm.",
    ],
    monthNames: {
      stycznia: 1,
      lutego: 2,
      marca: 3,
      kwietnia: 4,
      maja: 5,
      czerwca: 6,
      lipca: 7,
      sierpnia: 8,
      września: 9,
      października: 10,
      listopada: 11,
      grudnia: 12,
    },
  },

  sectionTerms: [
    { text: "art.", unit: "article" },
    { text: "artykuł", unit: "article" },
    { text: "artykułu", unit: "article" },
    { text: "artykułem", unit: "article" },
    { text: "artykule", unit: "article" },
    { text: "artykuły", unit: "article" },
    { text: "artykułów", unit: "article" },
    { text: "§§", unit: "section" },
    ...PARAGRAPH_SPELLINGS.map((text) => ({ text, unit: "section" as const })),
  ],

  subdivisionTerms: [
    ...PARAGRAPH_SPELLINGS.map((text) => ({
      text,
      level: "paragraph" as const,
      after: ["article"] as const,
    })),
    { text: "ust.", level: "subsection" },
    { text: "ustęp", level: "subsection" },
    { text: "ustępu", level: "subsection" },
    { text: "ustępie", level: "subsection" },
    { text: "ustępy", level: "subsection" },
    { text: "ustępów", level: "subsection" },
    { text: "pkt.", level: "point" },
    { text: "punkt", level: "point" },
    { text: "punktu", level: "point" },
    { text: "punkcie", level: "point" },
    { text: "punktem", level: "point" },
    { text: "punkty", level: "point" },
    { text: "punktów", level: "point" },
    { text: "lit.", level: "letter" },
    { text: "litera", level: "letter" },
    { text: "litery", level: "letter" },
    { text: "literze", level: "letter" },
    { text: "zd.", level: "sentence" },
    { text: "zdanie", level: "sentence" },
    { text: "zdania", level: "sentence" },
    { text: "zdaniu", level: "sentence" },
  ],

  subdivisionOrder: ["paragraph", "subsection", "point", "letter", "sentence"],
  // Any numbered unit may be an inserted one: `§ 1a`, `ust. 5aa`, `§ 1¹`.
  levelValues: {
    paragraph: { shape: "digits-raised-letter-run" },
    subsection: { shape: "digits-raised-letter-run" },
    // `lit. aa` is an item beside `lit. a`, never a spelling of its point.
    letter: { shape: "letters", closers: [")"], refusesUnread: true },
    point: { shape: "digits-raised-letter-run" },
  },
  sectionNumberShapes: ["letter-run", "superscript"],

  enumerationConnectors: ["i", "oraz", "lub", "albo", "bądź", "a także"],
  // `do` is left out: `art. 178a § 1 … do 2 lat` is a penalty, not a range.
  rangeConnectors: [],
  andFollowingMarkers: ["i nast.", "i następne", "i następnych"],

  collections: [
    { canonical: JOURNAL_OF_LAWS, spellings: [JOURNAL_OF_LAWS, "Dz.U."] },
  ],

  actLeadIns: ["ustawy", "ustawa", "rozporządzenia", "rozporządzenie"],

  aliases: articleEntries("abbreviations"),
  titles: [
    ...articleEntries("titles"),
    {
      spellings: [
        "Regulamin urzędowania sądów powszechnych",
        "Regulaminu urzędowania sądów powszechnych",
      ],
      identifier: dzu(1141, 2019),
      citedFrom: "2019-06-21",
    },
  ],

  // Only heads whose following words keep their form (`ustawy o …`): in
  // `Kodeksu cywilnego` the adjective declines too.
  titleHeads: [
    {
      nominative: "ustawa",
      forms: ["ustawa", "ustawy", "ustawie", "ustawę", "ustawą"],
    },
    {
      nominative: "rozporządzenie",
      forms: [
        "rozporządzenie",
        "rozporządzenia",
        "rozporządzeniu",
        "rozporządzeniem",
      ],
    },
  ],
  amendingClause: {
    openers: [
      "o zmianie",
      "zmieniająca",
      "zmieniającej",
      "zmieniającą",
      "zmieniające",
      "zmieniającego",
      "zmieniającemu",
      "zmieniającym",
      "nowelizująca",
      "nowelizującej",
      "nowelizującą",
      "nowelizacyjna",
      "nowelizacyjnej",
      "nowelizacyjną",
    ],
    amendingActNouns: [
      "nowela",
      "noweli",
      "nowelę",
      "nowelą",
      "nowele",
      "nowel",
      "nowelom",
      "nowelami",
      "nowelach",
      "nowelizacja",
      "nowelizacji",
      "nowelizację",
      "nowelizacją",
      "nowelizacje",
      "nowelizacjom",
      "nowelizacjami",
      "nowelizacjach",
    ],
    amendmentTime: {
      prepositions: ["po", "przed", "sprzed"],
      actLinks: ["do"],
    },
    amendedActStems: ["ustaw", "kodeks", "rozporządz"],
    refusesAmendedAct: true,
  },

  ordinalWords: {
    pierwsze: "1",
    pierwszego: "1",
    pierwszym: "1",
    drugie: "2",
    drugiego: "2",
    drugim: "2",
    trzecie: "3",
    trzeciego: "3",
    trzecim: "3",
    czwarte: "4",
    czwartego: "4",
    czwartym: "4",
    piąte: "5",
    piątego: "5",
    piątym: "5",
  },

  sentenceAbbreviations: [
    "art",
    "ust",
    "pkt",
    "lit",
    "zd",
    "par",
    "poz",
    "nr",
    "dz",
    "zm",
    "późn",
    "tj",
    "jedn",
    "sygn",
    "zw",
    "np",
    "tzw",
    "ww",
    "por",
    "str",
    "dot",
    "ok",
    "tys",
    "sp",
    "al",
    "ul",
    "im",
    "prof",
    "dr",
    "hab",
    "godz",
    "cyt",
    "red",
    "nast",
  ],

  twoDigitYearPivot: 18,
  earliestYear: 1918,
  maxActGapChars: 60,

  anchor: PL_SEJM_ANCHORS,
} as const satisfies JurisdictionProfile;
