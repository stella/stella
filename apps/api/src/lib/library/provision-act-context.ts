/**
 * Which act a bare provision reference (`§ 12 odst. 1`) in a book belongs to.
 *
 * A commentary cites its own act without naming it, so a reference that
 * names none is the book's. The same page cites other acts, by a name the
 * profile knows (`§ 12 o. s. ř.`), by one it does not (`§ 12 zákona o …`,
 * `§ 12 ZoVz`), or once for a whole list (`§ 12 a 13 zákona o …`). Only the
 * shape of what stands beside the reference tells the two apart, so this
 * reads the shape and never needs to know the other act: anything that reads
 * as an act's name and is not the book's leaves the reference unbound.
 *
 * The vocabulary is the jurisdiction profile's; nothing here lists words.
 */
import { panic } from "better-result";

import { parseIntegerToken } from "@stll/agent-input/numeric-token";
import type { LibraryCitationEvidence } from "@stll/api-contract/library";
import type { ProvisionLevelKey } from "@stll/legal-atlas/provision-citation-grammars";
import type {
  ActTitleSpec,
  SectionUnit,
  WorkIdentifier,
} from "@stll/legal-atlas/provision-citation-profile";
import type { AdmittedProfile } from "@stll/legal-atlas/provision-citation-profiles";
import {
  resolveActCitation,
  sharedActNameSince,
} from "@stll/legal-atlas/provision-citation-resolve";
import { regExpEscape } from "@stll/text-normalize";

/** An act's identity across the spellings of its collection. */
export type ScopeWork = Pick<WorkIdentifier, "number" | "year">;

type ProvisionActContext =
  /** Nothing beside the reference names an act. */
  | { type: "unnamed" }
  /** The act the caller asked about is named beside the reference. */
  | {
      type: "scope_act";
      /** Since when the name means it, where an older act bore it before. */
      nameSharedSince: string | null;
    }
  /** Another act is named, or an act that cannot be told. */
  | {
      type: "other_act";
      /** The act, where a name only it bears directly follows the reference. */
      named: WorkIdentifier | null;
    };

export type ReadProvisionReference = {
  start: number;
  end: number;
  /** The reference in full: `§ 13` for the `13` of `§ 12 a 13`. */
  text: string;
  unit: SectionUnit;
  context: ProvisionActContext;
  /**
   * Where the number of its act stands when nothing but the act's noun comes
   * between (`§ 12 odst. 1 zákona č. …`); null where a list goes on.
   */
  actNumberStart: number | null;
  /** Whether an act named before it may govern it (`OZ § 12`). */
  followsAct: boolean;
  /**
   * The list it shares its act with, itself alone where it stands in none:
   * what is said before the first or after the last is said of every one.
   */
  list: { start: number; end: number };
};

type UnlistedReference = Omit<ReadProvisionReference, "list">;

type ReadProvisionActContextsOptions = {
  text: string;
  /** Where the text stands: only a heading carries a provision's caption. */
  evidence: LibraryCitationEvidence;
  profile: AdmittedProfile;
  scope: ScopeWork | null;
  /** The date a name two acts bore in turn is read for (ISO). */
  citedOn: string;
};

type ActNameOptions = Omit<
  ReadProvisionActContextsOptions,
  "evidence" | "text"
>;

/** Characters after a reference, or before it, that may name its act. */
const NAME_WINDOW = 160;
/** Characters after an act's name that may state the wording it is cited in. */
const WORDING_REACH = 70;
/** Longest all-capitals run read as an abbreviation when a caption may follow. */
const CAPTION_ABBREVIATION_MAX = 5;

