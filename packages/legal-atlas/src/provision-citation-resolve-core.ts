import { panic, Result } from "better-result";

import { parseIntegerToken } from "@stll/agent-input/numeric-token";
import type { CaseLawJurisdiction } from "@stll/api-contract/case-law-jurisdictions";
import {
  statuteGazetteAbbreviation,
  statuteGazetteEliCollection,
} from "@stll/api-contract/statute-gazette";
import {
  plainDigits,
  provisionNumberText,
  RAISED_DIGITS,
  RAISED_INDEX_SOURCE,
  raisedDigits,
  withoutFootnoteCalls,
} from "@stll/legal-ast/provision-numbering";
import {
  optionalStatuteAnchorKindPrefix,
  readStatuteSectionDesignator,
  readStatuteSubdivisionDesignator,
  statuteAnchorKindPrefix,
  statuteSectionDesignator,
  statuteSectionDesignatorOf,
  type StatuteSectionDesignatorParts,
  statuteSubdivisionDesignator,
} from "@stll/legal-ast/statute-anchor-scheme";
import {
  foldToAscii,
  normalizeUnicode,
  regExpEscape,
} from "@stll/text-normalize";

import {
  PROVISION_CITATION_GRAMMARS,
  type ProvisionCitationGrammar,
} from "./provision-citation-grammars";
import {
  type ActTitleSpec,
  ANCHORED_SUBDIVISION_LEVELS,
  formatWorkIdentifier,
  isReadableProfile,
  type JurisdictionProfile,
  levelValueOf,
  type LevelValueShape,
  type ReadableProfile,
  readableProfile,
  SECTION_UNITS,
  type SectionUnit,
  SUBDIVISION_LEVELS,
  type SubdivisionLevel,
  subdivisionOrderOf,
  type TermPosition,
  termReads,
  type WorkIdentifier,
} from "./provision-citation-profile";
import { provisionCitationProfileFor } from "./provision-citation-profiles";
import {
  checkedValueFor,
  type NotCheckedByProfile,
  type ProfileChecked,
  profileChecked,
} from "./provision-profile-checked";
import { readCanonicalRoman, ROMAN_NUMERAL_SOURCE } from "./roman-numeral";

/**
 * A run of ASCII digits the grammar matched, as a number; NaN where there is
 * none, which every caller already treats as no number.
 */
const digitsOf = (digits: string | undefined): number =>
  parseIntegerToken(digits, { sign: "unsigned" }).unwrapOr(Number.NaN);

/**
 * The provision a caller asks about, read from how a lawyer types it:
 * `§ 316 odst. 2 ZP`, `§316/2 zák. práce`, `ust. § 52 písm. g) zákoníku práce`,
 * `čl. 10 Listiny`, `262/2006 Sb. § 316`.
 *
 * The section path is required; every level below it is optional and
 * narrows. Nothing below the deepest level the caller named is implied:
 * `§ 316` asks for the whole section, including every subsection of it.
 */
export type ResolvedProvisionCitation = {
  status: "resolved";
  work: WorkIdentifier;
  workIdentifier: string;
  unit: SectionUnit;
  section: number;
  sectionSuffix: string | null;
  /** The book of a code numbered per book (`6:519`), where printed. */
  book?: string;
  /** An inserted article's superscript (`385¹` is `1`), where printed. */
  sectionSuperscript?: string;
  /** A paragraph inside an article (`art. 98 § 1`), where printed. */
  paragraph?: string;
  subsection: string | null;
  letter: string | null;
  point: string | null;
  /** The publisher anchor of the deepest level named. */
  anchor: string;
  /** A canonical spelling of what was resolved, for echoing back. */
  citation: string;
};

export type ProvisionCitationResolution =
  | ResolvedProvisionCitation
  | { status: "no_provision" }
  /**
   * The text names several provisions or a range (`§ 316 odst. 2 a 3`,
   * `§ 316–318`, `§§ 2 až 4`, `§ 2 a násl.`): one filter cannot stand for
   * them, so the caller is told rather than given the first. A unit named in
   * a spelling the profile does not read is refused so too: what could be
   * read is the unit above it.
   */
  | { status: "multiple_provisions" }
  | { status: "no_act" }
  | {
      status: "ambiguous_act";
      candidates: readonly { work: WorkIdentifier; workIdentifier: string }[];
    }
  | { status: "unit_mismatch"; work: WorkIdentifier; workIdentifier: string };

type ResolveWithProfileOptions = {
  text: string;
  profile: JurisdictionProfile;
  /**
   * The date the citation is read for (ISO). A recodified title names the
   * act in force then; a caller asking about current law passes today.
   */
  citedOn: string;
  /**
   * Where the text comes from. A bracketed or caret raised index (`385[1]`,
   * `§ 1^1`) is read only in a citation a person typed as one: in prose the
   * same marks are as often a footnote, so there it is not read. Prose
   * unless stated.
   */
  context?: "typed-citation" | "prose";
};

const SPACES = /[\s   ]+/gu;
/** A lettered item's letter: Czech orders `ch` after `h` as one letter. */
const LETTER = String.raw`(?:ch|[a-z])`;

/**
 * A section designator in the shapes the profile reads. A suffix is written
 * on the number (`§ 1a`); `§ 316 a § 317` is two sections.
 */
/** The most digits a section number the resolver reads may have. */
const SECTION_DIGITS = 5;

const sectionValueSource = (profile: JurisdictionProfile): string => {
  const shapes = new Set(profile.sectionNumberShapes);
  const book = shapes.has("book-colon")
    ? String.raw`(?:(?<book>\d{1,2}):)?`
    : "";
  // A capital suffix is written after a slash only (`263/A`); a letter run
  // into the number is not one, and the case is the publisher's (upper).
  const suffix = shapes.has("slash-capital")
    ? String.raw`(?:\s?\/\s?(?<capital>[a-z]))?`
    : `(?<suffix>${shapes.has("letter-run") ? letterRunSource(profile) : "[a-z]"})?`;
  const superscript = shapes.has("superscript")
    ? String.raw`(?:(?<superscript>[${RAISED_DIGITS}]{1,3})|(?<typed>\[\d{1,3}\]|\^\d{1,3}))?`
    : "";
  const inserted = inDesignatorOrder(profile, { suffix, superscript });
  return String.raw`${book}(?<number>\d{1,${String(SECTION_DIGITS)}})${inserted}(?![\p{L}\p{N}])`;
};

/** A designator's suffix and superscript joined in the order the act prints. */
const inDesignatorOrder = (
  { anchor }: Pick<JurisdictionProfile, "anchor">,
  { suffix, superscript }: { suffix: string; superscript: string },
): string =>
  statuteSectionDesignatorOf(anchor).suffixAfterSuperscript === true
    ? `${superscript}${suffix}`
    : `${suffix}${superscript}`;

/**
 * The letters of a unit inserted among inserted ones (`30da`, `119zfma`,
 * `22ł`). A term or a connector run into the number (`art. 5ust. 2`,
 * `art. 5oraz 6`) is that word, never a suffix. A sentence term is one only
 * before its value: `art. 5zd. 2` names a sentence, `art. 119zd` an article.
 */
const LETTER_RUN = "[a-zł]{1,4}";

const letterRunSource = (profile: JurisdictionProfile): string => {
  const termsOf = (sentence: boolean): string[] =>
    profile.subdivisionTerms
      .filter(({ level }) => (level === "sentence") === sentence)
      .map(({ text }) => text);
  const words = [
    ...termsOf(false),
    ...profile.enumerationConnectors,
    ...profile.rangeConnectors,
  ].filter((word) => word.length > 1);
  const ordinals = Object.keys(profile.ordinalWords);
  return String.raw`(?!(?:${alternation(words)})(?![\p{L}\p{N}])|(?:${alternation(termsOf(true))})\s*(?:\d|${alternation(ordinals)}))${LETTER_RUN}`;
};

/** What a level's value looks like in one shape. */
const SHAPE_VALUES: Record<
  LevelValueShape,
  (profile: JurisdictionProfile) => string
> = {
  digits: () => String.raw`\d{1,4}`,
  "digits-suffix": () => String.raw`\d{1,4}[a-z]?`,
  "digits-raised-letter-run": (profile) =>
    String.raw`\d{1,4}(?:${RAISED_INDEX_SOURCE})?(?:${letterRunSource(profile)})?`,
  letters: () => LETTER,
  "letters-or-digits": () => String.raw`${LETTER}|\d{1,3}`,
  "digits-or-words": () => String.raw`\d{1,2}|\p{L}+`,
};

const SHAPE_VALUE_EXACT_RES = {
  digits: /^\d{1,4}$/iu,
  "digits-suffix": /^\d{1,4}[a-z]?$/iu,
  "digits-raised-letter-run": new RegExp(
    String.raw`^\d{1,4}(?:${RAISED_INDEX_SOURCE})?(?:${LETTER_RUN})?$`,
    "iu",
  ),
  letters: new RegExp(String.raw`^(?:${LETTER})$`, "iu"),
  "letters-or-digits": new RegExp(String.raw`^(?:${LETTER}|\d{1,3})$`, "iu"),
  "digits-or-words": /^(?:\d{1,2}|\p{L}+)$/iu,
} as const satisfies Record<LevelValueShape, RegExp>;

/** The closers a lettered item may carry: `)` unless the profile says otherwise. */
const letterClosers = (profile: JurisdictionProfile): readonly string[] =>
  levelValueOf(profile, "letter").closers ?? [];

/** One RegExp alternative per mark, longest first, each escaped. */
const marksSource = (marks: readonly string[]): string =>
  [...new Set(marks)]
    .toSorted((left, right) => right.length - left.length)
    .map((mark) => regExpEscape(mark))
    .join("|");

/**
 * Each wrapper as one whole alternative around `inner`: an opening mark
 * with its own closing mark, never an opening mark chosen alone. Longest
 * pair first, so `a.)` is read whole before `a.`.
 */
