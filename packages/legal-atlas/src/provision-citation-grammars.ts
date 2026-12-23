import { panic } from "better-result";

import { parseIntegerToken } from "@stll/agent-input/numeric-token";
import { isCaseLawJurisdiction } from "@stll/api-contract/case-law-jurisdictions";
import type { CaseLawJurisdiction } from "@stll/api-contract/case-law-jurisdictions";
import { CZE_CASE_LAW_REPORTER_SUFFIX_SOURCE } from "@stll/api-contract/statute-gazette";
import { pushEach } from "@stll/collections";
import type {
  ProvisionReference,
  ProvisionUnit,
} from "@stll/legal-ast/provision-reference";
import {
  E_SBIRKA_ANCHORS,
  statuteAnchorKindPrefix,
} from "@stll/legal-ast/statute-anchor-scheme";
import type { ListedAnchorScheme } from "@stll/legal-ast/statute-anchor-scheme";
import { normalizeUnicode, regExpEscape } from "@stll/text-normalize";

/**
 * How each jurisdiction prints a statute citation, and where it links.
 *
 * Section syntax, the abbreviations a court uses for its own acts, the
 * gazette a work is cited by, and the anchor ids its statute AST carries are
 * all jurisdiction-bound. The map is therefore total over the corpus
 * jurisdictions: a decision whose jurisdiction has no grammar reads its
 * citations as text, and onboarding one is an entry here, never another
 * country's typography applied by default.
 *
 * What is not jurisdiction-bound is the shape of a citation: a path of
 * levels (section, subsection, letter, point), each a designator plus a
 * value, and coordination that repeats only the part that changes
 * (`odst. 1 a 2`, `§§ 60 a 120`, `ust. 1 i 2`). The parser owns that shape;
 * a grammar supplies the designators, the values, and the connectors.
 */
import { parseCfrAppendixWorkIdentifier } from "./cfr-appendix";
import {
  CZ_PROFILE,
  CZ_STATUTE_COLLECTION,
} from "./cz-provision-citation-profile";
import {
  euProvisionAnchor,
  locateEuProvisionCitations,
  normalizeEuProvisionReference,
  parseEuProvisionAnchor,
  parseEuProvisionReference,
  parseEuWorkIdentifier,
} from "./eu-provision-citations";
import type { LocatedEuProvisionCitation } from "./eu-provision-citations";
import { formatWorkIdentifier } from "./provision-citation-profile";
import type {
  JurisdictionProfile,
  SectionUnit,
  TermPosition,
  WorkIdentifier,
} from "./provision-citation-profile";
import { SK_PROFILE } from "./sk-provision-citation-profile";
import {
  formatUsCodeReference,
  locateUsCodeCitations,
  normalizeUsCodeReference,
  parseUsCodeAnchor,
  parseUsCodeReference,
  parseUsCodeWorkIdentifier,
  usCodeAnchor,
  usCodeReference,
  usCodeWorkEli,
  usCodeWorkIdentifier,
} from "./us-code-citations";
import type { UsCodeWork } from "./us-code-citations";

/** The one work a printed citation names (`42 U.S.C. § 1983`), or null. */
const onlyCitedWork = (raw: string): UsCodeWork | null => {
  const text = raw.trim();
  const [only, ...others] = locateUsCodeCitations(text);
  return only === undefined ||
    others.length > 0 ||
    only.start !== 0 ||
    only.end !== text.length
    ? null
    : only.work;
};

export type StatuteAbbreviationEntry = {
  canonicalAbbreviation: string;
  eli: string;
  /** RegExp source accepting exactly this jurisdiction's printed variants. */
  patternSource: string;
  /** Profile aliases retain their case-sensitive spelling. */
  caseSensitive?: boolean;
};

export type StatuteAbbreviation = Pick<
  StatuteAbbreviationEntry,
  "canonicalAbbreviation" | "eli"
>;

/** One printed provision, located in the text it was read from. */
export type LocatedProvisionCitation = {
  abbreviation: StatuteAbbreviation;
  /** The anchor id the provision lands on in the statute AST. */
  anchor: string;
  end: number;
  /** Jurisdiction of the cited work, which is the citing court's own. */
  jurisdiction: CaseLawJurisdiction;
  reference: ProvisionReference;
  start: number;
} & (
  | Pick<LocatedEuProvisionCitation, "source" | "evidenceSpan">
  | { source?: never; evidenceSpan?: never }
);

/** One work cited by its gazette number, located in the text. */
export type LocatedGazetteCitation = {
  eli: string;
  end: number;
  jurisdiction: CaseLawJurisdiction;
  start: number;
};

/** One provision of a list, where it is printed: `5` of `§ 3 a 5`. */
export type LocatedListedProvision = {
  start: number;
  end: number;
  anchor: string;
  reference: ProvisionReference;
};

/** A list of provisions and the act whose gazette number closes it. */
export type LocatedNumberedProvisions = {
  act: LocatedGazetteCitation;
  /** In printed order; a range is its two printed ends. */
  provisions: readonly LocatedListedProvision[];
};

type GazetteWork = {
  number: string;
  year: string;
  /** A grammar that reads several collections captures their printed spelling. */
  collection?: string | undefined;
};

/** The subdivisions a citation path can name, outermost first. */
export type ProvisionLevelKey = "section" | "subsection" | "letter" | "point";

export type ProvisionLevel = {
  key: ProvisionLevelKey;
  /** RegExp source for the designator that opens this level (`§§?`, `odst\.`). */
  marker: string;
  /**
   * RegExp source for the value. A `value` group narrows what is kept, so
   * typography can be matched and dropped (`(?<value>[a-z])\)?`). With
   * `wrappers`, the bare value the marks go around.
   */
  value: string;
  /**
   * Before its value unless stated. A level whose marker follows its value
   * (`366. §-a`, `(2) bekezdés`) reads a list of values before one marker
   * (`41. vagy 56. §-a`) as one provision each.
   */
  position?: TermPosition;
  /**
   * The marks a value must carry, as the profile's `LevelValueSpec.wrappers`
   * states them: opening and closing pairs, each read whole.
   */
  wrappers?: readonly (readonly [open: string, close: string])[];
  /**
   * In a list of values before one marker, whether the values before the
   * last may go without their marks (`b, c és d. pontja`). The last value
   * always carries them.
   */
  wrapperOnLastOnly?: boolean;
};

type ProvisionCitationGrammarSpec<TJurisdiction extends CaseLawJurisdiction> = {
  /** Abbreviations courts of this jurisdiction use for its own acts. */
  abbreviations: readonly StatuteAbbreviationEntry[];
  /**
   * The publisher's anchor scheme the grammar mints anchors in: each level's
   * segment kind, the section's by the grammar's unit, and the separator.
   */
  anchors: ListedAnchorScheme;
  /**
   * RegExp sources that join provisions in one citation (`,`, `a`, `i`).
   * Whitespace around a connector is the parser's; a word connector guards
   * its own end (`a(?=\s)`) so it does not open a longer word.
   */
  connectors: readonly string[];
  gazette: {
    eli: (work: GazetteWork) => string;
    identifier: (work: GazetteWork) => string;
    /** RegExp source with `number` and `year` groups, no flags. */
    source: string;
  };
  jurisdiction: TJurisdiction;
  /**
   * The citation path, outermost level first, starting with `section`. A
   * printed citation names a prefix of it; coordination continues at the
   * level it names.
   */
  levels: readonly [ProvisionLevel, ...ProvisionLevel[]];
  /**
   * Where the act stands: after the chain (`§ 52 odst. 1 ZP`, the default),
   * or before it (`a Ptk. 366. §-a`), with nothing but whitespace between.
   */
  actPosition?: "after-chain" | "before-chain";
  /**
   * Articles, read through when looking for a level the chain did not read:
   * before the act (`a) pontja a Ptk. 5. §`) and before a value after the
   * chain (`bekezdésének az a/ pontjára`). Only for a grammar that reads
   * markers after values.
   */
  articles?: readonly string[];
  /**
   * Pattern sources of the modifiers that can stand between a level and
   * the next value (`104. § új (5) bekezdése`), read through like the
   * connectors when looking for a level the chain did not read, so such a
   * citation is never read as the provision above it. A closed list taken
   * from decisions. Only for a grammar that reads markers after values.
   */
  modifiers?: readonly string[];
  /**
   * Ordinal words a decision may print as a level's value (`első
   * bekezdése`, `utolsó bekezdése`): a closed list taken from decisions,
   * read as a value when looking for a deeper level a chain did not read.
   * Only for a grammar that reads markers after values.
   */
  ordinals?: readonly string[];
  /**
   * The sentence a citation may name between its path and the act
   * (`§ 18 ods. 2 prvá veta SSP`, `odst. 1 věta druhá s. ř. s.`). It refines
   * the last provision and is recorded, never anchored.
   */
  sentence?: SentenceSpec;
  /**
   * What a list closed by a gazette number is printed with (`§ 3 a 5 zákona
   * č. 1/2000 Sb.`). A grammar without it reads no such lists.
   */
  numberedList?: NumberedListSpec;
  unit: ProvisionUnit;
};

type NumberedListSpec = Pick<
  JurisdictionProfile,
  | "actLeadIns"
  | "andFollowingMarkers"
  | "enumerationConnectors"
  | "rangeConnectors"
>;

type SentenceSpec = {
  terms: readonly string[];
  /** Ordinal words mapped to their digit. */
  ordinals: Readonly<Record<string, string>>;
};

export type SupportedProvisionCitationGrammar<
  TJurisdiction extends CaseLawJurisdiction = CaseLawJurisdiction,