const WORD = String.raw`\p{L}[\p{L}\p{M}]*\.?`;
const WORD_END = String.raw`(?![\p{L}\p{N}])`;
/** A name ends here; the number of a note may be printed against it. */
const NAME_END = String.raw`(?!\p{L})`;
const WORD_START = String.raw`(?<![\p{L}\p{N}])`;
const GAZETTE_NUMBER = String.raw`(?<number>\d{1,5})\s?\/\s?(?<year>\d{4})`;
/** What may introduce an act's number: `č.`, `čís.`. */
const NUMBER_SIGN = String.raw`(?:\p{L}{1,3}\.\s*)?`;
/** `AbC`, `ABC`, `AbcDe`: a word no sentence capitalises this way. */
const CAPITAL_ABBREVIATION = String.raw`\p{Lu}[\p{L}\p{N}]*\p{Lu}[\p{L}\p{N}]*${WORD_END}`;
/** `a. b. c.`, `abc. def.`, `z. o v. m.`: abbreviated words in a row. */
const DOTTED_ABBREVIATION = String.raw`\p{L}{1,6}\.(?:\s\p{L}{1,2}(?=\s))?(?:\s?\p{L}{1,6}\.)+`;
/** As above, before a reference: `např. ust.` is longer than an act's parts. */
const DOTTED_ABBREVIATION_BEFORE = String.raw`\p{L}{1,3}\.(?:\s\p{L}{1,2}(?=\s))?(?:\s?\p{L}{1,3}\.)+`;
/** An abbreviated name followed by the number of its year, not a docket's. */
const NOT_DOCKET = String.raw`(?!\s+\d+\s?\/)`;
/** A clause ends: nothing past it qualifies the reference before it. */
const CLAUSE_BREAK = /[;:!?„“”"[\])]|\.\s+(?=\p{Lu}\p{Ll})/u;

/** Letters that show a word's case and gender: `občanského`, `trestního`. */
const ADJECTIVE_ENDING_CHARS = 3;

/**
 * An adjective as the profile's own titles print it before the genitive of a
 * head (`občanského zákoníku`), by its ending. A verb does not end so, which
 * tells `§ 12 cizího ABC` from `§ 12 upravuje ABC`.
 */
const adjectiveSource = (
  profile: AdmittedProfile,
  spellings: readonly string[],
): string => {
  const genitives = new Set(profile.titleHeads.map(({ forms }) => forms.at(1)));
  const endings = spellings.flatMap((spelling) => {
    const words = spelling.toLowerCase().split(" ");
    const headAt = words.findIndex((word) => genitives.has(word));
    return words
      .slice(0, Math.max(headAt, 0))
      .map((word) => regExpEscape(word.slice(-ADJECTIVE_ENDING_CHARS)));
  });
  return String.raw`\p{Ll}+${anyOf(endings)}`;
};

/** Spacing inside an abbreviation varies; its last period may be missing. */
const spellingSource = (spelling: string): string =>
  spelling
    .split(/(\.\s*|\s+)/u)
    .filter((part) => part !== "")
    .map((part, index, parts) => {
      if (part.startsWith(".")) {
        return index === parts.length - 1 ? String.raw`\.?` : String.raw`\.\s*`;
      }
      return part.trim() === "" ? String.raw`\s+` : regExpEscape(part);
    })
    .join("");

const anyOf = (sources: readonly string[]): string =>
  `(?:${[...new Set(sources)].toSorted((left, right) => right.length - left.length).join("|")})`;

type ActNameReader = {
  reference: RegExp;
  /** What continues a reference: a deeper level, a list or a range. */
  continuation: RegExp;
  /** One word joining a reference to a bare number (`§ 12 resp. 13`). */
  joiningWord: RegExp;
  sectionTerms: ReadonlyMap<string, SectionUnit>;
  /** A name the profile binds to an act, in its own case. */
  knownExact: RegExp;
  /** The same, where a caption may stand instead: nothing between the two. */
  captionName: RegExp;
  /** A name the profile binds to an act, in any case. */
  knownFolded: RegExp;
  /** `zákona`, `vyhlášky`, `řádu`: the noun an act's name is built on. */
  head: RegExp;
  /** The noun alone, or nothing, between a reference and its act's number. */
  actNoun: RegExp;
  /** Any later head: past it another act may be meant. */
  laterHead: RegExp;
  gazette: RegExp;
  /** The number printed against a name: `občanského zákoníku č. …`. */
  numberOfName: RegExp;
  /** The same without a collection, or a year alone: `OSŘ (142/1950)`. */
  bareNumberOfName: RegExp;
  yearOfName: RegExp;
  /** Whose act a name means: `ObchZ SR`, `OSŘ (Slovenská republika)`. */
  ownerOfName: RegExp;
  /** As above after a period, where a capital may open a sentence. */
  ownerPastPeriod: RegExp;
  /** `ve znění zák. č. 30/2000`: the wording another act gave it. */
  wordingByAct: RegExp;
  unknownAbbreviation: RegExp;
  /** `§ 12 cizího ABC`: an abbreviation an adjective sets apart. */
  qualifiedAbbreviation: RegExp;
  amendment: RegExp;
  /** `novelizace`, `doplněn`: an act number after it changed the provision. */
  amendingWord: RegExp;
  beforeKnownExact: RegExp;
  beforeKnownFolded: RegExp;
  beforeTitle: RegExp;
  /** `téhož zákona § 12`: the act of an earlier sentence. */
  beforeHead: RegExp;
  beforeAbbreviation: RegExp;
  beforeGazette: RegExp;
  afterListConnector: RegExp;
  /** The next item of a list or range: `a 13`, `, odst. 2`, ` a b)`. */
  listItem: RegExp;
  /** A deeper level of the item before it: `odst. 2` of `13 odst. 2`. */
  deeperLevel: RegExp;
  /** `věta druhá`, `a násl.`: belongs to the item, names no provision. */
  itemTail: RegExp;
  levels: ReadonlyMap<string, ProvisionLevelKey>;
};

/** Czech and Slovak print the subsection term as `odst.` and `ods.`. */
const referenceSource = (profile: AdmittedProfile): string => {
  const { citationTerms: terms } = profile;
  const term = (text: string) => regExpEscape(text);
  return String.raw`(?<term>${term(terms.section)}|${term(terms.article)})\s*(?<section>\d+[a-z]?)${WORD_END}(?:\s+${term(terms.subsection)}\s*(?<subsection>\d+[a-z]?))?(?:\s+${term(terms.letter)}\s*(?<letter>[a-z])\))?(?:\s+${term(terms.point)}(?:u|em)?\s*(?<point>\d+))?`;
};

/** The levels a list is written in, by every spelling of their terms. */
const levelTermsOf = (
  profile: AdmittedProfile,
): ReadonlyMap<string, ProvisionLevelKey> =>
  new Map(
    profile.subdivisionTerms.flatMap(({ text, level }) =>
      level === "subsection" || level === "letter" || level === "point"
        ? [[text.toLowerCase(), level] as const]
        : [],
    ),
  );

const compile = (profile: AdmittedProfile): ActNameReader => {
  const connectors = anyOf(
    [...profile.enumerationConnectors, ...profile.rangeConnectors].map(
      spellingSource,
    ),
  );
  const sectionTerms = anyOf(
    profile.sectionTerms.map(({ text }) => spellingSource(text)),
  );
  const subdivisions = anyOf(
    profile.subdivisionTerms
      .filter(({ level }) => level !== "sentence")
      .map(({ text }) => spellingSource(text)),
  );
  const sentences = anyOf(
    profile.subdivisionTerms
      .filter(({ level }) => level === "sentence")
      .map(({ text }) => spellingSource(text)),
  );
  const levels = levelTermsOf(profile);
  const rangeConnectors = anyOf(profile.rangeConnectors.map(spellingSource));
  const levelTerm = `(?<term>${anyOf([...levels.keys()].map(regExpEscape))})`;
  const itemValue = String.raw`(?:(?<number>\d+[a-z]?)${WORD_END}|(?<letter>[a-z]{1,2})\))`;
  const names: readonly ActTitleSpec[] = [
    ...profile.aliases,
    ...profile.titles,
  ];
  const spellings = names.flatMap((entry) => entry.spellings);
  const exact = anyOf(spellings.map(spellingSource));
  // `ZP` in lower case is no name; `Obč. zák.` opening a sentence is one.
  const folded = anyOf(
    spellings
      .filter((spelling) => /\p{Ll}/u.test(spelling) && spelling.includes(" "))
      .map(spellingSource),
  );
  const heads = anyOf(
    profile.titleHeads.flatMap(({ forms }) => forms).map(spellingSource),
  );
  // What joins a head to its subject (`zákon o …`), as the profile's own
  // titles print it.
  const subjectJoins = anyOf(
    profile.titles.flatMap(({ spellings: titles }) =>
      titles.flatMap((title) => {
        const [head = "", join = ""] = title.toLowerCase().split(" ");
        return join.length === 1 &&
          profile.titleHeads.some(({ forms }) => forms.includes(head))
          ? [regExpEscape(join)]
          : [];
      }),
    ),
  );
  // Up to two words may stand between a reference and the name
  // (`§ 12 německého zákona`, `§ 12 písm. b) in fine OSŘ`).
  const collections = anyOf(
    profile.collections.flatMap(({ spellings: printed }) =>
      printed.map(spellingSource),
    ),
  );
  const gazette = String.raw`${GAZETTE_NUMBER}\s*${collections}`;
  const lead = String.raw`\s*,?\s*(?:${WORD}\s+){0,2}?`;
  const adjective = adjectiveSource(profile, spellings);
  // What may stand between a name and its number: `OSŘ (č. …`, `OSŘ, zákon
  // č. …`. The head agrees with the name or stands in the nominative; in any
  // other case (`změněného zákonem č. …`) the number is another act's.
  const abbreviatedHeads = anyOf(
    profile.titleHeads
      .flatMap(({ forms }) => forms.filter((form) => form.endsWith(".")))
      .map(regExpEscape),
  );
  const apposedHeads = anyOf(
    profile.titleHeads
      .flatMap(({ nominative, forms }) => [
        nominative,
        forms.at(1) ?? nominative,
      ])
      .map(regExpEscape),
  );
  const nameToNumber = String.raw`\s*(?:[,([]\s*)*(?:(?:${apposedHeads}${WORD_END}|${abbreviatedHeads})\s*)?`;
  const yearLeadIn = anyOf(profile.versionYearLeadIns.map(spellingSource));
  const states = anyOf(
    profile.sharedNameGrammar.stateGenitives.map(regExpEscape),
  );
  const amendmentStems = anyOf(
    profile.versionGrammar.amendmentStems.map(regExpEscape),
  );
  const changedHead = String.raw`${adjective}\s+${heads}${WORD_END}`;
  // `OSŘ v § 12`, `OSŘ (§ 12`, `OSŘ, § 12`.
  const joined = String.raw`[\s,(]*(?:\p{L}{1,2}\s+)?$`;
  return {
    reference: new RegExp(referenceSource(profile), "giu"),
    continuation: new RegExp(
      String.raw`\s*(?:${anyOf(profile.andFollowingMarkers.map(spellingSource))}|(?<joint>,|[–—-](?=\s*(?:\d|${sectionTerms}))|${connectors}(?=\s))|${sectionTerms}(?=\s*\d)|${subdivisions}(?:\s*(?:\d+[a-z]?|[a-z]{1,2}\)?)${WORD_END})?|${sentences}(?:\s+(?:\d+|\p{Ll}+))?${WORD_END}|\d+[a-z]?\)?${WORD_END}(?!\s?\/)|[a-z]{1,2}\))`,
      "iuy",
    ),
    joiningWord: new RegExp(
      String.raw`\s*(?!${heads}${WORD_END})\p{Ll}+\.?\s+(?=\d+[a-z]?\)?${WORD_END}(?!\s?[\/.]))`,
      "uy",
    ),
    sectionTerms: new Map(
      profile.sectionTerms.map(({ text, unit }) => [text.toLowerCase(), unit]),
    ),
    knownExact: new RegExp(
      String.raw`^${lead}(?<name>${exact})${NAME_END}`,
      "u",
    ),
    captionName: new RegExp(String.raw`^\s*(?<name>${exact})${NAME_END}`, "u"),
    knownFolded: new RegExp(
      String.raw`^${lead}(?<name>${folded})${NAME_END}`,
      "iu",
    ),
    head: new RegExp(
      String.raw`^${lead}(?:${adjective}\s+${connectors}\s+${adjective}\s+)?(?<head>${heads})${WORD_END}(?<rest>[^]*)`,
      "iu",
    ),
    actNoun: new RegExp(String.raw`\s*(?:${heads}${WORD_END}\s*)?`, "iuy"),
    laterHead: new RegExp(`,|${WORD_START}${heads}${WORD_END}`, "iu"),
    gazette: new RegExp(gazette, "iu"),
    numberOfName: new RegExp(
      String.raw`^${nameToNumber}${NUMBER_SIGN}${gazette}`,
      "iu",
    ),
    bareNumberOfName: new RegExp(
      String.raw`^${nameToNumber}${NUMBER_SIGN}${GAZETTE_NUMBER}(?!\d)`,
      "iu",
    ),
    yearOfName: new RegExp(
      String.raw`^[\s,([]*(?:${yearLeadIn}\s+){0,3}(?:\d{1,2}\.\s*(?:\d{1,2}\.|\p{L}+)\s*)?(?<year>(?:1[89]|20)\d{2})(?!\d)`,
      "iu",
    ),
    ownerOfName: /^[\s([]*\p{Lu}/u,
    ownerPastPeriod: new RegExp(
      String.raw`^\s*(?:[([]\s*\p{Lu}|\p{Lu}{2,}${WORD_END}|(?:\p{Lu}\p{L}*\s+){0,2}${states}${WORD_END})`,
      "u",
    ),
    wordingByAct: new RegExp(
      String.raw`^[^;§]{0,${String(WORDING_REACH)}}?${WORD_START}${amendmentStems}[\p{L}\p{M}]*(?:\s+${WORD}){0,4}\s*${GAZETTE_NUMBER}(?!\d)`,
      "iu",
    ),
    unknownAbbreviation: new RegExp(
      String.raw`^\s*(?<name>${CAPITAL_ABBREVIATION}|${DOTTED_ABBREVIATION}|\p{L}{1,6}\.\s?\p{L}{1,2}(?=[),;]))${NOT_DOCKET}(?<rest>[^]*)`,
      "u",
    ),
    qualifiedAbbreviation: new RegExp(
      String.raw`^\s*(?:${adjective}\s+){1,2}${CAPITAL_ABBREVIATION}${NOT_DOCKET}`,
      "u",
    ),
    amendment: new RegExp(
      String.raw`^\s*,?\s*${anyOf(profile.versionGrammar.amendmentPrefixes.map(spellingSource))}`,
      "iu",
    ),
    // `novelizovaného zákona č. …` is the changed act itself. With more of
    // its name between (`novelizovaného občanského zákoníku č. …`) it is so
    // where nothing but its head precedes the number, or the end of a text
    // cut before it. A `zák.` set apart by nothing may be the changing act.
    amendingWord: new RegExp(
      String.raw`${WORD_START}(?!${changedHead}|(?:${adjective}\s+)+${changedHead}(?:\s+(?!${heads}${WORD_END})\p{L}+)*?(?!\s*${abbreviatedHeads})${nameToNumber}(?:$|${WORD_START}${NUMBER_SIGN}\d))${amendmentStems}[\p{L}\p{M}]*`,
      "iu",
    ),
    beforeKnownExact: new RegExp(
      String.raw`${WORD_START}(?<name>${exact})${joined}`,
      "u",
    ),
    beforeKnownFolded: new RegExp(
      String.raw`${WORD_START}(?<name>${folded})${joined}`,
      "iu",
    ),
    beforeTitle: new RegExp(
      String.raw`${WORD_START}${heads}\s+${subjectJoins}\s+(?:${WORD},?\s+){1,8}[\s,(]*$`,
      "iu",
    ),
    beforeHead: new RegExp(String.raw`${WORD_START}${heads}${joined}`, "iu"),
    beforeAbbreviation: new RegExp(
      String.raw`${WORD_START}(?<name>${CAPITAL_ABBREVIATION}|${DOTTED_ABBREVIATION_BEFORE})\s*$`,
      "u",
    ),
    beforeGazette: new RegExp(
      String.raw`${gazette}(?:,?\s*${subjectJoins}\s+(?:${WORD},?\s+){1,8})?${joined}`,
      "iu",
    ),
    afterListConnector: new RegExp(
      String.raw`^[^;:]{0,${String(NAME_WINDOW)}}?(?:[,–—-]|${WORD_START}${connectors})\s*$`,
      "iu",
    ),
    listItem: new RegExp(
      String.raw`\s*(?:(?<range>[–—-]|${rangeConnectors}(?=\s))|,?\s*${connectors}(?=\s)|,)\s*(?<item>(?:${levelTerm}\s*)?${itemValue})`,
      "iuy",
    ),
    deeperLevel: new RegExp(String.raw`\s*${levelTerm}\s*${itemValue}`, "iuy"),
    itemTail: new RegExp(
      String.raw`\s*(?:${anyOf(profile.andFollowingMarkers.map(spellingSource))}|${sentences}(?:\s+(?:\d+|\p{Ll}+))?${WORD_END})`,
      "iuy",
    ),
    levels,
  };
};

/** `(§ 12 OZ)` closes on an act's name, not on the letter of a list. */
const CAPITALS_IN_PARENTHESIS = /^\s*\p{Lu}{1,2}\)$/u;

/** One word between two references joins them (`§ 12 resp. § 13`). */
const JOINING_WORD_ONLY = /^\s*\p{Ll}+\.?\s*$/u;

const readers = new WeakMap<AdmittedProfile, ActNameReader>();

const readerFor = (profile: AdmittedProfile): ActNameReader => {
  const known = readers.get(profile);
  if (known !== undefined) {
    return known;
  }
  const reader = compile(profile);
  readers.set(profile, reader);
  return reader;
};

const UNNAMED = { type: "unnamed" } as const satisfies ProvisionActContext;
const SCOPE_ACT = {
  type: "scope_act",
  nameSharedSince: null,
} as const satisfies ProvisionActContext;
const OTHER_ACT = {
  type: "other_act",
  named: null,
} as const satisfies ProvisionActContext;

type NamedAloneOptions = Omit<ActNameOptions, "scope"> & {
  reader: ActNameReader;
  /** The text after the reference and whatever continues it. */
  after: string;
};

/** Nothing goes on after a word that is also a common noun. */
const NOTHING_GOES_ON = /^\s*(?:[.,;:!?)\]]|$)/u;