const wrapperAlternatives = (
  wrappers: readonly (readonly [string, string])[],
  inner: string,
): string =>
  [...wrappers]
    .toSorted(
      ([leftOpen, leftClose], [rightOpen, rightClose]) =>
        rightOpen.length +
        rightClose.length -
        leftOpen.length -
        leftClose.length,
    )
    .map(
      ([open, close]) => `${regExpEscape(open)}${inner}${regExpEscape(close)}`,
    )
    .join("|");

/**
 * A lettered item with its marks (`b)`, `b/`, `(b)`): what continues a
 * letter list or names a further one. Matches nowhere where letters carry
 * no mark.
 */
const letteredItemSource = (profile: JurisdictionProfile): string => {
  const { wrappers } = levelValueOf(profile, "letter");
  if (wrappers !== undefined) {
    return `(?:${wrapperAlternatives(wrappers, LETTER)})`;
  }
  const closers = letterClosers(profile);
  return closers.length === 0 ? NEVER : `${LETTER}(?:${marksSource(closers)})`;
};

/**
 * A level's value and its marks, in the profile's spelling: optional
 * closers (`a` or `a)`), or one of its required wrappers whole (`(2)`,
 * `a.)`).
 */
const levelValueSource = (
  profile: JurisdictionProfile,
  level: SubdivisionLevel,
): string => {
  const {
    shape,
    closers = [],
    wrappers,
    roman = false,
  } = levelValueOf(profile, level);
  const value = `(?<value>${roman ? `${ROMAN_NUMERAL_SOURCE}|` : ""}${SHAPE_VALUES[shape](profile)})`;
  if (wrappers !== undefined) {
    return `(?:${wrapperAlternatives(wrappers, value)})`;
  }
  return closers.length === 0
    ? value
    : `${value}(?<closer>${marksSource(closers)})?`;
};

/**
 * A printed value as the reader stores it: lower case, no leading zeros
 * (`01` is `1`, `A` is `a`), a raised index as printed (`1¹`). A stored path
 * holds only this form, so one provision has one spelling.
 */
const plainValue = (value: string): string =>
  value.toLowerCase().replace(/^0+(?=\d)/u, "");

/**
 * The text every reader matches against. A raised index numbers a provision
 * only where the profile reads one. Only there is a raised footnote call
 * (`art. 54²⁾`) dropped before it could be read as that index, and a typed
 * index (`385[1]`) written as printed.
 */
const normalize = (
  text: string,
  { sectionNumberShapes = [] }: JurisdictionProfile,
  context: ResolveWithProfileOptions["context"] = "prose",
) => {
  let read = text;
  if (sectionNumberShapes.includes("superscript")) {
    read =
      context === "typed-citation"
        ? provisionNumberText(text, "raised")
        : withoutFootnoteCalls(text);
  }
  return normalizeUnicode(read, "NFC").replace(SPACES, " ").trim();
};

const foldKey = (text: string) => foldToAscii(text).toLowerCase();

/** A term the profile spells with a trailing period also matches without it. */
const termSource = (text: string) => {
  const escaped = regExpEscape(text);
  return text.endsWith(".") ? `${escaped.slice(0, -2)}\\.?` : escaped;
};

/**
 * Words that join provisions in a caller's own phrasing beyond the profile's
 * enumeration connectors, which describe court citations: an alternative
 * (`resp.`, `popř.`) still names two provisions one filter cannot stand for.
 */
const CALLER_ALTERNATIVE_CONNECTORS = [
  "resp.",
  "respektive",
  "popř.",
  "popřípadě",
  "event.",
  "eventuálně",
] as const;

const connectorSource = (profile: JurisdictionProfile) =>
  [
    ...profile.enumerationConnectors,
    ...profile.rangeConnectors,
    ...CALLER_ALTERNATIVE_CONNECTORS,
  ]
    .toSorted((left, right) => right.length - left.length)
    .map((word) => regExpEscape(word))
    .join("|");

/** Matches nowhere: what an empty list of spellings compiles to. */
const NEVER = String.raw`(?!)`;

/**
 * One RegExp source over a list of sources, or `NEVER` for none: an empty
 * alternation would match at every position instead of at none.
 */
const anyOf = (sources: readonly string[]) =>
  sources.length === 0 ? NEVER : sources.join("|");

const alternation = (texts: readonly string[]) =>
  anyOf(
    texts.toSorted((left, right) => right.length - left.length).map(termSource),
  );

type CompiledResolver = {
  /** The profile the reader was built from, checked. */
  profile: ReadableProfile;
  /**
   * A section designator with its term, one pattern per term position the
   * profile uses: `§ 366` reads with the term first, `366. §` with it after.
   */
  sections: readonly { pattern: RegExp; position: TermPosition }[];
  /**
   * Before a term printed after its value, the end of a value list or
   * range (`41. vagy `, `256/C-`): the term then governs every value in it.
   */
  enumeratedBefore: RegExp;
  /** A lettered item with one of the profile's closers, anywhere. */
  letteredItem: RegExp;
  /** What, right after a provision, continues it into a list or a range. */
  continuation: RegExp;
  /**
   * A bare letter continuing a letter path (`písm. g a h`, `písm. g–h`).
   * Only read after a path that ended at a letter: elsewhere a lone letter
   * after `a` is a preposition (`§ 316 a v souladu`), not a provision.
   */
  letterContinuation: RegExp;
  /**
   * A subdivision reference with its value anywhere later in the citation
   * (`§ 316 odst. 2 ZP a odst. 3 ZP`): a second provision past the act name.
   * Sentences are left out: a later `věta druhá` refines the same provision.
   */
  laterSubdivision: RegExp;
  /**
   * A subdivision term printed after its value, left over once the path is
   * read (`b) pont ba) alpontja` where `ba` is no value the level reads):
   * it names a deeper provision than the path, so the citation is refused
   * rather than answered with the provision above it. Sentences refine
   * their provision and are left out. A term printed before its value counts
   * where its level refuses what it cannot read (`lit. aa`).
   */
  unreadTerm: RegExp;
  /**
   * A connector and a bare number anywhere later (`§ 316 odst. 2 ZP a 3 ZP`):
   * a continuation past the act name. A gazette number (`č. 262/2006`) is
   * not one, so a number followed by `/` is left alone.
   */
  laterBareContinuation: RegExp;
  /**
   * After a letter path, a connector and a lettered item with its
   * parenthesis anywhere later (`§ 52 písm. g) ZP a h) ZP`). The parenthesis
   * is required here: a bare letter after the act may be a preposition.
   */
  laterLetterContinuation: RegExp;
  /**
   * Letters the letter level does not read, continuing a letter path (`lit. a
   * i aa`) or ending the citation past its act (`lit. a k.p.a. i aa`), where
   * the profile refuses them. For text with its act names masked: `lit. a,
   * KPA` lists nothing, and neither does the `ze` of `lit. a k.p.a., ze zm.`
   */
  unreadLetterContinuation: RegExp;
  /** An and-following marker anywhere (`a násl.`): an open range. */
  andFollowing: RegExp;
  /**
   * A sentence designator with its value (`věta 2`, `věta druhá`), global:
   * it refines the provision wherever it stands, so its number never counts
   * as a further provision.
   */
  sentenceDesignator: RegExp;
  /** A year the profile's version wording introduces, global. */
  versionYear: RegExp;
  /** A version stated by its year, from the first word of its wording. */
  versionYearWording: RegExp;
  sectionUnits: ReadonlyMap<string, SectionUnit>;
  subdivisions: readonly {
    pattern: RegExp;
    level: SubdivisionLevel;
    /** Read only straight after a section number of one of these units. */
    after: readonly SectionUnit[] | undefined;
  }[];
  /**
   * Whether the profile reads `§ 316/2` as subsection 2: not where any level
   * wraps a value in `/`, whose `/2` it would take.
   */
  slashSubsection: boolean;
  /**
   * The words that open an amending clause, on folded text; nothing where the
   * profile does not refuse the act amended.
   */
  amendingOpener: RegExp;
  /** The nouns an amending act is itself called by, on folded text. */
  amendingActNoun: RegExp;
  /**
   * All that stands between a provision and its act where such a noun tells a
   * time, on folded text (`po noweli do`).
   */
  amendmentTime: RegExp;
  /** The beginning of a word naming an act, on folded text. */
  amendedAct: RegExp;
  /**
   * An act's head and its date at the end of a text, on folded text: a clause
   * opened there is that act's title (`ustawy z dnia 5 maja 2015 r. o zmianie`).
   */
  headAndDateLast: RegExp;
  gazette: RegExp;
  collections: readonly { pattern: RegExp; canonical: string }[];
  acts: readonly {
    spelling: string;
    key: string;
    pattern: RegExp;
    caseSensitive: boolean;
    entry: ActTitleSpec;
  }[];
};

/**
 * A sentence designator with its value, global. Terms printed before their
 * value keep one alternation (`věta 2`); a term printed after its value
 * (`2. mondata`) adds its own branch.
 */
const sentenceDesignatorPattern = (profile: ReadableProfile): RegExp => {
  const terms = profile.subdivisionTerms.filter(
    ({ level }) => level === "sentence",
  );
  const value = levelValueSource(profile, "sentence");
  const before = terms.filter(
    (term) => (term.position ?? "before-value") === "before-value",
  );
  const after = terms.filter((term) => term.position === "after-value");
  const branches = [
    String.raw`(?:${anyOf(before.map(({ text }) => termSource(text)))})\s*${value}`,
    ...after.map((term) => termAndValue(term, value)),
  ];
  return new RegExp(
    String.raw`(?<![\p{L}\p{N}])${branches.length === 1 ? (branches[0] ?? NEVER) : `(?:${branches.join("|")})`}(?![\p{L}\p{N}])`,
    "giu",
  );
};

/** A term's position, before its value unless the profile states otherwise. */
const positionOf = (term: { position?: TermPosition }): TermPosition =>
  term.position ?? "before-value";

