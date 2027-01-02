import type { QueryClient } from "@tanstack/react-query";

import { ENTITIES_PER_WORKSPACE_MAX } from "@stll/api-contract";

import { newestCachedData } from "@/components/pending-cache-reads.logic";
import { entitySummariesCountKey } from "@/lib/workspaces/queries/entity-keys.logic";

export const isEntitiesCountAtLimit = (count: number): boolean =>
  count >= ENTITIES_PER_WORKSPACE_MAX;

/**
 * Whether the matter is known to be full, for a loading view: a count that is
 * not cached yet leaves the add actions in place, as `useEntitiesCountLimit`
 * does.
 */
export const isCachedEntitiesCountAtLimit = (
  queryClient: QueryClient,
  workspaceId: string,
): boolean => {
  const count = newestCachedData(
    queryClient,
    queryClient.getQueriesData<number>({
      exact: true,
      queryKey: entitySummariesCountKey(workspaceId),
    }),
  );
  return count !== undefined && isEntitiesCountAtLimit(count);
};