type NarrowedNameOptions = {
  reader: ActNameReader;
  /** What names the act: its name, with its number where one is printed. */
  naming: string;
  rest: string;
  act: ScopeWork;
};

/**
 * Whether what follows an act's name can narrow it to a wording or replace it
 * by another act: another state's, another year's, another number's.
 */
const isNameNarrowed = ({
  reader,
  naming,
  rest,
  act,
}: NarrowedNameOptions): boolean => {
  const owner = naming.endsWith(".")
    ? reader.ownerPastPeriod
    : reader.ownerOfName;
  const year = parseIntegerToken(
    reader.yearOfName.exec(rest)?.groups?.["year"],
  ).unwrapOr(null);
  return (
    owner.test(rest) ||
    (year !== null && year !== act.year) ||
    reader.wordingByAct.test(rest)
  );
};

/**
 * The act of the name directly after a reference, where only one bears it and
 * the name stands alone. Its own number may follow it; anything that can
 * narrow or replace it leaves the reference open.
 */
const actNamedAlone = ({
  reader,
  after,
  profile,
  citedOn,
}: NamedAloneOptions): WorkIdentifier | null => {
  const match = reader.captionName.exec(after);
  const name = match?.groups?.["name"];
  if (match === null || name === undefined) {
    return null;
  }
  const own = profile.sharedNameGrammar.ofOneAct.find(
    ({ spelling }) => bareName(spelling) === bareName(name),
  );
  const rest = after.slice(match[0].length);
  if (
    own === undefined ||
    (own.kind === "ordinary_word" && !NOTHING_GOES_ON.test(rest))
  ) {
    return null;
  }
  const act = resolveActCitation({ text: name, profile, citedOn });
  if (act.status !== "resolved") {
    return null;
  }
  const { work } = act;
  const numbered =
    reader.numberOfName.exec(rest) ?? reader.bareNumberOfName.exec(rest);
  if (
    numbered !== null &&
    gazetteContext(numbered, work).type !== "scope_act"
  ) {
    return null;
  }
  const naming = numbered?.[0] ?? name;
  return isNameNarrowed({
    reader,
    naming,
    rest: numbered === null ? rest : rest.slice(naming.length),
    act: work,
  })
    ? null
    : work;
};