/**
 * A term and a value in the term's own order: `odst. 2`, or `(2) bekezdés`
 * for a term printed after its value.
 */
const termAndValue = (
  term: { text: string; position?: TermPosition },
  value: string,
): string =>
  positionOf(term) === "after-value"
    ? String.raw`${value}\s*(?:${termSource(term.text)})`
    : String.raw`(?:${termSource(term.text)})\s*${value}`;

/**
 * The section patterns for the term positions the profile uses. A term
 * printed after its value may follow an ordinal period (`366. §`) and must
 * end where a word ends.
 */
const sectionPatterns = (
  profile: ReadableProfile,
): CompiledResolver["sections"] => {
  const termsAt = (position: TermPosition) =>
    profile.sectionTerms
      .filter((term) => positionOf(term) === position)
      .map(({ text }) => text);
  const before = termsAt("before-value");
  const after = termsAt("after-value");
  return [
    ...(before.length === 0
      ? []
      : [
          {
            pattern: new RegExp(
              String.raw`(?:(?:ust\.?|ustanoven[íi])\s*)?(?<term>${alternation(before)})\s*${sectionValueSource(profile)}`,
              "iu",
            ),
            position: "before-value" as const,
          },
        ]),
    ...(after.length === 0
      ? []
      : [
          {
            pattern: new RegExp(
              String.raw`(?<![\p{L}\p{N}])${sectionValueSource(profile)}\.?\s*(?<term>${alternation(after)})(?![\p{L}\p{N}])`,
              "iu",
            ),
            position: "after-value" as const,
          },
        ]),
  ];
};

/**
 * The first section designator in the text, in either term position; at
 * one index, the longer reading.
 */
const findSection = (
  resolver: CompiledResolver,
  text: string,
): { match: RegExpExecArray; position: TermPosition } | null => {
  let found: { match: RegExpExecArray; position: TermPosition } | null = null;
  for (const { pattern, position } of resolver.sections) {
    const match = pattern.exec(text);
    if (
      match !== null &&
      (found === null ||
        match.index < found.match.index ||
        (match.index === found.match.index &&
          match[0].length > found.match[0].length))
    ) {
      found = { match, position };
    }
  }
  return found;
};

/** Offsets in the original prose, before whitespace normalization. */
export const sectionOffsetsWithProfile = (
  text: string,
  profile: ReadableProfile,
) =>
  compiledFor(profile).sections.flatMap(({ pattern }) =>
    Array.from(
      text.matchAll(
        pattern.global
          ? pattern
          : new RegExp(pattern.source, `${pattern.flags}g`),
      ),
      (match) => match.index,
    ),
  );

/** A few words with a number in them and no pause: ` z dnia 5 maja 2015 r.` */
const SHORT_DATE = String.raw`[^,;\d]{0,8}\d[^,;]{0,30}`;

/** The date of an amendment and no other word: ` z dnia 5.05.2015 r.` */
const AMENDMENT_DATE = String.raw`\s[^,;\d]{0,8}\d[\d.\s]{0,12}(?:(?:roku|r\.?)(?![\p{L}\p{N}]))?`;

/**
 * Words that only tell a time by an amendment: a preposition, the noun and
 * its date, the word that links it to the act, and the head of the act's
 * title. Any other word there may name another act (`art. 5 ustawy o kosztach
 * po nowelizacji k.p.c.`).
 */
const amendmentTimeSource = ({
  amendingClause: { amendingActNouns = [], amendmentTime },
  titleHeads,
}: JurisdictionProfile): string => {
  const words = (texts: readonly string[]) =>
    `(?:${alternation(texts.map(foldKey))})(?![\\p{L}\\p{N}])`;
  const noun = `${words(amendmentTime?.prepositions ?? [])}\\s+${words(amendingActNouns)}`;
  const link = `(?:\\s+${words(amendmentTime?.actLinks ?? [])})?`;
  const head = `(?:\\s+${words(titleHeads.flatMap(({ forms }) => forms))}(?:${AMENDMENT_DATE})?)?`;
  return `^[^\\p{L}\\p{N}]*${noun}(?:${AMENDMENT_DATE})?${link}${head}[^\\p{L}\\p{N}]*$`;
};

/** What may stand between a clause's opener and the act it amends. */
const NO_WORDS_BUT_A_DATE = new RegExp(
  String.raw`^(?:[^\p{L}\p{N}]*|${SHORT_DATE})$`,
  "u",
);

/** Stands for the characters of an act's name in text that is masked. */
const NAME_MASK = "·";

/**
 * A single letter right after the path is `letterContinuation`'s; past the
 * act a letter is one only at the end of the text or before the wording of a
 * version (`z późn. zm.`).
 */
const unreadLetterContinuationSource = (
  profile: JurisdictionProfile,
): string => {
  const joined = String.raw`(?:[,;]|[-–—]|(?<![\p{L}\p{N}])(?:${connectorSource(profile)})(?=\s))\s*(?!(?:${alternation(profile.sentenceAbbreviations)})\.)`;
  return anyOf([
    String.raw`^\s*${joined}(?:ł|[a-zł]{2,4})(?![\p{L}\p{N}])`,
    String.raw`${joined}${LETTER_RUN}\)?[\s.,;(–—-]*$`,
  ]);
};

const compile = (profile: ReadableProfile): CompiledResolver => ({
  profile,
  sections: sectionPatterns(profile),
  enumeratedBefore: new RegExp(
    String.raw`(?<![\p{L}\p{N}])(?:\d{1,2}:)?\d{1,5}(?:\s?\/\s?\p{L})?\.?\s*(?:[,;]|[-–—]|(?:${connectorSource(profile)})(?=\s))\s*$`,
    "iu",
  ),
  continuation: new RegExp(
    String.raw`^\s*(?:(?:${alternation(profile.andFollowingMarkers)})|(?:[,;]|[-–—]|(?:${connectorSource(profile)})(?=\s))\s*(?:${alternation(profile.sectionTerms.map(({ text }) => text))}|${alternation(profile.subdivisionTerms.map(({ text }) => text))}|\d|${letteredItemSource(profile)}))`,
    "iu",
  ),
  unreadTerm: new RegExp(
    String.raw`(?<![\p{L}\p{N}])(?:${anyOf([
      alternation(
        profile.subdivisionTerms
          .filter(
            ({ level, position }) =>
              level !== "sentence" && position === "after-value",
          )
          .map(({ text }) => text),
      ),
      ...profile.subdivisionTerms
        .filter(
          (term) =>
            positionOf(term) === "before-value" &&
            levelValueOf(profile, term.level).refusesUnread === true,
        )
        // A term written out is also a plain word (`według litery prawa`).
        .map(
          ({ text }) =>
            String.raw`${termSource(text)}\s*(?<![\p{L}\p{N}])${text.endsWith(".") ? String.raw`\p{L}+` : "[a-zł]{1,3}"}`,
        ),
    ])})(?![\p{L}\p{N}])`,
    "iu",
  ),
  laterSubdivision: new RegExp(
    String.raw`(?<![\p{L}\p{N}])(?:${anyOf(
      profile.subdivisionTerms
        .filter(({ level }) => level !== "sentence")
        .map((term) =>
          termAndValue(term, levelValueSource(profile, term.level)),
        ),
    )})(?![\p{L}\p{N}])`,
    "iu",
  ),
  laterBareContinuation: new RegExp(
    String.raw`(?:[,;]|[-–—]|(?<![\p{L}\p{N}])(?:${connectorSource(profile)})(?=\s))\s*\d{1,4}[a-z]?(?![\p{L}\p{N}])(?!\s*\/)`,
    "iu",
  ),
  andFollowing: new RegExp(
    String.raw`(?<![\p{L}\p{N}])(?:${alternation(profile.andFollowingMarkers)})`,
    "iu",
  ),
  // One letter before further such words is a letter (`lit. a o.p. i z w
  // brzmieniu z 2020 r.`), unless they only say "year" (`z roku 2020`).
  versionYearWording: new RegExp(
    String.raw`(?<![\p{L}\p{N}])(?!\p{L}\.?\s+(?!(?:roku|r\.)\s)(?:${alternation(profile.versionYearLeadIns)})\s)(?:(?:${alternation(profile.versionYearLeadIns)})\s+){1,4}(?:(?:roku|r\.)\s+)?(?:1[89]|20)\d{2}(?!\d)`,
    "iu",
  ),
  versionYear: new RegExp(
    String.raw`(?<![\p{L}\p{N}])(?:${alternation(profile.versionYearLeadIns)})\s+(?:(?:roku|r\.)\s+)?(?:1[89]|20)\d{2}(?!\d)`,
    "giu",
  ),
  sentenceDesignator: sentenceDesignatorPattern(profile),
  letteredItem: new RegExp(
    String.raw`(?<![\p{L}\p{N}])${letteredItemSource(profile)}`,
    "iu",
  ),
  laterLetterContinuation: new RegExp(
    String.raw`(?:[,;]|[-–—]|(?<![\p{L}\p{N}])(?:${connectorSource(profile)})(?=\s))\s*${letteredItemSource(profile)}`,
    "iu",
  ),
  unreadLetterContinuation: new RegExp(
    levelValueOf(profile, "letter").refusesUnread === true
      ? unreadLetterContinuationSource(profile)
      : NEVER,
    "iu",
  ),
  letterContinuation: new RegExp(
    String.raw`^\s*(?:[,;]|[-–—]|(?:${connectorSource(profile)})(?=\s))\s*${LETTER}(?![\p{L}\p{N}])`,
    "iu",
  ),
  sectionUnits: new Map(
    profile.sectionTerms.map(({ text, unit }) => [foldKey(text), unit]),
  ),
  subdivisions: profile.subdivisionTerms.map((term) => ({
    pattern: new RegExp(
      String.raw`^\s*,?\s*${termAndValue(term, levelValueSource(profile, term.level))}(?![\p{L}\p{N}])`,
      "iu",
    ),
    level: term.level,
    after: term.after,
  })),
  // `§ 316/2` would take the `/2` of a value some level wraps in `/`.
  slashSubsection: !SUBDIVISION_LEVELS.some((level) =>
    (levelValueOf(profile, level).wrappers ?? []).some(
      ([open, close]) => open.includes("/") || close.includes("/"),
    ),
  ),
  amendingOpener: new RegExp(
    String.raw`(?<![\p{L}\p{N}])(?:${alternation(profile.amendingClause.refusesAmendedAct === true ? profile.amendingClause.openers.map(foldKey) : [])})(?![\p{L}\p{N}])`,
    "u",
  ),
  amendingActNoun: new RegExp(
    String.raw`(?<![\p{L}\p{N}])(?:${alternation((profile.amendingClause.amendingActNouns ?? []).map(foldKey))})(?![\p{L}\p{N}])`,
    "u",
  ),
  amendmentTime: new RegExp(amendmentTimeSource(profile), "u"),
  amendedAct: new RegExp(
    String.raw`(?<![\p{L}\p{N}])(?:${alternation(profile.amendingClause.amendedActStems.map(foldKey))})`,
    "u",
  ),
  headAndDateLast: new RegExp(
    String.raw`(?<![\p{L}\p{N}])(?:${alternation(profile.titleHeads.flatMap(({ forms }) => forms.map(foldKey)))})(?:${SHORT_DATE})?\s*$`,
    "u",
  ),
  gazette: /(?:č\.\s*)?(?<number>\d{1,5})\s*\/\s*(?<year>\d{4})(?![\p{N}])/iu,
  collections: profile.collections.flatMap(({ canonical, spellings }) =>
    spellings.map((spelling) => ({
      pattern: new RegExp(
        String.raw`^\s*(?:${regExpEscape(spelling)})(?![\p{L}\p{N}])`,
        "iu",
      ),
      canonical,
    })),
  ),
  acts: [
    // An alias is case-sensitive (`ZP` is not `zp`); one with lowercase
    // letters (`zák. práce`) is also read without diacritics.
    ...profile.aliases.flatMap((entry) =>
      entry.spellings.flatMap((spelling) => {
        const foldedKey = foldKey(spelling);
        return [
          {
            spelling,
            key: spelling,
            pattern: compileWordPattern(spelling),
            caseSensitive: true,
            entry,
          },
          ...(/\p{Ll}/u.test(spelling)
            ? [
                {
                  spelling,
                  key: foldedKey,
                  pattern: compileWordPattern(foldedKey),
                  caseSensitive: false,
                  entry,
                },
              ]
            : []),
        ];
      }),
    ),
    ...profile.titles.flatMap((entry) =>
      entry.spellings.map((spelling) => {
        const foldedKey = foldKey(spelling);
        return {
          spelling,
          key: foldedKey,
          pattern: compileWordPattern(foldedKey),
          caseSensitive: false,
          entry,
        };
      }),
    ),
  ].toSorted((left, right) => right.spelling.length - left.spelling.length),
});

