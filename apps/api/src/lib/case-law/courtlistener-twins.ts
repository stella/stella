/**
 * Twin decisions in a CourtListener edition: one decision published under
 * two or three clusters (typically a Harvard copy beside a resource.org or
 * court copy).
 *
 * Shared citations, names and dates only propose candidates, and copies
 * printing different docket numbers are never candidates. Distinct cases
 * share all three on order-list and table pages, and one case can carry
 * several orders under one name and citation. A merge of long opinions
 * therefore rests on the text: the shorter copy's word shingles must be
 * contained in the longer one. The MinHash estimate only screens pairs; the
 * verdict counts the shingles themselves, which the caller supplies for the
 * screened pairs as `TwinShingles` built here from each cluster's text, so
 * sampling noise neither refuses a copy nor admits a distinct opinion.
 * Orders too short to shingle carry no textual evidence, so
 * they match only on equal text, equal date, both caption sides and two
 * different publishers. An order formula or an order list is shared by every
 * case on its page, so where the text could be such a page (a short order,
 * a text with fewer prose words than a shingled text needs, or copies filed
 * on different days) each copy's body must also name a private party of the
 * other copy's caption. The body is the running text without caption and
 * front matter, since every copy prints its own caption; and a sovereign, a
 * public office or body, or an unnamed party ("State of Texas", "Warden",
 * "John Doe", "NLRB") is a party of many cases and names none
 * (`Caption.parties`). A long opinion contained in its copy, filed on the same day in the
 * same court, may instead show its case by a docket number both copies print.
 * Companion and consolidated cases publish one opinion or order under
 * several dockets, so where both copies print a docket number they merge
 * only when one copy's numbers are all among the other's, long or short. A
 * shared number beside different ones is no match: a year printed before the
 * number ("1997, No. 45") reads as a number, and one term's cases share it.
 * Containment alone never merges: a merge also needs positive evidence that
 * both copies are the one case, either each body naming a party as above
 * or the two dockets agreeing as above. A same-day long copy without a docket number on one side
 * and without a party named therefore stays apart.
 * Every refusal is typed so an audit can count each class.
 *
 * Only this module creates a `ProvenTwinGroup`; code that retires decisions
 * takes that type, so a merge can never come from an unproven pairing.
 */

import { panic } from "better-result";

import { compareCodeUnit } from "@stll/collation";
import {
  APPARATUS_ROLES,
  type DocumentAst,
  type ParagraphRole,
} from "@stll/legal-ast/document-ast";
import { sha256Hex } from "@stll/sha256/bun";
import { foldSearchMatchText } from "@stll/text-normalize";
import { Temporal } from "@stll/time";

import { COMMON_CAPTION_WORDS_TEXT } from "@/api/lib/case-law/courtlistener-caption-words";
import {
  estimateSimilarity,
  minHashSeeds,
  minHashSignatureOfShingles,
  SIGNATURE_LENGTH,
} from "@/api/lib/uploads/near-duplicates/minhash";

/** Bumped whenever a verdict can change; an audit binds to one version. */
export const TWIN_DETECTOR_VERSION = 14;

/** Public data: the key only fixes the permutations, it hides nothing. */
const SEEDS = minHashSeeds("case-law-courtlistener-twins-v1");

export const TWIN_THRESHOLDS = {
  /** Shorter copy's shingles found in the longer one, across publishers. */
  containment: 0.9,
  /** Same publisher: only near-identical text can be a second cluster. */
  sameSourceContainment: 0.95,
  /**
   * The reported lower bound of the MinHash containment estimate, at this
   * many standard errors. It no longer decides: 128 slots put copies with a
   * true containment of 0.92 to 0.95 under 0.9 and could lift a distinct
   * opinion over it, so the verdict counts shingles instead.
   */
  containmentConfidenceZ: 2,
  /**
   * The MinHash point estimate a pair needs before its shingles are counted.
   * Below it the copies are far from the threshold, so the pair is refused
   * without reading the text.
   */
  exactScreen: 0.8,
  /** Shorter over longer shingle count; below it the copies are not one text. */
  lengthRatio: 0.5,
  /** Per caption side: shared tokens over the smaller side's tokens. */
  nameOverlap: 0.6,
  /** Filing dates drift between publishers (rehearing, amendment, entry). */
  maxDateGapDays: 180,
  /**
   * A candidate set (`twinCandidateSets`) holding more clusters than this is
   * an order list, not twins.
   */
  maxBlockSize: 400,
  /** CourtListener has at most a few copies of one decision. */
  maxGroupSize: 3,
  /** Copies whose text sizes are this close are ranked by publisher. */
  canonicalLengthTolerance: 0.1,
  /**
   * Distinct prose words (letters only, at least 3) a long text needs before
   * its text alone can prove its case without naming a party. Below it the
   * text is an order formula or an order list: citations, docket numbers and
   * a disposition that every case on its page shares. Set at 50, the size
   * under which a text is too short to shingle; numbers and reporter
   * abbreviations do not count because they name no case, and a repeated
   * word counts once. Its own constant: changing it changes verdicts, so it
   * moves only with `TWIN_DETECTOR_VERSION`.
   */
  orderProseWords: 50,
  /**
   * Words per shingle. The twin texts own it rather than borrowing the
   * uploads module's: a change there must not move a twin verdict without
   * `TWIN_DETECTOR_VERSION`.
   */
  shingleWords: 5,
  /**
   * Folded words a text needs to be long (shingled and contained); below it
   * a text is short and matches only as equal folded text. Owned here for
   * the same reason as `shingleWords`.
   */
  longTextMinWords: 50,
} as const;

export type TwinTextFingerprint =
  | {
      kind: "long";
      signature: Uint32Array;
      shingleCount: number;
      /** SHA-256 of the folded word sequence: names exactly one text. */
      textDigest: string;
    }
  /**
   * Below the shingle minimum (orders): compared as folded text. `body` is
   * the folded running text alone (`twinTextFingerprint`), where the other
   * copy's party must be named.
   */
  | { kind: "short"; folded: string; body: string };

/**
 * The exact shingles (`TWIN_THRESHOLDS.shingleWords` words each) of one cluster's text, built only by
 * `twinShingles` with the fingerprint's own tokenization. The class is not
 * exported as a value, so a caller supplies text, never a containment.
 */
class TwinShingles {
  /** The shingles themselves, not hashes: a hash collision would count as shared text. */
  readonly #shingles: ReadonlySet<string>;
  /** Digest of the same text, so a pair can prove it is that cluster's. */
  readonly #textDigest: string;
  /**
   * The body's words in caption-token form: the running text without the
   * caption and front matter, to see whether it names the other copy's case.
   */
  readonly #bodyWords: ReadonlySet<string>;
  /** Distinct words of letters only, at least 3: what an order list has few of. */
  readonly #proseWords: number;

  constructor(
    shingles: ReadonlySet<string>,
    textDigest: string,
    bodyWords: ReadonlySet<string>,
    proseWords: number,
  ) {
    this.#shingles = shingles;
    this.#textDigest = textDigest;
    this.#bodyWords = bodyWords;
    this.#proseWords = proseWords;
    Object.freeze(this);
  }

  /** True only for a real instance: a look-alike object has no private state. */
  static isGenuine(value: unknown): value is TwinShingles {
    return typeof value === "object" && value !== null && #shingles in value;
  }

  get size(): number {
    return this.#shingles.size;
  }

  /** True only for the very text `fingerprint` was built from. */
  belongsTo(fingerprint: LongText): boolean {
    return this.#textDigest === fingerprint.textDigest;
  }

  /** True when the body names a private party of `caption` (`Caption.parties`). */
  bodyNamesPartyOf(caption: Caption | null): boolean {
    return bodyNamesParty(caption, this.#bodyWords);
  }

  /** True when the text has too little prose to be more than an order. */
  get isOrderSized(): boolean {
    return this.#proseWords < TWIN_THRESHOLDS.orderProseWords;
  }

  /** Share of this set's shingles found in `other`. */
  containedIn(other: TwinShingles): number {
    let shared = 0;
    for (const shingle of this.#shingles) {
      if (other.#shingles.has(shingle)) {
        shared += 1;
      }
    }
    return this.#shingles.size === 0 ? 0 : shared / this.#shingles.size;
  }
}

export type { TwinShingles };

/** The text's distinct shingles of folded words; null below the long-text bound. */
const shingleSetOf = (words: readonly string[]): Set<string> | null => {
  if (words.length < TWIN_THRESHOLDS.longTextMinWords) {
    return null;
  }
  const size = TWIN_THRESHOLDS.shingleWords;
  const shingles = new Set<string>();
  for (let index = 0; index + size <= words.length; index++) {
    shingles.add(words.slice(index, index + size).join(" "));
  }
  return shingles;
};

/**
 * The shingles of `text`, or null when it is too short to shingle. `body` is
 * the same decision's running text without its caption and front matter
 * (`twinBodyText`): the only place a copy can name a party as evidence,
 * since every copy prints its own caption.
 */
export const twinShingles = (
  text: string,
  body: string,
): TwinShingles | null => {
  const words = foldedWords(text);
  const shingles = shingleSetOf(words);
  if (shingles === null) {
    return null;
  }
  return new TwinShingles(
    shingles,
    textDigestOf(words),
    nameForms(foldedWords(body)),
    distinctProseWords(text),
  );
};

/** Words a paragraph needs to be read as running prose. */
const BODY_PROSE_MIN_WORDS = 20;

/**
 * Share of a prose paragraph's words that start with a small letter. A
 * caption, a counsel or court line is mostly names and capitals; an opinion's
 * sentences are mostly small words.
 */
const BODY_PROSE_MIN_SMALL_SHARE = 0.5;

const LETTER_WORD_RE = /\p{L}+/gu;
const SMALL_START_RE = /^\p{Ll}/u;

const isProseParagraph = (paragraph: string): boolean => {
  const words = paragraph.match(LETTER_WORD_RE) ?? [];
  if (words.length < BODY_PROSE_MIN_WORDS) {
    return false;
  }
  const small = words.filter((word) => SMALL_START_RE.test(word)).length;
  return small / words.length >= BODY_PROSE_MIN_SMALL_SHARE;
};

/**
 * The body for `twinShingles` and `twinTextFingerprint`: a decision's
 * paragraphs from its first paragraph of running prose on. `paragraphs` are
 * its opinions' paragraphs with tagged caption, party, docket, panel and
 * front-matter blocks already left out; a plain-text opinion prints its
 * caption, docket, court, dates and counsel untagged above its first
 * sentence, and those lines are dropped here. A text without such prose (an
 * order, a page in capitals) has no body, so it names no party.
 */
export const twinBodyText = (paragraphs: readonly string[]): string => {
  const start = paragraphs.findIndex(isProseParagraph);
  return start === -1 ? "" : paragraphs.slice(start).join("\n\n");
};

/**
 * Paragraph roles that are not the court's running text: the publisher's
 * apparatus and notes, and the caption, docket, counsel and panel lines.
 */
const NOT_BODY_ROLES: ReadonlySet<ParagraphRole> = new Set<ParagraphRole>([
  ...APPARATUS_ROLES,
  "case-number",
  "counsel",
  "front-matter",
  "panel",
  "parties",
  "publisher-note",
]);

/**
 * `twinBodyText` of a planned decision's AST: its primary blocks' paragraphs,
 * without footnotes and without the roles of `NOT_BODY_ROLES`.
 */
export const twinBodyOfAst = (
  ast: Pick<DocumentAst, "blocks"> | null,
): string =>
  twinBodyText(
    (ast?.blocks ?? []).flatMap((block) =>
      block.type === "paragraph" &&
      block.note === undefined &&
      (block.role === undefined || !NOT_BODY_ROLES.has(block.role))
        ? [block.plainText]
        : [],
    ),
  );

/**
 * A word with its hyphens, including a hyphen that breaks the word across a
 * line ("juris-\ndiction"), so a compound or a broken word counts once.
 */
const HYPHENATED_WORD_RE =
  /[\p{L}\p{N}]+(?:-(?:[ \t]*(?:\r\n|\r|\n)[ \t]*)?[\p{L}\p{N}]+)*/gu;

/** Joins a hyphenated word's parts: "juris-\ndiction" is "jurisdiction". */
const HYPHEN_BREAK_RE = /-[ \t]*(?:(?:\r\n|\r|\n)[ \t]*)?/gu;

/** Hyphens typeset as other characters (soft hyphen, Unicode hyphens): they join a word. */
const HYPHEN_RE = /[\u00AD\u2010\u2011]/gu;

/**
 * Hyphens and dashes in a docket number (soft hyphen, Unicode hyphens,
 * figure and en/em dashes, minus), read as "-". In prose a dash separates
 * words, so only `HYPHEN_RE` applies there.
 */
const DASH_RE = /[\u00AD\u2010-\u2015\u2212]/gu;

/** A word that can carry prose: letters only, at least 3 of them. */
const PROSE_WORD = /^\p{L}{3,}$/u;

/**
 * Distinct prose words of a text. Distinct, so a disposition or a form
 * repeated down an order list counts once; numbers and one- or two-letter
 * abbreviations count never, as they name no case.
 */
const distinctProseWords = (text: string): number =>
  new Set(
    Array.from(
      foldSearchMatchText(text.replaceAll(HYPHEN_RE, "-")).matchAll(
        HYPHENATED_WORD_RE,
      ),
      ([word]) => word.replaceAll(HYPHEN_BREAK_RE, ""),
    ).filter((word) => PROSE_WORD.test(word)),
  ).size;

/**
 * The caller's source of exact shingles: the same text the cluster's
 * fingerprint was built from, or null when that text is unavailable.
 */
export type TwinShinglesOf = (cluster: TwinClusterInput) => TwinShingles | null;

export type TwinClusterInput = {
  clusterId: string;
  /** Court after predecessor mapping; twins never cross it. */
  courtFamily: string;
  caseName: string | null;
  /** `YYYY-MM-DD`. */
  dateFiled: string | null;
  /** CourtListener's cluster `source` code, e.g. "U", "R", "RU", "C". */
  publisherSource: string;
  /**
   * The docket number of the cluster's CourtListener docket as printed
   * ("Nos. 96-1234, 96-1235"), or null when the docket has none. Two
   * publishers' copies sit on different CourtListener dockets, so the number
   * is compared, never the docket id.
   */
  docketNumber: string | null;
  /** Normalized reporter citations (the identifier column's key). */
  citationKeys: readonly string[];
  text: TwinTextFingerprint;
};

const TWIN_REFUSALS = [
  "court-differs",
  "name-absent",
  "name-differs",
  /** Alike one-sided captions naming different private parties (`partiesDiffer`). */
  "party-differs",
  "date-absent",
  "date-gap",
  "same-source-date-differs",
  "mixed-length-class",
  "short-same-source",
  "short-name-differs",
  "short-text-differs",
  "lopsided-length",
  "distinct-text",
  /** The caller had no text for a screened pair: nothing proves the merge. */
  "text-unavailable",
  /** The shingles supplied are not those of the fingerprinted text. */
  "text-mismatch",
  /** A text that names no party of its caption cannot prove its case. */
  "text-names-no-party",
  /** Companion or consolidated cases: one text, dockets sharing no number. */
  "docket-differs",
  /**
   * Contained text with no positive evidence of one case: neither text names
   * a party of its caption and the dockets share no number (one or both
   * print none).
   */
  "no-party-no-docket",
] as const;

type TwinRefusal = (typeof TWIN_REFUSALS)[number];

type TwinEvidence = {
  /** MinHash point estimate of the shorter copy's containment. */
  readonly containment: number | null;
  /** The estimate's lower bound (see `containmentConfidenceZ`), reported only. */
  readonly containmentLowerBound: number | null;
  /** The counted containment the verdict used, for pairs past `exactScreen`. */
  readonly containmentExact: number | null;
  readonly dateGapDays: number | null;
  readonly lengthRatio: number | null;
  readonly nameOverlap: number | null;
  readonly sameSource: boolean;
};

export type TwinPairVerdict =
  | { readonly kind: "twin"; readonly evidence: TwinEvidence }
  | {
      readonly kind: "refused";
      readonly reason: TwinRefusal;
      readonly evidence: TwinEvidence;
    };

export type TwinPair = {
  readonly left: string;
  readonly right: string;
  readonly evidence: TwinEvidence;
};

/**
 * A group every pair of which passed `compareTwinCandidates`. The class is
 * not exported as a value and its state is private, so a group cannot be
 * constructed, spread into a lookalike or edited outside this module.
 */
class ProvenTwinGroup {
  readonly #canonicalClusterId: string;
  readonly #retiredClusterIds: readonly string[];
  readonly #pairs: readonly TwinPair[];
  readonly #detectorVersion = TWIN_DETECTOR_VERSION;

