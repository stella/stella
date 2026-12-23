/**
 * Which of a provision's printed wordings a day reads.
 *
 * A consolidation can print one provision several times: the wording that
 * applies until an enacted change takes effect, and the wording from then on,
 * filed as restatements of one number (`arti_65`, `arti_65~2`), in whichever
 * order the publisher prints them. A citation names the number alone, so the
 * day it is read for decides which of them it opens.
 */

import { panic } from "better-result";

import { settledAnchor } from "./applied-anchor.js";
import type { AppliedAnchor } from "./applied-anchor.js";
import { resolveDocumentAnchor } from "./document-ast.js";
import type { Block, HeadingBlock, ProvisionWording } from "./document-ast.js";
import { anchorWithin } from "./statute-anchor-scheme.js";
import type { StatuteBlocks } from "./statute-anchor-scheme.js";

/** Which wording of a provision's number a reader is shown. */
export type ProvisionWordingChoice =
  | {
      type: "on_day";
      /** ISO day the provision is read for. */
      day: string;
    }
  | {
      type: "printed";
      /** The heading whose wording was picked, as the document prints it. */
      anchorId: string;
    };

/** Why the dates a provision's wordings state settle on none for a day. */
export const WORDING_UNDETERMINED_REASONS = [
  "before_first_wording",
  "after_last_wording",
  "wording_gap",
  "wording_overlap",
  "wording_date_unknown",
] as const;

export type WordingUndeterminedReason =
  (typeof WORDING_UNDETERMINED_REASONS)[number];

/** One wording a statute prints, with the date it states for itself. */
export type PrintedWording = {
  /** What was asked for, as this wording prints it. */
  anchorId: AppliedAnchor;
  /** Null where the statute states no date for it. */
  wording: ProvisionWording | null;
};

/** What a provision's number, or a subdivision of it, names on a day. */
export type AnchorOnDay =
  | {
      type: "applied";
      anchorId: AppliedAnchor;
      /** Null for a provision the statute does not print in dated wordings. */
      wording: ProvisionWording | null;
    }
  | {
      type: "undetermined";
      reason: WordingUndeterminedReason;
      /** Every wording the statute prints, in its order; never empty. */
      printed: readonly [PrintedWording, ...PrintedWording[]];
    };

/** Settles an anchor as asked for on what the statute prints. */
export type AnchorReader = (anchorId: string) => AnchorOnDay;

/** The anchor of a block in hand, exactly as the document prints it. */
export const printedAnchor = ({ anchorId }: Block): AppliedAnchor =>
  settledAnchor(anchorId);

/** What a settled anchor stands for: one wording, or each one printed. */
export const printedWordings = (
  read: AnchorOnDay,
): readonly PrintedWording[] =>
  read.type === "applied"
    ? [{ anchorId: read.anchorId, wording: read.wording }]
    : read.printed;

/** The anchors of `printedWordings`. */
export const anchorsRead = (read: AnchorOnDay): readonly AppliedAnchor[] =>
  printedWordings(read).map(({ anchorId }) => anchorId);

/** One provision's number, with every heading that prints it. */
type PrintedWordings = {
  number: string;
  headings: readonly HeadingBlock[];
};

/** The provisions a statute prints in dated wordings, by their number. */
const datedProvisions = ({
  blocks,
  scheme,
}: StatuteBlocks<Block>): PrintedWordings[] => {
  if (scheme.type !== "listed" || scheme.restatementSuffix === null) {
    return [];
  }
  const suffix = scheme.restatementSuffix;
  const numberOf = ({ anchorId }: HeadingBlock) => anchorId.replace(suffix, "");
  const headings = blocks.filter((block) => block.type === "heading");
  const dated = new Set(
    headings
      .filter(({ wording }) => wording !== undefined)
      .map((heading) => numberOf(heading)),
  );
  return dated.size === 0
    ? []
    : [
        ...Map.groupBy(
          headings.filter((heading) => dated.has(numberOf(heading))),
          numberOf,
        ),
      ].map(([number, printed]) => ({ number, headings: printed }));
};

const datedAt = <T extends { date: string }>(
  dated: readonly T[],
  date: string | undefined,
): T[] => dated.filter((candidate) => candidate.date === date);

type WordingInForce =
  | { type: "applied"; heading: HeadingBlock }
  | { type: "undetermined"; reason: WordingUndeterminedReason };

const undetermined = (reason: WordingUndeterminedReason): WordingInForce => ({
  type: "undetermined",
  reason,
});

/**
 * The wording in force on `day`, by the dates the headings state and never by
 * the order they are printed in. The latest beginning reached by then
 * supersedes the earlier ones; where none is reached, the wording that ends
 * soonest after the day. Anything else the dates leave open is an answer of
 * its own: two wordings that both claim the day (one still running, or two of
 * the same date), a change whose date is not stated, and a day no wording
 * claims.
 */