> = {
  anchor: (reference: ProvisionReference) => string;
  parseAnchor: (raw: string) => ProvisionReference | null;
  unit: ProvisionUnit;
  gazette: {
    parse: (raw: string) => { identifier: string; eli: string } | null;
  };
  jurisdiction: TJurisdiction;
  locateAbbreviatedProvisions: (text: string) => LocatedProvisionCitation[];
  locateGazetteCitations: (text: string) => LocatedGazetteCitation[];
  /**
   * Every list of provisions directly before an act's gazette number, each
   * provision with its own place: `§ 3 odst. 2 a 3 zákona č. 1/2000 Sb.`
   * names subsections 2 and 3 of § 3. A single provision is a list of one.
   */
  locateNumberedProvisions: (text: string) => LocatedNumberedProvisions[];
  parseReference: (raw: string) => ProvisionReference | null;
  /**
   * The provisions a citation's own words name, from its first designator,
   * whatever names the act after them: `§ 240 odst. 1 a 2 OSŘ` names
   * subsections 1 and 2 of § 240. A link's label can be narrower than the
   * provision its address lands on, and this is what it narrows to.
   */
  readLabelProvisions: (text: string) => ProvisionReference[];
  normalizeReference: (
    reference: ProvisionReference,
  ) => ProvisionReference | null;
  /** Where this grammar's references can be opened. */
  target: "hosted" | "publisher";
  /**
   * How a reference reads back to a lawyer. `catalog`: the section sign or
   * article word, then each subdivision named in the reader's language
   * (`§ 46 para. 1 lit. a)`). `printed`: the jurisdiction prints its
   * citations in one form whatever the reader's language (`§ 1983(a)(1)`),
   * and the grammar renders it.
   */
  citationForm:
    | { type: "catalog" }
    | { type: "printed"; format: (reference: ProvisionReference) => string };
  status: "supported";
};

export type ProvisionCitationGrammar<
  TJurisdiction extends CaseLawJurisdiction = CaseLawJurisdiction,
> =
  | SupportedProvisionCitationGrammar<TJurisdiction>
  | { jurisdiction: TJurisdiction; status: "unsupported" };

const SECTION_VALUE = /^(?<number>\d+)(?<suffix>\p{L}*)$/u;
const WHITESPACE = /\s*/uy;
/** A bare coordinated value must end where a word ends, or `a) a s. ř. s.` reads `s` as a letter. */
const VALUE_BOUNDARY = /(?![\p{L}\p{N}])/uy;

type CompiledLevel = {
  key: ProvisionLevelKey;
  marker: RegExp;
  value: RegExp;
  position: TermPosition;
  /** One of the level's wrappers whole around its value, or null. */
  wrapped: RegExp | null;
  wrapperOnLastOnly: boolean;
};

/** One value read before an after-value marker. */
type ListedValue = { value: string; end: number; wrapped: boolean };

/**
 * How far before a chain an act standing before it is looked for (the
 * act and the gap after it must fit), and how far before that act another
 * act joined to it is looked for.
 */
const ACT_LOOKBACK = 160;

/** How far before a chain what it may continue is looked for. */
const ADJACENT_LOOKBACK = 80;

/**
 * Every dash and minus a range may be printed with, the hyphen-minus last:
 * spliced into a character class, it stays a literal there.
 */
const DASHES = "‐‑‒–—―−-";

/** How many bare values joined by connectors are followed past a chain. */
const ADJACENT_DEPTH = 3;
/** How far a clause after a chain is read for a deeper level it cites. */
const CLAUSE_LOOKAHEAD = 400;

/** An ordinal period straight after a value printed before its marker (`41.`). */
const ORDINAL_PERIOD = /\./uy;

/**
 * The connectors as alternatives of one group. An empty list never
 * matches: a grammar that states no connector coordinates nothing, and an
 * empty alternative would read bare whitespace as one (`5. 6. §`).
 */
const connectorAlternatives = (connectors: readonly string[]): string =>
  connectors.length === 0
    ? "(?!)"
    : connectors.map(withoutNamedGroups).join("|");

/**
 * Each wrapper as one whole alternative around `inner`: an opening mark
 * with its own closing mark, longest pair first.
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

/** A pattern source with its named groups made plain, so it can repeat. */
const withoutNamedGroups = (source: string): string =>
  source.replaceAll(/\(\?<[A-Za-z][A-Za-z0-9]*>/gu, "(?:");

/**
 * Where a citation can start: the first level's marker, or, for a marker
 * printed after its value, the list of values (wrapped or bare, with an
 * ordinal period) that ends in the marker.
 */
const openerSource = (
  level: ProvisionLevel,
  connectors: readonly string[],
): string => {
  if ((level.position ?? "before-value") === "before-value") {
    return level.marker;
  }
  const value = withoutNamedGroups(level.value);
  const item = `(?:${
    level.wrappers === undefined
      ? ""
      : `${wrapperAlternatives(level.wrappers, `(?:${value})`)}|`
  }(?:${value})\\.?)`;
  const joint = `\\s*(?:${connectorAlternatives(connectors)})\\s*`;
  return String.raw`(?<![\p{L}\p{N}])${item}(?:${joint}${item})*\s*(?:${withoutNamedGroups(level.marker)})`;
};

/** One printed element of a chain, with every level it names or inherits. */
type ChainElement = {
  end: number;
  start: number;
  values: readonly (string | null)[];
};

const sticky = (source: string): RegExp => new RegExp(source, "iuy");

const matchAt = (
  pattern: RegExp,
  text: string,
  index: number,
): RegExpExecArray | null => {
  pattern.lastIndex = index;
  return pattern.exec(text);
};

const afterWhitespace = (text: string, index: number): number => {
  const gap = matchAt(WHITESPACE, text, index);
  return gap === null ? index : gap.index + gap[0].length;
};

const canonicalDesignator = (value: string): string =>
  value.replace(/^0+(?=\d)/u, "");

const valueOf = (match: RegExpExecArray): string =>
  canonicalDesignator((match.groups?.["value"] ?? match[0]).toLowerCase());

const alternation = (words: readonly string[]): string =>
  words
    .toSorted((left, right) => right.length - left.length)
    .map((word) => regExpEscape(word))
    .join("|");

/** A sentence printed as its number (`věta 2`): what a grammar reads, and stores without leading zeros. */
export const SENTENCE_NUMBER_SOURCE = String.raw`\d{1,2}`;

/**
 * A sentence after a path, in either order (`prvá veta`, `veta prvá`,
 * `veta 2`). The digit form needs its term first: a bare number before the
 * act is the act's own number, not a sentence.
 */
const compileSentence = ({ ordinals, terms }: SentenceSpec) => {
  const term = alternation(terms);
  const ordinal = alternation(Object.keys(ordinals));
  const pattern = sticky(
    String.raw`\s+(?:(?:${term})\s+(?<after>${ordinal}|${SENTENCE_NUMBER_SOURCE})|(?<before>${ordinal})\s+(?:${term}))(?![\p{L}\p{N}])`,
  );
  return (text: string, index: number) => {
    const match = matchAt(pattern, text, index);
    const printed = match?.groups?.["after"] ?? match?.groups?.["before"];
    if (match === null || printed === undefined) {
      return null;
    }
    const lower = normalizeUnicode(printed, "NFC").toLowerCase();
    return {
      end: match.index + match[0].length,
      sentence: ordinals[lower] ?? canonicalDesignator(lower),
    };
  };
};

const referenceOf = (
  levels: readonly CompiledLevel[],
  values: readonly (string | null)[],
  unit: ProvisionUnit,
): ProvisionReference | null => {
  const reference: ProvisionReference = {
    letter: null,
    openEnded: false,
    point: null,
    section: Number.NaN,
    sectionSuffix: null,
    sentence: null,
    subsection: null,
    unit,
  };
  for (const [index, level] of levels.entries()) {
    const value = values[index] ?? null;
    if (value === null) {
      continue;
    }
    switch (level.key) {
      case "section": {
        const parts = SECTION_VALUE.exec(value)?.groups;
        const number = parts?.["number"];
        if (number === undefined) {
          return null;
        }
        reference.section = Number.parseInt(number, 10);
        // A statute numbers its sections from 1; the shared schema admits 0
        // only for the codes that use it.
        if (reference.section < 1) {
          return null;
        }
        const suffix = parts?.["suffix"];
        reference.sectionSuffix =
          suffix === undefined || suffix.length === 0 ? null : suffix;
        break;
      }
      case "subsection":
        reference.subsection = value;
        break;
      case "letter":
        reference.letter = value;
        break;
      case "point":
        reference.point = value;
        break;
      default:
        level.key satisfies never;
        return panic(`Unknown provision level ${String(level.key)}`);
    }
  }
  return Number.isNaN(reference.section) ? null : reference;
};

const VALUE_CLOSED = /(?:^|[\s,;])[\p{L}\p{N}]{1,3}$/u;

/** An abbreviation a value is printed against (`Btk.` of `Btk.83.`). */
const GLUED_ABBREVIATION = /^[^\p{N}\s]+\.(?=\p{N})/u;

/** Closing mark of each bracket and quotation mark a remark may use. */
const REMARK_CLOSERS: Readonly<Record<string, string>> = {
  "(": ")",
  "[": "]",
  "„": "”",
  "“": "”",
  "«": "»",
  '"': '"',
};

/**
 * `text` with every remark in brackets or quotation marks that holds a
 * space blanked out, at the same offsets: a value in brackets (`(1)`)
 * stays, `(a Btk. 10. §-ra tekintettel)` and `„… 5. § …”` do not.
 */
const maskRemarks = (
  text: string,
  termFollows: (text: string, index: number) => boolean,
): string => {
  const open: { close: string; at: number }[] = [];
  const spans: [number, number][] = [];
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index] ?? "";
    const top = open.at(-1);
    // `b)` closes a value, not a remark (`(Btk. 370. § (2) bekezdés b)
    // pont)`): a short token after a space or a comma before the mark, with
    // a level term after it. A short word ending a remark (`(… §-t is)`)
    // closes the remark.
    const closesValue =
      char === ")" &&
      VALUE_CLOSED.test(text.slice(Math.max(0, index - 4), index)) &&
      termFollows(text, index + 1);
    if (char === top?.close && !closesValue) {
      open.pop();
      if (/\s/u.test(text.slice(top.at + 1, index))) {
        spans.push([top.at, index]);
      }
      continue;
    }
    const close = REMARK_CLOSERS[char];
    if (close !== undefined) {
      open.push({ close, at: index });
    }
  }
  let masked = text;
  for (const [from, to] of spans) {
    masked = `${masked.slice(0, from).padEnd(to + 1)}${masked.slice(to + 1)}`;
  }
  return masked;
};

/**
 * Where a chain's citation starts and ends, where the last chain read
 * ended, and the deepest level the chain read.
 */
type ChainSpan = {
  start: number;
  end: number;
  readUntil: number;
  depth: number;
};

type NumberedListMatchers = {
  /** What joins two provisions; the `range` group says it is a range. */
  joint: RegExp;
  /** `a násl.` after the last provision. */
  andFollowing: RegExp;
  /** The noun that introduces the act's number, if one is printed. */
  actLeadIn: RegExp;
  gazette: RegExp;
};