  constructor(
    canonicalClusterId: string,
    retiredClusterIds: readonly string[],
    pairs: readonly TwinPair[],
  ) {
    this.#canonicalClusterId = canonicalClusterId;
    this.#retiredClusterIds = Object.freeze([...retiredClusterIds]);
    this.#pairs = Object.freeze(
      pairs.map(({ evidence, left, right }) =>
        Object.freeze({
          evidence: Object.freeze({ ...evidence }),
          left,
          right,
        }),
      ),
    );
    Object.freeze(this);
  }

  get canonicalClusterId(): string {
    return this.#canonicalClusterId;
  }

  get retiredClusterIds(): readonly string[] {
    return this.#retiredClusterIds;
  }

  get pairs(): readonly TwinPair[] {
    return this.#pairs;
  }

  get detectorVersion(): typeof TWIN_DETECTOR_VERSION {
    return this.#detectorVersion;
  }

  /** The twin map line: what an audit samples and the retire step reads. */
  toJSON(): {
    canonicalClusterId: string;
    detectorVersion: typeof TWIN_DETECTOR_VERSION;
    pairs: readonly TwinPair[];
    retiredClusterIds: readonly string[];
  } {
    return {
      canonicalClusterId: this.#canonicalClusterId,
      detectorVersion: this.#detectorVersion,
      pairs: this.#pairs,
      retiredClusterIds: this.#retiredClusterIds,
    };
  }
}

export type { ProvenTwinGroup };

type TwinGroupRefusal = "group-too-large" | "not-every-pair-matches";

export type TwinDetection = {
  readonly groups: readonly ProvenTwinGroup[];
  readonly refusedPairs: readonly {
    left: string;
    right: string;
    reason: TwinRefusal;
  }[];
  readonly refusedGroups: readonly {
    clusterIds: readonly string[];
    reason: TwinGroupRefusal;
  }[];
  /** Candidate sets over `maxBlockSize`: none of their pairs was compared. */
  readonly refusedBlocks: readonly {
    courtFamily: string;
    citationKey: string;
    /** See `TwinCandidateSet`. */
    docketNumber: string | null;
    size: number;
    clusterIds: readonly string[];
  }[];
};

const WORD_RE = /[\p{L}\p{N}]+/gu;

const foldedWords = (text: string): string[] =>
  Array.from(foldSearchMatchText(text).matchAll(WORD_RE), ([word]) => word);

const textDigestOf = (words: readonly string[]): string =>
  sha256Hex(words.join(" "));

const TEXT_DIGEST = /^[\da-f]{64}$/u;

/**
 * The fingerprint of one cluster's stored `text`. `body` is its running text
 * without caption and front matter (see `twinShingles`); a short text keeps
 * it, a long one gives it to `twinShingles` at decision time.
 */
export const twinTextFingerprint = (
  text: string,
  body: string,
): TwinTextFingerprint => {
  const words = foldedWords(text);
  const shingles = shingleSetOf(words);
  return shingles === null
    ? {
        body: foldedWords(body).join(" "),
        folded: words.join(" "),
        kind: "short",
      }
    : {
        kind: "long",
        shingleCount: shingles.size,
        signature: minHashSignatureOfShingles(shingles, SEEDS),
        textDigest: textDigestOf(words),
      };
};

/** Words that differ between publishers' captions of one case. */
const NAME_NOISE = new Set([
  "a",
  "al",
  "an",
  "and",
  "appellant",
  "appellants",
  "appellee",
  "appellees",
  "defendant",
  "defendants",
  "et",
  "ex",
  "for",
  "in",
  "of",
  "on",
  "petitioner",
  "petitioners",
  "plaintiff",
  "plaintiffs",
  "re",
  "rel",
  "respondent",
  "respondents",
  "the",
]);

/** The word between the two sides of a caption. */
const CAPTION_SIDES = new Set(["v", "vs", "versus"]);

/** Long forms mapped to the reporter abbreviation another publisher uses. */
const NAME_ABBREVIATIONS: ReadonlyMap<string, string> = new Map([
  ["administration", "admin"],
  ["american", "am"],
  ["association", "assn"],
  ["board", "bd"],
  ["brothers", "bros"],
  ["building", "bldg"],
  ["commission", "commn"],
  ["commissioner", "commr"],
  ["company", "co"],
  ["corporation", "corp"],
  ["county", "cnty"],
  ["department", "dept"],
  ["district", "dist"],
  ["education", "educ"],
  ["federal", "fed"],
  ["government", "govt"],
  ["hospital", "hosp"],
  ["incorporated", "inc"],
  ["insurance", "ins"],
  ["international", "intl"],
  ["limited", "ltd"],
  ["manufacturing", "mfg"],
  ["mutual", "mut"],
  ["national", "nat"],
  ["railroad", "r"],
  ["railway", "ry"],
  ["university", "univ"],
]);

type Caption = {
  readonly tokens: ReadonlySet<string>;
  /** Both sides of "A v. B", or null when the caption has no two sides. */
  readonly sides: readonly [ReadonlySet<string>, ReadonlySet<string>] | null;
  /**
   * The words that can name this case and no other on its page: the words
   * of its private parties, common words left out. A sovereign, a public
   * office or body, and an unnamed or in-rem party name none
   * (`privateWordsOf`).
   */
  readonly parties: ReadonlySet<string>;
  /** The same with the common words: enough to tell two parties apart. */
  readonly privateWords: ReadonlySet<string>;
};

/**
 * A fixed list of caption words, in the form `captionTokens` gives them: a
 * list word is abbreviated as a caption's is, so "national" names the token
 * "nat".
 */
const captionWordList = (words: readonly string[]): ReadonlySet<string> =>
  new Set(
    words.flatMap((word) => [word, NAME_ABBREVIATIONS.get(word) ?? word]),
  );

const captionTokens = (words: readonly string[]): Set<string> =>
  new Set(
    words
      .map((word) => NAME_ABBREVIATIONS.get(word) ?? word)
      .filter((word) => !NAME_NOISE.has(word) && !CAPTION_SIDES.has(word)),
  );

/**
 * Words that make a whole caption side a sovereign, a public office or a
 * public body: "State of Texas", "City of Chicago", "Cook County", "Warden,
 * State Prison", "Commissioner of Internal Revenue", "Board of Education of
 * Topeka". Every case that party brings or answers carries the same side, so
 * none of its words names one case; the place or office after the head word
 * ("Texas", "Chicago", "Internal Revenue") goes with it. Abbreviated forms
 * are those `NAME_ABBREVIATIONS` gives.
 */
const PUBLIC_SIDE_HEADS = captionWordList([
  // Sovereigns, and places that are parties.
  "america",
  "borough",
  "city",
  "cnty",
  "commonwealth",
  "county",
  "dist",
  "district",
  "government",
  "govt",
  "kingdom",
  "municipality",
  "nation",
  "parish",
  "people",
  "republic",
  "state",
  "states",
  "territory",
  "town",
  "township",
  "united",
  "usa",
  "village",
  // Public offices.
  "administrator",
  "attorney",
  "auditor",
  "clerk",
  "collector",
  "commissioner",
  "commissioners",
  "commr",
  "comptroller",
  "director",
  "governor",
  "marshal",
  "mayor",
  "officer",
  "prosecutor",
  "secretary",
  "sheriff",
  "superintendent",
  "treasurer",
  "warden",
  // Public bodies.
  "admin",
  "administration",
  "agency",
  "authority",
  "bd",
  "board",
  "bureau",
  "commission",
  "commn",
  "committee",
  "council",
  "department",
  "dept",
  "division",
  "office",
  "service",
  // Labor unions, named by trade and local number ("Local 3, Intl. Bhd. of
  // Elec. Workers"): the trade is shared by every local of the union.
  "brotherhood",
  "local",
  "union",
]);

/**
 * First words of a side seized in rem ("One 1985 Mercedes", "Approximately
 * 50 Acres", "$10,000 in Currency"): the thing is named by its kind, which
 * many forfeiture cases share, so the whole side gives no word.
 */
