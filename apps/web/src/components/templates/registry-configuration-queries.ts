import { queryOptions } from "@tanstack/react-query";

import { RESOURCE_TYPE } from "@stll/api-contract";

import { api } from "@/lib/api";
import { unwrapApiResponse } from "@/lib/errors/api";
import { ROUTE_QUERY_STALE_TIME_MS } from "@/lib/react-query";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

export const businessRegistryConfigurationKeys = {
  scoped: (organizationId: string) =>
    ["business-registry-configuration", organizationId] as const,
};

export const businessRegistryConfigurationOptions = ({
  organizationId,
  enabled,
}: {
  organizationId: string;
  enabled: boolean;
}) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: businessRegistryConfigurationKeys.scoped(organizationId),
      enabled,
      queryFn: async ({ signal }) =>
        unwrapApiResponse(
          await api["organization-settings"][
            "business-registry-credentials"
          ].get({
            fetch: { signal },
          }),
        ),
      staleTime: ROUTE_QUERY_STALE_TIME_MS,
      retry: false,
    }),
    {
      resources: [RESOURCE_TYPE.ORGANIZATION],
      scope: { type: "organization", organizationId },
    },
  );
