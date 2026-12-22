import { queryOptions } from "@tanstack/react-query";

import { RESOURCE_TYPE } from "@stll/api-contract/resource-ref";

import { api } from "@/lib/api";
import { STALE_TIME } from "@/lib/consts";
import { unwrapApiResponse } from "@/lib/errors/api";
import { catalogueQueryRoot } from "@/lib/resource-query-roots.logic";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

export const catalogueKeys = {
  root: catalogueQueryRoot(),
  all: (organizationId: string) =>
    [...catalogueKeys.root, organizationId] as const,
  list: (organizationId: string, userId: string) =>
    [...catalogueKeys.all(organizationId), userId, "list"] as const,
};

export const catalogueOptions = (organizationId: string, userId: string) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: catalogueKeys.list(organizationId, userId),
      queryFn: async ({ signal }) => {
        const response = await api.catalogue.get({ fetch: { signal } });
        return unwrapApiResponse(response);
      },
      staleTime: STALE_TIME.FIVE.MINUTES,
    }),
    {
      resources: [RESOURCE_TYPE.AGENT_SKILL, RESOURCE_TYPE.MCP_CONNECTOR],
      scope: { type: "organization", organizationId, userId },
    },
  );