const IN_REM_FIRST_WORDS = new Set([
  "approximately",
  "eight",
  "five",
  "four",
  "nine",
  "one",
  "seven",
  "six",
  "ten",
  "three",
  "two",
]);

/**
 * Agencies a caption names by initials alone. A word of capitals in a caption
 * that also has small letters is read as such initials whatever it is
 * (`privateWordsOf`); this list covers captions printed all in capitals.
 */
const AGENCY_INITIALS = new Set([
  "atf",
  "bia",
  "cftc",
  "cia",
  "dea",
  "dhs",
  "doj",
  "dol",
  "eeoc",
  "epa",
  "faa",
  "fbi",
  "fcc",
  "fda",
  "fdic",
  "ferc",
  "flra",
  "fslic",
  "ftc",
  "gsa",
  "hhs",
  "hud",
  "icc",
  "ins",
  "irs",
  "mspb",
  "nlrb",
  "nrc",
  "opm",
  "osha",
  "rtc",
  "sec",
  "ssa",
  "uscis",
  "usps",
]);

/**
 * States, territories and their name words: a sovereign party is often
 * printed by its name alone ("Texas v. Smith").
 */
const SOVEREIGN_NAMES = captionWordList([
  "alabama",
  "alaska",
  "arizona",
  "arkansas",
  "california",
  "carolina",
  "colorado",
  "columbia",
  "connecticut",
  "dakota",
  "delaware",
  "florida",
  "georgia",
  "guam",
  "hampshire",
  "hawaii",
  "idaho",
  "illinois",
  "indiana",
  "iowa",
  "island",
  "islands",
  "jersey",
  "kansas",
  "kentucky",
  "louisiana",
  "maine",
  "mariana",
  "maryland",
  "massachusetts",
  "mexico",
  "michigan",
  "minnesota",
  "mississippi",
  "missouri",
  "montana",
  "nebraska",
  "nevada",
  "new",
  "north",
  "northern",
  "ohio",
  "oklahoma",
  "oregon",
  "pennsylvania",
  "puerto",
  "rhode",
  "rico",
  "samoa",
  "south",
  "tennessee",
  "texas",
  "utah",
  "vermont",
  "virgin",
  "virginia",
  "washington",
  "west",
  "wisconsin",
  "wyoming",
  "york",
]);

/**
 * Words that name no one case wherever they stand: unnamed parties ("John
 * Doe", "& another"), things seized in rem ("One 1985 Mercedes", "$10,000 in
 * United States Currency"), grand jury and warrant matters, and the words of
 * public institutions a private side can carry ("National Labor Relations").
 */
const UNNAMED_PARTY_WORDS = captionWordList([
  "affairs",
  "another",
  "approximately",
  "assets",
  "automobile",
  "benefits",
  "certain",
  "commerce",
  "communications",
  "compensation",
  "contents",
  "correction",
  "correctional",
  "corrections",
  "currency",
  "defense",
  "development",
  "dollars",
  "education",
  "eight",
  "employment",
  "energy",
  "environmental",
  "equal",
  "exchange",
  "federal",
  "five",
  "four",
  "funds",
  "grand",
  "health",
  "highway",
  "homeland",
  "housing",
  "human",
  "immigration",
  "insurance",
  "interior",
  "internal",
  "investigation",
  "jane",
  "john",
  "jury",
  "justice",
  "labor",
  "national",
  "naturalization",
  "nine",
  "one",
  "opportunity",
  "others",
  "parcel",
  "parcels",
  "patrol",
  "penitentiary",
  "pension",
  "police",
  "premises",
  "prison",
  "prisons",
  "proceeding",
  "proceedings",
  "property",
  "protection",
  "public",
  "real",
  "relations",
  "retirement",
  "revenue",
  "roe",
  "safety",
  "search",
  "securities",
  "security",
  "seized",
  "seizure",
  "services",
  "seven",
  "six",
  "social",
  "subpoena",
  "subpoenas",
  "ten",
  "three",
  "trade",
  "transportation",
  "treasury",
  "two",
  "unemployment",
  "unnamed",
  "urban",
  "vehicle",
  "vehicles",
  "vessel",
  "veterans",
  "warrant",
  "warrants",
  "witness",
  "workers",
]);

const COMMON_CAPTION_WORDS = captionWordList(
  COMMON_CAPTION_WORDS_TEXT.trim().split(/\s+/u),
);

/** Parties so common that a text naming them does not name its case. */
const GENERIC_PARTIES = captionWordList([
  "adoption",
  "america",
  "appeal",
  "appeals",
  "application",
  "child",
  "children",
  "circuit",
  "city",
  "court",
  "courts",
  "custody",
  "guardianship",
  "interest",
  "juvenile",
  "marriage",
  "minor",
  "minors",
  "motion",
  "petition",
  "petitions",
  "relator",
  "republic",
  "superior",
  "supreme",
  "territory",
  "welfare",
  "cnty",
  "commn",
  "commonwealth",
  "commr",
  "corp",
  "county",
  "dept",
  "dist",
  "doe",
  "estate",
  "govt",
  "inc",
  "ins",
  "llc",
  "llp",
  "ltd",
  "matter",
  "parte",
  "people",
  "state",
  "states",
  "town",
  "township",
  "united",
  "unknown",
  "village",
]);

/**
 * A word of two to six capitals with no vowel ("NLRB", "FTC"): initials,
 * where the caption has small letters too. A name printed in capitals has a
 * vowel ("JONES"), so it stays a name.
 */
const INITIALS_RE =
  /(?<![\p{L}\p{N}])[B-DF-HJ-NP-TV-XZ]{2,6}(?![\p{L}\p{N}])/gu;
const SMALL_LETTER_RE = /\p{Ll}/u;

/**
 * The words of a caption's private parties: what a text must name to show
 * it is this case and not another on its page. Built from the caption's
 * shape and fixed lists, never from one word alone:
 * - a side holding a `PUBLIC_SIDE_HEADS` word is a sovereign, office,
 *   public body or union local, and gives no word ("State of Texas",
 *   "Smith, Warden"); nor does a side seized in rem, which opens with a
 *   number (`IN_REM_FIRST_WORDS`);
 * - a state's or territory's name, a word of `UNNAMED_PARTY_WORDS` or of
 *   `GENERIC_PARTIES`, and agency initials (`AGENCY_INITIALS`, or
 *   `INITIALS_RE`) give none wherever they stand;
 * - a word shorter than 3 letters, or of digits, gives none.
 * So "State v. John Doe", "In re Grand Jury Proceedings" and "NLRB v. Local
 * 3" give none, and "Smith v. Warden" gives only "smith". A common word
 * (`COMMON_CAPTION_WORDS`) is kept here: "Price" and "Long" are two parties,
 * though a text holding "price" names neither (`Caption.parties`).
 */
const privateWordsOf = (
  name: string,
  words: readonly string[],
): Set<string> => {
  const initials = SMALL_LETTER_RE.test(name)
    ? new Set(
        Array.from(name.matchAll(INITIALS_RE), ([word]) =>
          foldSearchMatchText(word),
        ),
      )
    : new Set<string>();
  const sides: (readonly string[])[] = [];
  let side: string[] = [];
  for (const word of words) {
    if (CAPTION_SIDES.has(word)) {
      sides.push(side);
      side = [];
    } else {
      side.push(word);
    }
  }
  sides.push(side);
  const parties = new Set<string>();
  for (const tokens of sides.map(captionTokens)) {
    const [first] = tokens;
    if (
      [...tokens].some((token) => PUBLIC_SIDE_HEADS.has(token)) ||
      (first !== undefined &&
        (IN_REM_FIRST_WORDS.has(first) || /^\p{N}/u.test(first)))
    ) {
      continue;
    }
    for (const token of tokens) {
      if (
        token.length >= 3 &&
        /\p{L}/u.test(token) &&
        !/\p{N}/u.test(token) &&
        !GENERIC_PARTIES.has(token) &&
        !SOVEREIGN_NAMES.has(token) &&
        !UNNAMED_PARTY_WORDS.has(token) &&
        !AGENCY_INITIALS.has(token) &&
        !initials.has(token)
      ) {
        parties.add(token);
      }
    }
  }
  return parties;
};

/** Text words in the caption tokens' own form. */
const nameForms = (words: Iterable<string>): Set<string> =>
  new Set(Array.from(words, (word) => NAME_ABBREVIATIONS.get(word) ?? word));

/**
 * Whether a copy's body names a private party of `caption`. The body is the
 * copy's running text, without its caption and front matter (see
 * `twinShingles`), so a copy never names a party by printing its own
 * caption. An order formula or order list names none, so it is shared by
 * every case on its page and cannot prove which case a copy is.
 */
const bodyNamesParty = (
  caption: Caption | null,
  bodyWords: ReadonlySet<string>,
): boolean =>
  caption !== null && [...caption.parties].some((word) => bodyWords.has(word));

const captionOf = (name: string | null): Caption | null => {
  if (name === null) {
    return null;
  }
  const words = foldedWords(name);
  const tokens = captionTokens(words);
  if (tokens.size === 0) {
    return null;
  }
  const privateWords = privateWordsOf(name, words);
  const parties = new Set(
    [...privateWords].filter((word) => !COMMON_CAPTION_WORDS.has(word)),
  );
  const split = words.findIndex((word) => CAPTION_SIDES.has(word));
  if (split === -1) {
    return { parties, privateWords, sides: null, tokens };
  }
  const first = captionTokens(words.slice(0, split));
  const second = captionTokens(words.slice(split + 1));
  return {
    parties,
    privateWords,
    sides: first.size > 0 && second.size > 0 ? [first, second] : null,
    tokens,
  };
};

const sharedCount = (
  left: ReadonlySet<string>,
  right: ReadonlySet<string>,
): number => {
  let shared = 0;
  for (const token of left) {
    if (right.has(token)) {
      shared++;
    }
  }
  return shared;
};

/**
 * Both captions name private parties, at least one caption has no two sides,
 * and neither caption's parties are all among the other's: "In re
 * Proceedings Against Smith" and "... Against Jones" share every other word.
 * Two-sided captions are compared side by side (`captionOverlap`), where one
 * copy often abbreviates a party or lists more of them. A caption naming
 * none says nothing either way.
 */
const partiesDiffer = (left: Caption, right: Caption): boolean =>
  (left.sides === null || right.sides === null) &&
  left.privateWords.size > 0 &&
  right.privateWords.size > 0 &&
  !oneHoldsTheOther(left.privateWords, right.privateWords);

const smallerSideOverlap = (
  left: ReadonlySet<string>,
  right: ReadonlySet<string>,
): number => sharedCount(left, right) / Math.min(left.size, right.size);

/**
 * Two-sided captions must agree on both sides (publishers may list the
 * parties in either order), so "Smith v. United States" never matches "Jones
 * v. United States". Otherwise the whole token sets are compared
 * symmetrically (Dice), so a one-word caption cannot match a long one.
 */
const captionOverlap = (left: Caption, right: Caption): number => {
  if (left.sides !== null && right.sides !== null) {
    const [leftFirst, leftSecond] = left.sides;
    const [rightFirst, rightSecond] = right.sides;
    return Math.max(
      Math.min(
        smallerSideOverlap(leftFirst, rightFirst),
        smallerSideOverlap(leftSecond, rightSecond),
      ),
      Math.min(
        smallerSideOverlap(leftFirst, rightSecond),
        smallerSideOverlap(leftSecond, rightFirst),
      ),
    );
  }
  return (
    (2 * sharedCount(left.tokens, right.tokens)) /
    (left.tokens.size + right.tokens.size)
  );
};

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/u;

/** Null for anything but a real calendar day ("2020-02-31" included). */
const calendarDay = (date: string | null): Temporal.PlainDate | null => {
  const match = date === null ? null : DATE_RE.exec(date);
  if (!match) {
    return null;
  }
  const [year, month, day] = match.slice(1).map(Number);
  if (year === undefined || month === undefined || day === undefined) {
    return null;
  }
  // `constrain` moves an impossible day into range; a moved day is invalid.
  const parsed = Temporal.PlainDate.from(
    { day, month, year },
    { overflow: "constrain" },
  );
  return parsed.year === year && parsed.month === month && parsed.day === day
    ? parsed
    : null;
};

/**
 * Combined clusters ("RU") share a contributor with each single one. A
 * missing code could be any publisher, so it counts as shared and the
 * stricter same-source rules apply.
 */
