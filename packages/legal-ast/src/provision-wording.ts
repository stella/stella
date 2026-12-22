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

import { printedAnchor, resolveDocumentAnchor } from "./document-ast.js";
import type { AppliedAnchor, Block, HeadingBlock } from "./document-ast.js";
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

/**
 * The wording in force on `day`, by the dates the headings state and never by
 * the order they are printed in: the latest one begun by then, else the one
 * that ends soonest after it, else one that states no end, else the last to
 * have ended. A beginning whose date is unknown never counts as reached.
 * Before every wording begins, the first to begin.
 */
const wordingInForce = (
  { headings }: PrintedWordings,
  day: string,
): HeadingBlock => {
  // Sorting is stable: on one date the headings keep their printed order.
  const stating = (type: "from" | "until") =>
    headings
      .flatMap((heading) => {
        const { wording } = heading;
        return wording?.type === type && wording.date !== null
          ? [{ heading, date: wording.date }]
          : [];
      })
      .toSorted((left, right) => left.date.localeCompare(right.date));
  const from = stating("from");
  const until = stating("until");
  return (
    from.findLast(({ date }) => date <= day)?.heading ??
    until.find(({ date }) => date > day)?.heading ??
    headings.find(
      ({ wording }) =>
        wording === undefined ||
        (wording.type === "until" && wording.date === null),
    ) ??
    until.at(-1)?.heading ??
    from.at(0)?.heading ??
    headings[0] ??
    panic("A dated provision has no heading")
  );
};

const names = (
  { scheme }: StatuteBlocks<Block>,
  { heading, anchorId }: { heading: string; anchorId: string },
): boolean =>
  anchorId === heading ||
  anchorWithin(scheme, { ancestor: heading, anchor: anchorId });

/**
 * A reader of anchors for one statute on one day: the provision or
 * subdivision a number names, in the wording that applies then. A restatement
 * asked for by its own anchor (`arti_65~2`) stays itself, as does a number
 * the statute prints once.
 */
export const appliedAnchorsOn = (
  statute: StatuteBlocks<Block>,
  day: string,
): ((anchorId: string) => AppliedAnchor) => {
  const provisions = datedProvisions(statute).toSorted(
    (left, right) => right.number.length - left.number.length,
  );
  if (provisions.length === 0) {
    return printedAnchor;
  }
  return (requested) => {
    // A number may be stated without the container it is filed under.
    const anchorId =
      resolveDocumentAnchor(statute, printedAnchor(requested))?.anchorId ??
      requested;
    const provision = provisions.find(({ number }) =>
      names(statute, { heading: number, anchorId }),
    );
    return printedAnchor(
      provision === undefined
        ? anchorId
        : `${wordingInForce(provision, day).anchorId}${anchorId.slice(provision.number.length)}`,
    );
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
): ((anchorId: string) => AppliedAnchor) => {
  switch (choice.type) {
    case "on_day":
      return appliedAnchorsOn(statute, choice.day);
    case "printed": {
      const number = provisionNumberAnchor(statute, choice.anchorId);
      return (anchorId) =>
        printedAnchor(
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

type ProvisionOnDay = {
  anchorId: string;
  /** ISO day the provision is read for. */
  day: string;
};

/** One anchor on one day; see `appliedAnchorsOn`. */
export const appliedAnchor = (
  statute: StatuteBlocks<Block>,
  { anchorId, day }: ProvisionOnDay,
): AppliedAnchor => appliedAnchorsOn(statute, day)(anchorId);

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