const compileNumberedList = (
  {
    actLeadIns,
    andFollowingMarkers,
    enumerationConnectors,
    rangeConnectors,
  }: NumberedListSpec,
  gazetteSource: string,
): NumberedListMatchers => {
  const wordEnd = String.raw`(?![\p{L}\p{N}])`;
  const anyWord = (words: readonly string[]) =>
    words.length === 0
      ? "(?!)"
      : words
          .toSorted((left, right) => right.length - left.length)
          .map((word) => `${spacedSpellingSource(word)}${wordEnd}`)
          .join("|");
  return {
    joint: sticky(
      `\\s*(?:(?<range>[${DASHES}]|${anyWord(rangeConnectors)})|,|${anyWord(enumerationConnectors)})\\s*`,
    ),
    andFollowing: sticky(`\\s+(?:${anyWord(andFollowingMarkers)})`),
    actLeadIn: sticky(`\\s+(?:(?:${anyWord(actLeadIns)})\\s*)?`),
    gazette: sticky(gazetteSource),
  };
};

/** The number of `12` and of `12a`; null for a letter. */
const leadingNumber = (value: string | null | undefined): number | null =>
  parseIntegerToken(/^\d+/u.exec(value ?? "")?.at(0)).unwrapOr(null);

/** Whether a range runs down (`§ 312 do 15`), so its end is no provision. */
const isDescending = (
  from: ChainElement,
  to: ChainElement,
  level: number,
): boolean => {
  const start = leadingNumber(from.values[level]);
  const end = leadingNumber(to.values[level]);
  return start !== null && end !== null && end < start;
};

const deepestNamed = (values: readonly (string | null)[]): number => {
  for (let index = values.length - 1; index >= 0; index -= 1) {
    if (values[index] !== null) {
      return index;
    }
  }
  return -1;
};

/**
 * Compiles one jurisdiction's declarative spec. Abbreviation patterns own
 * their punctuation and spacing; resolution applies only NFC, and an
 * abbreviation two entries accept resolves to neither.
 */
export const createProvisionCitationGrammar = <
  const TJurisdiction extends CaseLawJurisdiction,
