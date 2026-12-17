/**
 * Where a decision's saved records sit, and how their anchors read there.
 *
 * An absorbed row keeps its id (`decision-absorption.ts`), so what users
 * saved on it (matter links, reader annotations, reader answers, a chat's
 * subject) still names that id. Nothing re-points the saved rows: the public
 * subject owner (`public-subject.ts`) reads which ids belong on a decision,
 * and these helpers place what was saved under each id on the decision.
 */
import { panic } from "better-result";

import type { Block } from "@stll/legal-ast/document-ast";

import type { SafeId } from "@/api/lib/branded-types";
import type { ResolvedDecisionId } from "@/api/lib/case-law/public-subject";

/** An id a saved record may name, and how its anchors read in the decision. */
export type SavedDecisionAddress = {
  id: SafeId<"caseLawDecision">;
  anchorPrefix: string;
};

/**
 * What is shown on one decision: the decision an address opens, and every id
 * whose saved records belong on it, the decision's own first.
 */
export type SavedDecisionAddresses = {
  decisionId: ResolvedDecisionId;
  addresses: readonly [SavedDecisionAddress, ...SavedDecisionAddress[]];
};

/** The ids of a set of addresses, for a membership predicate. */
export const savedAddressIds = ({
  addresses,
}: SavedDecisionAddresses): SafeId<"caseLawDecision">[] =>
  addresses.map(({ id }) => id);

/**
 * How a record saved under `storedId` reads on the decision: the anchor
 * prefix its id takes there. A record whose id is not among the addresses
 * cannot have been read for them.
 */
export const anchorPrefixFor = (
  { addresses }: SavedDecisionAddresses,
  storedId: string,
): string => {
  const normalized = storedId.toLowerCase();
  const address =
    addresses.find(({ id }) => id.toLowerCase() === normalized) ??
    panic("A saved record was read for addresses it is not among");
  return address.anchorPrefix;
};

/** Where a record saved through an address is stored, and its anchors there. */
type StoredMarkAddress<Id extends string> = {
  id: Id | SafeId<"caseLawDecision">;
  anchorOf: (anchor: string) => string;
};

/**
 * Where a record placed on the decision an address opened is stored. Through
 * an absorbed row's address it is stored under that row, in the row's own
 * numbering, when every anchor lies in the row's blocks: should the row be
 * released, what was saved
 * through it names it again. A record that reaches past the row's blocks,
 * or one made at the decision's own address, is stored under the decision.
 */
export const storedMarkAddress = <Id extends string>(
  openedThrough: SavedDecisionAddress | null,
  decisionId: Id,
  anchors: readonly string[],
): StoredMarkAddress<Id> =>
  openedThrough === null ||
  !anchors.every((anchor) => anchor.startsWith(openedThrough.anchorPrefix))
    ? { id: decisionId, anchorOf: (anchor) => anchor }
    : {
        id: openedThrough.id,
        anchorOf: (anchor) => anchor.slice(openedThrough.anchorPrefix.length),
      };

/**
 * The blocks of the decision an absorbed address opens, as the absorbed row
 * numbered them: a supplement's own blocks with its prefix taken off.
 */
export const blocksAsAbsorbedRow = (
  blocks: readonly Block[],
  anchorPrefix: string,
): readonly Block[] =>
  blocks
    .filter(({ anchorId }) => anchorId.startsWith(anchorPrefix))
    .map((block): Block => ({
      ...block,
      id: block.id.startsWith(anchorPrefix)
        ? block.id.slice(anchorPrefix.length)
        : block.id,
      anchorId: block.anchorId.slice(anchorPrefix.length),
    }));