const isScope = (scope: ScopeWork | null, work: ScopeWork): boolean =>
  scope !== null && scope.number === work.number && scope.year === work.year;

const gazetteContext = (
  match: RegExpExecArray,
  scope: ScopeWork | null,
): ProvisionActContext => {
  const number = parseIntegerToken(match.groups?.["number"]);
  const year = parseIntegerToken(match.groups?.["year"]);
  return number.isOk() &&
    year.isOk() &&
    isScope(scope, { number: number.value, year: year.value })
    ? SCOPE_ACT
    : OTHER_ACT;
};

type NameOptions = ActNameOptions & {
  name: string;
};

const withoutSpaces = (name: string): string =>
  name.replaceAll(/\s/gu, "").toLowerCase();

/** A name without its spacing and its last period, which vary in print. */
const bareName = (name: string): string => name.replaceAll(/\s|\.$/gu, "");

/** A name the profile knows; one it reads as two acts is not the scope's. */
const knownContext = ({
  name,
  profile,
  scope,
  citedOn,
}: NameOptions): ProvisionActContext => {
  const printed = withoutSpaces(name);
  const written = profile.sharedNameGrammar.inLegalWriting.find(
    ({ spellings, citedFrom }) =>
      citedFrom <= citedOn &&
      spellings.some((spelling) => withoutSpaces(spelling) === printed),
  );
  if (written !== undefined) {
    return isScope(scope, written.identifier)
      ? { type: "scope_act", nameSharedSince: written.citedFrom }
      : OTHER_ACT;
  }
  const act = resolveActCitation({ text: name, profile, citedOn });
  return act.status === "resolved" && isScope(scope, act.work)
    ? {
        type: "scope_act",
        nameSharedSince: sharedActNameSince({ text: name, profile, citedOn }),
      }
    : OTHER_ACT;
};

