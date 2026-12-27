import {
  entitiesKeys,
  isEntityCollectionQueryKey,
} from "../../apps/web/src/lib/workspaces/queries/entities.logic";

export const useBoundedEntityMutation = () => {
  useMutation({
    onSuccess: () =>
      queryClient.invalidateQueries({
        queryKey: entitiesKeys.detail(workspaceId, entityId),
      }),
  });
};

export const invalidateEveryEntityQuery = () =>
  // oxlint-disable-next-line query-invalidation-scope/query-invalidation-scope
  queryClient.invalidateQueries({ queryKey: entitiesKeys.all(workspaceId) });

export const invalidateEntityCollections = () =>
  // expect-clean: query-invalidation-scope/query-invalidation-scope
  queryClient.invalidateQueries({
    queryKey: entitiesKeys.all(workspaceId),
    predicate: ({ queryKey }) => isEntityCollectionQueryKey(queryKey),
  });

export const answersPollOptions = {
  queryKey: [...answersKeys.all(workspaceId), "poll"],
  queryFn: async ({ client }) => {
    // oxlint-disable-next-line query-invalidation-scope/no-self-refresh
    await client.invalidateQueries({ queryKey: answersKeys.all(workspaceId) });
    return true;
  },
};

export const answersOwnKeyPollOptions = {
  queryKey: ["answers-poll", workspaceId],
  queryFn: async ({ client }) => {
    // expect-clean: query-invalidation-scope/no-self-refresh
    await client.invalidateQueries({ queryKey: answersKeys.all(workspaceId) });
    return true;
  },
};