const compiled = new WeakMap<JurisdictionProfile, CompiledResolver>();

const compiledFor = (profile: JurisdictionProfile) => {
  let resolver = compiled.get(profile);
  if (resolver === undefined) {
    resolver = compile(readableProfile(profile));
    compiled.set(profile, resolver);
  }
  return resolver;
};

const sameWork = (left: WorkIdentifier, right: WorkIdentifier) =>
  left.number === right.number &&
  left.year === right.year &&
  left.collection === right.collection;

const inWindow = (entry: ActTitleSpec, citedOn: string) =>
  (entry.citedFrom === undefined || citedOn >= entry.citedFrom) &&
  (entry.citedUntil === undefined || citedOn < entry.citedUntil);

const compileWordPattern = (needle: string): RegExp =>
  new RegExp(
    String.raw`(?<![\p{L}\p{N}])${regExpEscape(needle)}(?![\p{L}\p{N}])`,
    "u",
  );

type ActRead =
  | { kind: "none" }
  | {
      kind: "works";
      works: WorkIdentifier[];
      units: (SectionUnit | undefined)[];
    };

/**
 * Every act the text names by its gazette number, distinct. More than one
 * (`zákona č. 89/2012 Sb. nebo č. 262/2006 Sb.`) is two acts, which the
 * caller hears about rather than getting the first.
 */
const readGazetteActs = (
  rest: string,
  resolver: CompiledResolver,
  profile: JurisdictionProfile,
): WorkIdentifier[] => {
  // A bare `262/2006` names the national gazette, the profile's statute
  // collection; it is listed after any treaty collection sharing a prefix.
  const statutes =
    profile.collections.find(({ canonical }) => canonical === "Sb.") ??
    profile.collections.find(({ canonical }) => canonical === "Z. z.");
  const works: WorkIdentifier[] = [];
  for (const match of rest.matchAll(
    new RegExp(resolver.gazette.source, "giu"),
  )) {
    const number = digitsOf(match.groups?.["number"]);
    const year = digitsOf(match.groups?.["year"]);
    if (
      !Number.isSafeInteger(number) ||
      number < 1 ||
      year < profile.earliestYear
    ) {
      continue;
    }
    const after = rest.slice(match.index + match[0].length);
    const canonical =
      resolver.collections.find(({ pattern }) => pattern.test(after))
        ?.canonical ??
      (statutes === undefined
        ? undefined
        : (statuteGazetteAbbreviation(
            statuteGazetteEliCollection(statutes.canonical) ??
              panic("Profile statute collection has no ELI collection"),
            year,
          ) ?? statutes.canonical));
    if (canonical === undefined) {
      continue;
    }
    const work = { number, year, collection: canonical };
    if (!works.some((known) => sameWork(known, work))) {
      works.push(work);
    }
  }
  return works;
};

/**
 * Every act entry a spelling in the text names, whatever its window.
 * Longest spellings first: a shorter one inside a longer match is the same
 * words (`zákoník` inside `zákoník práce`) and is dropped, but a spelling
 * elsewhere in the text names another act and is kept, so two acts named
 * side by side (`občanského zákoníku nebo ZP`) are reported, not one picked.
 */
type NamedActMatch = { start: number; end: number; entry: ActTitleSpec };

const matchNamedActs = (
  rest: string,
  resolver: CompiledResolver,
): NamedActMatch[] => {
  const folded = foldKey(rest);
  const accepted: NamedActMatch[] = [];
  for (const act of resolver.acts) {
    const found = act.pattern.exec(act.caseSensitive ? rest : folded);
    if (found === null) {
      continue;
    }
    const start = found.index;
    const end = start + found[0].length;
    const insideLonger = accepted.some(
      (match) =>
        match.start < end &&
        start < match.end &&
        match.end - match.start > end - start,
    );
    if (!insideLonger) {
      accepted.push({ start, end, entry: act.entry });
    }
  }
  return accepted;
};

/** The text around a provision: its act is named on either side. */
type AroundProvision = { before: string; after: string };

const restOf = ({ before, after }: AroundProvision): string =>
  `${before} ${after}`;

/**
 * Whether an act is named as the one amended: `ustawy o zmianie ustawy -
 * Kodeks karny` is an act of its own, never the code. In an act's title the
 * clause takes in every act after it (`ustawy o zmianie niektórych przepisów
 * k.p.c.`), and so does a noun for such an act (`noweli do k.p.c.`), unless
 * it only tells a time (`po noweli do k.p.c.`); elsewhere it must name one
 * next. It does not reach across the provision: `o zmianie wyroku na podstawie
 * art. 386 k.p.c.` names the code.
 */
const namedAsAmended = (
  { start }: NamedActMatch,
  { before, after }: AroundProvision,
  {
    amendedAct,
    amendingActNoun,
    amendingOpener,
    amendmentTime,
    headAndDateLast,
  }: CompiledResolver,
): boolean => {
  const lead = foldKey(
    start < before.length
      ? before.slice(0, start)
      : after.slice(0, start - before.length - 1),
  );
  if (amendmentTime.test(lead)) {
    return false;
  }
  if (amendingActNoun.test(lead)) {
    return true;
  }
  const opener = amendingOpener.exec(lead);
  if (opener === null) {
    return false;
  }
  const between = lead.slice(opener.index + opener[0].length);
  return (
    headAndDateLast.test(lead.slice(0, opener.index)) ||
    amendedAct.test(between) ||
    NO_WORDS_BUT_A_DATE.test(between)
  );
};

const readNamedAct = (
  around: AroundProvision,
  resolver: CompiledResolver,
  citedOn: string,
): ActRead => {
  const matches = matchNamedActs(restOf(around), resolver);
  // Window precedence is per spelling: a spelling two acts bore in turn names
  // the one its window covers, and an unbounded entry of that spelling
  // applies only where no bounded one does. Another spelling elsewhere in the
  // citation is read on its own, so a dated title never hides an unrelated
  // undated name beside it.
  const spans = new Map<string, NamedActMatch[]>();
  for (const match of matches) {
    const key = `${String(match.start)}:${String(match.end)}`;
    spans.set(key, [...(spans.get(key) ?? []), match]);
  }
  const chosen = [...spans.values()].flatMap((named) => {
    const windowed = named.filter(
      ({ entry }) =>
        (entry.citedFrom !== undefined || entry.citedUntil !== undefined) &&
        inWindow(entry, citedOn),
    );
    return windowed.length > 0
      ? windowed
      : named.filter(
          ({ entry }) =>
            entry.citedFrom === undefined && entry.citedUntil === undefined,
        );
  });
  // A citation that names acts only as the ones amended cites the amending
  // act, which no name here identifies.
  if (chosen.every((match) => namedAsAmended(match, around, resolver))) {
    return { kind: "none" };
  }
  const works: WorkIdentifier[] = [];
  const units: (SectionUnit | undefined)[] = [];
  for (const { entry } of chosen) {
    if (!works.some((work) => sameWork(work, entry.identifier))) {
      works.push(entry.identifier);
      units.push(entry.unit);
    }
  }
  return { kind: "works", works, units };
};