/** Words set in capitals, which an all-capitals abbreviation looks like. */
const isCapitalCaption = (printed: string, besideCapitals: boolean): boolean =>
  printed === printed.toUpperCase() &&
  !printed.includes(".") &&
  (printed.length > CAPTION_ABBREVIATION_MAX || besideCapitals);

/** The number tells which of the acts that bore a name is meant. */
const numberedNameContext = ({
  numbered,
  ...options
}: NameOptions & { numbered: RegExpExecArray | null }): ProvisionActContext =>
  numbered === null
    ? knownContext(options)
    : gazetteContext(numbered, options.scope);

type AfterOptions = ActNameOptions & {
  reader: ActNameReader;
  /** The text after the reference and whatever continues it. */
  after: string;
  /** Whether a caption, not a sentence, may follow: the reference opens a heading. */
  mayCaption: boolean;
  /** Whether a comma or connector already stands between the two. */
  separated: boolean;
};

/**
 * What follows a reference that opens a heading with a capital is its caption
 * (`§ 12 Účinky zákona`), unless it is an act's abbreviation (`§ 12 ZoVz`).
 */
const captionContext = ({
  reader,
  clause,
  ...options
}: ActNameOptions & {
  reader: ActNameReader;
  clause: string;
}): ProvisionActContext => {
  const name = reader.captionName.exec(clause)?.groups?.["name"];
  if (name !== undefined) {
    return knownContext({ ...options, name });
  }
  const abbreviation = reader.unknownAbbreviation.exec(clause);
  const printed = abbreviation?.groups?.["name"];
  if (printed === undefined) {
    return UNNAMED;
  }
  const besideCapitals = /^\s+(?:\p{Lu}{2}|\p{Lu}\s+\p{Lu}{5})/u.test(
    abbreviation?.groups?.["rest"] ?? "",
  );
  return isCapitalCaption(printed, besideCapitals) ? UNNAMED : OTHER_ACT;
};

