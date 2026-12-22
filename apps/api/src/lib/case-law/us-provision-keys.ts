/**
 * The provision keys of a United States decision, read from its text.
 *
 * A US citation prints its section's whole identity (`42 U.S.C. § 2000e-2(a)`),
 * so the text alone decides the keys: no loaded statute, no stored link and no
 * clock enters them. The same text under the same reader revision
 * (`US_CODE_READER_REVISION`), the same lists of the Code's sections
 * (`US_CODE_SECTION_LIST_DIGEST`) and of the regulations' dashed sections
 * (`US_REGULATION_PARTS`), and the same key builder
 * (`usKeyBuilderDigest`) gives the same keys.
 */

import { panic } from "better-result";

import {
  cfrAppendixAliasIdentities,
  cfrAppendixWorkIdentifier,
} from "@stll/legal-atlas/cfr-appendix";
import { locateCfrAppendices } from "@stll/legal-atlas/cfr-appendix-citations";
import {
  appendixRefOf,
  provisionRefOf,
  type SectionProvisionRef,
} from "@stll/legal-atlas/provision-key";
import {
  type LocatedUsCodeCitation,
  readUsCodeCitations,
  usCodeReference,
  usCodeWorkIdentifier,
} from "@stll/legal-atlas/us-code-citations";
import { sectionsOfRange } from "@stll/legal-atlas/us-code-section-list";
import { sha256Hex } from "@stll/sha256/bun";

import {
  PROVISION_KEY_MAX_BYTES,
  PROVISION_KEYS_MAX_COUNT,
  PROVISION_LINK_READ_MAX_ROWS,
  provisionKey,
  type ProvisionKeyLink,
  type ProvisionKeySet,
  provisionKeysOfLinks,
  wholeWorkTerm,
} from "@/api/lib/case-law/provision-keys";

/**
 * Distinct citations retained per decision, independently for sections and
 * appendices, before applying the shared passage limit.
 */
export const US_CITATIONS_MAX_DISTINCT = PROVISION_LINK_READ_MAX_ROWS;

/**
 * Most sections, both ends included, of a range whose sections each get a key.
 * A wider one (`29 U.S.C. §§ 1001-1461`) names an act rather than its
 * sections, and keeps the keys of its two ends.
 */
const US_RANGE_MAX_SECTIONS = 50;

/** Where a decision's distinct ranges of Code sections went. */
type UsRangeExpansion = {
  /** Ranges with a key for each section between their ends. */
  expandedRanges: number;
  /** Ranges too wide, or whose sections the list does not count. */
  endsOnlyRanges: number;
  /** Ranges left at their ends since all their keys would pass the bound. */
  skippedRanges: number;
};

/** A decision's keys, and what its text prints that gave none. */
export type UsProvisionKeys = ProvisionKeySet &
  UsRangeExpansion & {
    /** Citations printed after the last distinct one that fits the bound. */
    droppedCitations: number;
    /** Ranges read, of sections and of paragraphs, each time one is printed. */
    ranges: number;
    /** Citations with no section the reader can place or the key can name. */
    refused: number;
    /** Numbers and markers after a citation that nothing shows to belong to it. */
    unproven: number;
    /** Listed paths that could stand in two places. */
    undecided: number;
  };

type PrintedCitation = Pick<LocatedUsCodeCitation, "work"> & {
  path: readonly string[];
};

type SectionRange = { title: number; from: string; to: string };

/**
 * The provision a printed citation names, or null where none can be named. A
 * decision's keys and the key a search filters by are both minted here.
 */