export type ProvisionPath = Pick<
  ResolvedProvisionCitation,
  | "unit"
  | "section"
  | "sectionSuffix"
  | "book"
  | "sectionSuperscript"
  | "paragraph"
  | "subsection"
  | "letter"
  | "point"
>;

export type {
  NotCheckedByProfile,
  ProfileChecked,
} from "./provision-profile-checked";

/**
 * Refuse a profile no check registered: a copy of a checked one keeps its
 * type but not its check.
 */
const checked = (profile: ReadableProfile): void => {
  if (!isReadableProfile(profile)) {
    panic("A provision profile must pass readableProfile before it is read");
  }
};

type AnchoredSubdivisionLevel = (typeof ANCHORED_SUBDIVISION_LEVELS)[number];

const isAnchoredLevel = (
  level: SubdivisionLevel,
): level is AnchoredSubdivisionLevel =>
  ANCHORED_SUBDIVISION_LEVELS.some((anchored) => anchored === level);

/** The anchored levels in the order the profile's publisher nests them. */
const anchoredLevelsInOrder = (
  profile: ReadableProfile,
): readonly AnchoredSubdivisionLevel[] =>
  subdivisionOrderOf(profile).filter(isAnchoredLevel);

/**
 * How the subdivisions of a path read printed, in the profile's terms
 * (`odst. 2 písm. g)`): empty when the path names the whole section.
 */
export const renderSubdivisionCitation = (
  profile: ReadableProfile,
  checkedPath: ProfileChecked<SubdivisionPath>,
): Result<string, NotCheckedByProfile> => {
  checked(profile);
  const read = checkedValueFor(profile, checkedPath);
  return read.ok
    ? Result.ok(subdivisionCitationOf(profile, read.value))
    : Result.err(read.refusal);
};

/** How a path's subdivisions read printed, for a path the core is building. */
const subdivisionCitationOf = (
  profile: ReadableProfile,
  path: SubdivisionPath,
): string => {
  checked(profile);
  const terms = profile.citationTerms;
  const parts: string[] = [];
  for (const level of anchoredLevelsInOrder(profile)) {
    const value = valueAt(path, level);
    if (value === null) {
      continue;
    }
    let term: string;
    switch (level) {
      case "paragraph":
        term = terms.paragraph ?? terms.section;
        break;
      case "letter":
      case "subsection":
      case "point":
        term = terms[level];
        break;
      default:
        level satisfies never;
        return panic(`Unhandled subdivision level ${String(level)}`);
    }
    parts.push(
      inTermOrder(
        term,
        printedPosition(term, profile.subdivisionTerms),
        markedValue(profile, level, value),
      ),
    );
  }
  return parts.join(" ");
};

/**
 * Where a citation term is printed: in the position of the profile's term
 * spelled like it, before its value where none is.
 */
const printedPosition = (
  text: string,
  terms: readonly { text: string; position?: TermPosition }[],
): TermPosition =>
  terms.find((term) => termReads(term.text, text))?.position ?? "before-value";

/** A term and a printed value, in the term's position. */
const inTermOrder = (term: string, position: TermPosition, value: string) =>
  position === "after-value" ? `${value} ${term}` : `${term} ${value}`;

/**
 * A level's value with the marks it is printed with: its first wrapper
 * where it requires one (`(2)`, `a)`), a letter's first closer otherwise.
 */
const markedValue = (
  profile: ReadableProfile,
  level: AnchoredSubdivisionLevel,
  value: string,
): string => {
  const wrapper = levelValueOf(profile, level).wrappers?.at(0);
  if (wrapper !== undefined) {
    return `${wrapper[0]}${value}${wrapper[1]}`;
  }
  return level === "letter"
    ? `${value}${letterClosers(profile).at(0) ?? ""}`
    : value;
};

/** A path's value at one anchored level, or null where it names none. */
const valueAt = (
  path: SubdivisionPath,
  level: AnchoredSubdivisionLevel,
): string | null =>
  level === "paragraph" ? (path.paragraph ?? null) : path[level];

/**
 * A section designator as a citation prints it: `6:519`, `263/A`, `385¹`,
 * `72a`.
 */
const printedSection = (
  profile: ReadableProfile,
  provision: ProvisionPath,
): string => {
  // The printed form is the profile's, as a citation is typed and read back
  // (`6:519`, `263/A`, `72a`, `385¹`), whatever the publisher's anchor
  // spells between the parts.
  const capital = new Set(profile.sectionNumberShapes).has("slash-capital");
  return [
    provision.book === undefined ? "" : `${provision.book}:`,
    String(provision.section),
    inDesignatorOrder(profile, {
      suffix:
        provision.sectionSuffix === null
          ? ""
          : `${capital ? "/" : ""}${provision.sectionSuffix}`,
      superscript: raisedDigits(provision.sectionSuperscript ?? ""),
    }),
  ].join("");
};

const renderCitation = (
  profile: ReadableProfile,
  provision: ProvisionPath,
  workIdentifier: string,
) => {
  const terms = profile.citationTerms;
  const term = provision.unit === "article" ? terms.article : terms.section;
  const parts = [
    inTermOrder(
      term,
      printedPosition(term, profile.sectionTerms),
      printedSection(profile, provision),
    ),
  ];
  const subdivisions = subdivisionCitationOf(profile, provision);
  if (subdivisions !== "") {
    parts.push(subdivisions);
  }
  return `${parts.join(" ")} ${workIdentifier}`;
};

/**
 * The publisher anchor of a provision path, in the profile's scheme: one
 * segment per named level, the same anchor a resolved citation carries.
 */
export const renderProvisionAnchor = (
  profile: ReadableProfile,
  checkedPath: ProfileChecked<ProvisionPath>,
): Result<string, NotCheckedByProfile> => {
  checked(profile);
  const read = checkedValueFor(profile, checkedPath);
  return read.ok
    ? Result.ok(anchorOf(profile, read.value))
    : Result.err(read.refusal);
};

/** The anchor of a path the core is building or checking. */
const anchorOf = (
  profile: ReadableProfile,
  resolved: ProvisionPath,
): string => {
  checked(profile);
  const scheme = profile.anchor;
  const segments = [
    `${statuteAnchorKindPrefix(scheme, resolved.unit)}${statuteSectionDesignator(
      scheme,
      {
        book: resolved.book,
        section: resolved.section,
        suffix: resolved.sectionSuffix ?? undefined,
        superscript: resolved.sectionSuperscript,
      },
    )}`,
  ];
  for (const level of anchoredLevelsInOrder(profile)) {
    const value = valueAt(resolved, level);
    if (value !== null) {
      // A checked profile reads no level its scheme has no kind for.
      const prefix =
        optionalStatuteAnchorKindPrefix(scheme, level) ??
        panic(`The anchor scheme has no ${level} kind`);
      segments.push(`${prefix}${statuteSubdivisionDesignator(scheme, value)}`);
    }
  }
  return segments.join(scheme.segmentSeparator);
};

/**
 * Whether the profile reads a designator with these parts: a book, a
 * superscript and a capital suffix only where it states their shapes, and a
 * suffix in the case its citations give it (lower, or the publisher's upper
 * after a slash). Anything else is an anchor it could never have minted.
 */
const readsDesignator = (
  profile: ReadableProfile,
  { book, suffix, superscript }: StatuteSectionDesignatorParts,
): boolean => {
  const shapes = new Set(profile.sectionNumberShapes);
  const capital = shapes.has("slash-capital");
  return (
    (book === undefined || shapes.has("book-colon")) &&
    (superscript === undefined || shapes.has("superscript")) &&
    (suffix === undefined ||
      (capital ? /^\p{Lu}$/u.test(suffix) : /^\p{Ll}+$/u.test(suffix)))
  );
};

/** Why a profile cannot spell a path: the path is refused, never coerced. */
export type ProvisionPathRefusal =
  | { reason: "undeclared-book" }
  | { reason: "undeclared-superscript" }
  | { reason: "suffix-case" }
  | { reason: "undeclared-paragraph" }
  | { reason: "value-shape"; part: ProvisionPathPart }
  | { reason: "not-canonical"; part: ProvisionPathPart }
  | { reason: "anchor-round-trip" };

/** The parts of a path a refusal can name. */
export type ProvisionPathPart =
  | "section"
  | "sectionSuffix"
  | "book"
  | "sectionSuperscript"
  | AnchoredSubdivisionLevel;

/**
 * A book and a superscript as the reader stores them, without leading zeros:
 * a superscript has up to three digits (`479¹⁰⁰`).
 */
const CANONICAL_SMALL_NUMBERS = {
  book: /^(?:0|[1-9]\d?)$/u,
  sectionSuperscript: /^(?:0|[1-9]\d{0,2})$/u,
} as const;

const LETTER_RUN_RE = new RegExp(`^${LETTER_RUN}$`, "u");

/**
 * The first part of a path not in the form any profile's readers store it,
 * or null: a whole section number, a one-letter suffix or a letter run in
 * lower case, books and
 * superscripts without leading zeros, and every other value in `plainValue`
 * form. Needs no profile: what a stored path may look like before anyone
 * knows which profile reads it.
 */
export const nonCanonicalStoredPart = (
  path: ProvisionPath,
): ProvisionPathPart | null => {
  if (!Number.isSafeInteger(path.section) || path.section < 0) {
    return "section";
  }
  if (
    path.sectionSuffix !== null &&
    !/^[A-Z]$/u.test(path.sectionSuffix) &&
    !LETTER_RUN_RE.test(path.sectionSuffix)
  ) {
    return "sectionSuffix";
  }
  for (const part of ["book", "sectionSuperscript"] as const) {
    const value = path[part];
    if (value !== undefined && !CANONICAL_SMALL_NUMBERS[part].test(value)) {
      return part;
    }
  }
  for (const level of ANCHORED_SUBDIVISION_LEVELS) {
    const value = valueAt(path, level);
    if (value !== null && value !== plainValue(value)) {
      return level;
    }
  }
  return null;
};

