import type { InvalidateOptions, QueryClient } from "@tanstack/react-query";

import {
  entitiesKeys,
  isEntityCollectionQueryKey,
} from "@/lib/workspaces/queries/entities.logic";

type InvalidateChangedEntitiesOptions = {
  queryClient: QueryClient;
  workspaceId: string;
  /**
   * The entities the write changed, created or deleted. A created entity needs
   * naming only when a detail of it may already be cached.
   */
  entityIds: readonly string[];
  options?: InvalidateOptions;
};

/**
 * Refresh a matter after a write to known entities: every query spanning many
 * entities (views, folders, counts, activity, any entity's similar documents)
 * and the changed entities' own queries (detail, versions, suggestions). The
 * other entities' own queries stay fresh: `entityReadKey` says which reads
 * under one entity hold nothing but its data.
 */
export const invalidateChangedEntities = async ({
  queryClient,
  workspaceId,
  entityIds,
  options,
}: InvalidateChangedEntitiesOptions): Promise<void> => {
  await Promise.all([
    queryClient.invalidateQueries(
      {
        queryKey: entitiesKeys.all(workspaceId),
        predicate: ({ queryKey }) => isEntityCollectionQueryKey(queryKey),
      },
      options,
    ),
    ...[...new Set(entityIds)].map(
      async (entityId) =>
        await queryClient.invalidateQueries(
          {
            queryKey: entitiesKeys.detail(workspaceId, entityId),
            // The rest is refreshed with the collections above.
            predicate: ({ queryKey }) => !isEntityCollectionQueryKey(queryKey),
          },
          options,
        ),
    ),
  ]);
};
