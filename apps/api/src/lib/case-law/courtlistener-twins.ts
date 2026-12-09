/**
 * Twin decisions in a CourtListener edition: one decision published under
 * two or three clusters (typically a Harvard copy beside a resource.org or
 * court copy).
 *
 * Shared citations, names and dates only propose candidates. Distinct cases
 * share all three on order-list and table pages, and one case can carry
 * several orders under one name and citation. A merge of long opinions
 * therefore rests on the text: the shorter copy's 5-word shingles must be
 * contained in the longer one, judged on a lower confidence bound of the
 * MinHash estimate. Orders too short to shingle carry no textual evidence, so
 * they match only on equal text, equal date, both caption sides and two
 * different publishers. Every refusal is typed so an audit can count each
 * class.
 *
 * Only this module creates a `ProvenTwinGroup`; code that retires decisions
 * takes that type, so a merge can never come from an unproven pairing.
 */

import { panic } from "better-result";

import { compareCodeUnit } from "@stll/collation";
import { foldSearchMatchText } from "@stll/text-normalize";
import { Temporal } from "@stll/time";

import {
  estimateSimilarity,
  minHashSeeds,
  minHashSketch,
  SIGNATURE_LENGTH,
} from "@/api/lib/uploads/near-duplicates/minhash";

/** Bumped whenever a verdict can change; an audit binds to one version. */
export const TWIN_DETECTOR_VERSION = 1;

/** Public data: the key only fixes the permutations, it hides nothing. */
const SEEDS = minHashSeeds("case-law-courtlistener-twins-v1");

export const TWIN_THRESHOLDS = {
  /** Shorter copy's shingles found in the longer one, across publishers. */
  containment: 0.9,
  /** Same publisher: only near-identical text can be a second cluster. */
  sameSourceContainment: 0.95,
  /**
   * Containment is judged on the Wilson lower bound of the MinHash Jaccard
   * estimate at this many standard errors, so sampling noise in 128 slots
   * cannot lift a pair of distinct opinions over the threshold.
   */
  containmentConfidenceZ: 2,
  /** Shorter over longer shingle count; below it the copies are not one text. */
  lengthRatio: 0.5,
  /** Per caption side: shared tokens over the smaller side's tokens. */
  nameOverlap: 0.6,
  /** Filing dates drift between publishers (rehearing, amendment, entry). */
  maxDateGapDays: 180,
  /** A page holding more clusters than this is an order list, not twins. */
  maxBlockSize: 400,
  /** CourtListener has at most a few copies of one decision. */
  maxGroupSize: 3,
  /** Copies whose text sizes are this close are ranked by publisher. */
  canonicalLengthTolerance: 0.1,
} as const;

export type TwinTextFingerprint =
  | { kind: "long"; signature: Uint32Array; shingleCount: number }
  /** Below the shingle minimum (orders): compared as folded text. */
  | { kind: "short"; folded: string };

export type TwinClusterInput = {
  clusterId: string;
  /** Court after predecessor mapping; twins never cross it. */
  courtFamily: string;
  caseName: string | null;
  /** `YYYY-MM-DD`. */
  dateFiled: string | null;
  /** CourtListener's cluster `source` code, e.g. "U", "R", "RU", "C". */
  publisherSource: string;
  /** Normalized reporter citations (the identifier column's key). */
  citationKeys: readonly string[];
  text: TwinTextFingerprint;
};

const TWIN_REFUSALS = [
  "court-differs",
  "name-absent",
  "name-differs",
  "date-absent",
  "date-gap",
  "same-source-date-differs",
  "mixed-length-class",
  "short-same-source",
  "short-name-differs",
  "short-text-differs",
  "lopsided-length",
  "distinct-text",
] as const;

type TwinRefusal = (typeof TWIN_REFUSALS)[number];

type TwinEvidence = {
  /** MinHash point estimate of the shorter copy's containment. */
  readonly containment: number | null;
  /** The bound the verdict used (see `containmentConfidenceZ`). */
  readonly containmentLowerBound: number | null;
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
  readonly refusedBlocks: readonly {
    courtFamily: string;
    citationKey: string;
    size: number;
  }[];
};

const WORD_RE = /[\p{L}\p{N}]+/gu;

const foldedWords = (text: string): string[] =>
  Array.from(foldSearchMatchText(text).matchAll(WORD_RE), ([word]) => word);

export const twinTextFingerprint = (text: string): TwinTextFingerprint => {
  const sketch = minHashSketch(text, SEEDS);
  return sketch === null
    ? { kind: "short", folded: foldedWords(text).join(" ") }
    : { kind: "long", ...sketch };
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
};

const captionTokens = (words: readonly string[]): Set<string> =>
  new Set(
    words
      .map((word) => NAME_ABBREVIATIONS.get(word) ?? word)
      .filter((word) => !NAME_NOISE.has(word) && !CAPTION_SIDES.has(word)),
  );

