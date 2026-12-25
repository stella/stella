import { queryOptions } from "@tanstack/react-query";

import { RESOURCE_TYPE } from "@stll/api-contract";

import { api } from "@/lib/api";
import { unwrapApiResponse } from "@/lib/errors/api";
import { workspaceContactsQueryRoot } from "@/lib/resource-query-roots.logic";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

const workspaceContactsKeys = {
  all: workspaceContactsQueryRoot,
};

export const workspaceContactsOptions = (workspaceId: string) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: workspaceContactsKeys.all(workspaceId),
      queryFn: async ({ signal }) => {
        const response = await api
          .workspaces({ workspaceId })
          .contacts.get({ fetch: { signal } });

        return unwrapApiResponse(response);
      },
    }),
    {
      // Organization events left out for workspace: the matter's status and members are not shown.
      resources: [RESOURCE_TYPE.WORKSPACE, RESOURCE_TYPE.CONTACT],
      scope: { type: "workspace", workspaceId },
      // Each party shows its contact's name, which belongs to the organization.
      organizationReads: [RESOURCE_TYPE.CONTACT],
    },
  );
