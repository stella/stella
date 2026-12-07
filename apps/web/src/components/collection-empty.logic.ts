import { panic } from "better-result";

declare const searchQueryBrand: unique symbol;

/**
 * The query a collection is searched with: the search box's text with its
 * surrounding whitespace dropped, so a box holding only spaces is no search.
 * The same value goes to the request (or the local filter) and to
 * `CollectionEmpty`, so the empty state always describes the search that ran.
 */
export type SearchQuery = string & { readonly [searchQueryBrand]: true };

const isSearchQuery = (value: string): value is SearchQuery =>
  value === value.trim();

/** The one way to turn the search box's text into a `SearchQuery`. */
export const toSearchQuery = (typed: string): SearchQuery => {
  const trimmed = typed.trim();
  return isSearchQuery(trimmed)
    ? trimmed
    : panic("A trimmed query is always trimmed");
};

/** The query as a request parameter: absent while the search is empty. */
export const searchQueryParam = (
  query: SearchQuery,
): SearchQuery | undefined => (query === "" ? undefined : query);

/** What narrows a collection: its search, or null without one. */
export type CollectionSearchState = {
  readonly query: SearchQuery;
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
  if (search !== null && search.query !== "") {
    return { kind: "no-matches", query: search.query, search };
  }
  if (filters?.active === true) {
    return { kind: "filtered", filters };
  }
  return { kind: "no-records" };
};
