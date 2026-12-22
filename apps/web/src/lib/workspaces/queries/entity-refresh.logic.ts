import type { InvalidateOptions, QueryClient } from "@tanstack/react-query";

import {
  entitiesKeys,
  isEntityCollectionQueryKey,
} from "@/lib/workspaces/queries/entities.logic";

type InvalidateEveryEntityOptions = {
  queryClient: QueryClient;
  workspaceId: string;
};

/**
 * Refresh every entity of a matter, each cached detail included. Only for a
 * change that reaches all of them, such as a finished run over the matter's
 * columns, or one whose entities this browser cannot learn. A change to known
 * entities uses `invalidateChangedEntities`.
 */
export const invalidateEveryEntity = async ({
  queryClient,
  workspaceId,
}: InvalidateEveryEntityOptions): Promise<void> =>
  await queryClient.invalidateQueries({
    queryKey: entitiesKeys.all(workspaceId),
  });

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