>({
  abbreviations,
  actPosition = "after-chain",
  anchors,
  articles = [],
  connectors,
  modifiers = [],
  ordinals = [],
  gazette,
  jurisdiction,
  levels,
  numberedList,
  sentence,
  unit,
}: ProvisionCitationGrammarSpec<TJurisdiction>): SupportedProvisionCitationGrammar<TJurisdiction> & {
  gazette: { eli: (work: GazetteWork) => string };
} => {
  const compiledLevels: CompiledLevel[] = levels.map(
    ({ key, marker, value, position, wrappers, wrapperOnLastOnly }) => ({
      key,
      marker: sticky(marker),
      value: new RegExp(value, "uy"),
      position: position ?? "before-value",
      // The same flags as the bare value: a wrapper does not change which
      // letters a value may be (`A)` is no `[a-z]` value).
      wrapped:
        wrappers === undefined
          ? null
          : new RegExp(
              wrapperAlternatives(wrappers, `(?<wrappedValue>(?:${value}))`),
              "uy",
            ),
      wrapperOnLastOnly: wrapperOnLastOnly ?? false,
    }),
  );
  const anchorLevels = levels.map(({ key }) => ({
    key,
    prefix: statuteAnchorKindPrefix(anchors, key === "section" ? unit : key),
  }));
  const anchor = (reference: ProvisionReference): string =>
    anchorLevels
      .flatMap(({ key, prefix }) => {
        const value =
          key === "section"
            ? `${String(reference.section)}${reference.sectionSuffix ?? ""}`
            : reference[key];
        return value === null ? [] : [`${prefix}${canonicalDesignator(value)}`];
      })
      .join(anchors.segmentSeparator);
  const parseAnchor = (raw: string): ProvisionReference | null => {
    const parts = raw.split(anchors.segmentSeparator);
    const values: (string | null)[] = [];
    let index = 0;
    for (const { prefix } of anchorLevels) {
      const part = parts.at(index);
      if (part === undefined || !part.startsWith(prefix)) {
        values.push(null);
        continue;
      }
      const value = part.slice(prefix.length);
      const compiled = compiledLevels.at(values.length);
      if (compiled === undefined) {
        return null;
      }
      const match = matchAt(compiled.value, value, 0);
      if (match === null || match[0].length !== value.length) {
        return null;
      }
      values.push(valueOf(match));
      index++;
    }
    if (index !== parts.length) {
      return null;
    }
    return referenceOf(compiledLevels, values, unit);
  };
  const headSource = openerSource(levels[0], connectors);
  const head = new RegExp(headSource, "giu");
  const firstHead = new RegExp(headSource, "iu");
  const connector = sticky(
    `\\s*(?:${connectors.length === 0 ? "(?!)" : connectors.join("|")})\\s*`,
  );
  const abbreviationAfter =
    abbreviations.length === 0
      ? null
      : sticky(
          `\\s+(?<abbreviation>${abbreviations
            .map(({ patternSource }) => `(?:${patternSource})`)
            .join("|")})`,
        );
  // An act standing before its chain ends where the chain starts.
  const abbreviationBefore =
    abbreviations.length === 0
      ? null
      : new RegExp(
          // Spaces, tabs or a no-break space on one line, never a line or
          // paragraph break: an act a line above does not cite this chain.
          `(?<![\\p{L}\\p{N}])(?<abbreviation>${abbreviations
            .map(({ patternSource }) => `(?:${patternSource})`)
            .join("|")})[ \\t\\u00A0]*$`,
          "iu",
        );
  // Another act joined to the one standing before a chain.
  const actJoinedBefore =
    abbreviations.length === 0
      ? null
      : new RegExp(
          `(?<![\\p{L}\\p{N}])(?:${abbreviations
            .map(({ patternSource }) => `(?:${patternSource})`)
            .join("|")})\\s*(?:${connectorAlternatives(connectors)})\\s*$`,
          "iu",
        );
  // Whether the grammar reads markers after their values: only then is a
  // citation held to reading what stands directly next to it.
  const heldToItsNeighbours = levels.some(
    ({ position }) => position === "after-value",
  );
  /**
   * The checks of what stands next to a chain, built on first use and only
   * for a grammar that reads markers after their values: the Czech and
   * Slovak grammars never build them.
   */
  /** The pattern sources the neighbour checks share. */
  const neighbourSources = () => {
    const markerSource = levels
      .map(({ marker }) => withoutNamedGroups(marker))
      .join("|");
    const wrappedSource = levels
      .flatMap(({ value, wrappers }) =>
        wrappers === undefined
          ? []
          : [wrapperAlternatives(wrappers, `(?:${withoutNamedGroups(value)})`)],
      )
      .concat("(?!)")
      .join("|");
    // A value printed before its marker, bare or with stray wrapper marks
    // (`12`, `(12`, `12))`, `/ /2/`), or a marker after a stray mark
    // (`b,. pont`): it still names a level the chain did not read.
    const markClass = `[${regExpEscape(
      [
        ...new Set(
          levels.flatMap(({ wrappers = [] }) => wrappers.flat().join("")),
        ),
      ].join(""),
    )}]`;
    const strayMarks = `(?:${markClass}[ \\t\\u00A0]*)*`;
    const bareSource = levels
      .filter(({ position }) => position === "after-value")
      .map(
        ({ value }) =>
          `${strayMarks}(?:${withoutNamedGroups(value)})${markClass}*`,
      )
      .concat("(?!)")
      .join("|");
    const jointSource = `[,:;${DASHES}]|(?:${connectorAlternatives(connectors)})`;
    return {
      markerSource,
      wrappedSource,
      markClass,
      strayMarks,
      bareSource,
      jointSource,
    };
  };

  /**
   * Whether the run of levels directly before a chain holds a level term
   * the chain left unread, and is no citation of its own.
   */
  const buildUnreadBefore = ({
    markerSource,
    wrappedSource,
    bareSource,
    jointSource,
  }: ReturnType<typeof neighbourSources>): ((window: string) => boolean) => {
    // A level term the chain did not read, standing directly before it on
    // its line: through spaces, connectors and an article only.
    const unreadBefore = new RegExp(
      `(?<!\\p{L})(?:${markerSource})(?:[ \\t\\u00A0]*(?:${jointSource}|${articles
        .map((article) => `${regExpEscape(article)}(?=[ \\t\\u00A0])`)
        .concat("(?!)")
        .join("|")}))*[ \\t\\u00A0]*$`,
      "iu",
    );
    // The top level's term: a run of levels that holds one (`5. § (2)
    // bekezdése, Ptk.`, `40-41. §, Btk.`) is a citation of its own, not a part
    // this chain left unread.
    const topMarker = new RegExp(
      `(?<!\\p{L})(?:${withoutNamedGroups(levels[0].marker)})`,
      "iu",
    );
    // One piece of a run of levels: a term, a value, a joint or an article.
    const runPieceAt = sticky(
      `(?:(?:${[markerSource, wrappedSource, bareSource].join(
        "|",
      )})\\.?(?![\\p{L}\\p{N}])|(?:${[
        jointSource,
        ...articles.map((article) => `${regExpEscape(article)}(?=\\s)`),
      ].join("|")})|[ \\t\\u00A0]+)`,
    );
    const wordAt = sticky(String.raw`\S+[ \t\u00A0]*`);
    /** Where the run of levels that ends a line starts. */
    const runStart = (line: string): number => {
      let start = 0;
      for (let position = 0; position < line.length;) {
        const piece = matchAt(runPieceAt, line, position);
        if (piece !== null && piece[0] !== "") {
          position += piece[0].length;
          continue;
        }
        const word = matchAt(wordAt, line, position);
        position += word === null ? 1 : word[0].length;
        start = position;
      }
      return start;
    };
    const unreadPartBefore = (window: string): boolean => {
      const line = window.slice(
        Math.max(window.lastIndexOf("\n"), window.lastIndexOf("\r")) + 1,
      );
      // Only the run directly before the chain can hold its own section:
      // `9. § alapján: a) pontja a Ptk. 5. §` leaves `a) pontja` unread.
      return (
        unreadBefore.test(line) && !topMarker.test(line.slice(runStart(line)))
      );
    };
    return unreadPartBefore;
  };

  const buildNeighbourChecks = (): ((
    text: string,
    span: ChainSpan,
  ) => boolean) => {
    const sources = neighbourSources();
    const { markerSource, wrappedSource, markClass, strayMarks, bareSource } =
      sources;
    const jointSource = sources.jointSource;
    const unreadPartBefore = buildUnreadBefore(sources);
    const markerAt = sticky(`${strayMarks}(?:${markerSource})`);
    // A value ends where a word goes on, or a year (`44/2004.` is an act's
    // number, not a value wrapped in `/`; `b/2)` is a value).
    const wrappedAt = sticky(
      `(?:${wrappedSource})(?!\\p{L}|\\p{N}{4}(?!\\p{N}))`,
    );
    const bareAt = sticky(`(?:${bareSource})\\.?(?![\\p{L}\\p{N}])`);
    // After the chain, a modifier is read through like a connector
    // (`104. § új (5) bekezdése`). An article is read through only directly
    // after what the chain read, where the value after it is a level of
    // this citation (`§-ának az (1) bekezdése`); after a connector it starts
    // a citation of its own (`b) pontjában és a 25. §`).
    const modifierSources = modifiers.map(
      (modifier) => `(?:${withoutNamedGroups(modifier)})`,
    );
    const forwardJointAt = sticky(
      `\\s*(?:${[jointSource, ...modifierSources].join("|")})\\s*`,
    );
    const leadAt = sticky(
      `\\s*(?:${[
        ...articles.map((article) => `${regExpEscape(article)}(?=\\s)`),
        ...modifierSources,
        "(?!)",
      ].join("|")})\\s*`,
    );
    // A dash on one line, directly after the chain, prints a range; after a
    // comma or across a line break it starts an item of a list.
    const rangeDash = sticky(`[ \\t\\u00A0]*[${DASHES}]`);
    // An inflection written after a term (`bek.-ének`, `§ -ban`): the term
    // goes on, so what follows the inflection is still next to the chain.
    const inflectionAt = sticky(
      `[ \\t\\u00A0]?[${DASHES}]\\p{L}{2,6}(?=[\\s,;:)\\]]|$)`,
    );
    // A short token before a level term (`31/a. pont`, `G ) pontjának`): a
    // value in a form no level states, still a level the chain did not read.
    const tokenAt = sticky(`(\\S{1,8})[ \\t\\u00A0]+`);
    const valueLike = (token: string): boolean =>
      /\p{N}/u.test(token) || /^\P{L}*\p{L}{1,2}\P{L}*$/u.test(token);

    // Every level's term, as a group named by its depth (the level's
    // index), read only where a word starts (`pont` in `alpontja` is none).
    const termAnywhere = new RegExp(
      `(?<!\\p{L})(?:${levels
        .map(
          ({ marker }, depth) =>
            `(?<depth${depth}>${withoutNamedGroups(marker)})`,
        )
        .join("|")})`,
      "giu",
    );
    // Where a clause ends: a sentence's end or a paragraph break. A single
    // line break inside a sentence does not end it.
    const clauseEnd =
      /[.!?][)\]"”»']*(?=\s+\p{Lu}|\s*$)|\r?\n[ \t\u00A0]*\r?\n/u;
    const articleSource = articles
      .map((article) => regExpEscape(article))
      .concat("(?!)")
      .join("|");
    // An article between a value and its term (`b) az pontja`).
    const articleWord = new RegExp(`^(?:${articleSource})$`, "iu");
    // Any value the grammar can print for any level, bare or with stray
    // marks, in either case (`(3)`, `a./`, `1)`, `A)`), or an ordinal word
    // (`első`). A term after something else (`tényállás II/1. pontja`)
    // cites no level.
    const anyValue = new RegExp(
      `^(?:${strayMarks}(?:${levels
        .map(({ value }) => `(?:${withoutNamedGroups(value)})`)
        .join("|")})${markClass}*\\.?|${ordinals
        .map((ordinal) => regExpEscape(ordinal))
        .concat("(?!)")
        .join("|")})$`,
      "iu",
    );
    // The token directly before a term, or the one before an article
    // there, read by splitting rather than a backtracking pattern.
    const valueStandsBefore = (before: string): boolean => {
      const tokens = before.trimEnd().split(/\s+/u);
      const last = tokens.at(-1) ?? "";
      const previous = tokens.at(-2) ?? "";
      return (
        anyValue.test(last) ||
        // A value glued to an act's abbreviation (`Btk.83.§`).
        anyValue.test(last.replace(GLUED_ABBREVIATION, "")) ||
        (articleWord.test(last) && anyValue.test(previous))
      );
    };

    /**
     * Whether the clause after a chain cites a level deeper than the deepest
     * the chain read (`depth`), with a value: `342. § [Az érdemi döntés
     * korlátai] (3) bekezdésének`. The clause ends at a sentence's end, a
     * paragraph break or the next act; a term as deep as the chain's or
     * shallower, a section's above all, starts another citation and ends it
     * too (`5. § (1) bekezdése alapján a (2) bekezdésben`).
     */
    const citesDeeperLater = (
      text: string,
      from: number,
      depth: number,
    ): boolean => {
      // A remark in brackets or quotation marks is read past whole: an act
      // or a section in it (`5. § (a Btk. 10. §-ra tekintettel) (1)
      // bekezdése`) neither ends the clause nor cites anything here.
      const rest = maskRemarks(
        text.slice(from, from + CLAUSE_LOOKAHEAD),
        (masked, index) =>
          matchAt(markerAt, masked, afterWhitespace(masked, index)) !== null,
      );
      const stop = clauseEnd.exec(rest);
      const clause = rest.slice(0, stop === null ? rest.length : stop.index);
      termAnywhere.lastIndex = 0;
      for (
        let term = termAnywhere.exec(clause);
        term !== null;
        term = termAnywhere.exec(clause)
      ) {
        if (actBefore(clause, term.index)) {
          return false;
        }
        const { groups } = term;
        const at = levels.findIndex(
          (_level, index) => groups?.[`depth${index}`] !== undefined,
        );
        // The token before the term, a masked remark of any length read
        // as one gap (`első [Az érdemi döntés korlátai] bekezdése`).
        const valued = valueStandsBefore(
          clause.slice(0, term.index).trimEnd().slice(-24),
        );
        // A section's term starts another citation (`2:42. §`, whatever
        // the value before it); a deeper term as deep or shallower than the
        // chain's does only with a value of its own, as `ugyanezen bekezdés`
        // names the one already read.
        if (at <= depth) {
          if (valued || at === 0) {
            return false;
          }
          continue;
        }
        if (valued) {
          return true;
        }
      }
      return false;
    };

    /**
     * Whether a period at `end` closes a sentence: what follows it on its line
     * is nothing or a capital letter, as after `… bekezdésére is.`. A short
     * word there reads like a value closed by a period, but it is a word.
     */
    const endsSentence = (text: string, end: number): boolean =>
      text[end - 1] === "." &&
      /^[ \t\u00A0]*(?:$|[\r\n]|\p{Lu})/u.test(text.slice(end, end + 8));

    /**
     * Whether what follows a chain directly, through whitespace and
     * connectors only, continues its citation: a level marker, a wrapped
     * value, a range's end, or a bare value with a marker after it (or more
     * joined values). An ordinary word (`alapján`, `szerint`, an article with
     * no value after it) ends the citation, whatever the clause holds later.
     */
    const continuesAfter = (text: string, from: number, depth = 0): boolean => {
      const inflection = matchAt(inflectionAt, text, from);
      const start =
        inflection === null ? from : inflection.index + inflection[0].length;
      let position = afterWhitespace(text, start);
      const ranged = matchAt(rangeDash, text, start) !== null;
      for (
        let lead = matchAt(leadAt, text, position);
        lead !== null && lead[0].trim() !== "";
        lead = matchAt(leadAt, text, position)
      ) {
        position = lead.index + lead[0].length;
      }
      for (
        let joint = matchAt(forwardJointAt, text, position);
        joint !== null && joint[0].trim() !== "";
        joint = matchAt(forwardJointAt, text, position)
      ) {
        position = joint.index + joint[0].length;
      }
      if (actStartsAt(text, position)) {
        return false;
      }
      const wrapped = matchAt(wrappedAt, text, position);
      if (
        matchAt(markerAt, text, position) !== null ||
        (wrapped !== null &&
          !endsSentence(text, wrapped.index + wrapped[0].length))
      ) {
        return true;
      }
      const token = matchAt(tokenAt, text, position);
      if (
        token !== null &&
        valueLike(token[1] ?? "") &&
        matchAt(markerAt, text, token.index + token[0].length) !== null
      ) {
        return true;
      }
      const bare = matchAt(bareAt, text, position);
      if (bare === null) {
        return false;
      }
      if (ranged) {
        return true;
      }
      const after = bare.index + bare[0].length;
      if (matchAt(markerAt, text, afterWhitespace(text, after)) !== null) {
        return true;
      }
      const joint = matchAt(forwardJointAt, text, after);
      return (
        joint !== null &&
        joint[0].trim() !== "" &&
        depth < ADJACENT_DEPTH &&
        continuesAfter(text, after, depth + 1)
      );
    };

    // An act starts another citation, whatever its letters could read as
    // (`Be.`, `Btk.83.§`).
    const actStartsAt = (text: string, position: number): boolean => {
      const word = /^[^\s\p{N}]{1,24}/u.exec(
        text.slice(position, position + 24),
      );
      return (
        word !== null && matchers.some(({ matcher }) => matcher.test(word[0]))
      );
    };
    // Whether an act stands in `clause` before `index`: what follows it
    // belongs to another citation.
    const actAnywhere =
      abbreviations.length === 0
        ? null
        : new RegExp(
            `(?<![\\p{L}\\p{N}])(?:${abbreviations
              .map(({ patternSource }) => `(?:${patternSource})`)
              .join("|")})`,
            "iu",
          );
    const actBefore = (clause: string, index: number): boolean =>
      actAnywhere?.test(clause.slice(0, index)) === true;
    /*
     * Whether a chain leaves a level unread: directly after its end (a value,
     * a wrapped value or a range's end), later in its clause (a deeper level
     * with its value, before any level as deep or shallower or another act),
     * or in the run of levels directly before its start in text no earlier
     * chain read (`readUntil`). Reading only the chain would name the
     * provision above what is cited, so it is not read.
     */
    return (
      text: string,
      { start, end, readUntil, depth }: ChainSpan,
    ): boolean =>
      continuesAfter(text, end) ||
      citesDeeperLater(text, end, depth) ||
      unreadPartBefore(
        text.slice(Math.max(readUntil, start - ADJACENT_LOOKBACK), start),
      );
  };
  let neighbourChecks: ((text: string, span: ChainSpan) => boolean) | null =
    null;
  /**
   * Whether a chain leaves a level unread: directly after its end (a value,
   * a wrapped value or a range's end), later in its clause (a deeper level
   * with its value, before any level as deep or shallower or another act),
   * or in the run of levels directly before its start in text no earlier
   * chain read (`readUntil`). Reading only the chain would name the
   * provision above what is cited, so it is not read.
   */
  const leavesUnread = (text: string, span: ChainSpan): boolean => {
    if (!heldToItsNeighbours) {
      return false;
    }
    neighbourChecks ??= buildNeighbourChecks();
    return neighbourChecks(text, span);
  };

  const matchers = abbreviations.map((entry) => ({
    entry,
    matcher: new RegExp(
      `^(?:${entry.patternSource})$`,
      entry.caseSensitive === true ? "u" : "iu",
    ),
  }));
  const gazettePattern = new RegExp(gazette.source, "giu");
  const sentenceAfter =
    sentence === undefined ? null : compileSentence(sentence);
  const numberedListMatchers =
    numberedList === undefined
      ? null
      : compileNumberedList(numberedList, gazette.source);

  const resolveAbbreviation = (printed: string): StatuteAbbreviation | null => {
    const normalized = normalizeUnicode(printed, "NFC");
    const matched = matchers.filter(({ matcher }) => matcher.test(normalized));
    const only = matched.length === 1 ? matched.at(0) : undefined;
    return only === undefined
      ? null
      : {
          canonicalAbbreviation: only.entry.canonicalAbbreviation,
          eli: only.entry.eli,
        };
  };

  /**
   * A designator-led element opening at level `from`, inheriting the levels
   * above it. `§ 46 odst. 1` opens at level 0 with nothing inherited;
   * `odst. 2` after a connector opens at level 1 inheriting section 46. A
   * level a citation leaves out (`§ 5 písm. a)`, `art. 7 pkt 3`) stays
   * unnamed; the element ends at the first designator whose value is missing.
   */
  /** A value's kept text, its wrapper's marks dropped. */
  const wrappedValueOf = (match: RegExpExecArray): string =>
    canonicalDesignator(
      (
        match.groups?.["value"] ??
        match.groups?.["wrappedValue"] ??
        match[0]
      ).toLowerCase(),
    );

  /**
   * One value before an after-value marker at `index`: one of the level's
   * wrappers whole, or the bare value with an ordinal period (`41.`).
   */
  const readListedValue = (
    level: CompiledLevel,
    text: string,
    index: number,
  ): ListedValue | null => {
    const at = afterWhitespace(text, index);
    const wrapped =
      level.wrapped === null ? null : matchAt(level.wrapped, text, at);
    if (wrapped !== null) {
      return {
        value: wrappedValueOf(wrapped),
        end: wrapped.index + wrapped[0].length,
        wrapped: true,
      };
    }
    const bare = matchAt(level.value, text, at);
    if (bare === null) {
      return null;
    }
    let end = bare.index + bare[0].length;
    if (matchAt(VALUE_BOUNDARY, text, end) === null) {
      return null;
    }
    if (matchAt(ORDINAL_PERIOD, text, end) !== null) {
      end += 1;
    }
    return { value: valueOf(bare), end, wrapped: false };
  };

  /**
   * The values listed before one after-value marker (`41. vagy 56. §-a`,
   * `(1) és (3) bekezdése`), or null where no marker closes them. The last
   * value carries its level's marks; the others too unless the level lets
   * them go without.
   */
  const readAfterValueLevel = (
    level: CompiledLevel,
    text: string,
    index: number,
  ): { values: string[]; end: number } | null => {
    const listed: ListedValue[] = [];
    let position = index;
    for (;;) {
      const item = readListedValue(level, text, position);
      if (item === null) {
        return null;
      }
      listed.push(item);
      position = item.end;
      const marker = matchAt(
        level.marker,
        text,
        afterWhitespace(text, position),
      );
      if (marker !== null) {
        const last = listed.at(-1);
        if (
          level.wrapped !== null &&
          (last?.wrapped !== true ||
            (!level.wrapperOnLastOnly &&
              listed.some(({ wrapped }) => !wrapped)))
        ) {
          return null;
        }
        return {
          values: listed.map(({ value }) => value),
          end: marker.index + marker[0].length,
        };
      }
      const joined = matchAt(connector, text, position);
      if (joined === null) {
        return null;
      }
      position = joined.index + joined[0].length;
    }
  };

  /** Pads a path's values to every level. */
  const padded = (values: readonly (string | null)[]) => [
    ...values,
    ...Array.from(
      { length: compiledLevels.length - values.length },
      () => null,
    ),
  ];

  /**
   * The elements a designator-led citation at `index` names, opening at
   * level `from` and inheriting the levels above it. `§ 46 odst. 1` opens
   * at level 0 with nothing inherited; `odst. 2` after a connector opens at
   * level 1 inheriting section 46. A level a citation leaves out (`§ 5
   * písm. a)`, `art. 7 pkt 3`) stays unnamed; the element ends at the first
   * designator whose value is missing. A list of values before one marker
   * printed after them names one element each, and nothing deeper: a deeper
   * level written after the list names something no single element holds,
   * so the citation is not read at all.
   */
  const parseElement = (
    text: string,
    index: number,
    from: number,
    inherited: readonly (string | null)[],
  ): ChainElement[] | null => {
    const values = [...inherited.slice(0, from)];
    let position = index;
    for (const [offset, level] of compiledLevels.slice(from).entries()) {
      if (level.position === "after-value") {
        const listed = readAfterValueLevel(level, text, position);
        if (listed === null) {
          if (offset === 0) {
            return null;
          }
          values.push(null);
          continue;
        }
        const [only, ...more] = listed.values;
        if (only !== undefined && more.length === 0) {
          values.push(only);
          position = listed.end;
          continue;
        }
        const deeper = compiledLevels.slice(from + offset + 1);
        if (
          deeper.some(
            (next) =>
              next.position === "after-value" &&
              readAfterValueLevel(next, text, listed.end) !== null,
          )
        ) {
          return null;
        }
        return listed.values.map((value) => ({
          end: listed.end,
          start: index,
          values: padded([...values, value]),
        }));
      }
      const marker = matchAt(
        level.marker,
        text,
        afterWhitespace(text, position),
      );
      if (marker === null) {
        if (offset === 0) {
          return null;
        }
        values.push(null);
        continue;
      }
      const value = matchAt(
        level.value,
        text,
        afterWhitespace(text, marker.index + marker[0].length),
      );
      if (value === null) {
        if (offset === 0) {
          return null;
        }
        break;
      }
      values.push(valueOf(value));
      position = value.index + value[0].length;
    }
    // A deeper level printed after its value but not read (`(2) bekezdés a
    // pontja`, a bare `a` the level's marks do not allow) names a provision
    // inside this one: reading only this one would widen the citation.
    const deeperUnread = compiledLevels
      .slice(deepestNamed(values) + 1)
      .some((next) => {
        if (next.position !== "after-value") {
          return false;
        }
        const bare = matchAt(next.value, text, afterWhitespace(text, position));
        return (
          bare !== null &&
          matchAt(
            next.marker,
            text,
            afterWhitespace(text, bare.index + bare[0].length),
          ) !== null
        );
      });
    if (deeperUnread) {
      return null;
    }
    return [{ end: position, start: index, values: padded(values) }];
  };

  /** A bare value continuing the previous element at its deepest level. */
  const parseCoordinatedValue = (
    text: string,
    index: number,
    previous: ChainElement,
  ): ChainElement | null => {
    const depth = deepestNamed(previous.values);
    const level = compiledLevels[depth];
    // A value printed before its marker is read with that marker only.
    if (level === undefined || level.position === "after-value") {
      return null;
    }
    const value = matchAt(level.value, text, index);
    if (value === null) {
      return null;
    }
    const end = value.index + value[0].length;
    if (matchAt(VALUE_BOUNDARY, text, end) === null) {
      return null;
    }
    const values = [...previous.values];
    values[depth] = valueOf(value);
    return { end, start: index, values };
  };

  /** The next elements, and the depth of the first level they print. */
  const parseNext = (
    text: string,
    index: number,
    previous: ChainElement,
  ): { elements: ChainElement[]; from: number } | null => {
    for (let from = 0; from < compiledLevels.length; from += 1) {
      const elements = parseElement(text, index, from, previous.values);
      if (elements !== null) {
        return { elements, from };
      }
    }
    const coordinated = parseCoordinatedValue(text, index, previous);
    return coordinated === null
      ? null
      : { elements: [coordinated], from: deepestNamed(previous.values) };
  };

  /** The designator-led elements at `index` and every one coordinated after them. */
  const readElements = (text: string, index: number): ChainElement[] | null => {
    const first = parseElement(text, index, 0, []);
    if (first === null) {
      return null;
    }
    const elements = [...first];
    let group = first.length;
    let position = first.at(-1)?.end ?? index;
    for (;;) {
      const joined = matchAt(connector, text, position);
      if (joined === null) {
        break;
      }
      const previous = elements.at(-1);
      if (previous === undefined) {
        break;
      }
      const next = parseNext(text, joined.index + joined[0].length, previous);
      const last = next?.elements.at(-1);
      if (next === null || last === undefined) {
        break;
      }
      // A deeper level after a list (`(1) és (2) bekezdés, a) pontja`)
      // would belong to its last value only, though it may belong to all:
      // the citation is not read. A level as deep or shallower is a new
      // element.
      if (group > 1 && next.from > deepestNamed(previous.values)) {
        return null;
      }
      pushEach(elements, next.elements);
      group = next.elements.length;
      position = last.end;
    }
    return elements;
  };

  /**
   * Whether a chain read at `start` is its whole citation, and where it
   * ends with the sentence its last element names. The one acceptance
   * both the locator and the label reader use, so the two cannot read the
   * same text differently.
   */
  const acceptChain = (
    text: string,
    start: number,
    elements: ChainElement[],
    readUntil: number,
  ): Omit<Chain, "abbreviation"> | null => {
    const last = elements.at(-1);
    if (last === undefined) {
      return null;
    }
    const named = sentenceAfter?.(text, last.end) ?? null;
    const end = named?.end ?? last.end;
    return leavesUnread(text, {
      start,
      end,
      readUntil,
      depth: deepestNamed(last.values),
    })
      ? null
      : { elements, end, sentence: named?.sentence ?? null };
  };

  type Chain = {
    abbreviation: string;
    elements: ChainElement[];
    end: number;
    /** The sentence the last element names, if it names one. */
    sentence: string | null;
  };

  /**
   * The chain an act standing before it binds: the abbreviation must end
   * where the chain starts, with nothing but whitespace between (`a Ptk.
   * 366. §-a`, `Pp.24.§.`). Every coordinated element is kept.
   */
  const parseChainAfterAct = (
    text: string,
    index: number,
    readUntil: number,
  ): Chain | null => {
    if (abbreviationBefore === null) {
      return null;
    }
    const lookbackStart = Math.max(0, index - ACT_LOOKBACK);
    const before = text.slice(lookbackStart, index);
    const lead = abbreviationBefore.exec(before);
    const abbreviation = lead?.groups?.["abbreviation"];
    const elements = readElements(text, index);
    const last = elements?.at(-1);
    if (
      lead === null ||
      abbreviation === undefined ||
      elements === null ||
      last === undefined
    ) {
      return null;
    }
    // Two acts joined before one chain (`Ptk. és Btk. 5. §`): which act the
    // chain cites cannot be told, so it binds neither. Read back from where
    // the act starts, not from the window that found it, so a long gap
    // cannot cut the first act off.
    const aliasStart = lookbackStart + lead.index;
    if (
      actJoinedBefore?.test(
        text.slice(Math.max(0, aliasStart - ACT_LOOKBACK), aliasStart),
      ) === true
    ) {
      return null;
    }
    const accepted = acceptChain(text, aliasStart, elements, readUntil);
    return accepted === null ? null : { abbreviation, ...accepted };
  };

  /**
   * The chain opened by a designator at `index`, if an abbreviation closes
   * it (or, for an act standing before its chain, opens it). Coordination is
   * read greedily and given back one element at a time when no abbreviation
   * follows, so a connector that opened prose rather than a further
   * provision costs the chain nothing.
   */
  const parseChain = (
    text: string,
    index: number,
    readUntil: number,
  ): Chain | null => {
    if (actPosition === "before-chain") {
      return parseChainAfterAct(text, index, readUntil);
    }
    if (abbreviationAfter === null) {
      return null;
    }
    const elements = readElements(text, index);
    if (elements === null) {
      return null;
    }
    while (elements.length > 0) {
      const last = elements.at(-1);
      if (last === undefined) {
        break;
      }
      const named = sentenceAfter?.(text, last.end) ?? null;
      const tail = matchAt(abbreviationAfter, text, named?.end ?? last.end);
      const abbreviation = tail?.groups?.["abbreviation"];
      if (tail !== null && abbreviation !== undefined) {
        return {
          abbreviation,
          elements,
          end: tail.index + tail[0].length,
          sentence: named?.sentence ?? null,
        };
      }
      elements.pop();
    }
    return null;
  };

  const gazetteCitationOf = (
    match: RegExpExecArray,
  ): LocatedGazetteCitation | null => {
    const number = match.groups?.["number"];
    const year = match.groups?.["year"];
    return number === undefined || year === undefined
      ? null
      : {
          eli: gazette.eli({
            number,
            year,
            collection: match.groups?.["collection"],
          }),
          end: match.index + match[0].length,
          jurisdiction,
          start: match.index,
        };
  };

  /**
   * The elements of a list as an act's number closes it: also joined by
   * `nebo` or as a range, past a sentence (`§ 3 odst. 1 věta první a § 5`).
   */
  const readListedElements = (
    text: string,
    index: number,
    joint: RegExp,
  ): ChainElement[] => {
    const [first] = parseElement(text, index, 0, []) ?? [];
    if (first === undefined) {
      return [];
    }
    const elements = [first];
    let previous = first;
    for (;;) {
      const named = sentenceAfter?.(text, previous.end) ?? null;
      const joined = matchAt(joint, text, named?.end ?? previous.end);
      if (joined === null) {
        return elements;
      }
      const start = joined.index + joined[0].length;
      const next = parseNext(text, start, previous);
      const [element] = next?.elements ?? [];
      if (next === null || element === undefined) {
        return elements;
      }
      const isRange = joined.groups?.["range"] !== undefined;
      const marker = compiledLevels[next.from]?.marker;
      const isBare =
        marker === undefined || matchAt(marker, text, start) === null;
      if (
        (isRange && isDescending(previous, element, next.from)) ||
        // After `věta 2` a bare number may count sentences.
        (named !== null && isBare)
      ) {
        return elements;
      }
      // `§ 6 odst. 1, písm. b)` is one provision: the comma leads deeper.
      const isDeeper =
        joined[0].trim() === "," &&
        named === null &&
        next.from > deepestNamed(previous.values);
      if (isDeeper) {
        elements.pop();
      }
      previous = isDeeper ? { ...element, start: previous.start } : element;
      elements.push(previous);
    }
  };

  type NumberedListReading = {
    list: LocatedNumberedProvisions | null;
    /** Past what was read; a list read from inside it closes the same way. */
    end: number;
  };

  const readNumberedList = (
    text: string,
    index: number,
    { joint, andFollowing, actLeadIn, gazette: number }: NumberedListMatchers,
  ): NumberedListReading | null => {
    const elements = readListedElements(text, index, joint);
    const last = elements.at(-1);
    if (last === undefined) {
      return null;
    }
    const named = sentenceAfter?.(text, last.end) ?? null;
    const following = matchAt(andFollowing, text, named?.end ?? last.end);
    const end =
      following === null
        ? (named?.end ?? last.end)
        : following.index + following[0].length;
    const leadIn = matchAt(actLeadIn, text, end);
    const printed =
      leadIn === null
        ? null
        : matchAt(number, text, leadIn.index + leadIn[0].length);
    const act = printed === null ? null : gazetteCitationOf(printed);
    if (act === null) {
      return { list: null, end };
    }
    const provisions: LocatedListedProvision[] = [];
    for (const element of elements) {
      const path = referenceOf(compiledLevels, element.values, unit);
      if (path === null) {
        return { list: null, end };
      }
      const reference = {
        ...path,
        sentence: sentenceAfter?.(text, element.end)?.sentence ?? null,
        openEnded: element === last && following !== null,
      };
      provisions.push({
        start: element.start,
        end: element.end,
        anchor: anchor(reference),
        reference,
      });
    }
    return { list: { act, provisions }, end: act.end };
  };

  const gazetteInput = new RegExp(`^(?:${gazette.source})$`, "iu");
  return {
    normalizeReference: (reference) => {
      if (reference.unit !== unit || reference.section < 1) {
        return null;
      }
      const values: (string | null)[] = [];
      for (const level of compiledLevels) {
        let value: string | null;
        switch (level.key) {
          case "section":
            value = `${String(reference.section)}${reference.sectionSuffix ?? ""}`;
            break;
          case "subsection":
            value = reference.subsection;
            break;
          case "letter":
            value = reference.letter;
            break;
          case "point":
            value = reference.point;
            break;
          default:
            level.key satisfies never;
            return panic("Unknown provision level");
        }
        if (value === null) {
          values.push(null);
          continue;
        }
        const match = matchAt(level.value, value, 0);
        if (match === null || match[0].length !== value.length) {
          return null;
        }
        values.push(valueOf(match));
      }
      const normalized = referenceOf(compiledLevels, values, unit);
      if (normalized === null) {
        return null;
      }
      return {
        ...normalized,
        sentence: reference.sentence,
        openEnded: reference.openEnded,
      };
    },
    unit,
    parseReference: (raw) => {
      // Validate designators before normalization can turn a non-ASCII letter into ASCII.
      const text = raw.trim();
      // One provision, its own words the whole text.
      const [element, ...more] = parseElement(text, 0, 0, []) ?? [];
      if (
        element === undefined ||
        more.length > 0 ||
        element.end !== text.length
      ) {
        return null;
      }
      return referenceOf(compiledLevels, element.values, unit);
    },
    readLabelProvisions: (text) => {
      const opener = firstHead.exec(text);
      const elements =
        opener === null ? null : readElements(text, opener.index);
      const accepted =
        opener === null || elements === null
          ? null
          : acceptChain(text, opener.index, elements, opener.index);
      return (accepted?.elements ?? []).flatMap((element) => {
        const reference = referenceOf(compiledLevels, element.values, unit);
        return reference === null ? [] : [reference];
      });
    },
    anchor,
    parseAnchor,
    gazette: {
      eli: gazette.eli,
      parse: (raw) => {
        const match = gazetteInput.exec(raw.trim());
        const number = match?.groups?.["number"];
        const year = match?.groups?.["year"];
        if (number === undefined || year === undefined) {
          return null;
        }
        const work = {
          number,
          year,
          collection: match?.groups?.["collection"],
        };
        return { identifier: gazette.identifier(work), eli: gazette.eli(work) };
      },
    },
    jurisdiction,
    locateAbbreviatedProvisions: (text) => {
      const citations: LocatedProvisionCitation[] = [];
      head.lastIndex = 0;
      // Where the last chain read ended: what stands before a later chain
      // there was read, not left unread.
      let readUntil = 0;
      for (
        let opener = head.exec(text);
        opener !== null;
        opener = head.exec(text)
      ) {
        const chain = parseChain(text, opener.index, readUntil);
        if (chain === null) {
          continue;
        }
        head.lastIndex = chain.end;
        readUntil = chain.end;
        const abbreviation = resolveAbbreviation(chain.abbreviation);
        if (abbreviation === null) {
          continue;
        }
        for (const element of chain.elements) {
          const path = referenceOf(compiledLevels, element.values, unit);
          if (path === null) {
            continue;
          }
          const reference =
            element === chain.elements.at(-1)
              ? { ...path, sentence: chain.sentence }
              : path;
          citations.push({
            abbreviation,
            anchor: anchor(reference),
            end: element.end,
            jurisdiction,
            reference,
            start: element.start,
          });
        }
      }
      return citations;
    },
    locateGazetteCitations: (text) => {
      const citations: LocatedGazetteCitation[] = [];
      for (const match of text.matchAll(gazettePattern)) {
        const citation = gazetteCitationOf(match);
        if (citation !== null) {
          citations.push(citation);
        }
      }
      return citations;
    },
    locateNumberedProvisions: (text) => {
      if (numberedListMatchers === null) {
        return [];
      }
      const lists: LocatedNumberedProvisions[] = [];
      head.lastIndex = 0;
      for (
        let opener = head.exec(text);
        opener !== null;
        opener = head.exec(text)
      ) {
        const read = readNumberedList(text, opener.index, numberedListMatchers);
        if (read === null) {
          continue;
        }
        head.lastIndex = read.end;
        if (read.list !== null) {
          lists.push(read.list);
        }
      }
      return lists;
    },
    status: "supported",
    target: "hosted",
    citationForm: { type: "catalog" },
  };
};

