import { queryOptions } from "@tanstack/react-query";

import { RESOURCE_TYPE } from "@stll/api-contract/resource-ref";

import { readQueryResult } from "@/lib/errors/query-result";
import { ROUTE_QUERY_STALE_TIME_MS } from "@/lib/react-query";
import { organizationListKey } from "@/lib/resource-query-roots.logic";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

/** Every organization the current session can open.
 *
 * Single source for both the sidebar's active-organization label and its
 * organization switcher. The session cache guard refreshes this list when
 * the same user signs in again. Keying it per organization would issue one request per
 * consumer and blow the per-route network baseline. Consumers narrow to the
 * active organization client-side. */
export const organizationListOptions = (userId: string) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: organizationListKey(userId),
      queryFn: async () => {
        const { listOrganizations } = await import("./list-request");
        return readQueryResult(await listOrganizations());
      },
      staleTime: ROUTE_QUERY_STALE_TIME_MS,
    }),
    {
      resources: [RESOURCE_TYPE.ORGANIZATION],
      scope: { type: "user", userId },
    },
  );
