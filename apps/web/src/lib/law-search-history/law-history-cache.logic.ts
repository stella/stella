import type { QueryClient } from "@tanstack/react-query";

import { newestCachedData } from "@/components/pending-cache-reads.logic";

/** The first part of every law history key. */
export const LAW_HISTORY_KEY_ROOT = "law-search-history";
/** The part that names a list among an owner's history keys. */
export const LAW_HISTORY_LIST_KEY = "list";

/**
 * Whether the cache already holds something this reader searched or opened in
 * the jurisdiction, for a loading view: it decides the law home's columns.
 */
export const cachedLawHistoryExists = (
  queryClient: QueryClient,
  country: string,
): boolean => {
  const entries = newestCachedData(
    queryClient,
    queryClient.getQueriesData<readonly unknown[]>({
      predicate: ({ queryKey: [root, , kind, filter, listCountry] }) =>
        root === LAW_HISTORY_KEY_ROOT &&
        kind === LAW_HISTORY_LIST_KEY &&
        filter === "all" &&
        listCountry === country,
    }),
  );
  return entries !== undefined && entries.length > 0;
};
