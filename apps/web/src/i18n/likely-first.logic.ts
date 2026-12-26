import { rankBySearchQuery } from "@/i18n/search-rank.logic";

export type LikelyFirstOptions<T> = {
  /** Everything that can be picked; the order decides between equal matches. */
  items: readonly T[];
  keyOf: (item: T) => string;
  /** The keys a person is likely to pick, likeliest first. What is picked
   *  already belongs at their head. */
  likely: readonly string[];
  query: string;
  /** The texts an item is found by, the most telling first. */
  fields: (item: T) => readonly string[];
};

/**
 * What a list of countries, languages or time zones shows: before a search the
 * few a person is likely to pick, and never the whole alphabet; in a search
 * every match, the best first. Pair it with `SearchFindsRest`, which says that
 * the rest is there.
 */
export const likelyFirst = <T>({
  fields,
  items,
  keyOf,
  likely,
  query,
}: LikelyFirstOptions<T>): T[] => {
  if (query.trim() !== "") {
    return rankBySearchQuery({ items, query, fields });
  }
  const byKey = new Map(items.map((item) => [keyOf(item), item]));
  return [...new Set(likely)].flatMap((key) => {
    const item = byKey.get(key);
    return item === undefined ? [] : [item];
  });
};
