import { and, eq, inArray } from "drizzle-orm";

import { LIBRARY_USAGE_WEEKS, libraryUsageItems } from "@/api/db/schema";
import type { LibraryUsageItemKind } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";

/**
 * A library item's use whatever its age, as far as the recount has counted
 * it: how often, and when last.
 */
type LibraryItemAllTimeUsage = {
  uses: number;
  lastUsedAt: Date | null;
};

/**
 * A library item's use over the last ninety days: how often, by how many
 * people, and per week (oldest week first), beside its use whatever the
 * age. Counts only: who used an item never leaves the database.
 */
type LibraryItemUsage = {
  uses: number;
  people: number;
  weekly: number[];
  allTime: LibraryItemAllTimeUsage;
};

/** An item no one has used. */
const unusedLibraryItem = (): LibraryItemUsage => ({
  uses: 0,
  people: 0,
  weekly: Array.from({ length: LIBRARY_USAGE_WEEKS }, () => 0),
  allTime: { uses: 0, lastUsedAt: null },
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
      allTimeUses: libraryUsageItems.allTimeUses,
      lastUsedAt: libraryUsageItems.lastUsedAt,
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
    rows.map(
      ({
        itemId,
        allTimeUses,
        lastUsedAt,
        ...usage
      }): readonly [string, LibraryItemUsage] => [
        itemId,
        {
          ...usage,
          allTime: { uses: allTimeUses, lastUsedAt },
        },
      ],
    ),
  );
  return (itemId) => byItem.get(itemId) ?? unusedLibraryItem();
};
