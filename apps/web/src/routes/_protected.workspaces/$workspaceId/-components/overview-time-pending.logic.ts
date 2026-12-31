import type { QueryClient } from "@tanstack/react-query";

import { newestCachedData } from "@/components/pending-cache-reads.logic";
import { cachedRoleGrants } from "@/lib/organization/cached-permissions.logic";
import { workspacesNavigationRootKey } from "@/lib/workspaces/workspaces-list-keys.logic";
import type { OverviewTimeKind } from "@/routes/_protected.workspaces/$workspaceId/-components/overview-view.pending";

/**
 * Whose hours the overview will show, from what the cache already holds.
 * Like every read for a loading view it fetches nothing and fails closed.
 */
export const cachedOverviewTimeKind = (
  queryClient: QueryClient | null,
): OverviewTimeKind => {
  if (
    queryClient === null ||
    !cachedRoleGrants(queryClient, { timeEntry: ["read"] })
  ) {
    return "none";
  }
  const navigation = newestCachedData(
    queryClient,
    queryClient.getQueriesData<{ features?: { timeBilling?: boolean } }>({
      queryKey: workspacesNavigationRootKey(),
    }),
  );
  if (navigation?.features?.timeBilling !== true) {
    return "none";
  }
  return cachedRoleGrants(queryClient, { timeEntry: ["approve"] })
    ? "team"
    : "own";
};
