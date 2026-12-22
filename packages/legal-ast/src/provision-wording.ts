/**
 * Which of a provision's printed wordings a day reads.
 *
 * A consolidation can print one provision twice: the wording that applies
 * until an enacted change takes effect, and the wording from then on, filed as
 * a restatement (`arti_65`, `arti_65~2`). A citation names the number alone,
 * so the day it is read for decides which of the two it opens.
 */

import type { Block, HeadingBlock } from "./document-ast.js";
import { anchorWithin } from "./statute-anchor-scheme.js";
import type { StatuteBlocks } from "./statute-anchor-scheme.js";

type WordingOnDay = {
  anchorId: string;
  /** ISO day the provision is read for. */
  day: string;
};

const begunBy = ({ wording }: HeadingBlock, day: string): boolean =>
  wording?.type === "from" && wording.date !== null && wording.date <= day;

/**
 * The anchor of the wording that applies on `day`, for the provision or
 * subdivision `anchorId` names. The anchor itself unless a restatement has
 * taken over by then: a wording whose date is unknown never does.
 */
export const anchorOfWordingOn = (
  { blocks, scheme }: StatuteBlocks<Block>,
  { anchorId, day }: WordingOnDay,
): string => {
  if (scheme.type !== "listed" || scheme.restatementSuffix === null) {
    return anchorId;
  }
  const suffix = scheme.restatementSuffix;
  const restated = (block: Block): string | null => {
    if (block.type !== "heading" || !begunBy(block, day)) {
      return null;
    }
    const provision = block.anchorId.replace(suffix, "");
    return provision !== block.anchorId &&
      (anchorId === provision ||
        anchorWithin(scheme, { ancestor: provision, anchor: anchorId }))
      ? provision
      : null;
  };
  const current = blocks.findLast((block) => restated(block) !== null);
  const provision = current === undefined ? null : restated(current);
  return current === undefined || provision === null
    ? anchorId
    : `${current.anchorId}${anchorId.slice(provision.length)}`;
};