const sharesPublisher = (left: string, right: string): boolean => {
  const a = left.trim().toUpperCase();
  const b = right.trim().toUpperCase();
  if (a === "" || b === "") {
    return true;
  }
  for (const code of a) {
    if (b.includes(code)) {
      return true;
    }
  }
  return false;
};

const isHarvardCopy = (publisherSource: string): boolean =>
  publisherSource.toUpperCase().includes("U");

/** Wilson score lower bound of a proportion observed over `trials`. */
const wilsonLowerBound = (share: number, trials: number, z: number): number => {
  const z2 = z * z;
  const centre = share + z2 / (2 * trials);
  const margin =
    z * Math.sqrt((share * (1 - share)) / trials + z2 / (4 * trials * trials));
  return Math.max(0, (centre - margin) / (1 + z2 / trials));
};

type LongText = Extract<TwinTextFingerprint, { kind: "long" }>;

/**
 * Containment of the smaller shingle set in the larger from a Jaccard value:
 * |A∩B| = J(|A|+|B|)/(1+J).
 */
const containmentFrom = (
  jaccard: number,
  left: LongText,
  right: LongText,
): number =>
  Math.min(
    1,
    (jaccard * (left.shingleCount + right.shingleCount)) /
      (1 + jaccard) /
      Math.min(left.shingleCount, right.shingleCount),
  );

/** Only compared within one group, whose copies are all long or all short. */
const textSize = (text: TwinTextFingerprint): number =>
  text.kind === "long" ? text.shingleCount : text.folded.length;

/** A cluster with everything a comparison reads parsed once. */
type Prepared = {
  readonly input: TwinClusterInput;
  readonly caption: Caption | null;
  readonly day: Temporal.PlainDate | null;
  readonly dockets: DocketNumbers | null;
};

/**
 * Between the dockets of a consolidated caption ("Nos. 96-5612, 96-5613 and
 * 96-5614"). A comma between two digits is a thousands separator ("No.
 * 18,935"), not a second docket.
 */
const DOCKET_SEPARATOR_RE =
  /[;&]|(?<!\p{N}),|,(?!\p{N})|\band\b|(?<=\p{N})\.\s+(?=(?:\p{L}+\.?\s+){1,2}nos?\b)/u;

/**
 * Parentheses beside the number: a judge's initials ("99-2496 (GK)") or the
 * case's part in a consolidation ("07-2430-cv(L)"), which publishers print or
 * leave out, or words that tell dockets apart: a series ("96-123 (CR)"), a
 * port, a calendar.
 */
const DOCKET_SUFFIX_RE = /\([^)]*\)/gu;

/** "C.R." and "G.K.": letters that are one word without their dots. */
const DOTTED_LETTERS_RE = /(?<!\p{L})(?:\p{L}\.){2,}/gu;

/** Initials as printed: "GK", "RMU/GK", and "AJWx" with a magistrate's mark. */
const DOCKET_INITIALS_RE = /^\s*\p{Lu}{2,4}x?(?:[\s/-]+\p{Lu}{2,4}x?)*\s*$/u;

/** A case's part in a consolidation: lead, consolidated or cross-appeal. */
const DOCKET_ROLE_WORDS = new Set(["con", "consolidated", "l", "lead", "xap"]);

/** Series whose letters would otherwise read as initials. */
const DOCKET_SUFFIX_SERIES = new Set([
  "adm",
  "adv",
  "ap",
  "bk",
  "ca",
  "civ",
  "cr",
  "crim",
  "cv",
  "eq",
  "hc",
  "juv",
  "law",
  "mc",
  "mdl",
  "misc",
  "orig",
  "prob",
]);

/**
 * The words a suffix adds to the number. Only initials and a part in a
 * consolidation add none: any other word may be a series, known or not.
 */
const docketSuffixWords = (suffix: string): string[] => {
  const printed = suffix
    .slice(1, -1)
    .replaceAll(DOTTED_LETTERS_RE, (letters) => letters.replaceAll(".", ""));
  const words = foldSearchMatchText(printed).match(/[\p{L}\p{N}]+/gu) ?? [];
  return DOCKET_INITIALS_RE.test(printed)
    ? words.filter((word) => DOCKET_SUFFIX_SERIES.has(word))
    : words.filter((word) => !DOCKET_ROLE_WORDS.has(word));
};

/** Digits on both sides of a suffix: "96 (Civ.) 123" prints it inside the number. */
const DOCKET_DIGIT_BEFORE_RE = /\p{N}[\s-]*$/u;
const DOCKET_DIGIT_AFTER_RE = /^[\s-]*\p{N}/u;

/** Leading zeros of a digit run: "96-cv-01234" is "96-cv-1234". */
const DOCKET_LEADING_ZEROS_RE = /(?<!\p{N})0+(?=\p{N})/gu;

/** A four-digit run: a number unless its own context makes it a year. */
const FOUR_DIGITS_RE = /^\p{N}{4}$/u;

/**
 * Words that name a sitting ("September Term, 1997", "Jan. Session 1839"):
 * a four-digit run in the same entry, or in the entry right after one, is
 * the sitting's year, shared by the court's whole term. A value range would
 * hide real numbers: 1600 to 2099 are live dockets.
 */
const DOCKET_SITTING_WORDS = new Set([
  // "A.D. 1997" and "O.T. 1997", read as one word each (`sittingTokens`).
  "ad",
  "ot",
  "term",
  "terms",
  "session",
  "sessions",
  "sitting",
]);

/**
 * Month words date a run only beside another number ("No. 5, Oct. 1997");
 * alone they are as likely a series code ("MAR 1839", "DEC 1839").
 */
const DOCKET_MONTH_WORDS = new Set([
  "january",
  "jan",
  "february",
  "feb",
  "march",
  "mar",
  "april",
  "apr",
  "may",
  "june",
  "jun",
  "july",
  "jul",
  "august",
  "aug",
  "september",
  "sept",
  "sep",
  "october",
  "oct",
  "november",
  "nov",
  "december",
  "dec",
]);

/** Words that only announce a number; any other letters before it are its series ("CR", "Civ."). */
const DOCKET_LABEL = {
  APPEAL: "appeal",
  APPEALS: "appeals",
  CASE: "case",
  CASES: "cases",
  DKT: "dkt",
  DOCKET: "docket",
  DOCKETS: "dockets",
  NO: "no",
  NOS: "nos",
  NUMBER: "number",
  NUMBERS: "numbers",
} as const;
const DOCKET_LABELS: ReadonlySet<string> = new Set(Object.values(DOCKET_LABEL));
/** Labels of one number. */
const DOCKET_ONE_LABELS: ReadonlySet<string> = new Set([
  DOCKET_LABEL.NO,
  DOCKET_LABEL.NUMBER,
]);
/** Labels of a list of numbers. */
const DOCKET_LIST_LABELS: ReadonlySet<string> = new Set([
  DOCKET_LABEL.NOS,
  DOCKET_LABEL.NUMBERS,
]);

/** Words that close a list of numbers and name no series: "Nos. 12, 13, etc.". */
const DOCKET_LIST_WORDS = new Set(["al", "et", "etc"]);

/** A printed number's words and digit runs; the comma of "18,935" stays in it. */
const DOCKET_PRINTED_RE = /[\p{L}\p{N},]+/gu;

/**
 * The docket numbers a docket string holds. Each entry of a consolidated
 * caption is one number: its tokens with the labels ("No.", "Docket"),
 * initials in parentheses and the leading zeros of each digit run dropped,
 * and the remaining tokens joined by "-". Other words in parentheses
 * ("(CR)", "(Civ. A.)") are a series mark, as if printed after a comma,
 * unless they stand inside the number. A trailing "_1" stays part of the
 * number: across a whole edition's dockets, dropping it joins more distinct
 * dockets of one court than it joins copies.
 * So "Docket No. 96-05612", "96–5612" and "96 5612" are one number, while
 * "1:96-cv-01234" and "1:96-cv-01235", "CR 96-123" and "CA 96-123", or
 * "18,935" and "18,936" are not. "18,935" and "18-935" may be one docket and
 * are not one number. Where the string labels an entry "Docket"
 * or a list "Dockets", its other entries are calendar numbers ("No. 160,
 * Docket 30630") and do not count. An entry without a digit is no number:
 * its words, when they are no label or "etc.", are a series mark ("No. 12,
 * Civil", "No. 9, Orig.").
 * Sitting and month words are one too ("No. 12, January Term", "No. 12,
 * Mar"), unless they date the year printed after them ("No. 45, September
 * Term, 1997"). A list does not say which of its numbers a mark belongs to,
 * so every number of the string carries it. The words before a list's first
 * digits ("Civil Nos. 12, 13", "Nos. WD 12, 13", "Civ. 12, 13") belong to
 * every bare number up to the next label, and are read before each as in
 * "Civil No. 13".
 *
 * An unlabelled lone four-digit run is read from its own context. It is a
 * year, and no number, beside a sitting word in its entry or ending the
 * entry before it ("No. 45, September Term, 1997" holds 45 only), beside a
 * month word where the string holds another number ("No. 5, Oct. 1997"), or
 * after an entry labelled with a single "No." ("No. 45, 1997": one number
 * and its date). Beside a month word with no other number ("MAR 1839") it
 * may be a series code or a date, and alone ("1999") a number or a year
 * standing in for one: whole courts file hundreds of dockets as "1999". It
 * is a number as the string's first number beside more ("1839, September
 * Term, 1997") or in a list labelled "Nos.". An unsure run ("MAR 1839",
 * "1999", "1997" in "1839, 1997") is only `possible`: it can still tell two
 * dockets apart, and it keeps them from being called different, but it
 * never proves them one.
 * A term alone ("Jan. T., 1921", "A.D. 1997", "October Term, 1997-98") is no
 * number, while "January Term, 1997-123" is number 123 of 1997 and keeps its
 * term as a mark. Null when the string holds neither a number nor a term.
 */
type DocketNumbers = {
  readonly certain: ReadonlySet<string>;
  /** `certain` and the runs that could be a number or a year. */
  readonly possible: ReadonlySet<string>;
  /** Each possible number's loose form: what may name the same docket. */
  readonly printed: readonly DocketForm[];
  /**
   * `printed` and every other number the string may stand for: a calendar
   * number, each docket of a range, a division or copy mark read as digits.
   */
  readonly readings: readonly DocketForm[];
  /** Every term and date printed, also beside no number. */
  readonly terms: readonly DocketTerm[];
};

/**
 * The term, or date, a docket prints beside its number: "September Term,
 * 1997", "Oct. 1997", "No. 45, 1997". A court may number its cases anew every
 * term, so one number in two terms is two cases. Publishers also leave the
 * term out: printed by one copy only, it says nothing.
 */
type DocketTerm = {
  readonly year: string;
  /** Its first three letters; null where none is printed. */
  readonly month: string | null;
};

/**
 * One docket number without the marks publishers print or leave out: its
 * digit runs (`core`), the division before a colon ("1:96-cv-01234"), the
 * counter after an underscore ("30630_1"), its letters ("Civ.", "cv", a
 * judge's initials) and its term. Two forms may be one docket
 * when their cores are equal and what both print beside them does not
 * conflict (`mayBeOneDocket`). That makes a pair a candidate and nothing
 * more: a miscellaneous and a regular number, or two divisions' numbers, can
 * be two cases, so only equal numbers as printed (`docketsMatch`) are
 * evidence of one.
 */
type DocketForm = {
  readonly core: string;
  readonly division: string | null;
  readonly counter: string | null;
  readonly letters: ReadonlySet<string>;
  readonly term: DocketTerm | null;
};

/** Letters publishers print in several ways for one series. */
const DOCKET_LETTER_FORMS: ReadonlyMap<string, string> = new Map([
  ["civ", "cv"],
  ["civil", "cv"],
  ["consolidated", "consol"],
  ["crim", "cr"],
  ["criminal", "cr"],
  ["original", "orig"],
]);