/**
 * Pattern for a printed spelling whose spaces admit any whitespace run, or
 * none after a period ("Z. z." also reads "Z.z." and "Z.&nbsp;z."). Split
 * before escaping: `regExpEscape` encodes spaces as `\x20`.
 */
const spacedSpellingSource = (spelling: string): string => {
  const words = spelling.split(/\s+/u);
  return words
    .map((word, index) => {
      let gap = "";
      if (index > 0) {
        gap =
          words.at(index - 1)?.endsWith(".") === true
            ? String.raw`\s*`
            : String.raw`\s+`;
      }
      return `${gap}${regExpEscape(word)}`;
    })
    .join("");
};

/**
 * A date-free reader links only aliases that never name another act.
 * When `citedOn` is supplied, only aliases active on that day are considered
 * so a recodified abbreviation (such as Czech `OZ`) resolves to the act in
 * force on `citedOn`.
 */
const profileAbbreviations = (
  profile: JurisdictionProfile,
  eliForWork: (work: WorkIdentifier) => string,
  citedOn?: string,
) => {
  const bySpelling = new Map<
    string,
    { spelling: string; works: Map<string, string>; units: Set<SectionUnit> }
  >();
  for (const entry of profile.aliases) {
    if (
      citedOn !== undefined &&
      ((entry.citedFrom !== undefined && citedOn < entry.citedFrom) ||
        (entry.citedUntil !== undefined && citedOn >= entry.citedUntil))
    ) {
      continue;
    }
    for (const spelling of entry.spellings) {
      const key = spelling.toLowerCase().replace(/\.\s+/gu, ".");
      let group = bySpelling.get(key);
      if (group === undefined) {
        group = { spelling, works: new Map(), units: new Set() };
        bySpelling.set(key, group);
      }
      group.units.add(entry.unit ?? "section");
      group.works.set(
        formatWorkIdentifier(entry.identifier),
        eliForWork(entry.identifier),
      );
    }
  }
  return [...bySpelling.values()].flatMap(({ spelling, works, units }) => {
    if (units.size !== 1 || !units.has("section")) {
      return [];
    }
    const eli = works.size === 1 ? works.values().next().value : undefined;
    if (eli === undefined) {
      return [];
    }
    return [
      {
        canonicalAbbreviation: spelling,
        eli,
        patternSource: `${spacedSpellingSource(spelling)}(?![\\p{L}\\p{N}])`,
        caseSensitive: true,
      },
    ];
  });
};

