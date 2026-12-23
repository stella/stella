import type { QueryClient, QueryKey } from "@tanstack/react-query";

import { isWorkspaceQueryKey } from "@/lib/workspace-realtime";
import {
  workspacesNavigationOptions,
  workspacesOptions,
} from "@/lib/workspaces/queries";

/** Drops everything cached from a matter that was deleted or closed to the reader. */
export const removeMatterQueries = async (
  queryClient: QueryClient,
  workspaceId: string,
): Promise<void> => {
  const filters = {
    predicate: ({ queryKey }: { queryKey: QueryKey }) =>
      isWorkspaceQueryKey(queryKey, workspaceId),
  };
  await queryClient.cancelQueries(filters);
  queryClient.removeQueries(filters);
};

type DeleteMatterQueriesOptions = {
  activeOrganizationId: string;
  queryClient: QueryClient;
  userId: string;
  workspaceId: string;
};

export const deleteMatterQueries = async ({
  activeOrganizationId,
  queryClient,
  userId,
  workspaceId,
}: DeleteMatterQueriesOptions): Promise<void> => {
  await removeMatterQueries(queryClient, workspaceId);
  await Promise.all(
    [
      workspacesOptions(activeOrganizationId).queryKey,
      workspacesNavigationOptions({
        organizationId: activeOrganizationId,
        userId,
      }).queryKey,
    ].map(async (queryKey) => {
      await queryClient.invalidateQueries({ exact: true, queryKey });
    }),
  );
};
