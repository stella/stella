import { useQuery } from "@tanstack/react-query";
import type { FetchStatus, QueryClient } from "@tanstack/react-query";
import { panic } from "better-result";

import {
  decisionFilterFacetsFromBrowse,
  orderCourtTiers,
  yearsNewestFirst,
} from "@/features/case-law/decision-filter-facets.logic";
import type { DecisionFilterFacets } from "@/features/case-law/decision-filter-facets.logic";
import {
  decisionFacetsOptions,
  searchDescriptionOptions,
} from "@/features/case-law/queries/decisions";
import type {
  CaseLawBrowseFacets,
  DecisionListFilters,
  SearchFacets,
} from "@/features/case-law/queries/decisions";
import { getAnalytics } from "@/lib/analytics/provider";
import { detached } from "@/lib/detached";
import { prefetchRouteQuery } from "@/lib/react-query";

type PrefetchDecisionFacetsAfterSearchOptions<T> = {
  country: string;
  queryClient: QueryClient;
  search: Promise<T>;
};

/** Facets use the same admission slot as search, but never hold up the route. */
export const prefetchDecisionFacetsAfterSearch = async <T>({
  country,
  queryClient,
  search,
}: PrefetchDecisionFacetsAfterSearchOptions<T>): Promise<T> =>
  await search.finally(() => {
    detached(
      prefetchRouteQuery(
        queryClient,
        decisionFacetsOptions(country),
        (error) => {
          getAnalytics().captureError(error, {
            fingerprintKey: "prefetchDecisionFacetsAfterSearch:failure",
            scope: {
              type: "handler",
              handlerId: "prefetchDecisionFacetsAfterSearch:failure",
            },
          });
        },
      ),
      "cases.facets-prefetch",
    );
  });

/**
 * Starts a search's description beside its pages, never after them: the
 * route awaits the rows alone, and the rail and the count fill in when this
 * answers. A browse listing describes nothing and asks nothing.
 */
export const prefetchSearchDescription = ({
  filters,
  queryClient,
}: {
  filters: DecisionListFilters;
  queryClient: QueryClient;
}): void => {
  if (filters.search === undefined) {
    return;
  }
  detached(
    prefetchRouteQuery(
      queryClient,
      searchDescriptionOptions(filters),
      (error) => {
        getAnalytics().captureError(error, {
          fingerprintKey: "prefetchSearchDescription:failure",
          scope: {
            type: "handler",
            handlerId: "prefetchSearchDescription:failure",
          },
        });
      },
    ),
    "cases.search-description-prefetch",
  );
};

type UseDecisionBrowseFacetsOptions = {
  country: string;
  searchFetched: boolean;
  searchFetchStatus: FetchStatus;
};

/** Background navigations also wait for their own result query to settle. */
export const useDecisionBrowseFacets = ({
  country,
  searchFetched,
  searchFetchStatus,
}: UseDecisionBrowseFacetsOptions) =>
  useQuery({
    ...decisionFacetsOptions(country),
    enabled: searchFetched && searchFetchStatus === "idle",
  });

/**
 * The one place the served facet shapes are read. Two endpoints answer with
 * facets — a search, which knows what its own result set holds, and the
 * corpus-wide browse listing, which knows what the jurisdiction holds — and
 * the filter popover draws one shape, so the difference is resolved here
 * rather than in the popover's branches.
 */
export const decisionFilterFacets = ({
  browse,
  search,
}: {
  browse: CaseLawBrowseFacets;
  /** Null while browsing, and for a search that describes nothing. */
  search: SearchFacets | null;
}): DecisionFilterFacets =>
  search === null
    ? decisionFilterFacetsFromBrowse(browse)
    : {
        courtTiers: orderCourtTiers(search.court),
        year: yearsNewestFirst(search.year),
        decisionType: search.decisionType,
        language: search.language,
        source: search.source,
      };

/**
 * What the filter rail can draw. A search's facets come from its own request
 * beside the page, so the rail has states the results do not: the counts are
 * still on their way, or they could not be read. Neither empties the rail: a
 * pending rail draws its sections with the values shimmering in, and an
 * unavailable one says so and offers to read them again.
 */
export type DecisionFilterRail =
  | { type: "ready"; facets: DecisionFilterFacets }
  | { type: "pending" }
  | { type: "unavailable"; onRetry: () => void };

/** How far a search's description has come, as the rail reads it. */
export type SearchDescriptionState =
  /** No search: the rail draws what the jurisdiction holds. */
  | { type: "browsing" }
  | { type: "pending" }
  /** Null when the search describes nothing (a filter the counts cannot take). */
  | { type: "answered"; facets: SearchFacets | null }
  | { type: "failed"; onRetry: () => void };

export const decisionFilterRail = ({
  browse,
  description,
}: {
  browse: CaseLawBrowseFacets;
  description: SearchDescriptionState;
}): DecisionFilterRail => {
  switch (description.type) {
    case "browsing":
      return {
        type: "ready",
        facets: decisionFilterFacets({ browse, search: null }),
      };
    case "answered":
      return {
        type: "ready",
        facets: decisionFilterFacets({ browse, search: description.facets }),
      };
    case "pending":
      return { type: "pending" };
    case "failed":
      return { type: "unavailable", onRetry: description.onRetry };
    default:
      description satisfies never;
      return panic("Unhandled search description state");
  }
};
