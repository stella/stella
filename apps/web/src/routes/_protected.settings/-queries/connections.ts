import { queryOptions } from "@tanstack/react-query";

import { RESOURCE_TYPE } from "@stll/api-contract";

import { api } from "@/lib/api";
import { unwrapApiResponse } from "@/lib/errors/api";
import { ROUTE_QUERY_STALE_TIME_MS } from "@/lib/react-query";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

export const connectedAppsKeys = {
  all: ["settings", "connections", "connected-apps"] as const,
  list: (organizationId: string, userId: string) =>
    [...connectedAppsKeys.all, organizationId, userId] as const,
};

// The resource mutation refreshes active lists. Grants span firms, but the
// session can only fetch the active firm's access decision.
export const staleInactiveConnections = {
  queryKey: connectedAppsKeys.all,
  type: "inactive",
  refetchType: "none",
} as const;

type ListConnectedAppsFn = (typeof api.me)["oauth-connections"]["get"];

/** The session user's authorized OAuth clients ("connected apps"). */
type ConnectedAppsResponse = NonNullable<
  Awaited<ReturnType<ListConnectedAppsFn>>["data"]
>;

export type ConnectedApp = ConnectedAppsResponse["connections"][number];

const fetchConnectedApps = async ({
  signal,
}: {
  signal: AbortSignal;
}): Promise<ConnectedAppsResponse> => {
  const response = await api.me["oauth-connections"].get({
    fetch: { signal },
  });
  return unwrapApiResponse(response);
};

// Grants belong to the person. The assistant decision also depends on the active firm.
export const connectedAppsOptions = (organizationId: string, userId: string) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: connectedAppsKeys.list(organizationId, userId),
      staleTime: ROUTE_QUERY_STALE_TIME_MS,
      queryFn: fetchConnectedApps,
    }),
    {
      // A connection names the organization it was granted for.
      resources: [RESOURCE_TYPE.USER, RESOURCE_TYPE.ORGANIZATION],
      scope: { type: "organization", organizationId, userId },
    },
  );
