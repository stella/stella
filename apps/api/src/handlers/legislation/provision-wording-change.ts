import { panic } from "better-result";

import { compareCodeUnit } from "@stll/collation";
import type { ProvisionAbsence } from "@stll/legal-ast/provision-preview";
import { normalizeUnicode } from "@stll/text-normalize";

import { gapsTouching } from "@/api/handlers/legislation/provision-text";
import type { ProvisionReading } from "@/api/handlers/legislation/provision-text";

/**
 * How one consolidation's wording of a provision relates to the wording in
 * the consolidation of the act just before it:
 *
 * - `changed`: that consolidation carries the provision in other words.
 * - `unchanged`: it carries the same words; the act was consolidated again
 *   for a change elsewhere.
 * - `added`: it does not carry the provision, so this one brought it in
 *   (`provisionAbsence` says it is absent, not only that it is not printed).
 * - `earliest`: there is no older consolidation on record, so nothing says
 *   whether this wording is new.
 * - `unknown`: the older consolidation could not be read, or words are missing
 *   from one of the two or from a part around it (`compareMarkedWordings`), so
 *   nothing is claimed either way.
 */
export const PROVISION_WORDING_CHANGES = [
  "changed",
  "unchanged",
  "added",
  "earliest",
  "unknown",
] as const;

export type ProvisionWordingChange = (typeof PROVISION_WORDING_CHANGES)[number];

/** One consolidation of the act, as a walk over its versions reads it. */
export type VersionProvisionReading =
  | { type: "found"; reading: ProvisionReading }
  /** The consolidation is readable and prints no such anchor. */
  | ProvisionAbsence
  /** The consolidation's structure could not be read at all. */
  | { type: "unavailable" };

// Every Unicode space, including the no-break spaces typeset after Czech and
// Slovak one-letter prepositions, and line breaks between blocks.
const WHITESPACE_RUN = /\s+/gu;

/**
 * The provision's wording as it is compared across consolidations: canonical
 * Unicode composition, every run of whitespace one space, no edge spaces.
 * Consolidations of one act are typeset independently, so line breaks and
 * the kind of space between words vary where the wording does not. Any
 * other character is kept, so a changed letter, digit or punctuation mark
 * always reads as a change. Never used for display: the text a reader sees
 * is the publisher's own.
 */
export const normalizeProvisionWording = (text: string): string =>
  normalizeUnicode(text, "NFC").replaceAll(WHITESPACE_RUN, " ").trim();

/**
 * The comparison key of a reading: its own text and the governing wording
 * around a subdivision, since a lead-in that changed changes what the
 * subdivision says even when its own words did not.
 */
const wordingKey = (reading: ProvisionReading): string =>
  JSON.stringify([
    normalizeProvisionWording(reading.body.text),
    reading.governing.map((wording) => [
      wording.position,
      normalizeProvisionWording(wording.body.text),
    ]),
    reading.governingTruncated,
  ]);

type MarkedWordings = {
  /** Whether the texts, their marks included, are the same. */
  same: boolean;
  /**
   * What each mark of the older and of the newer wording says: its kind, or
   * the marker a stored text keeps for it.
   */
  gaps: { older: readonly string[]; newer: readonly string[] };
};

const sameMarks = (
  older: readonly string[],
  newer: readonly string[],
): boolean => {
  const sorted = newer.toSorted(compareCodeUnit);
  return (
    older.length === newer.length &&
    older
      .toSorted(compareCodeUnit)
      .every((mark, index) => mark === sorted[index])
  );
};

/**
 * What two texts say about each other's wording when words may be missing
 * from them. Two texts with the same marks may hide different words behind
 * them, so equal texts then settle nothing; one text may print the words the
 * other lacks, so a difference settles nothing when the marks differ: one
 * missing word is not most of an act. Printed words that differ around the
 * same marks are a change.
 */
export const compareMarkedWordings = ({
  gaps,
  same,
}: MarkedWordings): "changed" | "unchanged" | "unknown" => {
  if (!sameMarks(gaps.older, gaps.newer)) {
    return "unknown";
  }
  if (!same) {
    return "changed";
  }
  return gaps.newer.length === 0 ? "unchanged" : "unknown";
};

/** Whether two readings say the same thing; see `normalizeProvisionWording`. */
export const sameProvisionWording = (
  newer: ProvisionReading,
  older: ProvisionReading,
): boolean => wordingKey(newer) === wordingKey(older);

/**
 * How a found wording relates to the consolidation just before it. `older` is
 * undefined only when no older consolidation of the act exists.
 */
export const provisionWordingChange = (
  reading: ProvisionReading,
  older: VersionProvisionReading | undefined,
): ProvisionWordingChange => {
  if (older === undefined) {
    return "earliest";
  }
  switch (older.type) {
    case "absent":
      return "added";
    case "unknown":
    case "unavailable":
      return "unknown";
    case "found":
      return compareMarkedWordings({
        same: sameProvisionWording(reading, older.reading),
        gaps: {
          older: gapsTouching(older.reading).map(({ kind }) => kind),
          newer: gapsTouching(reading).map(({ kind }) => kind),
        },
      });
    default: {
      return panic("Unhandled provision reading", older satisfies never);
    }
  }
};