const contextAfter = ({
  reader,
  after,
  mayCaption,
  separated,
  ...options
}: AfterOptions): ProvisionActContext => {
  const parenthesis = /^\s*\(([^()]*)\)/u.exec(after);
  if (parenthesis !== null) {
    const inside = contextAfter({
      ...options,
      reader,
      after: parenthesis[1] ?? "",
      mayCaption,
      separated: false,
    });
    return inside.type === "unnamed"
      ? contextAfter({
          ...options,
          reader,
          after: after.slice(parenthesis[0].length),
          mayCaption,
          separated,
        })
      : inside;
  }
  if (reader.amendment.test(after)) {
    // The act that amended the reference's own act says nothing of another.
    return UNNAMED;
  }
  const breakAt = after.search(CLAUSE_BREAK);
  const clause = breakAt === -1 ? after : after.slice(0, breakAt + 1);

  const changed = changedActContext({
    ...options,
    reader,
    clause,
    mayCaption,
    separated,
  });
  if (changed !== null) {
    return changed;
  }

  if (mayCaption && /^\s*\p{Lu}/u.test(clause)) {
    return captionContext({ ...options, reader, clause });
  }

  const head = reader.head.exec(clause);
  const headRest = head?.groups?.["rest"] ?? "";
  const headStart =
    head === null
      ? clause.length
      : clause.length - headRest.length - (head.groups?.["head"] ?? "").length;
  const known =
    reader.knownExact.exec(clause) ?? reader.knownFolded.exec(clause);
  const name = known?.groups?.["name"];
  if (
    known !== null &&
    name !== undefined &&
    known[0].length - name.length <= headStart
  ) {
    return numberedNameContext({
      ...options,
      name,
      numbered: reader.numberOfName.exec(clause.slice(known[0].length)),
    });
  }
  const gazette = reader.gazette.exec(clause);
  if (head !== null) {
    // `zákona o …` names an act this reader does not know, and a bare
    // `zákona` may be the act named in the sentence before; only a number
    // that belongs to this head can say it is the scope's.
    const belongs =
      gazette !== null &&
      gazette.index >= headStart &&
      !reader.laterHead.test(
        clause.slice(clause.length - headRest.length, gazette.index),
      );
    return belongs ? gazetteContext(gazette, options.scope) : OTHER_ACT;
  }
  if (gazette !== null) {
    return gazetteContext(gazette, options.scope);
  }
  if (separated) {
    return UNNAMED;
  }
  if (
    reader.unknownAbbreviation.test(clause) ||
    reader.qualifiedAbbreviation.test(clause)
  ) {
    return OTHER_ACT;
  }
  // `§ 12 Úmluvy`, `čl. 5 Směrnice`: a name printed with a capital inside a
  // sentence. A docket (`§ 12, 5 Cdo 1/2000`) carries its number.
  return /^\s*\p{Lu}[\p{L}\p{M}]*(?!\s+\d+\s?\/)[^\p{L}\p{M}]/u.test(
    `${clause} `,
  )
    ? OTHER_ACT
    : UNNAMED;
};

type ChangedActOptions = Omit<AfterOptions, "after"> & { clause: string };

/**
 * The act a clause says was changed, where its number is the changing act's;
 * null where the clause names no change. The changed act may be named before
 * the word (`§ 12 OSŘ ve znění …`) or after it (`novelou OSŘ č. …`).
 */
const changedActContext = ({
  reader,
  clause,
  ...options
}: ChangedActOptions): ProvisionActContext | null => {
  const amending = reader.amendingWord.exec(clause);
  const numbered = reader.gazette.exec(clause);
  if (
    amending === null ||
    numbered === null ||
    amending.index >= numbered.index
  ) {
    return null;
  }
  const before = contextAfter({
    ...options,
    reader,
    after: clause.slice(0, amending.index),
  });
  if (before.type !== "unnamed") {
    return before;
  }
  const between = clause.slice(
    amending.index + amending[0].length,
    numbered.index,
  );
  const name = (
    reader.knownExact.exec(between) ?? reader.knownFolded.exec(between)
  )?.groups?.["name"];
  return name === undefined ? UNNAMED : knownContext({ ...options, name });
};

const contextBefore = ({
  reader,
  before,
  ...options
}: ActNameOptions & {
  reader: ActNameReader;
  before: string;
}): ProvisionActContext => {
  const known =
    reader.beforeKnownExact.exec(before) ??
    reader.beforeKnownFolded.exec(before);
  const name = known?.groups?.["name"];
  if (name !== undefined) {
    return knownContext({ ...options, name });
  }
  const gazette = reader.beforeGazette.exec(before);
  if (gazette !== null) {
    return gazetteContext(gazette, options.scope);
  }
  const abbreviation = reader.beforeAbbreviation.exec(before);
  const printed = abbreviation?.groups?.["name"];
  const besideCapitals = /\p{Lu}{2}\s+(?:\p{Lu}\s+)?$/u.test(
    before.slice(0, abbreviation?.index ?? 0),
  );
  return reader.beforeTitle.test(before) ||
    reader.beforeHead.test(before) ||
    (printed !== undefined && !isCapitalCaption(printed, besideCapitals))
    ? OTHER_ACT
    : UNNAMED;
};

/** Whether the words up to an act's number make it the act that changed them. */
export const namesAmendingAct = (
  between: string,
  profile: AdmittedProfile,
): boolean => readerFor(profile).amendingWord.test(between);

/** Whether a name closes the reference before and another opens the next. */
const namesSecondAct = (reader: ActNameReader, between: string): boolean => {
  const own =
    reader.knownExact.exec(between) ?? reader.knownFolded.exec(between);
  const next =
    reader.beforeKnownExact.exec(between) ??
    reader.beforeKnownFolded.exec(between);
  return own !== null && next !== null && next.index >= own[0].length;
};

type ReadContinuationOptions = {
  reader: Pick<ActNameReader, "continuation" | "joiningWord">;
  text: string;
  from: number;
  /**
   * The next reference. Reading stops once it is reached: past it the words
   * are read for that one, and a long list would be read again for each item.
   */
  until: number;
};

/**
 * The end of what continues a reference, whether it ended open, and whether a
 * word that is no connector stands in it (`§ 12, dříve 13`).
 */
