/** What narrows a collection: the search box as typed, or null without one. */
export type CollectionSearchState = {
  readonly query: string;
};

/** Filters beyond the search, or null when the collection has none. */
export type CollectionFiltersState = {
  readonly active: boolean;
};

/**
 * Why a collection shows nothing. A search or a filter that removes every
 * record is a miss, never an empty collection: only `no-records` may show the
 * collection's first-use copy.
 */
export type CollectionEmptyReason<
  TSearch extends CollectionSearchState = CollectionSearchState,
  TFilters extends CollectionFiltersState = CollectionFiltersState,
> =
  | {
      readonly kind: "no-matches";
      readonly query: string;
      readonly search: TSearch;
    }
  | { readonly kind: "filtered"; readonly filters: TFilters }
  | { readonly kind: "no-records" };

export const collectionEmptyReason = <
  TSearch extends CollectionSearchState,
  TFilters extends CollectionFiltersState,
>(
  search: TSearch | null,
  filters: TFilters | null,
): CollectionEmptyReason<TSearch, TFilters> => {
  const query = search?.query.trim() ?? "";
  if (search !== null && query !== "") {
    return { kind: "no-matches", query, search };
  }
  if (filters?.active === true) {
    return { kind: "filtered", filters };
  }
  return { kind: "no-records" };
};