const czechWorkEli = ({ number, year }: WorkIdentifier) =>
  `https://www.e-sbirka.cz/eli/cz/sb/${String(year)}/${String(number)}`;

const slovakWorkEli = ({ number, year }: GazetteWork) =>
  `https://www.slov-lex.sk/eli/sk/zz/${year}/${String(parseIntegerToken(number, { sign: "unsigned" }).unwrap("Gazette numbers contain only bounded decimal digits"))}`;

const slovakCollection = (printed: string | undefined) => {
  const key = printed?.replace(/\s+/gu, "").toLowerCase();
  return (
    SK_PROFILE.collections.find(({ spellings }) =>
      spellings.some(
        (spelling) => spelling.replace(/\s+/gu, "").toLowerCase() === key,
      ),
    )?.canonical ?? panic("Slovak gazette match has no declared collection")
  );
};

const unsupported = <const TJurisdiction extends CaseLawJurisdiction>(
  jurisdiction: TJurisdiction,
) => ({ jurisdiction, status: "unsupported" as const });

/**
 * Czech acts open in the hosted corpus; EU works open at their publisher.
 * Other jurisdictions remain unsupported until they have a target reader.
 */
const profileSentence = (
  profile: Pick<JurisdictionProfile, "ordinalWords" | "subdivisionTerms">,
) => ({
  ordinals: profile.ordinalWords,
  terms: profile.subdivisionTerms.flatMap(({ level, text }) =>
    level === "sentence" ? [text] : [],
  ),
});

