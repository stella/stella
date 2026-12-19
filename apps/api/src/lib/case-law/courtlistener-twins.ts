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
 * shared number beside different ones is no match, and neither is one number
 * in two terms, wherever the term stands ("1997, No. 45", "No. 45, 1998").
 * What a docket leaves open is never evidence
 * (`courtlistener-twin-dockets.ts`). Containment alone never merges: a merge
 * also needs positive evidence that both copies are the one case, either each
 * body naming a party as above or the two dockets agreeing as above. A
 * same-day long copy without a docket number on one side and without a party
 * named therefore stays apart.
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
  blockCoresOf,
  type DocketNumbers,
  docketNumbersOf,
  docketsProveOne,
  mayHoldAnyNumber,
  numbersDiffer,
} from "@/api/lib/case-law/courtlistener-twin-dockets";
import {
  estimateSimilarity,
  minHashSeeds,
  minHashSignatureOfShingles,
  SIGNATURE_LENGTH,
} from "@/api/lib/uploads/near-duplicates/minhash";

/** Bumped whenever a verdict can change; an audit binds to one version. */
export const TWIN_DETECTOR_VERSION = 17;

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
   * The most clusters whose dockets are joined: by one number they read, or,
   * where one of a block prints no number, by the block. More of them are an
   * order list, of which only equal dockets are compared, and those only up
   * to as many (`TwinCandidates.oversized`).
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
  /**
   * The clusters too many to join (`TwinCandidates.oversized`): of their
   * pairs, only those that share a set of their own were compared.
   */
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
   * of its private parties, without common words and those a public party of
   * the caption prints too. A sovereign, a public office or body, and an
   * unnamed or in-rem party name none (`partyWordsOf`).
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
 * (`partyWordsOf`); this list covers captions printed all in capitals.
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
 *
 * `publicWords` are those of the sides that give no word: in "Jackson v. City
 * of Jackson" a text holding "jackson" may name the city alone.
 */