/**
 * The first part of a path not in the form this profile's readers store
 * it, or null: the stored form, with a suffix in the profile's case (lower,
 * or a capital after a slash) and of several letters only where the profile
 * states them.
 */
const nonCanonicalPart = (
  profile: ReadableProfile,
  path: ProvisionPath,
): ProvisionPathPart | null => {
  const stored = nonCanonicalStoredPart(path);
  if (stored !== null) {
    return stored;
  }
  return path.sectionSuffix === null ||
    storedSuffixPattern(profile).test(path.sectionSuffix)
    ? null
    : "sectionSuffix";
};

const storedSuffixPattern = (profile: ReadableProfile): RegExp => {
  const shapes = new Set(profile.sectionNumberShapes);
  if (shapes.has("slash-capital")) {
    return /^[A-Z]$/u;
  }
  return shapes.has("letter-run")
    ? new RegExp(`^${letterRunSource(profile)}$`, "u")
    : /^[a-z]$/u;
};

/** The path's designator parts the profile would not read, as a refusal. */
const designatorRefusal = (
  profile: ReadableProfile,
  path: ProvisionPath,
): ProvisionPathRefusal | null => {
  const shapes = new Set(profile.sectionNumberShapes);
  if (path.book !== undefined && !shapes.has("book-colon")) {
    return { reason: "undeclared-book" };
  }
  if (path.sectionSuperscript !== undefined && !shapes.has("superscript")) {
    return { reason: "undeclared-superscript" };
  }
  return readsDesignator(profile, {
    section: path.section,
    suffix: path.sectionSuffix ?? undefined,
  })
    ? null
    : { reason: "suffix-case" };
};

const sameValue = (left: unknown, right: unknown) =>
  (left ?? null) === (right ?? null);

/** Whether two paths name the same provision, absent and null alike. */
const samePath = (left: ProvisionPath, right: ProvisionPath): boolean =>
  (
    [
      "unit",
      "section",
      "sectionSuffix",
      "book",
      "sectionSuperscript",
      "paragraph",
      "subsection",
      "letter",
      "point",
    ] as const
  ).every((key) => sameValue(left[key], right[key]));

/** A stored level value as the profile spells it: Roman levels store digits. */
const storedValuePattern = (
  profile: ReadableProfile,
  level: AnchoredSubdivisionLevel,
): RegExp =>
  new RegExp(
    String.raw`^(?:${SHAPE_VALUES[levelValueOf(profile, level).shape](profile)})$`,
    "u",
  );

/**
 * The first part whose value the profile's resolver would never emit, or
 * null: a section number past its digits, or a level value outside the
 * level's shape in the profile.
 */
const outsideResolver = (
  profile: ReadableProfile,
  path: ProvisionPath,
): ProvisionPathPart | null => {
  if (String(path.section).length > SECTION_DIGITS) {
    return "section";
  }
  for (const level of ANCHORED_SUBDIVISION_LEVELS) {
    const value = valueAt(path, level);
    if (value !== null && !storedValuePattern(profile, level).test(value)) {
      return level;
    }
  }
  return null;
};

/**
 * The extraction grammar of a jurisdiction, as any grammar: one profiled
 * later may have none yet.
 */
const grammarOf = (
  jurisdiction: CaseLawJurisdiction,
): ProvisionCitationGrammar => PROVISION_CITATION_GRAMMARS[jurisdiction];

/**
 * Whether the extraction grammar of the profile's jurisdiction emits this
 * path, by the grammar's own level patterns: a path it reads normalises to
 * itself. A grammar names no book, superscript or paragraph.
 */
const emittedByGrammar = (
  profile: ReadableProfile,
  path: ProvisionPath,
): boolean => {
  const grammar = grammarOf(profile.jurisdiction);
  if (
    grammar.status !== "supported" ||
    grammar.unit !== path.unit ||
    path.book !== undefined ||
    path.sectionSuperscript !== undefined ||
    path.paragraph !== undefined
  ) {
    return false;
  }
  const normalized = grammar.normalizeReference({
    unit: path.unit,
    section: path.section,
    sectionSuffix: path.sectionSuffix,
    subsection: path.subsection,
    letter: path.letter,
    point: path.point,
    sentence: null,
    openEnded: false,
  });
  return normalized !== null && samePath(normalized, path);
};

/**
 * The path, where the profile can spell it, or why not: every part it
 * names must be one the profile states, in the one form the readers store
 * (`1`, never `01`); its values must be ones the profile's resolver or its
 * jurisdiction's extraction grammar emits, each by its own patterns; and
 * the path must come back unchanged from its anchor.
 */
export const checkProvisionPathWithProfile = (
  profile: ReadableProfile,
  path: ProvisionPath,
): Result<ProfileChecked<ProvisionPath>, ProvisionPathRefusal> => {
  checked(profile);
  const designator = designatorRefusal(profile, path);
  if (designator !== null) {
    return Result.err(designator);
  }
  const nonCanonical = nonCanonicalPart(profile, path);
  if (nonCanonical !== null) {
    return Result.err({ reason: "not-canonical", part: nonCanonical });
  }
  if (
    path.paragraph !== undefined &&
    (optionalStatuteAnchorKindPrefix(profile.anchor, "paragraph") === null ||
      !profile.subdivisionTerms.some(({ level }) => level === "paragraph"))
  ) {
    return Result.err({ reason: "undeclared-paragraph" });
  }
  // A path either of the profile's readers emits: the resolver, or the
  // extraction grammar of its jurisdiction, each by its own patterns.
  const outside = outsideResolver(profile, path);
  if (outside !== null && !emittedByGrammar(profile, path)) {
    return Result.err({ reason: "value-shape", part: outside });
  }
  const read = parseAnchor(profile, anchorOf(profile, path));
  return read !== null && samePath(read, path)
    ? Result.ok(profileChecked(profile, path))
    : Result.err({ reason: "anchor-round-trip" });
};

/**
 * The provision path a publisher anchor names, read through the same scheme
 * that minted it. Only an anchor that renders back to itself is read, so
 * anything else (a heading id, a reordered path) names no provision.
 */
const parseAnchor = (
  profile: ReadableProfile,
  anchor: string,
): ProvisionPath | null => {
  checked(profile);
  const scheme = profile.anchor;
  const [head, ...rest] = anchor.split(scheme.segmentSeparator);
  const unit = SECTION_UNITS.find((candidate) =>
    head?.startsWith(statuteAnchorKindPrefix(scheme, candidate)),
  );
  if (head === undefined || unit === undefined) {
    return null;
  }
  const designator = readStatuteSectionDesignator(
    scheme,
    head.slice(statuteAnchorKindPrefix(scheme, unit).length),
  );
  if (designator === null || !readsDesignator(profile, designator)) {
    return null;
  }
  const valueOf = (level: AnchoredSubdivisionLevel): string | null => {
    const prefix = optionalStatuteAnchorKindPrefix(scheme, level);
    const segment =
      prefix === null
        ? undefined
        : rest.find((part) => part.startsWith(prefix));
    return prefix === null || segment === undefined
      ? null
      : readStatuteSubdivisionDesignator(scheme, segment.slice(prefix.length));
  };
  const paragraph = valueOf("paragraph");
  const path: ProvisionPath = {
    unit,
    section: designator.section,
    sectionSuffix: designator.suffix ?? null,
    ...(designator.book === undefined ? {} : { book: designator.book }),
    ...(designator.superscript === undefined
      ? {}
      : { sectionSuperscript: designator.superscript }),
    ...(paragraph === null ? {} : { paragraph }),
    subsection: valueOf("subsection"),
    letter: valueOf("letter"),
    point: valueOf("point"),
  };
  return anchorOf(profile, path) === anchor ? path : null;
};

/**
 * How a publisher anchor reads printed (`par_106-odst_4` in `262/2006 Sb.` is
 * `§ 106 odst. 4 262/2006 Sb.`), in the spelling a resolved citation echoes.
 * Null where the jurisdiction has no profile, or the anchor names no
 * provision under it.
 */
export const anchorProvisionCitation = ({
  anchor,
  jurisdiction,
  workIdentifier,
}: {
  anchor: string;
  jurisdiction: string;
  workIdentifier: string;
}): string | null => {
  const profile = provisionCitationProfileFor(jurisdiction);
  return profile === null
    ? null
    : readAnchorCitation(profile, { anchor, workIdentifier });
};

/**
 * How a publisher anchor reads printed in one profile's spelling, or null
 * where the anchor names no provision in its scheme.
 */
export const readAnchorCitation = (
  profile: ReadableProfile,
  { anchor, workIdentifier }: { anchor: string; workIdentifier: string },
): string | null => {
  const path = parseAnchor(profile, anchor);
  return path === null ? null : renderCitation(profile, path, workIdentifier);
};

const DATE_PATTERN = /\d{1,2}\.\s*\d{1,2}\.\s*\d{4}/gu;

/**
 * The text up to the first words that state a version of the act, out of the
 * profile's own lists: `z późn. zm.`, `w brzmieniu z 2020 r.`
 */
const beforeVersionWording = (
  text: string,
  { profile, versionYearWording }: CompiledResolver,
): string => {
  const statement = text.slice(0, versionStatementStart(text, profile));
  const year = versionYearWording.exec(statement);
  return year === null ? statement : statement.slice(0, year.index);
};

/**
 * Whether the text after the first provision still names another one once
 * everything a single citation may carry there is set aside: act names,
 * gazette numbers, and the dates and years of a version. Any number, lettered
 * item or and-following marker left over belongs to a further provision,
 * however it is joined (`§ 316 odst. 2 ZP a 3 ZP`, `§ 2910 OZ a násl.`), so
 * the filter is refused rather than narrowed to the first. Structural, not a
 * list of joining forms.
 */
