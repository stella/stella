import { and, eq, inArray } from "drizzle-orm";

import { LIBRARY_USAGE_WEEKS, libraryUsageItems } from "@/api/db/schema";
import type { LibraryUsageItemKind } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";

/**
 * A library item's use over the last ninety days: how often, by how many
 * people, and per week (oldest week first). Counts only: who used an item
 * never leaves the database.
 */
export type LibraryItemUsage = {
  uses: number;
  people: number;
  weekly: number[];
};

/** An item no one has used in the window. */
const unusedLibraryItem = (): LibraryItemUsage => ({
  uses: 0,
  people: 0,
  weekly: Array.from({ length: LIBRARY_USAGE_WEEKS }, () => 0),
});

type ReadLibraryUsageOptions = {
  organizationId: SafeId<"organization">;
  kind: LibraryUsageItemKind;
  /** The items of one page; the built-in style is
   *  `BUILT_IN_STYLE_USAGE_ITEM_ID`. */
  itemIds: readonly string[];
};

/** Each item's usage, zeros for an item without a counted use. */
type LibraryUsageLookup = (itemId: string) => LibraryItemUsage;

/**
 * The usage of one page of a library list, in one statement whatever the
 * page holds. Runs in the list's own request transaction, so the list's
 * visibility filter has already chosen the ids and row security keeps the
 * read inside the caller's organization.
 */
export const readLibraryUsage = async (
  tx: Transaction,
  { organizationId, kind, itemIds }: ReadLibraryUsageOptions,
): Promise<LibraryUsageLookup> => {
  if (itemIds.length === 0) {
    return unusedLibraryItem;
  }
  const rows = await tx
    .select({
      itemId: libraryUsageItems.itemId,
      uses: libraryUsageItems.uses90d,
      people: libraryUsageItems.people90d,
      weekly: libraryUsageItems.weeklyUses,
    })
    .from(libraryUsageItems)
    .where(
      and(
        eq(libraryUsageItems.organizationId, organizationId),
        eq(libraryUsageItems.itemKind, kind),
        inArray(libraryUsageItems.itemId, [...itemIds]),
      ),
    );
  const byItem = new Map(
    rows.map(({ itemId, ...usage }) => [itemId, usage] as const),
  );
  return (itemId) => byItem.get(itemId) ?? unusedLibraryItem();
};