const captionOf = (name: string | null): Caption | null => {
  if (name === null) {
    return null;
  }
  const words = foldedWords(name);
  const tokens = captionTokens(words);
  if (tokens.size === 0) {
    return null;
  }
  const split = words.findIndex((word) => CAPTION_SIDES.has(word));
  if (split === -1) {
    return { sides: null, tokens };
  }
  const first = captionTokens(words.slice(0, split));
  const second = captionTokens(words.slice(split + 1));
  return {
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
};

const prepare = (input: TwinClusterInput): Prepared => {
  const { text } = input;
  if (
    text.kind === "long" &&
    (text.signature.length !== SIGNATURE_LENGTH ||
      !Number.isSafeInteger(text.shingleCount) ||
      text.shingleCount < 1)
  ) {
    panic(
      `Cluster ${input.clusterId} has a malformed text fingerprint; rebuild it with twinTextFingerprint`,
    );
  }
  return {
    caption: captionOf(input.caseName),
    day: calendarDay(input.dateFiled),
    input,
  };
};

const comparePrepared = (left: Prepared, right: Prepared): TwinPairVerdict => {
  const sameSource = sharesPublisher(
    left.input.publisherSource,
    right.input.publisherSource,
  );
  const base: TwinEvidence = {
    containment: null,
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
    return equal
      ? { evidence: base, kind: "twin" }
      : refuse("short-text-differs");
  }
  if (a.kind !== "long" || b.kind !== "long") {
    return refuse("mixed-length-class");
  }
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
  const required = sameSource
    ? TWIN_THRESHOLDS.sameSourceContainment
    : TWIN_THRESHOLDS.containment;
  if (!((measured.containmentLowerBound ?? 0) >= required)) {
    return refuse("distinct-text", measured);
  }
  return { evidence: measured, kind: "twin" };
};

/** The verdict for one candidate pair (the order of the two is irrelevant). */
export const compareTwinCandidates = (
  left: TwinClusterInput,
  right: TwinClusterInput,
): TwinPairVerdict => comparePrepared(prepare(left), prepare(right));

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

/**
 * Twin groups of one edition. Candidates are clusters of one court family
 * sharing a citation; a group is accepted only when every pair in it is a
 * twin, so A~B and B~C never merge an unrelated A and C. The result depends
 * only on the set of clusters, never on their order.
 */
export const detectCourtListenerTwins = (
  clusters: readonly TwinClusterInput[],
): TwinDetection => {
  const byId = new Map<string, Prepared>();
  for (const cluster of clusters) {
    if (byId.has(cluster.clusterId)) {
      panic(
        `Cluster ${cluster.clusterId} appears twice; pass each cluster once`,
      );
    }
    byId.set(cluster.clusterId, prepare(cluster));
  }
  const preparedOf = (id: string): Prepared =>
    byId.get(id) ?? panic(`Cluster ${id} is not in the edition`);
  const blocks = new Map<
    string,
    { courtFamily: string; citationKey: string; members: string[] }
  >();
  for (const cluster of clusters) {
    for (const citationKey of new Set(cluster.citationKeys)) {
      const key = `${cluster.courtFamily}\u0000${citationKey}`;
      const block = blocks.get(key) ?? {
        citationKey,
        courtFamily: cluster.courtFamily,
        members: [],
      };
      block.members.push(cluster.clusterId);
      blocks.set(key, block);
    }
  }
  const refusedBlocks: TwinDetection["refusedBlocks"][number][] = [];
  const refusedPairs: TwinDetection["refusedPairs"][number][] = [];
  const verdicts = new Map<string, TwinPairVerdict>();
  const neighbours = new Map<string, Set<string>>();
  const link = (from: string, to: string): void => {
    const set = neighbours.get(from) ?? new Set<string>();
    set.add(to);
    neighbours.set(from, set);
  };
  for (const { citationKey, courtFamily, members } of blocks.values()) {
    if (members.length < 2) {
      continue;
    }
    if (members.length > TWIN_THRESHOLDS.maxBlockSize) {
      refusedBlocks.push({ citationKey, courtFamily, size: members.length });
      continue;
    }
    for (let leftIndex = 0; leftIndex < members.length; leftIndex++) {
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
        if (verdicts.has(key)) {
          continue;
        }
        const verdict = comparePrepared(
          preparedOf(leftId),
          preparedOf(rightId),
        );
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
    for (let leftIndex = 0; leftIndex < ids.length; leftIndex++) {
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
          comparePrepared(preparedOf(left), preparedOf(right));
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
    refusedBlocks: refusedBlocks.toSorted(
      (left, right) =>
        compareCodeUnit(left.courtFamily, right.courtFamily) ||
        compareCodeUnit(left.citationKey, right.citationKey),
    ),
    refusedGroups,
    refusedPairs: refusedPairs.toSorted(
      (left, right) =>
        compareClusterIds(left.left, right.left) ||
        compareClusterIds(left.right, right.right),
    ),
  };
};