const namesFurtherProvision = (
  after: string,
  path: { letter: string | null },
  resolver: CompiledResolver,
): boolean => {
  const withoutGazette = after.replace(
    new RegExp(resolver.gazette.source, "giu"),
    (match) => " ".repeat(match.length),
  );
  const names = matchNamedActs(withoutGazette, resolver);
  const withNamesAs = (mask: string): string => {
    let text = withoutGazette;
    for (const { start, end } of names) {
      text = `${text.slice(0, start).padEnd(end, mask)}${text.slice(end)}`;
    }
    return text;
  };
  if (
    path.letter !== null &&
    levelValueOf(resolver.profile, "letter").refusesUnread === true
  ) {
    const masked = withNamesAs(NAME_MASK);
    if (
      resolver.unreadLetterContinuation.test(masked) ||
      resolver.unreadLetterContinuation.test(
        beforeVersionWording(masked, resolver),
      )
    ) {
      return true;
    }
  }
  const residual = withNamesAs(" ")
    .replace(resolver.sentenceDesignator, (match) => " ".repeat(match.length))
    .replace(DATE_PATTERN, (match) => " ".repeat(match.length))
    // Only a year the version wording introduces: `plus 2021` is a number.
    .replace(resolver.versionYear, (match) => " ".repeat(match.length));
  return (
    /\d/u.test(residual) ||
    resolver.letteredItem.test(residual) ||
    resolver.andFollowing.test(residual)
  );
};

/**
 * Whether the text after a provision's path continues it into a list or a
 * range, or names another provision past the act's name.
 */
const namesAnotherAfter = (
  after: string,
  path: { letter: string | null },
  resolver: CompiledResolver,
): boolean =>
  resolver.continuation.test(after) ||
  (path.letter !== null && resolver.letterContinuation.test(after)) ||
  // A second provision anywhere after the first (`§ 316 ZP a § 317 ZP`),
  // past an act name the continuation check cannot see across.
  findSection(resolver, after) !== null ||
  resolver.laterSubdivision.test(after) ||
  resolver.unreadTerm.test(after) ||
  resolver.laterBareContinuation.test(after) ||
  (path.letter !== null && resolver.laterLetterContinuation.test(after)) ||
  namesFurtherProvision(after, path, resolver);

export type SubdivisionPath = {
  /** A paragraph inside an article; only where the profile reads one. */
  paragraph?: string;
  subsection: string | null;
  letter: string | null;
  point: string | null;
};

/** A value as anchors spell it: lower case, no leading zeros, Roman as digits. */
/**
 * How a value the pattern read stands: as a Roman number, as the level's
 * own value (lower case, no leading zeros), or as nothing. A Roman numeral
 * counts only in capitals or with its closer, so a lower-case word of the
 * running text (`bod v`, `in civil`) is never a number; where the level's
 * shape also reads it (`c` among letters), it stays that value.
 */
const valueReading = (
  value: string,
  closer: string | undefined,
  profile: JurisdictionProfile,
  level: SubdivisionLevel,
): string | null => {
  const spec = levelValueOf(profile, level);
  const plain = plainValue(value);
  const roman = readCanonicalRoman(value);
  if (spec.roman !== true || roman === null) {
    return plain;
  }
  if (value === value.toUpperCase() || (closer ?? "") !== "") {
    return String(roman);
  }
  return SHAPE_VALUE_EXACT_RES[spec.shape].test(value) ? plain : null;
};

/**
 * The subdivisions printed after a section, read until text stops naming
 * one, with where the path ends. A sentence designator is read and dropped:
 * publisher anchors stop at points.
 */
const readSubdivisionPath = (
  text: string,
  start: number,
  resolver: CompiledResolver,
  unit: SectionUnit | null,
): { path: SubdivisionPath; end: number; repeated: boolean } => {
  const { profile } = resolver;
  let path: SubdivisionPath = { subsection: null, letter: null, point: null };
  // A level named twice (`odst. 2, odst. 3`) is two provisions, never the
  // last one read.
  let repeated = false;
  let cursor = start;
  // `§ 316/2` is the shorthand for a subsection, where a subsection is not
  // printed between marks (`/2/ bekezdés`).
  const slash = resolver.slashSubsection
    ? /^\s*\/\s*(?<value>\d{1,4}[a-z]?)(?![\p{L}\p{N}])/iu.exec(
        text.slice(cursor),
      )
    : null;
  const slashValue = slash?.groups?.["value"];
  if (slash !== null && slashValue !== undefined) {
    path = {
      ...path,
      subsection: plainValue(slashValue),
    };
    cursor += slash[0].length;
  }
  for (;;) {
    const remaining = text.slice(cursor);
    // A term bound to a unit (`§` after `art.`) is read only straight after
    // that unit's number; anywhere else it is not this level.
    const atSection = cursor === start;
    const step = resolver.subdivisions
      .filter(
        ({ after }) =>
          after === undefined ||
          (atSection && unit !== null && after.includes(unit)),
      )
      .map(({ pattern, level }) => ({ match: pattern.exec(remaining), level }))
      .find(({ match }) => match !== null);
    const match = step?.match ?? null;
    const value = match?.groups?.["value"];
    if (step === undefined || match === null || value === undefined) {
      return { path, end: cursor, repeated };
    }
    const canonical = valueReading(
      value,
      match.groups?.["closer"],
      profile,
      step.level,
    );
    if (canonical === null) {
      return { path, end: cursor, repeated };
    }
    switch (step.level) {
      case "paragraph":
        repeated ||= path.paragraph !== undefined;
        path = { ...path, paragraph: canonical };
        break;
      case "subsection":
        repeated ||= path.subsection !== null;
        path = { ...path, subsection: canonical };
        break;
      case "letter":
        repeated ||= path.letter !== null;
        path = { ...path, letter: canonical };
        break;
      case "point":
        repeated ||= path.point !== null;
        path = { ...path, point: canonical };
        break;
      case "sentence":
        break;
      default:
        step.level satisfies never;
        return panic(`Unknown subdivision level ${String(step.level)}`);
    }
    cursor += match[0].length;
  }
};

/**
 * The subdivisions written after a section number that is already read
 * (`odst. 2 písm. g)`, `/2`, `písm. h)`), in the profile's spelling. Null
 * when anything else is left over or a level is named twice: the text then
 * names no single provision's path.
 */
/** The superscript a section designator printed, in digits (`¹` is `1`). */
const superscriptOf = (
  groups: Readonly<Record<string, string | undefined>>,
): string | undefined => {
  const raised = groups["superscript"];
  return raised === undefined ? undefined : plainDigits(raised);
};

/**
 * Whether a section designator carries a bracket or a caret after its
 * number: in prose that is a footnote as often as a superscript, so the
 * reading abstains rather than pick one. In a typed citation `normalize` has
 * written it as printed.
 */
const footnoteLike = (
  groups: Readonly<Record<string, string | undefined>>,
): boolean => groups["typed"] !== undefined;

/**
 * A section designator's parts beyond its number: a suffix (a capital in
 * the publisher's case, a letter in lower case), and a book and superscript
 * where printed.
 */
const designatorParts = (
  groups: Readonly<Record<string, string | undefined>>,
) => {
  const printedBook = groups["book"];
  const book = printedBook === undefined ? undefined : plainValue(printedBook);
  const printedSuperscript = superscriptOf(groups);
  const superscript =
    printedSuperscript === undefined
      ? undefined
      : plainValue(printedSuperscript);
  return {
    sectionSuffix:
      groups["capital"]?.toUpperCase() ??
      groups["suffix"]?.toLowerCase() ??
      null,
    ...(book === undefined ? {} : { book }),
    ...(superscript === undefined ? {} : { sectionSuperscript: superscript }),
  };
};

/** The unit a section term names; a term typed without its period is the same term. */
const unitOfTerm = (resolver: CompiledResolver, term: string): SectionUnit => {
  const termKey = foldKey(term);
  return (
    resolver.sectionUnits.get(termKey) ??
    resolver.sectionUnits.get(`${termKey}.`) ??
    "section"
  );
};

export const readSectionSubdivisions = (
  text: string,
  profile: ReadableProfile,
  /** The unit of the section the text follows; a term bound to a unit needs it. */
  unit: SectionUnit | null = null,
): ProfileChecked<SubdivisionPath> | null => {
  const normalized = normalize(text, profile);
  const { path, end, repeated } = readSubdivisionPath(
    normalized,
    0,
    compiledFor(profile),
    unit,
  );
  return repeated || normalized.slice(end).trim() !== ""
    ? null
    : profileChecked(profile, path);
};

type ActRefusal = Extract<
  ProvisionCitationResolution,
  { status: "no_act" | "ambiguous_act" }
>;

type ActResolution =
  | { kind: "work"; work: WorkIdentifier; unit: SectionUnit | undefined }
  | { kind: "refused"; resolution: ActRefusal };

/**
 * The act the rest of the citation names: a gazette number outright, else
 * an alias or title read for the citing date. `unit` is undefined only for a
 * number the profile does not list, whose unit nothing can check.
 */