export const usProvisionOf = ({
  work,
  path,
}: PrintedCitation): SectionProvisionRef | null => {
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
  /** The distinct ranges whose far end is among them. */
  readonly ranges = new Map<string, SectionRange>();
  readonly #keyed = new Set<string>();
  dropped = 0;
  refused = 0;

  add({
    work,
    path,
    rangeFrom,
  }: PrintedCitation & Pick<LocatedUsCodeCitation, "rangeFrom">): void {
    const printed = `${usCodeWorkIdentifier(work)}(${path.join(")(")}`;
    if (!this.#keyed.has(printed)) {
      this.#key({ work, path, printed });
    }
    if (
      rangeFrom !== undefined &&
      work.code === "usc" &&
      this.#keyed.has(printed)
    ) {
      this.ranges.set(`${rangeFrom} ${usCodeWorkIdentifier(work)}`, {
        title: work.title,
        from: rangeFrom,
        to: work.section,
      });
    }
  }

  #key({ work, path, printed }: PrintedCitation & { printed: string }): void {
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

type ExpandedKeys = ProvisionKeySet & UsRangeExpansion;

/**
 * The keys of the printed citations and, where they all fit, of each section
 * between the ends of a range. The printed ones come first: expanding either
 * adds to them or is left out whole, so no section of a range is kept at the
 * cost of a citation or of another range.
 */
const keysWithRanges = ({ links, ranges }: DistinctCitations): ExpandedKeys => {
  const printed = provisionKeysOfLinks(links);
  const keys = new Set(printed.keys);
  const between: ProvisionKeyLink[] = [];
  let expandedRanges = 0;
  let endsOnlyRanges = 0;
  for (const range of ranges.values()) {
    const run = sectionsOfRange({
      ...range,
      maxSections: US_RANGE_MAX_SECTIONS,
    });
    if (run.type !== "listed") {
      endsOnlyRanges += 1;
      continue;
    }
    expandedRanges += 1;
    // Past the bound nothing more is kept, and the ranges are only counted.
    for (const section of keys.size > PROVISION_KEYS_MAX_COUNT
      ? []
      : run.sections) {
      const provision =
        usProvisionOf({
          work: { code: "usc", title: range.title, section },
          path: [],
        }) ?? panic("A listed section names no provision");
      between.push(provision);
      keys.add(provisionKey(provision.workIdentifier, provision.anchor));
    }
  }
  return keys.size > PROVISION_KEYS_MAX_COUNT
    ? {
        ...printed,
        expandedRanges: 0,
        endsOnlyRanges,
        skippedRanges: expandedRanges,
      }
    : {
        ...provisionKeysOfLinks([...links, ...between]),
        expandedRanges,
        endsOnlyRanges,
        skippedRanges: 0,
      };
};

/** Mint the same bounded term for a cited appendix and a search for it. */
export const appendixTermOf = (workIdentifier: string) => {
  const provision = appendixRefOf(workIdentifier);
  if (provision === null) {
    return null;
  }
  const key = wholeWorkTerm(provision.workIdentifier);
  return key === null ? null : { provision, key };
};

/**
 * The texts are editions of one decision. Retain the section keys first,
 * then fill remaining slots with distinct appendices in reading order.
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
  // An appendix never displaces a section, a paragraph or a range interior.
  const sections = keysWithRanges(citations);
  const appendices = new Set<string>();
  let droppedCitations = citations.dropped;
  for (const text of texts) {
    for (const target of locateCfrAppendices(text)) {
      const identifier = cfrAppendixWorkIdentifier(target);
      if (appendices.size < US_CITATIONS_MAX_DISTINCT) {
        appendices.add(identifier);
      } else if (!appendices.has(identifier)) {
        droppedCitations += 1;
      }
    }
  }
  const retained: string[] = [];
  let dropped = sections.dropped;
  for (const identifier of appendices) {
    const term = appendixTermOf(identifier);
    if (term === null) {
      refused += 1;
    } else if (
      sections.keys.length + retained.length <
      PROVISION_KEYS_MAX_COUNT
    ) {
      retained.push(term.key);
    } else {
      dropped += 1;
    }
  }
  return {
    ...sections,
    keys:
      retained.length === 0
        ? sections.keys
        : [...sections.keys, ...retained].toSorted(),
    dropped,
    droppedCitations,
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
    appendices: [
      "See 12 C.F.R. pt. 1026, Supp. I, 42 U.S.C. § 1983 (10 CFR pt. 2, app. B).",
      "Appendix A to Chapter V, Title 31. 14 CFR pt. 91, SFAR No. 108.",
      "12 CFR §1026, Supp. I and the commentary. 12 CFR pt. 1026, Supp. I, the court held.",
      "12 CFR pt. 1026, Supp. I, Appendix A to Chapter V, Title 31.",
    ],
    appendixAtCapacity: ["12 CFR Supplement I to Part 1026.", ...sections],
    appendixWithRange: [
      "31 CFR ch. V, app. A.",
      ...sections.slice(0, PROVISION_KEYS_MAX_COUNT - 3),
      "42 U.S.C. §§ 1981-82.",
    ],
    paths: [
      "42 U.S.C. § 2000e-2(a)(1)(A)(iv)(II). 26 C.F.R. § 1.61-2(a)(4)(iii).",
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
    // The opening (a) counts toward the 64-path limit.
    longLists: [63, 64].map(
      (additional) => `42 U.S.C. § 1983(a)${", (b)(1)".repeat(additional)}.`,
    ),
    // Four sections; as many as are expanded and one more; an end not listed.
    ranges: [
      "42 U.S.C. §§ 1981-83. 28 U.S.C. §§ 1331-1400. 41 U.S.C. §§ 601-613.",
      "28 U.S.C. §§ 1331-1401.",
    ],
    // The keys of all the ranges together pass the bound.
    manyRanges: [
      [
        "10 U.S.C. §§ 801-806; 11 U.S.C. §§ 321-365; 15 U.S.C. §§ 1051-1096.",
        "17 U.S.C. §§ 101-122; 18 U.S.C. §§ 3121-3171; 26 U.S.C. §§ 1-25.",
        "28 U.S.C. §§ 1331-1400; 29 U.S.C. §§ 151-187; 35 U.S.C. §§ 1-111.",
        "42 U.S.C. §§ 1981-1988.",
      ].join(" "),
    ],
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
    JSON.stringify([
      cfrAppendixAliasIdentities(),
      Object.entries(builderSamples()).map(([name, texts]) => ({
        name,
        read: texts.map((text) => readUsCodeCitations(text)),
        built: usProvisionKeysOfTexts(texts),
      })),
    ]),
  );
  return builderDigest;
};

/** What a run's decisions gave, for its result rather than a line per decision. */
export type UsProvisionKeyCounts = UsRangeExpansion & {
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
  expandedRanges: 0,
  endsOnlyRanges: 0,
  skippedRanges: 0,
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
  counts.expandedRanges += read.expandedRanges;
  counts.endsOnlyRanges += read.endsOnlyRanges;
  counts.skippedRanges += read.skippedRanges;
  counts.refused += read.refused;
  counts.unproven += read.unproven;
  counts.undecided += read.undecided;
};