/** A division before its colon: "1:96-cv-01234". */
const DOCKET_DIVISION_RE = /(?<![\p{L}\p{N}])(\p{N}{1,2}):(?=\p{N})/u;
/** A counter after a number: "30630_1". */
const DOCKET_COUNTER_RE = /_(\p{N}{1,2})\s*$/u;
/** A comma between thousands: "18,935". */
const DOCKET_THOUSANDS_RE = /(?<=\p{N}),(?=\p{N}{3}(?!\p{N}))/gu;
const DOCKET_RANGE_WORD_RE = /\b(?:to|through|thru)\b/u;
const DOCKET_RANGE_WORDS = new Set(["to", "through", "thru"]);
/** The most dockets one printed range is read as; a wider one is no range. */
const DOCKET_RANGE_MAX = 50;
/** A year that closes a number after its letters: "529 CD 2016" is also printed "529CD16". */
const DOCKET_CLOSING_YEAR_RE =
  /(?<=\p{N}\s*\p{L}+\s*)(?:18|19|20)(?=\p{N}{2}\s*\.?\s*$)/u;
/** A year that opens a number: "2003-5120" is also printed "03-5120". */
const DOCKET_YEAR_RUN_RE = /^(?:18|19|20)\p{N}{2}$/u;

const withoutLeadingZeros = (run: string): string =>
  run.replace(/^0+(?=\p{N})/u, "");

const docketCoreOf = (runs: readonly string[]): string =>
  runs
    .map((run, at) =>
      withoutLeadingZeros(
        at === 0 && runs.length > 1 && DOCKET_YEAR_RUN_RE.test(run)
          ? run.slice(2)
          : run,
      ),
    )
    .join("-");

const docketRunsOf = (text: string): string[] => text.match(/\p{N}+/gu) ?? [];

/** The dockets a range names ("Nos. 76-1214 to 76-1221", "Nos. 45-46"). */
const docketRangeOf = (entry: string): string[][] => {
  const split = entry.split(DOCKET_RANGE_WORD_RE).map(docketRunsOf);
  const [from = [], to = []] = split;
  const words: readonly string[] = entry.match(/\p{L}+/gu) ?? [];
  const isPlural = words.some((word) => DOCKET_LIST_LABELS.has(word));
  const runs = docketRunsOf(entry);
  const ends =
    split.length === 2
      ? { first: from, last: to.at(-1) }
      : { first: isPlural ? runs.slice(0, -1) : [], last: runs.at(-1) };
  const start = ends.first.at(-1);
  if (start === undefined || ends.last === undefined) {
    return [];
  }
  // "1214-16" is 1214 to 1216; "90-5" is the fifth docket of 1990.
  const end =
    start.length > 2 && ends.last.length < start.length
      ? start.slice(0, -ends.last.length) + ends.last
      : ends.last;
  const span = Number(end) - Number(start);
  if (!(span > 0 && span <= DOCKET_RANGE_MAX)) {
    return split.length === 2 ? [from, to] : [];
  }
  const prefix = ends.first.slice(0, -1);
  return Array.from({ length: span + 1 }, (_, at) => [
    ...prefix,
    String(Number(start) + at),
  ]);
};

/** The forms of one entry: as printed first, then what else it may stand for. */
const docketFormsOf = (
  entry: string,
  marks: readonly string[],
  term: DocketTerm | null,
): [DocketForm, ...DocketForm[]] => {
  const letters = new Set(
    [
      ...(entry.match(/\p{L}+/gu) ?? []).filter(
        (word) => !DOCKET_LABELS.has(word) && !DOCKET_RANGE_WORDS.has(word),
      ),
      ...marks.flatMap((mark) => mark.split("-")),
    ].map((word) => DOCKET_LETTER_FORMS.get(word) ?? word),
  );
  const markOf = (mark: RegExp): string | null => {
    const digits = mark.exec(entry)?.[1];
    return digits === undefined ? null : withoutLeadingZeros(digits);
  };
  const division = markOf(DOCKET_DIVISION_RE);
  const counter = markOf(DOCKET_COUNTER_RE);
  const formOf = (runs: readonly string[]): DocketForm => ({
    core: docketCoreOf(runs),
    counter,
    division,
    letters,
    term,
  });
  const bare = entry
    .replace(DOCKET_DIVISION_RE, " ")
    .replace(DOCKET_COUNTER_RE, " ");
  return [
    formOf(docketRunsOf(bare)),
    formOf(docketRunsOf(entry)),
    formOf(docketRunsOf(bare.replaceAll(DOCKET_THOUSANDS_RE, ""))),
    formOf(docketRunsOf(bare.replace(DOCKET_CLOSING_YEAR_RE, ""))),
    ...docketRangeOf(bare).map(formOf),
  ];
};

const isSubsetOf = (
  part: ReadonlySet<string>,
  whole: ReadonlySet<string>,
): boolean => sharedCount(part, whole) === part.size;

/** One copy's numbers are all among the other's. */
const oneHoldsTheOther = (
  left: ReadonlySet<string>,
  right: ReadonlySet<string>,
): boolean => isSubsetOf(left, right) || isSubsetOf(right, left);

const termsAgree = (left: DocketTerm, right: DocketTerm): boolean =>
  left.year === right.year &&
  (left.month === null || right.month === null || left.month === right.month);

const mayBeOneDocket = (left: DocketForm, right: DocketForm): boolean => {
  const agree = (mark: "counter" | "division"): boolean =>
    left[mark] === null || right[mark] === null || left[mark] === right[mark];
  return (
    left.core === right.core &&
    agree("division") &&
    agree("counter") &&
    (left.term === null ||
      right.term === null ||
      termsAgree(left.term, right.term)) &&
    oneHoldsTheOther(left.letters, right.letters)
  );
};

/**
 * Both copies print a docket number, and on neither side may every number
 * printed be one the other copy stands for: two dockets. Sharing one number
 * is not enough: a term or year printed before the number ("1997, No. 45")
 * reads as a number of its own, and every case of that term shares it. Two
 * copies that print terms and share none are two dockets too, also where one
 * prints no number.
 * Blocking, its count of the pairs it keeps apart and the verdict all ask
 * this one question.
 */
const numbersDiffer = (
  left: DocketNumbers | null,
  right: DocketNumbers | null,
): boolean => {
  if (left === null || right === null) {
    return false;
  }
  const within = (part: DocketNumbers, whole: DocketNumbers): boolean =>
    part.printed.every((form) =>
      whole.readings.some((reading) => mayBeOneDocket(form, reading)),
    );
  const sharesNoTerm =
    left.terms.length > 0 &&
    right.terms.length > 0 &&
    !left.terms.some((term) =>
      right.terms.some((other) => termsAgree(term, other)),
    );
  return sharesNoTerm || (!within(left, right) && !within(right, left));
};

/** "A.D." and "O.T." as one word, and "Jan. T." as a month and a term. */
const sittingTokens = (tokens: readonly string[]): string[] => {
  const read: string[] = [];
  for (const token of tokens) {
    const before = read.at(-1) ?? "";
    if (
      (before === "a" && token === "d") ||
      (before === "o" && token === "t")
    ) {
      read[read.length - 1] = `${before}${token}`;
    } else if (token === "t" && DOCKET_MONTH_WORDS.has(before)) {
      read.push("term");
    } else {
      read.push(token);
    }
  }
  return read;
};

const DOCKET_ENTRY_ROLE = {
  NUMBER: "number",
  YEAR: "year",
  EITHER: "either",
} as const;
type DocketEntryRole =
  (typeof DOCKET_ENTRY_ROLE)[keyof typeof DOCKET_ENTRY_ROLE];

/**
 * What two runs after a term are: its two years ("1997-98"), a year and a
 * number of that year ("1997-123"), or either: two digits may be the term's
 * last year ("1997-99", "1999-01") as well as a number. `last` is as printed,
 * with its leading zeros.
 */
const termRunsRole = (first: string, last: string): DocketEntryRole => {
  const year = Number(first);
  const end = Number(last);
  if (last.length !== 2 && last.length !== 4) {
    return DOCKET_ENTRY_ROLE.NUMBER;
  }
  if (end === (last.length === 2 ? (year + 1) % 100 : year + 1)) {
    return DOCKET_ENTRY_ROLE.YEAR;
  }
  return last.length === 2 || end > year
    ? DOCKET_ENTRY_ROLE.EITHER
    : DOCKET_ENTRY_ROLE.NUMBER;
};

/** One entry of a docket string, between two separators. */
type DocketEntry = {
  /** Folded text without its parentheses. */
  readonly text: string;
  readonly tokens: readonly string[];
  /** Marks in parentheses before the first digit, and after it. */
  readonly marksBefore: readonly string[];
  readonly marksAfter: readonly string[];
};

const isDocketLabel = (word: string): boolean => DOCKET_LABELS.has(word);
const isDateWord = (word: string): boolean =>
  DOCKET_SITTING_WORDS.has(word) || DOCKET_MONTH_WORDS.has(word);

/** Stands for a suffix while the string is split into entries. */
const DOCKET_SUFFIX_PLACE = "()";
const DOCKET_SUFFIX_PLACE_RE = /\(\)/gu;
const DOCKET_BEFORE_DIGITS_RE = /^[^\p{N}]*/u;

const beforeDigitsOf = (text: string): string =>
  DOCKET_BEFORE_DIGITS_RE.exec(text)?.[0] ?? "";

const docketEntriesOf = (docket: string): DocketEntry[] => {
  const suffixes: string[] = [];
  const bare = docket
    .replaceAll(DASH_RE, "-")
    .replaceAll(DOCKET_SUFFIX_RE, (suffix, at: number, whole: string) => {
      const words = docketSuffixWords(suffix).filter(
        (word) => !DOCKET_LIST_WORDS.has(word),
      );
      if (
        DOCKET_DIGIT_BEFORE_RE.test(whole.slice(0, at)) &&
        DOCKET_DIGIT_AFTER_RE.test(whole.slice(at + suffix.length)) &&
        !words.some(isDocketLabel)
      ) {
        return ` ${words.join(" ")} `;
      }
      suffixes.push(words.join("-"));
      return DOCKET_SUFFIX_PLACE;
    });
  let read = 0;
  return foldSearchMatchText(bare)
    .split(DOCKET_SEPARATOR_RE)
    .map((entry) => {
      const before =
        beforeDigitsOf(entry).match(DOCKET_SUFFIX_PLACE_RE)?.length ?? 0;
      const all = entry.match(DOCKET_SUFFIX_PLACE_RE)?.length ?? 0;
      const marks = suffixes.slice(read, read + all);
      read += all;
      const text = entry.replaceAll(DOCKET_SUFFIX_PLACE_RE, " ");
      return {
        marksAfter: marks.slice(before).filter((mark) => mark !== ""),
        marksBefore: marks.slice(0, before).filter((mark) => mark !== ""),
        text,
        tokens: sittingTokens(
          text
            .replaceAll(DOCKET_LEADING_ZEROS_RE, "")
            .match(/[\p{L}\p{N}]+/gu) ?? [],
        ),
      };
    });
};

const runsOfEntry = ({ tokens }: DocketEntry): string[] =>
  docketRunsOf(tokens.join(" "));

/** The role of each entry's digits; null for an entry without any. */
const docketRolesOf = (
  entries: readonly DocketEntry[],
): (DocketEntryRole | null)[] => {
  const numberedCount = entries.filter(
    (entry) => runsOfEntry(entry).length > 0,
  ).length;
  return entries.map((entry, at) => {
    const { text, tokens } = entry;
    const runs = runsOfEntry(entry);
    if (runs.length === 0) {
      return null;
    }
    const lastBefore = entries[at - 1]?.tokens.at(-1) ?? "";
    const isLabelled = tokens.some(isDocketLabel);
    const [first = ""] = runs;
    // A term and two runs, and no other word.
    if (
      !isLabelled &&
      runs.length === 2 &&
      FOUR_DIGITS_RE.test(first) &&
      tokens.every((token) => runs.includes(token) || isDateWord(token)) &&
      [lastBefore, ...tokens].some((token) => DOCKET_SITTING_WORDS.has(token))
    ) {
      return termRunsRole(first, docketRunsOf(text).at(-1) ?? "");
    }
    if (runs.length !== 1 || !FOUR_DIGITS_RE.test(first) || isLabelled) {
      return DOCKET_ENTRY_ROLE.NUMBER;
    }
    const earlier = entries.slice(0, at);
    if (
      tokens.some((token) => DOCKET_SITTING_WORDS.has(token)) ||
      DOCKET_SITTING_WORDS.has(lastBefore) ||
      (numberedCount > 1 &&
        (tokens.some((token) => DOCKET_MONTH_WORDS.has(token)) ||
          DOCKET_MONTH_WORDS.has(lastBefore))) ||
      earlier.some((each) =>
        each.tokens.some((token) => DOCKET_ONE_LABELS.has(token)),
      )
    ) {
      return DOCKET_ENTRY_ROLE.YEAR;
    }
    if (
      tokens.some((token) => DOCKET_MONTH_WORDS.has(token)) ||
      DOCKET_MONTH_WORDS.has(lastBefore) ||
      (entries.length === 1 && tokens.length === 1)
    ) {
      return DOCKET_ENTRY_ROLE.EITHER;
    }
    return earlier.every((each) => runsOfEntry(each).length === 0) ||
      earlier.some((each) =>
        each.tokens.some((token) => DOCKET_LIST_LABELS.has(token)),
      )
      ? DOCKET_ENTRY_ROLE.NUMBER
      : DOCKET_ENTRY_ROLE.EITHER;
  });
};