const resolveAct = (
  around: AroundProvision,
  resolver: CompiledResolver,
  profile: JurisdictionProfile,
  citedOn: string,
): ActResolution => {
  const rest = restOf(around);
  const numbered = readGazetteActs(rest, resolver, profile);
  if (numbered.length > 1) {
    return {
      kind: "refused",
      resolution: {
        status: "ambiguous_act",
        candidates: numbered.map((work) => ({
          work,
          workIdentifier: formatWorkIdentifier(work),
        })),
      },
    };
  }
  const [gazette] = numbered;
  if (gazette !== undefined) {
    // A name beside the number must be one the numbered act ever bore, in
    // any window (`č. 40/1964 Sb., občanský zákoník` is the old code by
    // number); a name of another act (`ZP č. 89/2012 Sb.`) makes it two.
    // Each name is checked on its own: one matching title must not excuse
    // a conflicting one beside it (`č. 89/2012 Sb., občanský zákoník nebo
    // ZP`). Entries at one span are one spelling read by its windows.
    const named = matchNamedActs(rest, resolver);
    const spans = new Map<string, NamedActMatch[]>();
    for (const match of named) {
      const key = `${String(match.start)}:${String(match.end)}`;
      spans.set(key, [...(spans.get(key) ?? []), match]);
    }
    const conflicting = [...spans.values()].filter(
      (group) =>
        !group.some(({ entry }) => sameWork(entry.identifier, gazette)),
    );
    if (conflicting.length > 0) {
      const candidates: WorkIdentifier[] = [gazette];
      for (const { entry } of conflicting.flat()) {
        if (!candidates.some((work) => sameWork(work, entry.identifier))) {
          candidates.push(entry.identifier);
        }
      }
      return {
        kind: "refused",
        resolution: {
          status: "ambiguous_act",
          candidates: candidates.map((work) => ({
            work,
            workIdentifier: formatWorkIdentifier(work),
          })),
        },
      };
    }
    // A number the profile knows carries that act's unit (`§ 10 zákona
    // č. 2/1993 Sb.` names the Charter, which has articles); an act the
    // profile does not list is taken as numbered.
    const known = resolver.acts.find(({ entry }) =>
      sameWork(entry.identifier, gazette),
    );
    return {
      kind: "work",
      work: gazette,
      unit: known === undefined ? undefined : (known.entry.unit ?? "section"),
    };
  }
  const named = readNamedAct(around, resolver, citedOn);
  const [work, ...others] = named.kind === "none" ? [] : named.works;
  if (named.kind === "none" || work === undefined) {
    return { kind: "refused", resolution: { status: "no_act" } };
  }
  if (others.length > 0) {
    return {
      kind: "refused",
      resolution: {
        status: "ambiguous_act",
        candidates: named.works.map((candidate) => ({
          work: candidate,
          workIdentifier: formatWorkIdentifier(candidate),
        })),
      },
    };
  }
  return { kind: "work", work, unit: named.units[0] ?? "section" };
};

/**
 * Reads one provision citation against a jurisdiction's citation profile:
 * the same aliases, titles, collections and recodification windows the
 * corpus extraction reads, so a provision a caller names resolves to the
 * identity the corpus links decisions to.
 */
/**
 * The same reader over any profile, admitted or not: for tools, tests and
 * offline measurement only, through the `provision-citation-resolve-tools`
 * entry; request paths read through `provision-citation-resolve`, which
 * admits only the admitted registry's own profiles.
 */
export const resolveProvisionCitationWithProfile = ({
  text,
  profile,
  citedOn,
  context,
}: ResolveWithProfileOptions): ProvisionCitationResolution => {
  const resolver = compiledFor(profile);
  const normalized = normalize(text, profile, context);
  const found = findSection(resolver, normalized);
  const section = found?.match ?? null;
  const term = section?.groups?.["term"];
  const number = section?.groups?.["number"];
  if (section === null || term === undefined || number === undefined) {
    return { status: "no_provision" };
  }
  if (footnoteLike(section.groups ?? {})) {
    return { status: "no_provision" };
  }
  const unit = unitOfTerm(resolver, term);
  const { path, end, repeated } = readSubdivisionPath(
    normalized,
    section.index + section[0].length,
    resolver,
    unit,
  );
  const after = normalized.slice(end);
  if (
    // `§§` is the plural designator: it always introduces more than one.
    term.startsWith("§§") ||
    // A term printed after its value governs every value listed before it
    // (`41. vagy 56. §-a`).
    (found?.position === "after-value" &&
      resolver.enumeratedBefore.test(normalized.slice(0, section.index))) ||
    repeated ||
    namesAnotherAfter(after, path, resolver)
  ) {
    return { status: "multiple_provisions" };
  }
  const act = resolveAct(
    { before: normalized.slice(0, section.index), after },
    resolver,
    profile,
    citedOn,
  );
  if (act.kind === "refused") {
    return act.resolution;
  }
  const workIdentifier = formatWorkIdentifier(act.work);
  if (act.unit !== undefined && act.unit !== unit) {
    return { status: "unit_mismatch", work: act.work, workIdentifier };
  }
  const resolved = {
    work: act.work,
    workIdentifier,
    unit,
    section: digitsOf(number),
    ...designatorParts(section.groups ?? {}),
    ...path,
  };
  return {
    status: "resolved",
    ...resolved,
    anchor: anchorOf(resolver.profile, resolved),
    citation: renderCitation(
      resolver.profile,
      resolved,
      resolved.workIdentifier,
    ),
  };
};

type ActCitationResolution =
  | { status: "resolved"; work: WorkIdentifier; workIdentifier: string }
  /** `actName` is the words that name the act, any provision set aside. */
  | { status: "no_act"; actName: string }
  | Extract<ProvisionCitationResolution, { status: "ambiguous_act" }>;

/** Brackets and separators around an act name once its provision is cut. */
const LEADING_NAME_EDGES = new Set(["[", "(", ",", ";", ":"]);
const TRAILING_NAME_EDGES = new Set(["]", ")", ",", ";", ":"]);
const WHITESPACE = /^\s$/u;

// A scan from each end rather than an anchored regex: alternating `+` runs
// backtrack quadratically on a long run of separators.
const trimNameEdges = (text: string): string => {
  let start = 0;
  let end = text.length;
  while (
    start < end &&
    (LEADING_NAME_EDGES.has(text.charAt(start)) ||
      WHITESPACE.test(text.charAt(start)))
  ) {
    start += 1;
  }
  while (
    end > start &&
    (TRAILING_NAME_EDGES.has(text.charAt(end - 1)) ||
      WHITESPACE.test(text.charAt(end - 1)))
  ) {
    end -= 1;
  }
  return text.slice(start, end);
};

/**
 * Where a version statement (`ve znění pozdějších předpisů`, `ve znění zákona
 * č. …`, `ve znění účinném do …`) starts, or the text's end: the act's name
 * comes before it, and a corpus lookup with it attached misses the name.
 */
const versionStatementStart = (
  text: string,
  { versionGrammar }: JurisdictionProfile,
): number => {
  const lower = text.toLowerCase();
  let start = text.length;
  for (const phrase of [
    ...versionGrammar.currentVersionMarkers,
    ...versionGrammar.amendmentPrefixes,
    ...versionGrammar.dateStatements.map(({ prefix }) => prefix),
  ]) {
    const at = lower.indexOf(phrase.toLowerCase());
    if (
      at !== -1 &&
      at < start &&
      (at === 0 || /[\s,;(]/u.test(lower.charAt(at - 1)))
    ) {
      start = at;
    }
  }
  return start;
};

const actNameOf = (text: string, profile: JurisdictionProfile) => {
  const normalized = normalize(text, profile);
  return trimNameEdges(
    normalized.slice(0, versionStatementStart(normalized, profile)),
  );
};

/**
 * The act a citation names, read as `resolveProvisionCitation` reads it: by
 * gazette number, alias or title for the citing date. A provision printed
 * with it (`§ 2 odst. 4 písm. b) zákona …`) is set aside, so a citation
 * names its act with or without one.
 */
export const resolveActCitation = ({
  text,
  profile,
  citedOn,
}: ResolveWithProfileOptions): ActCitationResolution => {
  const resolver = compiledFor(profile);
  const normalized = normalize(text, profile);
  const section = findSection(resolver, normalized)?.match ?? null;
  const before =
    section === null ? normalized : normalized.slice(0, section.index);
  const after =
    section === null
      ? ""
      : normalized.slice(
          readSubdivisionPath(
            normalized,
            section.index + section[0].length,
            resolver,
            unitOfTerm(resolver, section.groups?.["term"] ?? ""),
          ).end,
        );
  const act = resolveAct({ before, after }, resolver, profile, citedOn);
  if (act.kind === "work") {
    return {
      status: "resolved",
      work: act.work,
      workIdentifier: formatWorkIdentifier(act.work),
    };
  }
  switch (act.resolution.status) {
    case "no_act": {
      // An act's name follows the provision it is cited for (`§ 2 zákona
      // o …`); what precedes it is a lead-in (`Z § 2 …`, `ustanovení § 2`).
      const named = actNameOf(after, profile);
      return {
        status: "no_act",
        actName: named === "" ? actNameOf(before, profile) : named,
      };
    }
    case "ambiguous_act":
      return act.resolution;
    default:
      act.resolution satisfies never;
      return panic("Unknown act resolution");
  }
};

/**
 * The day from which a name that acts bore in turn means the act it is read
 * for on `citedOn`; null for a name no other act bore before.
 */
export const sharedActNameSince = ({
  text,
  profile,
  citedOn,
}: Pick<ResolveWithProfileOptions, "citedOn" | "profile" | "text">):
  string | null => {
  const matches = matchNamedActs(
    normalize(text, profile),
    compiledFor(profile),
  );
  const days = matches.flatMap(({ start, end, entry }) => {
    if (entry.citedUntil === undefined || entry.citedUntil > citedOn) {
      return [];
    }
    const later = matches.filter(
      (other) =>
        other.start === start &&
        other.end === end &&
        !sameWork(other.entry.identifier, entry.identifier) &&
        (other.entry.citedFrom === undefined ||
          other.entry.citedFrom <= citedOn),
    );
    // The newer act may take effect later than the older one ends.
    return later.length === 0
      ? []
      : [
          entry.citedUntil,
          ...later.flatMap((other) => other.entry.citedFrom ?? []),
        ];
  });
  return days.toSorted().at(-1) ?? null;
};

/**
 * The name with its head in the nominative (`zákona o obětech trestných
 * činů` → `zákon o obětech trestných činů`), the form a stored title states;
 * null when the name is not a head of the profile followed by more words.
 */
export const nominativeTitle = (
  name: string,
  profile: JurisdictionProfile,
): string | null => {
  const [head = "", ...words] = normalize(name, profile).split(" ");
  const lowered = head.toLowerCase();
  const spec = profile.titleHeads.find(({ forms }) => forms.includes(lowered));
  if (spec === undefined || words.length === 0) {
    return null;
  }
  return [spec.nominative, ...words].join(" ");
};
