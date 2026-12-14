/**
 * The provision keys of a United States decision, read from its text.
 *
 * A US citation prints its section's whole identity (`42 U.S.C. § 2000e-2(a)`),
 * so the text alone decides the keys: no loaded statute, no stored link and no
 * clock enters them. The same text under the same reader revision
 * (`US_CODE_READER_REVISION`) and the same key builder (`usKeyBuilderDigest`)
 * gives the same keys.
 */

import type { ProvisionRef } from "@stll/api-contract/provision-key";
import {
  provisionRefOf,
  type SupportedProvisionJurisdiction,
} from "@stll/legal-atlas/provision-key";
import {
  readUsCodeCitations,
  usCodeReference,
  type UsCodeWork,
  usCodeWorkIdentifier,
} from "@stll/legal-atlas/us-code-citations";
import { sha256Hex } from "@stll/sha256/bun";

import {
  PROVISION_KEY_MAX_BYTES,
  PROVISION_KEYS_MAX_COUNT,
  PROVISION_LINK_READ_MAX_ROWS,
  type ProvisionKeyLink,
  type ProvisionKeySet,
  provisionKeysOfLinks,
} from "@/api/lib/case-law/provision-keys";

/**
 * Most distinct citations of one decision that become keys, the first ones
 * printed: as many as the links read for a decision whose links are stored. A
 * citation printed again costs a lookup; only a new one is parsed and held.
 */
export const US_CITATIONS_MAX_DISTINCT = PROVISION_LINK_READ_MAX_ROWS;

/** A decision's keys, and what its text prints that gave none. */
export type UsProvisionKeys = ProvisionKeySet & {
  /** Citations printed after the last distinct one that fits the bound. */
  droppedCitations: number;
  /** Ranges read; the sections between the two printed ends have no key. */
  ranges: number;
  /** Citations with no section the reader can place or the key can name. */
  refused: number;
  /** Numbers and markers after a citation that nothing shows to belong to it. */
  unproven: number;
  /** Listed paths that could stand in two places. */
  undecided: number;
};

type PrintedCitation = { work: UsCodeWork; path: readonly string[] };

/**
 * The provision a printed citation names, or null where none can be named. A
 * decision's keys and the key a search filters by are both minted here.
 */
export const usProvisionOf = ({
  work,
  path,
}: PrintedCitation): ProvisionRef<SupportedProvisionJurisdiction> | null => {
  // `et seq.` names the section it follows and no other.
  const reference = usCodeReference({ work, path, openEnded: false });
  if (reference === null) {
    return null;
  }
  const minted = provisionRefOf({
    jurisdiction: "USA",
    workIdentifier: usCodeWorkIdentifier(work),
    reference,
  });
  return minted.status === "resolved" ? minted.provision : null;
};

/**
 * The distinct citations of one decision that name a provision. One that names
 * none is counted and takes no room from those that do.
 */
class DistinctCitations {
  readonly links: ProvisionKeyLink[] = [];
  readonly #keyed = new Set<string>();
  dropped = 0;
  refused = 0;

  add({ work, path }: PrintedCitation): void {
    const printed = `${usCodeWorkIdentifier(work)}(${path.join(")(")}`;
    if (this.#keyed.has(printed)) {
      return;
    }
    if (this.#keyed.size >= US_CITATIONS_MAX_DISTINCT) {
      this.dropped += 1;
      return;
    }
    const provision = usProvisionOf({ work, path });
    if (provision === null) {
      this.refused += 1;
      return;
    }
    this.links.push(provision);
    this.#keyed.add(printed);
  }
}

/**
 * The keys of every section any of the texts cites. The texts are editions of
 * one decision: a section one of them cites is a section the decision cites.
 * Their order matters only past `US_CITATIONS_MAX_DISTINCT`, where the
 * citations of the earlier ones are the ones kept.
 */
export const usProvisionKeysOfTexts = (
  texts: readonly string[],
): UsProvisionKeys => {
  const citations = new DistinctCitations();
  let ranges = 0;
  let refused = 0;
  let unproven = 0;
  let undecided = 0;
  for (const text of texts) {
    const read = readUsCodeCitations(text);
    ranges += read.ranges;
    refused += read.refused;
    unproven += read.unproven;
    undecided += read.undecided;
    for (const citation of read.citations) {
      citations.add(citation);
    }
  }
  return {
    ...provisionKeysOfLinks(citations.links),
    droppedCitations: citations.dropped,
    ranges,
    refused: refused + citations.refused,
    unproven,
    undecided,
  };
};

const printedPath = (labels: readonly string[]): string =>
  labels.map((label) => `(${label})`).join("");

/**
 * Decisions whose keys show each choice on the way from a text to its keys,
 * apart from one another: a decision has one bound on its keys, so a sample
 * past it would hide what the others show.
 */