/** A term, and the entry that prints its year. */
type PlacedTerm = { readonly at: number; readonly term: DocketTerm };

/**
 * The terms of a docket: the year of an entry that is one, and a year right
 * after a sitting word, wherever the number stands ("No. 45 September Term
 * 1997", "January Term, 1997-123"). Of a term's two years ("1997-98") the
 * first names it.
 */
const docketTermsOf = (
  entries: readonly DocketEntry[],
  roles: readonly (DocketEntryRole | null)[],
): PlacedTerm[] => {
  const tokens = entries.flatMap((entry, at) => {
    const firstRunAt = entry.tokens.findIndex((token) => /\p{N}/u.test(token));
    return entry.tokens.map((token, nth) => ({
      at,
      isFirstRun: nth === firstRunAt,
      token,
    }));
  });
  return tokens.flatMap(({ at, isFirstRun, token }, index) => {
    let before = index - 1;
    while (DOCKET_SITTING_WORDS.has(tokens[before]?.token ?? "")) {
      before -= 1;
    }
    const isAfterSitting = before < index - 1;
    const isYear =
      roles[at] === DOCKET_ENTRY_ROLE.YEAR
        ? isFirstRun
        : isAfterSitting && DOCKET_YEAR_RUN_RE.test(token);
    if (!isYear) {
      return [];
    }
    const word = tokens[before]?.token ?? "";
    const month = DOCKET_MONTH_WORDS.has(word) ? word.slice(0, 3) : null;
    return [{ at, term: { month, year: token } }];
  });
};

/**
 * The term of the number in entry `at`. A docket prints its terms before the
 * numbers they date, or after them, as its first one shows.
 */
const docketTermAt = (
  terms: readonly PlacedTerm[],
  { at, firstNumberAt }: { at: number; firstNumberAt: number },
): DocketTerm | null => {
  const isBefore = (terms.at(0)?.at ?? firstNumberAt) < firstNumberAt;
  const placed = isBefore
    ? terms.findLast((each) => each.at <= at)
    : terms.find((each) => each.at >= at);
  return placed?.term ?? null;
};

/** An entry's words and numbers as printed, without its labels. */
const docketPrintedOf = (text: string): string[] =>
  sittingTokens(
    text.replaceAll(DOCKET_LEADING_ZEROS_RE, "").match(DOCKET_PRINTED_RE) ?? [],
  ).filter((token) => !isDocketLabel(token));

/**
 * A number as printed, then its marks. A term is a mark wherever it stands:
 * "January Term 1997-123" and "1997-123, January Term" are one number.
 */
const docketNumberOf = (text: string, marks: readonly string[]): string => {
  const number: string[] = [];
  const terms: string[] = [];
  for (const token of docketPrintedOf(text)) {
    if (!DOCKET_SITTING_WORDS.has(token)) {
      number.push(token);
      continue;
    }
    const month = number.at(-1) ?? "";
    if (DOCKET_MONTH_WORDS.has(month)) {
      number.pop();
      terms.push(`${month}-${token}`);
    } else {
      terms.push(token);
    }
  }
  return [...number, ...[...new Set([...marks, ...terms])].toSorted()].join(
    "-",
  );
};

const DOCKET_LIST_KIND = {
  /** One number after "Docket"; what follows it may be a docket or not. */
  DOCKET: "docket",
  DOCKETS: "dockets",
  OTHER: "other",
} as const;
type DocketListKind = (typeof DOCKET_LIST_KIND)[keyof typeof DOCKET_LIST_KIND];

/** The numbers from one label, or one lead, up to the next. */
type DocketList = {
  readonly kind: DocketListKind;
  readonly numbers: {
    readonly entry: DocketEntry;
    readonly role: DocketEntryRole;
    readonly term: DocketTerm | null;
  }[];
};

/** A mark that is an entry of its own: "No. 12, Civil". */
type LooseMark = {
  readonly mark: string;
  /** The list it stands before or after; null between two numbers. */
  readonly list: DocketList | null;
};

const docketListKindOf = (tokens: readonly string[]): DocketListKind => {
  if (tokens.includes(DOCKET_LABEL.DOCKETS)) {
    return DOCKET_LIST_KIND.DOCKETS;
  }
  if (!tokens.includes(DOCKET_LABEL.DOCKET)) {
    return DOCKET_LIST_KIND.OTHER;
  }
  return tokens.some((token) => DOCKET_LIST_LABELS.has(token))
    ? DOCKET_LIST_KIND.DOCKETS
    : DOCKET_LIST_KIND.DOCKET;
};

/** The words an entry prints before its first digit, as its lead: "civil ". */
const docketLeadOf = ({ text }: DocketEntry): string => {
  const before = beforeDigitsOf(text);
  const words = docketPrintedOf(before);
  if (words.length === 0) {
    return "";
  }
  // "CS03-07134, 03-22072": letters that touch the digits stay beside them.
  return `${words.join(" ")}${/\p{L}$/u.test(before) ? "" : " "}`;
};

const hasWordAfterDigits = ({ text }: DocketEntry): boolean =>
  (text.slice(beforeDigitsOf(text).length).match(/\p{L}+/gu) ?? []).some(
    (word: string) => !isDocketLabel(word) && !DOCKET_RANGE_WORDS.has(word),
  );

type DocketLists = {
  readonly lists: readonly DocketList[];
  readonly looseMarks: readonly LooseMark[];
  readonly terms: readonly DocketTerm[];
};

const isNumberRole = (role: DocketEntryRole | null): boolean =>
  role !== null && role !== DOCKET_ENTRY_ROLE.YEAR;

const docketListsOf = (entries: readonly DocketEntry[]): DocketLists => {
  const roles = docketRolesOf(entries);
  const terms = docketTermsOf(entries, roles);
  const firstNumberAt = roles.findIndex(isNumberRole);
  const lists: DocketList[] = [];
  const loose: { at: number; labelled: DocketList | null; mark: string }[] = [];
  const numbersAt: number[] = [];
  for (const [at, entry] of entries.entries()) {
    const role = roles[at] ?? null;
    const isNumber = role !== null && role !== DOCKET_ENTRY_ROLE.YEAR;
    const isLabelled = entry.tokens.some(isDocketLabel);
    const current = lists.at(-1);
    let list = current;
    if (
      list === undefined ||
      isLabelled ||
      (isNumber && docketLeadOf(entry) !== "")
    ) {
      const inherited =
        current?.kind === DOCKET_LIST_KIND.DOCKETS
          ? DOCKET_LIST_KIND.DOCKETS
          : DOCKET_LIST_KIND.OTHER;
      list = {
        kind: isLabelled ? docketListKindOf(entry.tokens) : inherited,
        numbers: [],
      };
      lists.push(list);
    }
    if (isNumber) {
      const term = docketTermAt(terms, { at, firstNumberAt });
      list.numbers.push({ entry, role, term });
      numbersAt.push(at);
      continue;
    }
    const next = entries[at + 1];
    // The year may also open the next entry, before another labelled number:
    // "41, September Term, 1988. No. 95". In "January Term, 1997-123" it is
    // the number's own.
    const isDated =
      role === DOCKET_ENTRY_ROLE.YEAR ||
      roles[at + 1] === DOCKET_ENTRY_ROLE.YEAR ||
      (DOCKET_SITTING_WORDS.has(entry.tokens.at(-1) ?? "") &&
        DOCKET_YEAR_RUN_RE.test(next?.tokens.at(0) ?? "") &&
        isDocketLabel(next?.tokens.at(1) ?? ""));
    const words = entry.tokens.filter(
      (word) =>
        !/\p{N}/u.test(word) &&
        !isDocketLabel(word) &&
        !DOCKET_LIST_WORDS.has(word) &&
        !(isDated && isDateWord(word)),
    );
    for (const mark of [
      words.join("-"),
      ...entry.marksBefore,
      ...entry.marksAfter,
    ]) {
      if (mark !== "") {
        loose.push({ at, labelled: isLabelled ? list : null, mark });
      }
    }
  }
  const numbered = lists.filter(({ numbers }) => numbers.length > 0);
  return {
    lists: numbered,
    looseMarks: loose.map(({ at, labelled, mark }) => {
      if (numbersAt.every((number) => number > at)) {
        return { list: numbered.at(0) ?? null, mark };
      }
      if (numbersAt.every((number) => number < at)) {
        return { list: numbered.at(-1) ?? null, mark };
      }
      return { list: labelled, mark };
    }),
    terms: terms.map(({ term }) => term),
  };
};

/** One number with the words that belong to it. */
type BoundNumber = {
  readonly role: DocketEntryRole;
  readonly term: DocketTerm | null;
  readonly text: string;
  readonly marks: readonly string[];
  /** Another mark or lead of the string may belong to it, or one of its own not. */
  readonly isAmbiguous: boolean;
};

/**
 * Binds a list's words to its numbers. Words before the first number, after
 * the last one or beside the list belong to all of it when every number
 * between is bare. In any other list a number keeps what it prints itself,
 * and what a bare one shares with its neighbours is not said.
 */
const boundNumbersOf = (
  { numbers }: DocketList,
  beside: readonly string[],
): BoundNumber[] => {
  const first = numbers.at(0)?.entry;
  const last = numbers.at(-1)?.entry;
  if (first === undefined || last === undefined) {
    return [];
  }
  const lead = docketLeadOf(first);
  const isShared =
    numbers.length === 1 ||
    numbers.every(
      ({ entry }) =>
        !hasWordAfterDigits(entry) &&
        (entry === first || entry.marksBefore.length === 0) &&
        (entry === last || entry.marksAfter.length === 0),
    );
  if (isShared) {
    const marks = [...first.marksBefore, ...last.marksAfter, ...beside];
    return numbers.map(({ entry, role, term }) => ({
      isAmbiguous: false,
      marks,
      role,
      term,
      text:
        entry === first
          ? entry.text
          : `${lead}${entry.text.slice(beforeDigitsOf(entry.text).length)}`,
    }));
  }
  const hasLead = lead !== "" || first.marksBefore.length > 0;
  return numbers.map(({ entry, role, term }) => ({
    isAmbiguous:
      hasLead ||
      beside.length > 0 ||
      (entry.marksAfter.length === 0 && !hasWordAfterDigits(entry)),
    marks: [...entry.marksBefore, ...entry.marksAfter],
    role,
    term,
    text: entry.text,
  }));
};

const docketNumbersOf = (docket: string | null): DocketNumbers | null => {
  if (docket === null) {
    return null;
  }
  const entries = docketEntriesOf(docket);
  const { lists, looseMarks, terms } = docketListsOf(entries);
  const hasSuffixMark = entries.some(
    ({ marksAfter, marksBefore }) =>
      marksAfter.length > 0 || marksBefore.length > 0,
  );
  const firstDocket = lists.findIndex(
    ({ kind }) => kind !== DOCKET_LIST_KIND.OTHER,
  );
  // An ambiguous number equals only itself in the same printing.
  const printing = entries
    .map(({ marksAfter, marksBefore, tokens }) =>
      [marksBefore, tokens, marksAfter].map((part) => part.join(" ")).join("|"),
    )
    .join(";");
  const certain = new Set<string>();
  const possible = new Set<string>();
  const printed: DocketForm[] = [];
  const readings: DocketForm[] = [];
  for (const [listAt, list] of lists.entries()) {
    const beside = looseMarks.filter((mark) => mark.list === list);
    const isStray = beside.length < looseMarks.length;
    for (const [nth, number] of boundNumbersOf(
      list,
      beside.map(({ mark }) => mark),
    ).entries()) {
      const { marks, role, term, text } = number;
      const [form, ...others] = docketFormsOf(text, marks, term);
      readings.push(form, ...others);
      // A calendar number before the docket is only a reading.
      if (listAt < firstDocket) {
        continue;
      }
      printed.push(form);
      const isAfterDocket =
        firstDocket !== -1 &&
        (list.kind === DOCKET_LIST_KIND.OTHER ||
          (list.kind === DOCKET_LIST_KIND.DOCKET && nth > 0));
      const isAmbiguous =
        number.isAmbiguous ||
        isStray ||
        isAfterDocket ||
        (hasSuffixMark && marks.length === 0);
      const name = docketNumberOf(text, marks);
      const value = isAmbiguous ? `${name} in ${printing}` : name;
      possible.add(value);
      if (role === DOCKET_ENTRY_ROLE.NUMBER) {
        certain.add(value);
      }
    }
  }
  return possible.size === 0 && terms.length === 0
    ? null
    : { certain, possible, printed, readings, terms };
};

