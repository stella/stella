import { normalizeUnicode } from "@stll/text-normalize";

import { SHARED_SUBJECT_TITLES } from "./shared-subject-titles.generated";

/** The jurisdictions whose statutes are named by a subject title (`zákon o …`). */
export const SUBJECT_TITLE_JURISDICTIONS = ["CZE", "SVK"] as const;

export type SubjectTitleJurisdiction =
  (typeof SUBJECT_TITLE_JURISDICTIONS)[number];

type SubjectTitleVocabulary = {
  /**
   * What may stand before the subject in a statute's official title, or
   * after its number in a citation: its number and collection, the act word
   * and an issuer (`257/2016 Sb., `, ` Sb., `, `Zákon České národní rady `).
   */
  lead: RegExp;
  /** The word that opens a subject: `o` (`zákon o dráhách`). */
  openers: readonly string[];
  /** Phrases that end a subject: an amendment tail or a version phrase. */
  ends: readonly string[];
  /** Subjects of amending acts (`o změně zákona …`), which name no subject. */
  amending: RegExp;
};

const CZECH_ENDS = [
  " a o změně",
  " a o doplnění",
  " ve znění",
  " v platném znění",
  " v rozhodném znění",
  " v účinném znění",
];

const VOCABULARY: Readonly<
  Record<SubjectTitleJurisdiction, SubjectTitleVocabulary>
> = {
  CZE: {
    lead: /^(?:[\s,]+|ústavní\s+|zákon\p{L}*\s+|č\.\s*|\d+\s*\/\s*\d{4}\s*|(?:Sb|Zb)\.|(?:České|Slovenské|Federálního|Národního)\s+(?:\p{L}+\s+)?(?:rady|shromáždění)(?:\s+(?:Československé|České|Slovenské)\s+(?:socialistické\s+)?republiky)?\s+)*/iu,
    openers: ["o"],
    ends: CZECH_ENDS,
    amending: /^(?:změn|doplněn)/iu,
  },
  // Slovak titles from before 1993 are printed in Czech.
  SVK: {
    lead: /^(?:[\s,]+|ústavn[ýí]\s+|zákon\p{L}*\s+|č\.\s*|\d+\s*\/\s*\d{4}\s*|(?:Z\.\s*z|Zb|Sb)\.|(?:Slovenskej|Národnej|Federálneho|Českej|Slovenské|České|Federálního|Národního)\s+(?:\p{L}+\s+)?(?:rady|zhromaždenia|shromáždění)(?:\s+(?:Slovenskej|Českej|Česko-slovenskej|Československé|České|Slovenské)\s+(?:socialistickej\s+|socialistické\s+)?republiky)?\s+)*/iu,
    openers: ["o"],
    ends: [
      " a o zmene",
      " a o doplnení",
      " v znení",
      " v platnom znení",
      " v rozhodnom znení",
      " v účinnom znení",
      ...CZECH_ENDS,
    ],
    amending: /^(?:zmen|doplnen|změn|doplněn)/iu,
  },
};

/** A subject runs from its opener to the first punctuation or quote. */
const SUBJECT = /^(\p{L}+)\s+([^,;:()[\]\n„“”"«».]+)/u;

/** The title with its number, collection, act word and issuer removed. */
export const titleAfterLead = (
  jurisdiction: SubjectTitleJurisdiction,
  title: string,
): string => title.replace(VOCABULARY[jurisdiction].lead, "");

/**
 * The subject title a statute's title, or the words printed after a
 * statute's number, name it by: lowercased, single-spaced, without the
 * amendment tail or version phrase (`257/2016 Sb., o spotřebitelském úvěru,
 * ve znění …` and `zákon o spotřebitelském úvěru a o změně některých
 * zákonů` both give `o spotřebitelském úvěru`). Null when the title opens no
 * subject, or names an amendment.
 */
export const subjectTitleKey = (
  jurisdiction: SubjectTitleJurisdiction,
  title: string,
): string | null => {
  const vocabulary = VOCABULARY[jurisdiction];
  const read = SUBJECT.exec(
    titleAfterLead(jurisdiction, normalizeUnicode(title, "NFC")),
  );
  const opener = read?.[1]?.toLowerCase();
  if (
    read === null ||
    opener === undefined ||
    !vocabulary.openers.includes(opener)
  ) {
    return null;
  }
  // Single spaces first: decisions print a no-break space after a one-letter
  // word (`a o změně`, `v znení`).
  const subject = ` ${read[2] ?? ""}`.replaceAll(/\s+/gu, " ");
  const lower = subject.toLowerCase();
  const cut = Math.min(
    ...vocabulary.ends.map((end) => lower.indexOf(end)).filter((at) => at >= 0),
    subject.length,
  );
  const words = subject.slice(0, cut).trim();
  if (words.length === 0 || vocabulary.amending.test(words)) {
    return null;
  }
  return `${opener} ${words}`.toLowerCase();
};

/**
 * Every key a subject title can be printed as: itself and each shorter
 * opening of it of two words or more (`o významné tržní síle` for `o
 * významné tržní síle a nekalých obchodních praktikách …`).
 */
export const subjectTitleOpenings = (key: string): string[] => {
  const words = key.split(" ");
  return words.slice(1).map((_, index) => words.slice(0, index + 2).join(" "));
};

let sharedSets:
  Readonly<Record<SubjectTitleJurisdiction, ReadonlySet<string>>> | undefined;

/**
 * Whether more than one statute bears this subject title, or a longer one it
 * opens (`o spotřebitelském úvěru`: 145/2010 Sb. and 257/2016 Sb.): printed
 * alone, it may mean any of them.
 */
export const isSharedSubjectTitle = (
  jurisdiction: SubjectTitleJurisdiction,
  key: string,
): boolean => {
  sharedSets ??= {
    CZE: new Set(SHARED_SUBJECT_TITLES.CZE),
    SVK: new Set(SHARED_SUBJECT_TITLES.SVK),
  };
  return sharedSets[jurisdiction].has(key);
};