const builderSamples = (): Record<string, readonly string[]> => {
  const levels = Array.from(
    { length: Math.ceil(PROVISION_KEY_MAX_BYTES / 2) },
    () => "a",
  );
  const sections = Array.from(
    { length: US_CITATIONS_MAX_DISTINCT + 3 },
    // Counted down, so that the last one printed sorts first.
    (_, index) => `42 U.S.C. § ${String(9999 - index)}.`,
  );
  const half = US_CITATIONS_MAX_DISTINCT / 2;
  return {
    paths: [
      "42 U.S.C. § 2000e-2(a)(1)(A)(iv)(II). 26 C.F.R. § 1.401(k)-1(a)(4)(iii).",
    ],
    // One ends on keys of an even, one on keys of an odd number of bytes.
    longKeys: [
      `42 U.S.C. § 1983${printedPath(levels)}. 42 U.S.C. § 1983${printedPath(["aa", ...levels])}.`,
    ],
    manyKeys: [
      Array.from(
        { length: PROVISION_KEYS_MAX_COUNT },
        (_, index) => `42 U.S.C. § ${String(3000 + index)}(b).`,
      ).join(" "),
    ],
    // Printed again before the bound is reached and after it.
    manyCitations: [
      [
        ...sections.slice(0, half),
        ...sections.slice(0, half),
        ...sections.slice(half),
        ...sections.slice(0, half),
      ].join(" "),
    ],
    longLists: [64, 65].map(
      (paths) => `42 U.S.C. § 1983(a)${", (b)(1)".repeat(paths - 1)}.`,
    ),
    editions: ["42 U.S.C. § 1983(a).", "42 U.S.C. §§ 1983(a), 1985(3)."],
    // What the reader takes for a citation, and what it leaves open.
    forms: [
      "42 U.S.C. §§ 1981-1983, 1985 and 1988; 28 U.S.C. 1331 et seq.",
      "Section 1915A of title 28, United States Code; Treas. Reg. § 1.61-1.",
      "42 U.S.C. § 1396a(a)(1)(A)(i), (ii), and (b)(2), 100 Stat. 1234.",
      "42 U.S.C. § 1396a(a)(1)(A)(iv) and (v). 26 U.S.C. § 9800a-1-2.",
      "42 U.S.C. § 1396a(a)(1)(A)(iv), (v), and (w); 42 U.S.C. § 1983 and 1985.",
      "12 C.F.R. § 1026.18(a)(1)(i)(A)(2), (3), and (4)(i)(B); 12 C.F.R. pt. 7.",
      "21 U.S.C. § 841(a)(l), (b)(l)(A), (k) and (l); section 636(b)(l) of title 28, United States Code.",
      "18 U.S.C. §§ 371, 1956, 20-cv-1234. FAR 52.212-5. 28 U.S.C. 2018 ed.",
      "28 U.S.C. §§ 1331-32, 1441 to 46; 28 U.S.C. § 2201-02; 22 U.S.C. §§ 2291-4, 2291-5.",
      "28 U.S.C. §§ 1915-15a; 42 U.S.C. §§ 1981(a)-83(b), § 5714-21; 42 U.S.C. § 2000e — 5(f)(1).",
    ],
  };
};

let builderDigest: string | undefined;

/**
 * What the reader and the builder make of fixed samples. The index contract of
 * a group whose keys are read from the text carries it, so keys built two ways
 * never share an index; being derived from their own output, it cannot be left
 * behind by a change to them.
 */
export const usKeyBuilderDigest = (): string => {
  builderDigest ??= sha256Hex(
    JSON.stringify(
      Object.entries(builderSamples()).map(([name, texts]) => ({
        name,
        read: texts.map(readUsCodeCitations),
        built: usProvisionKeysOfTexts(texts),
      })),
    ),
  );
  return builderDigest;
};

/** What a run's decisions gave, for its result rather than a line per decision. */
export type UsProvisionKeyCounts = {
  /** Decisions whose text was read. */
  decisions: number;
  keys: number;
  /** Decisions that cite more than their passages may carry, and by how much. */
  cappedDecisions: number;
  droppedKeys: number;
  droppedCitations: number;
  ranges: number;
  refused: number;
  unproven: number;
  undecided: number;
};

export const emptyUsProvisionKeyCounts = (): UsProvisionKeyCounts => ({
  decisions: 0,
  keys: 0,
  cappedDecisions: 0,
  droppedKeys: 0,
  droppedCitations: 0,
  ranges: 0,
  refused: 0,
  unproven: 0,
  undecided: 0,
});

/** Adds one decision; null is a decision whose text is not read for keys. */
export const countUsProvisionKeys = (
  counts: UsProvisionKeyCounts,
  read: UsProvisionKeys | null,
): void => {
  if (read === null) {
    return;
  }
  counts.decisions += 1;
  counts.keys += read.keys.length;
  counts.cappedDecisions +=
    read.dropped > 0 || read.droppedCitations > 0 ? 1 : 0;
  counts.droppedKeys += read.dropped;
  counts.droppedCitations += read.droppedCitations;
  counts.ranges += read.ranges;
  counts.refused += read.refused;
  counts.unproven += read.unproven;
  counts.undecided += read.undecided;
};