const partyWordsOf = (
  name: string,
  words: readonly string[],
): {
  readonly privateWords: ReadonlySet<string>;
  readonly publicWords: ReadonlySet<string>;
} => {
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
  const privateWords = new Set<string>();
  const publicWords = new Set<string>();
  for (const tokens of sides.map(captionTokens)) {
    const [first] = tokens;
    if (
      [...tokens].some((token) => PUBLIC_SIDE_HEADS.has(token)) ||
      (first !== undefined &&
        (IN_REM_FIRST_WORDS.has(first) || /^\p{N}/u.test(first)))
    ) {
      for (const token of tokens) {
        publicWords.add(token);
      }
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
        privateWords.add(token);
      }
    }
  }
  return { privateWords, publicWords };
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
  const { privateWords, publicWords } = partyWordsOf(name, words);
  const parties = new Set(
    [...privateWords].filter(
      (word) => !COMMON_CAPTION_WORDS.has(word) && !publicWords.has(word),
    ),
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
  !left.privateWords.isSubsetOf(right.privateWords) &&
  !right.privateWords.isSubsetOf(left.privateWords);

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
  if (
    !namesParty &&
    !docketsProveOne(left.prepared.dockets, right.prepared.dockets)
  ) {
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
   * null for a whole block, and for equal dockets without a number.
   */
  readonly docketNumber: string | null;
  /** At least two and, in a set, at most `maxBlockSize`; sorted. */
  readonly clusterIds: readonly string[];
};

/**
 * Pairs of one court and one citation whose dockets differ
 * (`numbersDiffer`): no verdict and no refusal line names them. A pair is
 * counted once per citation key it shares. A pair inside one component of
 * `TwinCandidates.oversized` is not counted: its dockets may be unread.
 */
export type TwinDocketSplitPairs = {
  readonly total: number;
  /** Courts with at least one such pair, in code-unit order. */
  readonly byCourt: Readonly<Record<string, number>>;
};

export type TwinCandidates = {
  readonly sets: readonly TwinCandidateSet[];
  /**
   * Clusters that one number, or one printing none, would join to more than
   * `maxBlockSize`: one component each, no two of a block sharing a cluster.
   * Those with equal dockets (up to as many), or joined by a number few read,
   * are in `sets` as well.
   */
  readonly oversized: readonly TwinCandidateSet[];
  readonly docketSplitPairs: TwinDocketSplitPairs;
};

/**
 * The candidate sets of a set of clusters, and the count of the pairs kept
 * out. Two clusters are candidates when they share a court and a citation
 * key and their dockets do not differ (`numbersDiffer`): every twin verdict
 * refuses a pair whose dockets differ, so leaving it out loses no twin. A
 * pair whose dockets do not differ shares a number or has a copy printing
 * none, so it lies in one set; every other pair of the block is counted in
 * `docketSplitPairs`, inside a set or not. Only a pair of an order list too
 * large to join may have neither: its clusters are in `oversized`
 * (`splitBlock`). The count is the block's, so it is read over every cluster
 * at once, never summed over components.
 *
 * The number is what tells the orders of an order list apart: the U.S.,
 * S. Ct. and L. Ed. pages of one list each hold dozens of orders, never the
 * same dozens, so by citation alone every order of a term is linked to every
 * other. A cluster printing no number could be a copy of any order on its
 * page, so it keeps the whole block one set.
 *
 * Each set is read from its own block's clusters only, and a set's clusters
 * are linked: over the clusters of any union of whole sets and `oversized`
 * components (a component) this gives the same sets as over the edition.
 *
 * `checkpoint` runs before two dockets are compared, so a caller can stop or
 * count the work.
 */
export const twinCandidatesOf = (
  clusters: Iterable<TwinBlockingInput>,
  checkpoint: () => void = () => undefined,
): TwinCandidates => {
  const sets: TwinCandidateSet[] = [];
  const oversized: TwinCandidateSet[] = [];
  const byCourt = new Map<string, number>();
  for (const { courtFamily, citationKey, members } of twinBlocksOf(clusters)) {
    if (members.length < 2) {
      continue;
    }
    const split = splitBlock(members, checkpoint);
    const { splitPairs } = split;
    for (const { docketNumber, clusterIds } of split.linked) {
      sets.push({ citationKey, clusterIds, courtFamily, docketNumber });
    }
    for (const { docketNumber, clusterIds } of split.oversized) {
      oversized.push({ citationKey, clusterIds, courtFamily, docketNumber });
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
    oversized: oversized.toSorted(compareCandidateSets),
    sets: sets.toSorted(compareCandidateSets),
  };
};

const compareCandidateSets = (
  left: TwinCandidateSet,
  right: TwinCandidateSet,
): number =>
  compareCodeUnit(left.courtFamily, right.courtFamily) ||
  compareCodeUnit(left.citationKey, right.citationKey) ||
  compareCodeUnit(left.docketNumber ?? "", right.docketNumber ?? "") ||
  compareClusterIds(left.clusterIds[0] ?? "", right.clusterIds[0] ?? "");

type BlockMember = {
  readonly clusterId: string;
  readonly docketNumber: string | null;
};
/** The members of one block whose dockets read the same (`DocketNumbers.key`). */
type DocketClass = {
  /** Its place among the block's classes. */
  readonly at: number;
  readonly clusterIds: readonly string[];
  readonly numbers: DocketNumbers | null;
};

/** A class that prints a number, and all numbers of the block it may read. */
type NumberedClass = DocketClass & {
  readonly numbers: DocketNumbers;
  readonly cores: ReadonlySet<string>;
};

const isNumbered = ({ numbers }: DocketClass): boolean =>
  numbers !== null && !mayHoldAnyNumber(numbers);

const numberedClassesOf = (
  classes: readonly DocketClass[],
): NumberedClass[] => {
  const numbered = classes.flatMap(({ at, clusterIds, numbers }) =>
    numbers === null || mayHoldAnyNumber(numbers)
      ? []
      : [{ at, clusterIds, numbers }],
  );
  const cores = blockCoresOf(numbered.map(({ numbers }) => numbers));
  return numbered.map((one, nth) => ({
    ...one,
    cores: cores.at(nth) ?? panic("A docket of the block has no cores"),
  }));
};

const docketClassesOf = (members: readonly BlockMember[]): DocketClass[] => {
  const classes = new Map<
    string,
    { clusterIds: string[]; numbers: DocketNumbers | null }
  >();
  const byString = Map.groupBy(members, ({ docketNumber }) => docketNumber);
  for (const [docketNumber, printing] of byString) {
    const numbers = docketNumbersOf(docketNumber);
    const key = numbers?.key ?? "";
    const one = classes.get(key) ?? { clusterIds: [], numbers };
    for (const { clusterId } of printing) {
      one.clusterIds.push(clusterId);
    }
    classes.set(key, one);
  }
  return Array.from(classes.values(), (one, at) => ({ ...one, at }));
};

const clusterIdsOf = (classes: readonly DocketClass[]): string[] =>
  classes.flatMap(({ clusterIds }) => clusterIds).toSorted(compareClusterIds);

const sizeOf = (classes: readonly DocketClass[]): number => {
  let size = 0;
  for (const { clusterIds } of classes) {
    size += clusterIds.length;
  }
  return size;
};

/** Whether the clusters of `classes` are a set: at least a pair, and not too many. */
const isOneSet = (classes: readonly DocketClass[]): boolean => {
  const size = sizeOf(classes);
  return size > 1 && size <= TWIN_THRESHOLDS.maxBlockSize;
};

const pairCount = (size: number): number => (size * (size - 1)) / 2;

/** Classes joined by links; a class no link names stands alone. */
const classGroups = () => {
  const parents = new Map<number, number>();
  const rootOf = (at: number): number => {
    let root = at;
    let parent = parents.get(root);
    while (parent !== undefined) {
      root = parent;
      parent = parents.get(root);
    }
    if (root !== at) {
      parents.set(at, root);
    }
    return root;
  };
  return {
    join: (left: number, right: number): void => {
      const [from, to] = [rootOf(left), rootOf(right)];
      if (from !== to) {
        parents.set(from, to);
      }
    },
    rootOf,
  };
};

type LinkedClusters = {
  docketNumber: string | null;
  clusterIds: string[];
};

type BlockSplit = {
  linked: LinkedClusters[];
  oversized: LinkedClusters[];
  splitPairs: number;
};

/** The numbered classes of a block by each number they read. */
type CoreReaders = ReadonlyMap<
  string,
  { readonly classes: readonly NumberedClass[]; readonly size: number }
>;

const coreReadersOf = (numbered: readonly NumberedClass[]): CoreReaders => {
  const readers = new Map<string, NumberedClass[]>();
  for (const one of numbered) {
    for (const core of one.cores) {
      const sameCore = readers.get(core) ?? [];
      sameCore.push(one);
      readers.set(core, sameCore);
    }
  }
  return new Map(
    Array.from(readers, ([core, classes]) => [
      core,
      { classes, size: sizeOf(classes) },
    ]),
  );
};

const readersOfCore = (readers: CoreReaders, core: string) =>
  readers.get(core) ?? panic(`No docket of the block reads ${core}`);

/**
 * For each class, the cores that all its partners read one of: those of the
 * number it prints that the fewest clusters may stand for. A number is read
 * in one of its alternatives, and an alternative only whole, so one core of
 * each is enough. A wide range is read by both its ends.
 */
const lookupCoresOf = (
  numbered: readonly NumberedClass[],
  readers: CoreReaders,
): ReadonlyMap<number, ReadonlySet<string>> => {
  const sizeOfCore = (core: string): number =>
    readersOfCore(readers, core).size;
  const lookups = new Map<number, ReadonlySet<string>>();
  for (const { at, numbers } of numbered) {
    let fewest = Number.POSITIVE_INFINITY;
    for (const { alternatives, range } of numbers.printed) {
      const ends = range === null ? [] : [[range.first, range.last]];
      const cores = new Set(
        [...alternatives, ...ends].map((forms) => {
          const [first = panic("A reading without a docket"), ...others] =
            forms.map(({ core }) => core);
          let rarest = first;
          for (const core of others) {
            rarest = sizeOfCore(core) < sizeOfCore(rarest) ? core : rarest;
          }
          return rarest;
        }),
      );
      let size = 0;
      for (const core of cores) {
        size += sizeOfCore(core);
      }
      if (size < fewest) {
        fewest = size;
        lookups.set(at, cores);
      }
    }
  }
  return lookups;
};

/**
 * The sets of the numbered classes: those of one number joined by links, so
 * "CR 12" and "CV 12" share a set only where a third copy prints "12".
 * Nothing joins the classes of an oversized number, so each stands alone with
 * its equal dockets (`isOneSet`). One set per membership, however many
 * numbers its clusters share.
 */
const numberedSetsOf = (
  readers: CoreReaders,
  groups: ReadonlyMap<string, ReturnType<typeof classGroups>>,
): LinkedClusters[] => {
  const linked = new Map<string, LinkedClusters>();
  for (const core of [...readers.keys()].toSorted(compareCodeUnit)) {
    const group = groups.get(core);
    const joined = Map.groupBy(
      readersOfCore(readers, core).classes,
      ({ at }) => group?.rootOf(at) ?? at,
    );
    for (const each of joined.values()) {
      const key = each.map(({ at }) => at).join(" ");
      if (linked.has(key)) {
        continue;
      }
      if (isOneSet(each)) {
        linked.set(key, { clusterIds: clusterIdsOf(each), docketNumber: core });
      }
    }
  }
  return [...linked.values()];
};

/** The classes of one oversized component, and the first number that joins them. */
type OversizedComponent = {
  readonly docketNumber: string | null;
  readonly classes: readonly DocketClass[];
};

/**
 * The components too large to join: the classes that read one number where
 * they hold more than `maxBlockSize` clusters, two such numbers one component
 * where a class reads both. More equal dockets than that are one as well:
 * a page of orders under one docket gets this one verdict, not one per pair.
 * The whole block is a component where a member prints no number, since that
 * member may be a copy of any other.
 */
const oversizedComponentsOf = (
  classes: readonly DocketClass[],
  readers: CoreReaders,
): {
  readonly cores: ReadonlySet<string>;
  readonly components: readonly OversizedComponent[];
} => {
  const cores = new Set<string>();
  const joined = classGroups();
  const held = new Map<number, { docketNumber: string; one: DocketClass }>();
  for (const core of [...readers.keys()].toSorted(compareCodeUnit)) {
    const reading = readers.get(core);
    const first = reading?.classes[0];
    if (
      reading === undefined ||
      first === undefined ||
      reading.size <= TWIN_THRESHOLDS.maxBlockSize
    ) {
      continue;
    }
    cores.add(core);
    for (const one of reading.classes) {
      joined.join(one.at, first.at);
      if (!held.has(one.at)) {
        held.set(one.at, { docketNumber: core, one });
      }
    }
  }
  if (
    !classes.every(isNumbered) &&
    sizeOf(classes) > TWIN_THRESHOLDS.maxBlockSize
  ) {
    return { components: [{ classes, docketNumber: null }], cores };
  }
  const groups = Map.groupBy(held.values(), ({ one }) => joined.rootOf(one.at));
  return {
    components: Array.from(groups.values(), (group) => ({
      classes: group.map(({ one }) => one),
      docketNumber:
        group
          .map(({ docketNumber }) => docketNumber)
          .toSorted(compareCodeUnit)
          .at(0) ?? null,
    })),
    cores,
  };
};

/**
 * One block's candidate sets, and the count of its other pairs. Members
 * whose dockets read the same form a class, so every pair is judged once per
 * two classes and no pair is ever held. Each two classes are either linked,
 * and their pairs lie in a set, or their dockets differ (`numbersDiffer`)
 * and all their pairs are counted.
 *
 * Equal dockets are linked without a comparison, also inside a component too
 * large to join, and also where they print a term alone.
 * Classes are joined by number, not each compared with every other: where
 * two do not differ, every number one of them prints is in some reading one
 * of the other's, so a class meets all its partners among the readers of any
 * one number it prints, and looks only at those of its rarest one
 * (`lookupCoresOf`). A number that too many clusters read joins none
 * (`oversizedComponentsOf`): its component is reported, and the rest of the
 * block is joined as without it. So a class is compared with a bounded number
 * of others, however large its block is, and no set is over `maxBlockSize`.
 */
const splitBlock = (
  members: readonly BlockMember[],
  checkpoint: () => void,
): BlockSplit => {
  const classes = docketClassesOf(members);
  const numbered = numberedClassesOf(classes);
  const numberless = classes.filter((one) => !isNumbered(one));
  const readers = coreReadersOf(numbered);
  const { components, cores: oversizedCores } = oversizedComponentsOf(
    classes,
    readers,
  );
  const oversized = components.map((component) => ({
    clusterIds: clusterIdsOf(component.classes),
    docketNumber: component.docketNumber,
  }));
  const componentOf = new Map(
    components.flatMap((component) =>
      component.classes.map(({ at }) => [at, component] as const),
    ),
  );
  let linkedPairs = 0;
  for (const { at, clusterIds } of classes) {
    if (!componentOf.has(at)) {
      linkedPairs += pairCount(clusterIds.length);
    }
  }
  const isLinked = (one: DocketClass, other: DocketClass): boolean => {
    checkpoint();
    if (numbersDiffer(one.numbers, other.numbers)) {
      return false;
    }
    const component = componentOf.get(one.at);
    // The pairs inside an oversized component are left out of the count whole.
    if (component === undefined || component !== componentOf.get(other.at)) {
      linkedPairs += one.clusterIds.length * other.clusterIds.length;
    }
    return true;
  };
  const isBlockJoined =
    numberless.length > 0 && members.length <= TWIN_THRESHOLDS.maxBlockSize;
  for (const one of isBlockJoined ? numberless : []) {
    for (const other of classes) {
      // Two classes without a number meet twice here: count them once.
      if (isNumbered(other) || one.at < other.at) {
        isLinked(one, other);
      }
    }
  }
  const lookups = lookupCoresOf(numbered, readers);
  const joinableCoresOf = ({ at }: NumberedClass): ReadonlySet<string> =>
    (
      lookups.get(at) ?? panic("A numbered class has no number to look up")
    ).difference(oversizedCores);
  const groups = new Map<string, ReturnType<typeof classGroups>>();
  for (const one of numbered) {
    const met = new Set(
      Array.from(
        joinableCoresOf(one),
        (core) => readersOfCore(readers, core).classes,
      ).flat(),
    );
    for (const other of met) {
      // The other class may find this one among the readers of its own number.
      const isFoundByBoth = joinableCoresOf(other)
        .values()
        .some((core) => one.cores.has(core));
      if (
        one.at === other.at ||
        (isFoundByBoth && other.at < one.at) ||
        !isLinked(one, other)
      ) {
        continue;
      }
      for (const core of one.cores) {
        if (other.cores.has(core) && !oversizedCores.has(core)) {
          const group = groups.get(core) ?? classGroups();
          group.join(one.at, other.at);
          groups.set(core, group);
        }
      }
    }
  }
  let splitPairs = pairCount(members.length) - linkedPairs;
  for (const { clusterIds } of oversized) {
    splitPairs -= pairCount(clusterIds.length);
  }
  // A copy printing no number may be one with any other: the block is one set.
  if (isBlockJoined) {
    return {
      linked: [{ clusterIds: clusterIdsOf(classes), docketNumber: null }],
      oversized,
      splitPairs,
    };
  }
  return {
    linked: [
      ...numberedSetsOf(readers, groups),
      // Two copies of "September Term 1997" in a block too large to join.
      ...numberless
        .filter((one) => isOneSet([one]))
        .map((one) => ({
          clusterIds: clusterIdsOf([one]),
          docketNumber: null,
        })),
    ],
    oversized,
    splitPairs,
  };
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
 * Shingle sets kept for one candidate set (at most `maxBlockSize` clusters)
 * or one group: each cluster's text is shingled once per scope, and the
 * memory goes with the scope.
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
 * sharing a citation whose dockets do not differ (`twinCandidatesOf`); a
 * group is accepted only when every pair in it is a twin, so A~B and B~C never merge an unrelated A and C. The result depends
 * only on the set of clusters, never on their order.
 *
 * One call never yields, so `checkpoint` runs before each cluster is read,
 * before two dockets are compared for the candidate sets, and before each
 * cluster is compared with the rest of its set or group: a caller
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
  const refusedPairs: TwinDetection["refusedPairs"][number][] = [];
  const verdicts = new Map<string, TwinPairVerdict>();
  const neighbours = new Map<string, Set<string>>();
  const link = (from: string, to: string): void => {
    const set = neighbours.get(from) ?? new Set<string>();
    set.add(to);
    neighbours.set(from, set);
  };
  const { oversized, sets } = twinCandidatesOf(clusters, checkpoint);
  for (const { clusterIds: members } of sets) {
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
    // `twinCandidatesOf` already gives them in order.
    refusedBlocks: oversized.map((component) => ({
      ...component,
      size: component.clusterIds.length,
    })),
    refusedGroups,
    refusedPairs: refusedPairs.toSorted(
      (left, right) =>
        compareClusterIds(left.left, right.left) ||
        compareClusterIds(left.right, right.right),
    ),
  };
};
