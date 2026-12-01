import { environmentManager, useQuery } from "@tanstack/react-query";
import type { FetchStatus, QueryClient } from "@tanstack/react-query";

import {
  decisionFacetsOptions,
  searchDescriptionOptions,
} from "@/features/case-law/queries/decisions";
import type { DecisionListFilters } from "@/features/case-law/queries/decisions";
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
  // In the browser only. A server render hands a query to the browser only
  // once it has settled while the page still streams, and nothing waits on
  // this one, so a description read on the server could be paid for there
  // and read again at hydration.
  if (filters.search === undefined || environmentManager.isServer()) {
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