export const PROVISION_CITATION_GRAMMARS = {
  AUT: unsupported("AUT"),
  BRA: unsupported("BRA"),
  ESP: unsupported("ESP"),
  COE: unsupported("COE"),
  CZE: createProvisionCitationGrammar({
    abbreviations: [
      {
        canonicalAbbreviation: "s. ř. s.",
        eli: "https://www.e-sbirka.cz/eli/cz/sb/2002/150",
        patternSource: String.raw`s\s*\.?\s*ř\s*\.?\s*s\s*\.?(?![\p{L}\p{N}])`,
      },
    ],
    anchors: E_SBIRKA_ANCHORS,
    connectors: [",", String.raw`a(?=\s)`, String.raw`ve\s+spojení\s+s(?=\s)`],
    gazette: {
      eli: ({ number, year }) =>
        `https://www.e-sbirka.cz/eli/cz/sb/${year}/${String(Number(number))}`,
      identifier: ({ number, year }) =>
        formatWorkIdentifier({
          number: Number(number),
          year: Number(year),
          collection: CZ_STATUTE_COLLECTION.canonical,
        }),
      // Reporters (`Sb. NSS`, `Sb. rozh.`) and the treaty collection
      // (`Sb. m. s.`) share the gazette's suffix and are not statutes.
      source: String.raw`(?<![\p{L}\p{N}])(?:č\.\s*)?(?<number>(?=\d{0,4}[1-9])\d{1,5})\/(?<year>[1-9]\d{3})\s+(?:${CZ_STATUTE_COLLECTION.spellings
        .toSorted((left, right) => right.length - left.length)
        .map((spelling) => regExpEscape(spelling))
        .join(
          "|",
        )})(?![\p{L}\p{N}])(?!\.?\s*(?:m\.\s*s\.|${CZE_CASE_LAW_REPORTER_SUFFIX_SOURCE}))`,
    },
    jurisdiction: "CZE",
    levels: [
      {
        key: "section",
        marker: "§§?",
        value: String.raw`\d{1,4}[a-zA-Z]?`,
      },
      {
        key: "subsection",
        marker: String.raw`odst\.`,
        value: String.raw`\d+[a-zA-Z]?`,
      },
      {
        key: "letter",
        marker: String.raw`p(?:í|i\u0301)sm\.`,
        value: String.raw`(?<value>[a-zA-Z])[)/]?`,
      },
      {
        key: "point",
        marker: String.raw`bod(?![\p{L}])`,
        value: String.raw`\d+`,
      },
    ],
    numberedList: CZ_PROFILE,
    sentence: profileSentence(CZ_PROFILE),
    unit: "section",
  }),
  EU: {
    jurisdiction: "EU",
    status: "supported",
    target: "publisher",
    citationForm: { type: "catalog" },
    unit: "article",
    anchor: euProvisionAnchor,
    parseAnchor: parseEuProvisionAnchor,
    normalizeReference: normalizeEuProvisionReference,
    parseReference: parseEuProvisionReference,
    // An EU label names its act with its article, so the located citations
    // are the label's provisions.
    readLabelProvisions: (text: string) =>
      locateEuProvisionCitations(text).map(({ reference }) => reference),
    locateGazetteCitations: () => [],
    locateNumberedProvisions: () => [],
    gazette: {
      parse: (raw: string) => {
        const work = parseEuWorkIdentifier(raw);
        return work === null ? null : { identifier: work.celex, eli: work.eli };
      },
    },
    locateAbbreviatedProvisions: (text: string) =>
      locateEuProvisionCitations(text).map(
        ({ act, reference, start, end, source, evidenceSpan }) => ({
          abbreviation: { canonicalAbbreviation: act.celex, eli: act.eli },
          jurisdiction: "EU" as const,
          reference,
          start,
          end,
          anchor: euProvisionAnchor(reference),
          source,
          evidenceSpan,
        }),
      ),
  },
  GBR: unsupported("GBR"),
  HUN: unsupported("HUN"),
  ITA: unsupported("ITA"),
  POL: unsupported("POL"),
  SVK: createProvisionCitationGrammar({
    abbreviations: profileAbbreviations(SK_PROFILE, ({ number, year }) =>
      slovakWorkEli({ number: String(number), year: String(year) }),
    ),
    anchors: SK_PROFILE.anchor,
    connectors: [
      ",",
      ...SK_PROFILE.enumerationConnectors.map(
        (word) => `${regExpEscape(word)}(?=\\s)`,
      ),
      String.raw`v\s+spojení\s+s(?=\s)`,
    ],
    gazette: {
      eli: slovakWorkEli,
      identifier: ({ number, year, collection }) =>
        formatWorkIdentifier({
          number: parseIntegerToken(number, { sign: "unsigned" }).unwrap(
            "Gazette numbers contain only bounded decimal digits",
          ),
          year: parseIntegerToken(year, { sign: "unsigned" }).unwrap(
            "Gazette years contain four decimal digits",
          ),
          collection: slovakCollection(collection),
        }),
      source: String.raw`(?<![\p{L}\p{N}])(?:č\.\s*)?(?<number>(?=\d{0,4}[1-9])\d{1,5})\/(?<year>[1-9]\d{3})\s+(?<collection>${SK_PROFILE.collections
        .flatMap(({ spellings }) => spellings)
        .toSorted((left, right) => right.length - left.length)
        .map(spacedSpellingSource)
        .join("|")})(?![\p{L}\p{N}/]|\.+[\p{L}\p{N}/])`,
    },
    jurisdiction: SK_PROFILE.jurisdiction,
    levels: [
      {
        key: "section",
        marker: `(?:${regExpEscape(SK_PROFILE.citationTerms.section)}){1,2}`,
        value: String.raw`\d{1,4}[a-zA-Z]?`,
      },
      {
        key: "subsection",
        marker: regExpEscape(SK_PROFILE.citationTerms.subsection),
        value: String.raw`\d+[a-zA-Z]?`,
      },
      {
        key: "letter",
        marker: `(?:${regExpEscape(SK_PROFILE.citationTerms.letter)}|${regExpEscape(normalizeUnicode(SK_PROFILE.citationTerms.letter, "NFD"))})`,
        value: String.raw`(?<value>[a-zA-Z])[)/]?`,
      },
      {
        key: "point",
        marker: `${regExpEscape(SK_PROFILE.citationTerms.point)}(?![\\p{L}])`,
        value: String.raw`\d+`,
      },
    ],
    numberedList: SK_PROFILE,
    sentence: profileSentence(SK_PROFILE),
    unit: "section",
  }),
  USA: {
    jurisdiction: "USA",
    status: "supported",
    target: "hosted",
    citationForm: { type: "printed", format: formatUsCodeReference },
    unit: "section",
    anchor: usCodeAnchor,
    parseAnchor: parseUsCodeAnchor,
    normalizeReference: normalizeUsCodeReference,
    parseReference: parseUsCodeReference,
    readLabelProvisions: (text: string) =>
      locateUsCodeCitations(text).flatMap((citation) => {
        const reference = usCodeReference(citation);
        return reference === null ? [] : [reference];
      }),
    // A US citation names its section and its work in one span, so the
    // work-level reading would only repeat the provision: the provision
    // carries the work's ELI.
    locateGazetteCitations: () => [],
    locateNumberedProvisions: () => [],
    gazette: {
      parse: (raw: string) => {
        if (raw.startsWith("[")) {
          return parseCfrAppendixWorkIdentifier(raw);
        }
        const work = parseUsCodeWorkIdentifier(raw) ?? onlyCitedWork(raw);
        return work === null
          ? null
          : {
              identifier: usCodeWorkIdentifier(work),
              eli: usCodeWorkEli(work),
            };
      },
    },
    locateAbbreviatedProvisions: (text: string) =>
      locateUsCodeCitations(text).flatMap((citation) => {
        const reference = usCodeReference(citation);
        return reference === null
          ? []
          : [
              {
                abbreviation: {
                  canonicalAbbreviation: usCodeWorkIdentifier(citation.work),
                  eli: usCodeWorkEli(citation.work),
                },
                anchor: usCodeAnchor(reference),
                end: citation.end,
                jurisdiction: "USA" as const,
                reference,
                start: citation.start,
              },
            ];
      }),
  },
} as const satisfies {
  readonly [
    TJurisdiction in CaseLawJurisdiction
  ]: ProvisionCitationGrammar<TJurisdiction>;
};