const readContinuation = ({
  reader: { continuation, joiningWord },
  text,
  from,
  until,
}: ReadContinuationOptions): {
  end: number;
  separated: boolean;
  hasOtherWord: boolean;
} => {
  let end = from;
  let separated = false;
  let hasOtherWord = false;
  while (end < until) {
    continuation.lastIndex = end;
    const match = continuation.exec(text);
    if (
      match === null ||
      match[0].length === 0 ||
      CAPITALS_IN_PARENTHESIS.test(match[0])
    ) {
      joiningWord.lastIndex = end;
      const joined = joiningWord.exec(text);
      if (joined === null) {
        break;
      }
      end += joined[0].length;
      hasOtherWord = true;
      continue;
    }
    separated = match.groups?.["joint"] !== undefined;
    end += match[0].length;
  }
  return { end, separated, hasOtherWord };
};

/** A number that goes on as an ordinal, a date, a fraction or a docket. */
const OTHER_NUMBER =
  /^(?:\.\s*(?:\p{Ll}|\d)|\s?\/|\s?[%‰]|\s+\p{Lu}\p{L}*\.?\s+\d+\s?\/)/u;

type ReferenceLevels = { section: string } & Partial<
  Record<Exclude<ProvisionLevelKey, "section">, string>
>;

/** The path with one level set and every deeper one dropped. */
const atLevel = (
  { section, subsection, letter }: ReferenceLevels,
  level: ProvisionLevelKey,
  value: string,
): ReferenceLevels => {
  switch (level) {
    case "section":
      return { section: value };
    case "subsection":
      return { section, subsection: value };
    case "letter":
      return {
        section,
        ...(subsection === undefined ? {} : { subsection }),
        letter: value,
      };
    case "point":
      return {
        section,
        ...(subsection === undefined ? {} : { subsection }),
        ...(letter === undefined ? {} : { letter }),
        point: value,
      };
    default:
      level satisfies never;
      return panic(`Unknown provision level ${String(level)}`);
  }
};

/** A number after a letter goes back to the level above it. */
const levelOfNumber = ({
  subsection,
  point,
}: ReferenceLevels): ProvisionLevelKey => {
  if (point !== undefined) {
    return "point";
  }
  return subsection === undefined ? "section" : "subsection";
};

type ListItemsOptions = {
  reader: ActNameReader;
  profile: AdmittedProfile;
  text: string;
  match: RegExpExecArray;
  unit: SectionUnit;
  /** Where the next reference with its own section sign starts. */
  limit: number;
  /** What the words beside the whole list say of its act. */
  context: ProvisionActContext;
};

/** The number of `12` and of `12a`; null for a letter. */
const leadingNumber = (value: string | undefined): number | null =>
  parseIntegerToken(/^\d+/u.exec(value ?? "")?.at(0)).unwrapOr(null);

/** What joins a range may open a deadline: `podle § 312 do 15 dnů`. */
const isDescending = (from: string | undefined, to: string): boolean => {
  const start = leadingNumber(from);
  const end = leadingNumber(to);
  return start !== null && end !== null && end < start;
};

/**
 * The items a list or a range adds to a reference without repeating its
 * sign: `13` and `15` of `§ 12, 13 až 15`, `odst. 3` of `§ 12 odst. 2 a 3`.
 */
const readListItems = ({
  reader: { listItem, deeperLevel, itemTail, levels },
  profile: { citationTerms: terms },
  text,
  match,
  unit,
  limit,
  context,
}: ListItemsOptions): UnlistedReference[] => {
  const { section, subsection, letter, point } = match.groups ?? {};
  let path: ReferenceLevels = {
    section: section ?? "",
    ...(subsection === undefined ? {} : { subsection }),
    ...(letter === undefined ? {} : { letter }),
    ...(point === undefined ? {} : { point }),
  };
  const printed = (): string =>
    [
      `${unit === "article" ? terms.article : terms.section} ${path.section}`,
      ...(path.subsection === undefined
        ? []
        : [`${terms.subsection} ${path.subsection}`]),
      ...(path.letter === undefined ? [] : [`${terms.letter} ${path.letter})`]),
      ...(path.point === undefined ? [] : [`${terms.point} ${path.point}`]),
    ].join(" ");
  const readAt = (pattern: RegExp, from: number): RegExpExecArray | null => {
    pattern.lastIndex = from;
    const found = pattern.exec(text);
    return found === null ||
      pattern.lastIndex > limit ||
      // `(§ 12, OZ)` closes on an act's name, not on the letter of a list.
      /\p{Lu}/u.test(found.groups?.["letter"] ?? "") ||
      OTHER_NUMBER.test(text.slice(pattern.lastIndex))
      ? null
      : found;
  };

  const items: UnlistedReference[] = [];
  let cursor = match.index + match[0].length;
  while (true) {
    const deeper = readAt(deeperLevel, cursor);
    const found = deeper ?? readAt(listItem, cursor);
    if (found === null) {
      const tail = readAt(itemTail, cursor);
      if (tail === null) {
        return items;
      }
      cursor += tail[0].length;
      continue;
    }
    const groups = found.groups ?? {};
    const value = groups["number"] ?? groups["letter"] ?? "";
    const level =
      levels.get((groups["term"] ?? "").toLowerCase()) ??
      (groups["number"] === undefined ? "letter" : levelOfNumber(path));
    const isMisread =
      groups["range"] !== undefined && isDescending(path[level], value);
    path = atLevel(path, level, value);
    const end = cursor + found[0].length;
    const last = items.at(-1);
    if (deeper === null) {
      const start = end - (groups["item"] ?? "").length;
      items.push({
        start,
        end,
        text: printed(),
        unit,
        context: isMisread ? OTHER_ACT : context,
        actNumberStart: null,
        followsAct: false,
      });
    } else if (last !== undefined) {
      last.end = end;
      last.text = printed();
    }
    cursor = end;
  }
};

/**
 * Every bare provision reference in one piece of text, with what the words
 * beside it say of its act. References joined into a list or a range
 * (`§ 12, § 13 a § 15 zákona o …`) share the act the list closes with, and
 * one that continues a list of another act's provisions is that act's.
 */
