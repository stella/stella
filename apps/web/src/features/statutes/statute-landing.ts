import { statuteAnchorSchemeFor } from "@stll/api-contract/statute-anchor-schemes";
import {
  printedAnchor,
  resolveDocumentAnchor,
} from "@stll/legal-ast/document-ast";
import type { Block } from "@stll/legal-ast/document-ast";

import { versionAnchors } from "@/features/statutes/provision-reading";
import type { StatuteTextVersion } from "@/features/statutes/provision-reading";

export type StatuteLandingRequest = {
  /** The blocks on screen: the act's head, or all of it. */
  blocks: readonly Block[];
  /** Whether `blocks` is the whole act. */
  complete: boolean;
  /** The consolidation, whose publisher's grammar its anchors are in. */
  version: StatuteTextVersion;
  /** The outline entry the URL's jump names exactly, when one does. */
  exactJumpId: string | null;
  /** The URL's fragment, without its `#`; empty when it has none. */
  requestedAnchorId: string;
  /** The day the fragment's provision is read for; as printed when absent. */
  wordingDay: string | undefined;
  /** The provision designation the URL asked the reader to open at. */
  requestedJump: string | undefined;
  /**
   * Whether the browser could still land on the fragment itself: true while
   * the page's own first paint is on screen, false once text arrived later.
   */
  browserLands: boolean;
};

/**
 * Where a statute page lands, or that it must wait. A jump named in the URL
 * goes to its outline entry, and a fragment that names a provision by its
 * local id goes to the block the publisher namespaced it under; a fragment
 * that names a block exactly is the browser's to land on, unless the block
 * arrived after the page did. While only the act's head is on screen, a
 * target that is not in it may be in the rest, so the landing waits; so may
 * the wording a day reads, wherever the first one stands.
 *
 * `jumps` are taken in order; the last one is where the reader ends up.
 */
export type StatuteLanding =
  { type: "wait" } | { type: "land"; jumps: readonly string[] };

export const statuteLanding = ({
  blocks,
  complete,
  exactJumpId,
  requestedAnchorId,
  requestedJump,
  browserLands,
  version,
  wordingDay,
}: StatuteLandingRequest): StatuteLanding => {
  const rendered = new Set(blocks.map(({ anchorId }) => anchorId));
  const jumpTarget = requestedJump === undefined ? null : exactJumpId;
  const requested =
    wordingDay === undefined
      ? printedAnchor
      : versionAnchors({
          blocks,
          version,
          wording: { type: "on_day", day: wordingDay },
        });
  const hashTarget =
    requestedAnchorId === ""
      ? null
      : (resolveDocumentAnchor(
          { blocks, scheme: statuteAnchorSchemeFor(version.country) },
          requested(requestedAnchorId),
        )?.anchorId ?? null);
  const jumpMissing =
    requestedJump !== undefined &&
    (jumpTarget === null || !rendered.has(jumpTarget));
  const hashMissing =
    requestedAnchorId !== "" &&
    (hashTarget === null || (wordingDay !== undefined && !complete));

  if (!complete && (jumpMissing || hashMissing)) {
    return { type: "wait" };
  }

  const jumps: string[] = [];
  if (jumpTarget !== null && rendered.has(jumpTarget)) {
    jumps.push(jumpTarget);
  }
  if (
    hashTarget !== null &&
    (hashTarget !== requestedAnchorId || !browserLands)
  ) {
    jumps.push(hashTarget);
  }
  return { type: "land", jumps };
};