const wordingInForce = (
  { headings }: PrintedWordings,
  day: string,
): WordingInForce => {
  const stating = (type: "from" | "until") =>
    headings.flatMap((heading) => {
      const { wording } = heading;
      return wording?.type === type && wording.date !== null
        ? [{ heading, date: wording.date }]
        : [];
    });
  if (headings.some(({ wording }) => wording?.date === null)) {
    // The wording without its date may be the one that covers the day.
    return undetermined("wording_date_unknown");
  }
  const from = stating("from");
  const until = stating("until");
  const begun = from.filter(({ date }) => date <= day);
  const running = until.filter(({ date }) => date > day);
  if (begun.length > 0 && running.length > 0) {
    return undetermined("wording_overlap");
  }
  const nearest =
    begun.length > 0
      ? datedAt(
          begun,
          begun
            .map(({ date }) => date)
            .toSorted()
            .at(-1),
        )
      : datedAt(
          running,
          running
            .map(({ date }) => date)
            .toSorted()
            .at(0),
        );
  const [only, another] = nearest;
  if (another !== undefined) {
    return undetermined("wording_overlap");
  }
  if (only !== undefined) {
    return { type: "applied", heading: only.heading };
  }
  if (from.length + until.length < headings.length) {
    return undetermined("wording_date_unknown");
  }
  if (until.length === 0) {
    return undetermined("before_first_wording");
  }
  return undetermined(from.length === 0 ? "after_last_wording" : "wording_gap");
};

const names = (
  { scheme }: StatuteBlocks<Block>,
  { heading, anchorId }: { heading: string; anchorId: string },
): boolean =>
  anchorId === heading ||
  anchorWithin(scheme, { ancestor: heading, anchor: anchorId });

const undatedAnchor: AnchorReader = (anchorId) => ({
  type: "applied",
  anchorId: settledAnchor(anchorId),
  wording: null,
});

/**
 * A reader of anchors for one statute on one day: the provision or
 * subdivision a number names, in the wording that applies then. A restatement
 * asked for by its own anchor (`arti_65~2`) stays itself, as does a number
 * the statute prints once and without a date.
 */
export const appliedAnchorsOn = (
  statute: StatuteBlocks<Block>,
  day: string,
): AnchorReader => {
  const provisions = datedProvisions(statute).toSorted(
    (left, right) => right.number.length - left.number.length,
  );
  if (provisions.length === 0) {
    return undatedAnchor;
  }
  return (requested) => {
    // A number may be stated without the container it is filed under.
    const anchorId =
      resolveDocumentAnchor(statute, settledAnchor(requested))?.anchorId ??
      requested;
    const provision = provisions.find(({ number }) =>
      names(statute, { heading: number, anchorId }),
    );
    if (provision === undefined) {
      return undatedAnchor(anchorId);
    }
    const inWording = ({ anchorId: heading, wording }: HeadingBlock) => ({
      anchorId: settledAnchor(
        `${heading}${anchorId.slice(provision.number.length)}`,
      ),
      wording: wording ?? null,
    });
    const inForce = wordingInForce(provision, day);
    switch (inForce.type) {
      case "applied":
        return { type: "applied", ...inWording(inForce.heading) };
      case "undetermined": {
        const [first, ...others] = provision.headings;
        return {
          type: "undetermined",
          reason: inForce.reason,
          printed: [
            inWording(first ?? panic("A dated provision has no heading")),
            ...others.map(inWording),
          ],
        };
      }
      default:
        inForce satisfies never;
        return panic("Unhandled wording in force");
    }
  };
};

/**
 * A reader of anchors for one statute in the wording a reader is shown: the
 * one a day reads, or the one picked off the page. An anchor of another
 * provision is not exchanged.
 */
export const chosenAnchors = (
  statute: StatuteBlocks<Block>,
  choice: ProvisionWordingChoice,
): AnchorReader => {
  switch (choice.type) {
    case "on_day":
      return appliedAnchorsOn(statute, choice.day);
    case "printed": {
      const number = provisionNumberAnchor(statute, choice.anchorId);
      return (anchorId) =>
        undatedAnchor(
          names(statute, { heading: number, anchorId })
            ? `${choice.anchorId}${anchorId.slice(number.length)}`
            : anchorId,
        );
    }
    default:
      choice satisfies never;
      return panic("Unhandled provision wording choice");
  }
};

export type ProvisionOnDay = {
  anchorId: string;
  /** ISO day the provision is read for. */
  day: string;
};

/** One anchor on one day; see `appliedAnchorsOn`. */
export const appliedAnchor = (
  statute: StatuteBlocks<Block>,
  { anchorId, day }: ProvisionOnDay,
): AnchorOnDay => appliedAnchorsOn(statute, day)(anchorId);

/**
 * The number a printed heading is cited and versioned by: a dated restatement
 * (`arti_65~2`) is filed under the number it restates.
 */
export const provisionNumberAnchor = (
  statute: StatuteBlocks<Block>,
  headingAnchorId: string,
): string =>
  datedProvisions(statute).find(({ headings }) =>
    headings.some(({ anchorId }) => anchorId === headingAnchorId),
  )?.number ?? headingAnchorId;