const prepare = (input: TwinClusterInput): Prepared => {
  const { text } = input;
  if (
    text.kind === "long"
      ? text.signature.length !== SIGNATURE_LENGTH ||
        !Number.isSafeInteger(text.shingleCount) ||
        text.shingleCount < 1 ||
        !TEXT_DIGEST.test(text.textDigest)
      : typeof text.body !== "string"
  ) {
    panic(
      `Cluster ${input.clusterId} has a malformed text fingerprint; rebuild it with twinTextFingerprint`,
    );
  }
  return {
    caption: captionOf(input.caseName),
    day: calendarDay(input.dateFiled),
    dockets: docketNumbersOf(input.docketNumber),
    input,
  };
};

/** See `numbersDiffer`. */
const docketsDiffer = (left: Prepared, right: Prepared): boolean =>
  numbersDiffer(left.dockets, right.dockets);

/**
 * Positive evidence: both copies print a certain docket number, one copy's
 * certain numbers are all among the other's, and so are its unsure runs. A
 * shared year beside two different numbers is none. The numbers are compared
 * as printed: forms that may be one docket ("Misc. No. 12" and "12") are
 * candidates, never evidence.
 */
const docketsMatch = (left: Prepared, right: Prepared): boolean =>
  left.dockets !== null &&
  right.dockets !== null &&
  left.dockets.certain.size > 0 &&
  right.dockets.certain.size > 0 &&
  oneHoldsTheOther(left.dockets.certain, right.dockets.certain) &&
  oneHoldsTheOther(left.dockets.possible, right.dockets.possible);

const comparePrepared = (
  left: Prepared,
  right: Prepared,
  shinglesOf: TwinShinglesOf,
): TwinPairVerdict => {
  const sameSource = sharesPublisher(
    left.input.publisherSource,
    right.input.publisherSource,
  );
  const base: TwinEvidence = {
    containment: null,
    containmentExact: null,
    containmentLowerBound: null,
    dateGapDays:
      left.day === null || right.day === null
        ? null
        : Math.abs(left.day.until(right.day).days),
    lengthRatio: null,
    nameOverlap:
      left.caption === null || right.caption === null
        ? null
        : captionOverlap(left.caption, right.caption),
    sameSource,
  };
  const refuse = (
    reason: TwinRefusal,
    evidence: TwinEvidence = base,
  ): TwinPairVerdict => ({ evidence, kind: "refused", reason });
  // Every threshold test is written so that NaN refuses.
  if (left.input.courtFamily !== right.input.courtFamily) {
    return refuse("court-differs");
  }
  if (base.nameOverlap === null) {
    return refuse("name-absent");
  }
  if (!(base.nameOverlap >= TWIN_THRESHOLDS.nameOverlap)) {
    return refuse("name-differs");
  }
  if (
    left.caption !== null &&
    right.caption !== null &&
    partiesDiffer(left.caption, right.caption)
  ) {
    return refuse("party-differs");
  }
  if (base.dateGapDays === null) {
    return refuse("date-absent");
  }
  if (sameSource && base.dateGapDays !== 0) {
    return refuse("same-source-date-differs");
  }
  if (!(base.dateGapDays <= TWIN_THRESHOLDS.maxDateGapDays)) {
    return refuse("date-gap");
  }
  const a = left.input.text;
  const b = right.input.text;
  if (a.kind === "short" && b.kind === "short") {
    // One order text is shared by every case on an order list, so the text
    // proves nothing: a second publisher and the full caption must agree.
    if (sameSource) {
      return refuse("short-same-source");
    }
    if (!(base.nameOverlap >= 1)) {
      return refuse("short-name-differs");
    }
    const equal =
      a.folded.length > 0 && a.folded === b.folded && base.dateGapDays === 0;
    if (!equal) {
      return refuse("short-text-differs");
    }
    // One order entered on two companion dockets is two cases' orders.
    if (docketsDiffer(left, right)) {
      return refuse("docket-differs");
    }
    // Each copy's body names a private party of the other copy's caption.
    const named = (side: Prepared, body: string): boolean =>
      bodyNamesParty(side.caption, nameForms(body.split(" ")));
    return named(left, b.body) && named(right, a.body)
      ? { evidence: base, kind: "twin" }
      : refuse("text-names-no-party");
  }
  if (a.kind !== "long" || b.kind !== "long") {
    return refuse("mixed-length-class");
  }
  return longTextVerdict(
    { prepared: left, text: a },
    { prepared: right, text: b },
    base,
    shinglesOf,
  );
};

/** Two long copies past every metadata rule: screened by MinHash, decided on counted shingles. */
const longTextVerdict = (
  left: { prepared: Prepared; text: LongText },
  right: { prepared: Prepared; text: LongText },
  base: TwinEvidence,
  shinglesOf: TwinShinglesOf,
): TwinPairVerdict => {
  const a = left.text;
  const b = right.text;
  const refuse = (
    reason: TwinRefusal,
    evidence: TwinEvidence,
  ): TwinPairVerdict => ({ evidence, kind: "refused", reason });
  const jaccard = estimateSimilarity(a.signature, b.signature);
  const measured: TwinEvidence = {
    ...base,
    containment: containmentFrom(jaccard, a, b),
    containmentLowerBound: containmentFrom(
      wilsonLowerBound(
        jaccard,
        SIGNATURE_LENGTH,
        TWIN_THRESHOLDS.containmentConfidenceZ,
      ),
      a,
      b,
    ),
    lengthRatio:
      Math.min(a.shingleCount, b.shingleCount) /
      Math.max(a.shingleCount, b.shingleCount),
  };
  if (!((measured.lengthRatio ?? 0) >= TWIN_THRESHOLDS.lengthRatio)) {
    return refuse("lopsided-length", measured);
  }
  if (!((measured.containment ?? 0) >= TWIN_THRESHOLDS.exactScreen)) {
    return refuse("distinct-text", measured);
  }
  const leftShingles = shinglesOf(left.prepared.input);
  const rightShingles = shinglesOf(right.prepared.input);
  if (leftShingles === null || rightShingles === null) {
    return refuse("text-unavailable", measured);
  }
  if (
    !TwinShingles.isGenuine(leftShingles) ||
    !TwinShingles.isGenuine(rightShingles) ||
    !leftShingles.belongsTo(a) ||
    !rightShingles.belongsTo(b)
  ) {
    return refuse("text-mismatch", measured);
  }
  const [smaller, larger] =
    leftShingles.size <= rightShingles.size
      ? [leftShingles, rightShingles]
      : [rightShingles, leftShingles];
  // The verdict reads only the counted sets, never the fingerprint's own counts.
  const counted: TwinEvidence = {
    ...measured,
    containmentExact: smaller.containedIn(larger),
    lengthRatio: larger.size === 0 ? 0 : smaller.size / larger.size,
  };
  if (!((counted.lengthRatio ?? 0) >= TWIN_THRESHOLDS.lengthRatio)) {
    return refuse("lopsided-length", counted);
  }
  const required = base.sameSource
    ? TWIN_THRESHOLDS.sameSourceContainment
    : TWIN_THRESHOLDS.containment;
  if (!((counted.containmentExact ?? 0) >= required)) {
    return refuse("distinct-text", counted);
  }
  // Companion and consolidated cases publish one opinion under each docket:
  // where both copies print a docket number, the numbers must share one.
  if (docketsDiffer(left.prepared, right.prepared)) {
    return refuse("docket-differs", counted);
  }
  // Each copy's body, outside its caption and front matter, names a private
  // party of the other copy's caption.
  const namesParty =
    rightShingles.bodyNamesPartyOf(left.prepared.caption) &&
    leftShingles.bodyNamesPartyOf(right.prepared.caption);
  // An order formula or list, or copies filed apart, could be another case's
  // page: only the party named in both texts ties them to their case.
  const ownText =
    base.dateGapDays === 0 &&
    !leftShingles.isOrderSized &&
    !rightShingles.isOrderSized;
  if (!ownText && !namesParty) {
    return refuse("text-names-no-party", counted);
  }
  // Containment shows one text, not one case: a merge also needs a party
  // named in both texts or a docket number both copies print.
  if (!namesParty && !docketsMatch(left.prepared, right.prepared)) {
    return refuse("no-party-no-docket", counted);
  }
  return { evidence: counted, kind: "twin" };
};

/** The verdict for one candidate pair (the order of the two is irrelevant). */
export const compareTwinCandidates = (
  left: TwinClusterInput,
  right: TwinClusterInput,
  shinglesOf: TwinShinglesOf,
): TwinPairVerdict =>
  comparePrepared(prepare(left), prepare(right), shinglesOf);

const compareClusterIds = (left: string, right: string): number =>
  left.length - right.length || compareCodeUnit(left, right);

/**
 * The copy the others retire into: the most opinion text; among copies
 * within the tolerance of it, a Harvard copy (page labels, headnotes); then
 * the lowest cluster id, so the choice never depends on input order.
 */
const canonicalOf = (members: readonly TwinClusterInput[]): string => {
  const largest = Math.max(...members.map(({ text }) => textSize(text)));
  const close = members.filter(
    ({ text }) =>
      textSize(text) >=
      largest * (1 - TWIN_THRESHOLDS.canonicalLengthTolerance),
  );
  const harvard = close.filter(({ publisherSource }) =>
    isHarvardCopy(publisherSource),
  );
  const pool = harvard.length > 0 ? harvard : close;
  const first = pool
    .map(({ clusterId }) => clusterId)
    .toSorted(compareClusterIds)
    .at(0);
  return first ?? panic("A twin group has no members");
};

/** Orders the two ids, so a pair has one key and one reported form. */
const orderedPair = (left: string, right: string): [string, string] =>
  compareClusterIds(left, right) <= 0 ? [left, right] : [right, left];

const pairKey = (left: string, right: string): string =>
  orderedPair(left, right).join("\u0000");

/** What a cluster's candidate sets are read from. */
export type TwinBlockingInput = Pick<
  TwinClusterInput,
  "clusterId" | "courtFamily" | "citationKeys" | "docketNumber"
>;

/**
 * Clusters of one court and one citation key that may be copies of one
 * decision: those whose dockets may be one number, or, where a cluster of
 * the block prints none, every cluster of the block (`docketNumber` null).
 */
export type TwinCandidateSet = {
  readonly courtFamily: string;
  readonly citationKey: string;
  /**
   * The digits every member's docket can be read as (`DocketForm`'s core);
   * null for a whole block.
   */
  readonly docketNumber: string | null;
  /** At least two, sorted. */
  readonly clusterIds: readonly string[];
};

/**
 * Pairs of one court and one citation whose dockets differ
 * (`numbersDiffer`): no verdict and no refusal line names them. A pair is
 * counted once per citation key it shares.
 */
export type TwinDocketSplitPairs = {
  readonly total: number;
  /** Courts with at least one such pair, in code-unit order. */
  readonly byCourt: Readonly<Record<string, number>>;
};

export type TwinCandidates = {
  readonly sets: readonly TwinCandidateSet[];
  readonly docketSplitPairs: TwinDocketSplitPairs;
};