const SUPPORTED_GRAMMARS: SupportedProvisionCitationGrammar[] = [];
for (const grammar of Object.values(PROVISION_CITATION_GRAMMARS)) {
  if (grammar.status === "supported") {
    SUPPORTED_GRAMMARS.push(grammar);
  }
}

/**
 * A gazette names its own jurisdiction (`Sb.`, `Z. z.`, `Dz. U.`), so
 * work-level citations are read with every grammar whichever court cites
 * them. Abbreviations are the citing court's shorthand and are read with its
 * grammar alone.
 */
export const locateGazetteCitations = (
  text: string,
): LocatedGazetteCitation[] =>
  SUPPORTED_GRAMMARS.flatMap((grammar) => grammar.locateGazetteCitations(text));

/** The provisions printed directly before a gazette number, in any grammar. */
export const locateNumberedProvisions = (
  text: string,
): LocatedNumberedProvisions[] =>
  SUPPORTED_GRAMMARS.flatMap((grammar) =>
    grammar.locateNumberedProvisions(text),
  );

type DatedAbbreviatedJurisdiction = "CZE" | "SVK";

const DATED_ABBREVIATED_GRAMMAR_CACHE_MAX = 16;
const datedAbbreviatedGrammarCache = new Map<
  string,
  (text: string) => LocatedProvisionCitation[]
>();

const buildDatedAbbreviatedLocator = (
  jurisdiction: DatedAbbreviatedJurisdiction,
  citedOn: string,
): ((text: string) => LocatedProvisionCitation[]) => {
  if (jurisdiction === "CZE") {
    const grammar = createProvisionCitationGrammar({
      abbreviations: profileAbbreviations(CZ_PROFILE, czechWorkEli, citedOn),
      anchors: E_SBIRKA_ANCHORS,
      connectors: [
        ",",
        String.raw`a(?=\s)`,
        String.raw`ve\s+spojení\s+s(?=\s)`,
      ],
      gazette: {
        eli: ({ number, year }) =>
          `https://www.e-sbirka.cz/eli/cz/sb/${year}/${String(Number(number))}`,
        identifier: ({ number, year }) =>
          formatWorkIdentifier({
            number: Number(number),
            year: Number(year),
            collection: CZ_STATUTE_COLLECTION.canonical,
          }),
        source: String.raw`(?<![\p{L}\p{N}])(?:č\.\s*)?(?<number>(?=\d{0,4}[1-9])\d{1,5})\/(?<year>[1-9]\d{3})\s+(?:${CZ_STATUTE_COLLECTION.spellings
          .toSorted((left, right) => right.length - left.length)
          .map((spelling) => regExpEscape(spelling))
          .join(
            "|",
          )})(?![\p{L}\p{N}])(?!\.?\s*(?:m\.\s*s\.|${CZE_CASE_LAW_REPORTER_SUFFIX_SOURCE}))`,
      },
      jurisdiction: "CZE",
      levels: [
        {
          key: "section",
          marker: "§§?",
          value: String.raw`\d{1,4}[a-zA-Z]?`,
        },
        {
          key: "subsection",
          marker: String.raw`odst\.`,
          value: String.raw`\d+[a-zA-Z]?`,
        },
        {
          key: "letter",
          marker: String.raw`p(?:í|i\u0301)sm\.`,
          value: String.raw`(?<value>[a-zA-Z])[)/]?`,
        },
        {
          key: "point",
          marker: String.raw`bod(?![\p{L}])`,
          value: String.raw`\d+`,
        },
      ],
      numberedList: CZ_PROFILE,
      sentence: profileSentence(CZ_PROFILE),
      unit: "section",
    });
    return grammar.locateAbbreviatedProvisions;
  }
  const grammar = createProvisionCitationGrammar({
    abbreviations: profileAbbreviations(
      SK_PROFILE,
      ({ number, year }) =>
        slovakWorkEli({ number: String(number), year: String(year) }),
      citedOn,
    ),
    anchors: SK_PROFILE.anchor,
    connectors: [
      ",",
      ...SK_PROFILE.enumerationConnectors.map(
        (word) => `${regExpEscape(word)}(?=\\s)`,
      ),
      String.raw`v\s+spojení\s+s(?=\s)`,
    ],
    gazette: {
      eli: slovakWorkEli,
      identifier: ({ number, year, collection }) =>
        formatWorkIdentifier({
          number: parseIntegerToken(number, { sign: "unsigned" }).unwrap(
            "Gazette numbers contain only bounded decimal digits",
          ),
          year: parseIntegerToken(year, { sign: "unsigned" }).unwrap(
            "Gazette years contain four decimal digits",
          ),
          collection: slovakCollection(collection),
        }),
      source: String.raw`(?<![\p{L}\p{N}])(?:č\.\s*)?(?<number>(?=\d{0,4}[1-9])\d{1,5})\/(?<year>[1-9]\d{3})\s+(?<collection>${SK_PROFILE.collections
        .flatMap(({ spellings }) => spellings)
        .toSorted((left, right) => right.length - left.length)
        .map(spacedSpellingSource)
        .join("|")})(?![\p{L}\p{N}/]|\.+[\p{L}\p{N}/])`,
    },
    jurisdiction: SK_PROFILE.jurisdiction,
    levels: [
      {
        key: "section",
        marker: `(?:${regExpEscape(SK_PROFILE.citationTerms.section)}){1,2}`,
        value: String.raw`\d{1,4}[a-zA-Z]?`,
      },
      {
        key: "subsection",
        marker: regExpEscape(SK_PROFILE.citationTerms.subsection),
        value: String.raw`\d+[a-zA-Z]?`,
      },
      {
        key: "letter",
        marker: `(?:${regExpEscape(SK_PROFILE.citationTerms.letter)}|${regExpEscape(normalizeUnicode(SK_PROFILE.citationTerms.letter, "NFD"))})`,
        value: String.raw`(?<value>[a-zA-Z])[)/]?`,
      },
      {
        key: "point",
        marker: `${regExpEscape(SK_PROFILE.citationTerms.point)}(?![\\p{L}])`,
        value: String.raw`\d+`,
      },
    ],
    numberedList: SK_PROFILE,
    sentence: profileSentence(SK_PROFILE),
    unit: "section",
  });
  return grammar.locateAbbreviatedProvisions;
};

/**
 * Locate abbreviated statutory provisions using the admitted profile's full
 * alias table active on `citedOn` (e.g. `OZ`, `ZP`, `o. s. ř.`, `s. ř. s.`).
 * Leaves `PROVISION_CITATION_GRAMMARS` unchanged for corpus decision parsing.
 */
export const locateDatedAbbreviatedProvisions = (
  jurisdiction: DatedAbbreviatedJurisdiction,
  text: string,
  citedOn: string,
): LocatedProvisionCitation[] => {
  const key = `${jurisdiction}:${citedOn}`;
  let locate = datedAbbreviatedGrammarCache.get(key);
  if (locate === undefined) {
    if (
      datedAbbreviatedGrammarCache.size >= DATED_ABBREVIATED_GRAMMAR_CACHE_MAX
    ) {
      datedAbbreviatedGrammarCache.clear();
    }
    locate = buildDatedAbbreviatedLocator(jurisdiction, citedOn);
    datedAbbreviatedGrammarCache.set(key, locate);
  }
  return locate(text);
};

/**
 * How a jurisdiction's provision references read back to a lawyer: the
 * catalog's localized subdivision words unless its grammar prints its own
 * form.
 */
export const provisionCitationFormFor = (
  jurisdiction: string,
): SupportedProvisionCitationGrammar["citationForm"] => {
  if (isCaseLawJurisdiction(jurisdiction)) {
    const grammar = PROVISION_CITATION_GRAMMARS[jurisdiction];
    if (grammar.status === "supported") {
      return grammar.citationForm;
    }
  }
  return { type: "catalog" };
};
