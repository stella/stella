import type { OutlineItem } from "@stll/ui/outline-rail";

/** What the rail draws: its entries and the block each one points at. */
export type ReaderOutline = {
  anchorById: ReadonlyMap<string, string>;
  items: readonly OutlineItem[];
};

/** An outline whose entries are named by the blocks they point at. */
export const selfAnchoredOutline = (
  items: readonly OutlineItem[],
): ReaderOutline => ({
  anchorById: new Map(items.map(({ id }) => [id, id])),
  items,
});
