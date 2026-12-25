import { infiniteQueryOptions } from "@tanstack/react-query";

import { RESOURCE_TYPE } from "@stll/api-contract";

import {
  fetchWorkspaceNavigationPage,
  WORKSPACE_NAVIGATION_STATUS_SCOPE,
} from "@/lib/memory-api";
import type { WorkspaceNavigationCaller } from "@/lib/workspaces/queries.logic";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

const getInitialMemoryMatterCursor = (): string | undefined => undefined;

const memoryMatterKeys = {
  all: ({ organizationId, userId }: WorkspaceNavigationCaller) => [
    "memory-matters",
    organizationId,
    userId,
  ],
};

export const memoryMattersOptions = (caller: WorkspaceNavigationCaller) =>
  resourceQueryOptions(
    infiniteQueryOptions({
      queryKey: memoryMatterKeys.all(caller),
      queryFn: async ({ pageParam, signal }) =>
        await fetchWorkspaceNavigationPage({
          cursor: pageParam,
          signal,
          statusScope: WORKSPACE_NAVIGATION_STATUS_SCOPE.ACTIVE_AND_ARCHIVED,
        }),
      initialPageParam: getInitialMemoryMatterCursor(),
      getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
    }),
    {
      // A matter carries its client's name.
      // Not refreshed by workspace_view: a view decides only which one a matter opens in.
      resources: [RESOURCE_TYPE.WORKSPACE, RESOURCE_TYPE.CONTACT],
      scope: {
        type: "organization",
        organizationId: caller.organizationId,
        userId: caller.userId,
      },
    },
  );