export const readProvisionActContexts = ({
  text,
  evidence,
  ...options
}: ReadProvisionActContextsOptions): ReadProvisionReference[] => {
  const reader = readerFor(options.profile);
  const matches = [...text.matchAll(reader.reference)];
  const contexts: ProvisionActContext[] = matches.map(() => UNNAMED);

  const actNumberStarts: (number | null)[] = matches.map(() => null);
  /** Whether nothing but connectors joins a reference to the next one. */
  const isListedWithNext: boolean[] = matches.map(() => false);

  // Right to left: an act named after a list governs the references in it.
  for (let index = matches.length - 1; index >= 0; index -= 1) {
    const match = matches[index];
    if (match === undefined) {
      continue;
    }
    const next = matches[index + 1];
    const from = match.index + match[0].length;
    const { end, separated, hasOtherWord } = readContinuation({
      reader,
      text,
      from,
      until: next?.index ?? text.length,
    });
    if (next !== undefined && end >= next.index) {
      contexts[index] = contexts[index + 1] ?? UNNAMED;
      isListedWithNext[index] = !hasOtherWord;
      continue;
    }
    if (!separated) {
      reader.actNoun.lastIndex = end;
      reader.actNoun.test(text);
      actNumberStarts[index] = reader.actNoun.lastIndex;
    }
    const after = text.slice(
      end,
      Math.min(next?.index ?? text.length, end + NAME_WINDOW),
    );
    const own = contextAfter({
      ...options,
      reader,
      after,
      mayCaption:
        evidence === "heading" &&
        !/[\p{L}\p{N}]/u.test(text.slice(0, match.index)),
      separated,
    });
    if (own.type === "other_act") {
      contexts[index] = {
        type: "other_act",
        named: actNamedAlone({ ...options, reader, after }),
      };
      continue;
    }
    contexts[index] =
      own.type === "unnamed" &&
      next !== undefined &&
      JOINING_WORD_ONLY.test(text.slice(end, next.index))
        ? (contexts[index + 1] ?? UNNAMED)
        : own;
  }

  // Left to right: an act named before a list governs it until another is.
  let previousEnd = 0;
  let previous: ProvisionActContext = UNNAMED;
  let previousIsNamed = false;
  let previousHasOwnName = false;
  const references = matches.map((match, index): UnlistedReference[] => {
    const between = text.slice(
      Math.max(previousEnd, match.index - NAME_WINDOW),
      match.index,
    );
    const clauseStart = [
      ...between.matchAll(/[;:!?]|\.\s+(?=\p{Lu}\p{Ll})/gu),
    ].at(-1);
    const before =
      clauseStart === undefined
        ? between
        : between.slice(clauseStart.index + clauseStart[0].length);
    const continued = readContinuation({
      reader,
      text,
      from: previousEnd,
      until: match.index,
    });
    const isJoined =
      continued.end >= match.index ||
      (!continued.separated &&
        JOINING_WORD_ONLY.test(text.slice(continued.end, match.index)));
    // The words after a name's own reference are the name and what closes it
    // (`§ 12 zákona o vzorech a § 13`), up to a connector.
    const isListed =
      previousIsNamed &&
      !/\s[–—-]\s/u.test(between) &&
      reader.afterListConnector.test(between);
    const named = contexts[index] ?? UNNAMED;
    let context: ProvisionActContext = named;
    const preceding = contextBefore({ ...options, reader, before });
    if (context.type === "unnamed") {
      context = preceding;
    }
    // In `§ 5 OZ, § 12` the name before closes the reference before; in
    // `§ 5 OZ, jakož i OSŘ § 12` a second one stands between them.
    const followsAct =
      preceding.type !== "unnamed" &&
      !(
        previousHasOwnName &&
        clauseStart === undefined &&
        !namesSecondAct(reader, between)
      );
    if (
      context.type === "unnamed" &&
      previous.type === "other_act" &&
      clauseStart === undefined &&
      (isJoined || isListed)
    ) {
      context = OTHER_ACT;
    }
    previousEnd = match.index + match[0].length;
    previous = context;
    previousIsNamed = named.type === "other_act";
    previousHasOwnName = named.type !== "unnamed";
    const unit =
      reader.sectionTerms.get((match.groups?.["term"] ?? "").toLowerCase()) ??
      "section";
    const items = readListItems({
      reader,
      profile: options.profile,
      text,
      match,
      unit,
      limit: matches[index + 1]?.index ?? text.length,
      context,
    });
    return [
      {
        start: match.index,
        end: previousEnd,
        text: match[0],
        unit,
        context,
        actNumberStart: actNumberStarts[index] ?? null,
        followsAct,
      },
      ...items,
    ];
  });

  let list: ReadProvisionReference["list"] | null = null;
  return references.flatMap((listed, index) => {
    const own = {
      start: listed.at(0)?.start ?? 0,
      end: listed.at(-1)?.end ?? 0,
    };
    // One object for the whole list: its end moves on with each reference.
    const shared = isListedWithNext[index - 1] === true ? (list ?? own) : own;
    shared.end = own.end;
    list = shared;
    return listed.map((reference) => ({ ...reference, list: shared }));
  });
};

/**
 * The unit an act numbers its provisions by where the profile names the act,
 * or null where it does not: `čl. 6` is no provision of an act of sections.
 */
export const actUnitOf = (
  scope: ScopeWork,
  profile: AdmittedProfile,
): SectionUnit | null => {
  const names: readonly ActTitleSpec[] = [
    ...profile.aliases,
    ...profile.titles,
  ];
  const own = names.filter(({ identifier }) => isScope(scope, identifier));
  if (own.length === 0) {
    return null;
  }
  return own.some(({ unit }) => unit === "article") ? "article" : "section";
};