/**
 * The candidate sets of a set of clusters, and the count of the pairs kept
 * out. Two clusters are candidates when they share a court and a citation
 * key and their dockets do not differ (`numbersDiffer`): every twin verdict
 * refuses a pair whose dockets differ, so leaving it out loses no twin. A
 * pair whose dockets do not differ shares a number or has a copy printing
 * none, so it lies in one set; every other pair of the block is counted in
 * `docketSplitPairs`, inside a set or not. The count is the block's, so it
 * is read over every cluster at once, never summed over components.
 *
 * The number is what tells the orders of an order list apart: the U.S.,
 * S. Ct. and L. Ed. pages of one list each hold dozens of orders, never the
 * same dozens, so by citation alone every order of a term is linked to every
 * other. A cluster printing no number could be a copy of any order on its
 * page, so it keeps the whole block one set.
 *
 * Each set is read from its own block's clusters only, and a set's clusters
 * are linked: over the clusters of any union of whole sets (a component)
 * this gives the same sets as over the edition.
 */
export const twinCandidatesOf = (
  clusters: Iterable<TwinBlockingInput>,
): TwinCandidates => {
  const sets: TwinCandidateSet[] = [];
  const byCourt = new Map<string, number>();
  for (const { courtFamily, citationKey, members } of twinBlocksOf(clusters)) {
    if (members.length < 2) {
      continue;
    }
    const { linked, splitPairs } = splitBlock(members);
    for (const { docketNumber, clusterIds } of linked) {
      sets.push({ citationKey, clusterIds, courtFamily, docketNumber });
    }
    if (splitPairs > 0) {
      byCourt.set(courtFamily, (byCourt.get(courtFamily) ?? 0) + splitPairs);
    }
  }
  const courts = [...byCourt.keys()].toSorted(compareCodeUnit);
  return {
    docketSplitPairs: {
      byCourt: Object.fromEntries(
        courts.map((court) => [court, byCourt.get(court) ?? 0]),
      ),
      total: courts.reduce((sum, court) => sum + (byCourt.get(court) ?? 0), 0),
    },
    sets: sets.toSorted(
      (left, right) =>
        compareCodeUnit(left.courtFamily, right.courtFamily) ||
        compareCodeUnit(left.citationKey, right.citationKey) ||
        compareCodeUnit(left.docketNumber ?? "", right.docketNumber ?? "") ||
        compareClusterIds(left.clusterIds[0] ?? "", right.clusterIds[0] ?? ""),
    ),
  };
};

/** The sets alone (`twinCandidatesOf`). */
export const twinCandidateSets = (
  clusters: Iterable<TwinBlockingInput>,
): readonly TwinCandidateSet[] => twinCandidatesOf(clusters).sets;

type BlockMember = {
  readonly clusterId: string;
  readonly docketNumber: string | null;
};
/** The members of one block that print one docket string. */
type DocketClass = {
  readonly numbers: DocketNumbers | null;
  readonly clusterIds: string[];
};

/**
 * One block's candidate sets, and the count of its other pairs. Members
 * printing one docket string form a class, so every pair is judged once per
 * two classes and no pair is ever held. Each two classes are either linked,
 * and their pairs lie in a set, or their dockets differ (`numbersDiffer`)
 * and all their pairs are counted: there is no third way out of a block.
 */
const splitBlock = (
  members: readonly BlockMember[],
): {
  linked: { docketNumber: string | null; clusterIds: string[] }[];
  splitPairs: number;
} => {
  const classes = Map.groupBy(members, ({ docketNumber }) => docketNumber)
    .entries()
    .map(([docketNumber, printing]): DocketClass => ({
      clusterIds: printing.map(({ clusterId }) => clusterId),
      numbers: docketNumbersOf(docketNumber),
    }))
    .toArray();
  let splitPairs = 0;
  // Per class, the later classes its dockets may be one with.
  const partners = classes.map((one, at) => {
    const linked = new Set<DocketClass>();
    for (const other of classes.slice(at + 1)) {
      if (numbersDiffer(one.numbers, other.numbers)) {
        splitPairs += one.clusterIds.length * other.clusterIds.length;
      } else {
        linked.add(other);
      }
    }
    return linked;
  });
  const idsOf = (group: readonly DocketClass[]): string[] =>
    group.flatMap(({ clusterIds }) => clusterIds).toSorted(compareClusterIds);
  // A copy printing no number may be one with any other: the block is one set.
  if (classes.some(({ numbers }) => (numbers?.printed.length ?? 0) === 0)) {
    return {
      linked: [{ clusterIds: idsOf(classes), docketNumber: null }],
      splitPairs,
    };
  }
  const byCore = new Map<string, number[]>();
  for (const [at, { numbers }] of classes.entries()) {
    for (const core of new Set(numbers?.readings.map((form) => form.core))) {
      byCore.set(core, [...(byCore.get(core) ?? []), at]);
    }
  }
  const linked = new Map<
    string,
    { docketNumber: string; clusterIds: string[] }
  >();
  for (const core of [...byCore.keys()].toSorted(compareCodeUnit)) {
    const waiting = new Set(byCore.get(core));
    for (const start of waiting) {
      // Classes of one core joined by links: "CR 12" and "CV 12" share a set
      // only where a third copy prints "12".
      waiting.delete(start);
      const group = [start];
      for (const at of group) {
        for (const other of waiting) {
          const [first, second] = at < other ? [at, other] : [other, at];
          const partner = classes[second];
          if (partner !== undefined && partners[first]?.has(partner)) {
            waiting.delete(other);
            group.push(other);
          }
        }
      }
      const clusterIds = idsOf(
        group.flatMap((at) => classes.slice(at, at + 1)),
      );
      // One set per membership, however many numbers its clusters share.
      const key = clusterIds.join(" ");
      if (clusterIds.length > 1 && !linked.has(key)) {
        linked.set(key, { clusterIds, docketNumber: core });
      }
    }
  }
  return { linked: [...linked.values()], splitPairs };
};

/** The clusters of each court and citation key. */
const twinBlocksOf = (
  clusters: Iterable<TwinBlockingInput>,
): Iterable<{
  courtFamily: string;
  citationKey: string;
  members: BlockMember[];
}> => {
  const blocks = new Map<
    string,
    { courtFamily: string; citationKey: string; members: BlockMember[] }
  >();
  for (const cluster of clusters) {
    const { clusterId, courtFamily, docketNumber } = cluster;
    for (const citationKey of new Set(cluster.citationKeys)) {
      const key = `${courtFamily}\u0000${citationKey}`;
      const block = blocks.get(key) ?? {
        citationKey,
        courtFamily,
        members: [],
      };
      block.members.push({ clusterId, docketNumber });
      blocks.set(key, block);
    }
  }
  return blocks.values();
};

/**
 * Shingle sets kept for one block (at most `maxBlockSize` clusters) or one
 * group: each cluster's text is shingled once per scope, and the memory goes
 * with the scope.
 */
const scopedShingles = (source: TwinShinglesOf): TwinShinglesOf => {
  const built = new Map<string, TwinShingles | null>();
  return (cluster) => {
    if (built.has(cluster.clusterId)) {
      return built.get(cluster.clusterId) ?? null;
    }
    const shingles = source(cluster);
    built.set(cluster.clusterId, shingles);
    return shingles;
  };
};

/**
 * Twin groups of one edition. Candidates are clusters of one court family
 * sharing a citation whose dockets do not differ (`twinCandidateSets`); a
 * group is accepted only when every pair in it is a
 * twin, so A~B and B~C never merge an unrelated A and C. The result depends
 * only on the set of clusters, never on their order.
 *
 * One call never yields, so `checkpoint` runs before each cluster is read
 * and before each is compared with the rest of its set or group: a caller
 * that must stop (a memory limit) throws from it.
 */
export const detectCourtListenerTwins = (
  clusters: readonly TwinClusterInput[],
  source: TwinShinglesOf,
  checkpoint: () => void = () => undefined,
): TwinDetection => {
  const byId = new Map<string, Prepared>();
  for (const cluster of clusters) {
    checkpoint();
    if (byId.has(cluster.clusterId)) {
      panic(
        `Cluster ${cluster.clusterId} appears twice; pass each cluster once`,
      );
    }
    byId.set(cluster.clusterId, prepare(cluster));
  }
  const preparedOf = (id: string): Prepared =>
    byId.get(id) ?? panic(`Cluster ${id} is not in the edition`);
  const refusedBlocks: TwinDetection["refusedBlocks"][number][] = [];
  const refusedPairs: TwinDetection["refusedPairs"][number][] = [];
  const verdicts = new Map<string, TwinPairVerdict>();
  const neighbours = new Map<string, Set<string>>();
  const link = (from: string, to: string): void => {
    const set = neighbours.get(from) ?? new Set<string>();
    set.add(to);
    neighbours.set(from, set);
  };
  for (const set of twinCandidateSets(clusters)) {
    const members = set.clusterIds;
    if (members.length > TWIN_THRESHOLDS.maxBlockSize) {
      refusedBlocks.push({ ...set, size: members.length });
      continue;
    }
    const shinglesOf = scopedShingles(source);
    for (let leftIndex = 0; leftIndex < members.length; leftIndex++) {
      checkpoint();
      for (
        let rightIndex = leftIndex + 1;
        rightIndex < members.length;
        rightIndex++
      ) {
        const [leftId, rightId] = orderedPair(
          members[leftIndex] ?? panic("Block index out of range"),
          members[rightIndex] ?? panic("Block index out of range"),
        );
        const key = pairKey(leftId, rightId);
        const left = preparedOf(leftId);
        const right = preparedOf(rightId);
        // Two numbers shared by a set can still name two dockets
        // ("Nos. 1, 2" and "Nos. 1, 3"): not a candidate pair, and counted
        // where the sets are built (`TwinCandidates.docketSplitPairs`).
        if (verdicts.has(key) || docketsDiffer(left, right)) {
          continue;
        }
        const verdict = comparePrepared(left, right, shinglesOf);
        verdicts.set(key, verdict);
        if (verdict.kind === "refused") {
          refusedPairs.push({
            left: leftId,
            reason: verdict.reason,
            right: rightId,
          });
          continue;
        }
        link(leftId, rightId);
        link(rightId, leftId);
      }
    }
  }
  const groups: ProvenTwinGroup[] = [];
  const refusedGroups: TwinDetection["refusedGroups"][number][] = [];
  const seen = new Set<string>();
  for (const start of [...neighbours.keys()].toSorted(compareClusterIds)) {
    if (seen.has(start)) {
      continue;
    }
    const component: string[] = [];
    const queue = [start];
    seen.add(start);
    for (let next = queue.pop(); next !== undefined; next = queue.pop()) {
      component.push(next);
      // Every queued id was linked, so it has a neighbour set.
      const adjacent =
        neighbours.get(next) ?? panic(`Cluster ${next} has no links`);
      for (const neighbour of adjacent) {
        if (!seen.has(neighbour)) {
          seen.add(neighbour);
          queue.push(neighbour);
        }
      }
    }
    const ids = component.toSorted(compareClusterIds);
    if (ids.length > TWIN_THRESHOLDS.maxGroupSize) {
      refusedGroups.push({ clusterIds: ids, reason: "group-too-large" });
      continue;
    }
    const pairs: TwinPair[] = [];
    const shinglesOf = scopedShingles(source);
    for (let leftIndex = 0; leftIndex < ids.length; leftIndex++) {
      checkpoint();
      for (
        let rightIndex = leftIndex + 1;
        rightIndex < ids.length;
        rightIndex++
      ) {
        const left = ids[leftIndex] ?? panic("Group index out of range");
        const right = ids[rightIndex] ?? panic("Group index out of range");
        // Members joined through a third copy may share no citation, so
        // their pair was never a candidate: compare it now.
        const verdict =
          verdicts.get(pairKey(left, right)) ??
          comparePrepared(preparedOf(left), preparedOf(right), shinglesOf);
        if (verdict.kind === "twin") {
          pairs.push({ evidence: verdict.evidence, left, right });
        }
      }
    }
    if (pairs.length !== (ids.length * (ids.length - 1)) / 2) {
      refusedGroups.push({ clusterIds: ids, reason: "not-every-pair-matches" });
      continue;
    }
    const canonicalClusterId = canonicalOf(
      ids.map((id) => preparedOf(id).input),
    );
    groups.push(
      new ProvenTwinGroup(
        canonicalClusterId,
        ids.filter((id) => id !== canonicalClusterId),
        pairs,
      ),
    );
  }
  return {
    groups,
    // `twinCandidateSets` already gives them in order.
    refusedBlocks,
    refusedGroups,
    refusedPairs: refusedPairs.toSorted(
      (left, right) =>
        compareClusterIds(left.left, right.left) ||
        compareClusterIds(left.right, right.right),
    ),
  };
};
