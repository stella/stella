import { queryOptions } from "@tanstack/react-query";

import { RESOURCE_TYPE } from "@stll/api-contract";
import { BETTER_AUTH_ORGANIZATION_OPTIONS } from "@stll/auth-model";

import { toAuthClientError } from "@/lib/errors/auth";
import { ROUTE_QUERY_STALE_TIME_MS } from "@/lib/react-query";
import { organizationQueryRoot } from "@/lib/resource-query-roots.logic";
import { resourceQueryOptions } from "@/lib/workspace-realtime";

const ORGANIZATION_KEY_ROOT = organizationQueryRoot();

export const organizationKeys = {
  root: ORGANIZATION_KEY_ROOT,
  all: [...ORGANIZATION_KEY_ROOT, "full"],
  byOrganization: (organizationId: string) => [
    ...organizationKeys.all,
    organizationId,
  ],
  list: (userId: string) => [...organizationKeys.root, "list", userId],
};

/** Every organization the signed-in user belongs to.
 *
 * Single source for both the sidebar's active-organization label and its
 * organization switcher: `organization/list` returns the whole membership
 * list, so keying it per organization would issue one identical request per
 * consumer and blow the per-route network baseline. Consumers narrow to the
 * active organization client-side. */
export const organizationListOptions = (userId: string) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: organizationKeys.list(userId),
      queryFn: async () => {
        const { authClient } = await import("@/lib/auth-client");
        const result = await authClient.organization.list();

        if (result.error) {
          throw toAuthClientError(result.error);
        }

        return result.data;
      },
      staleTime: ROUTE_QUERY_STALE_TIME_MS,
    }),
    {
      resources: [RESOURCE_TYPE.ORGANIZATION],
      scope: { type: "user", userId },
    },
  );

export const organizationOptions = (organizationId: string) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: organizationKeys.byOrganization(organizationId),
      queryFn: async () => {
        const { authClient } = await import("@/lib/auth-client");
        const result = await authClient.organization.getFullOrganization({
          query: {
            membersLimit: BETTER_AUTH_ORGANIZATION_OPTIONS.membershipLimit,
          },
        });

        if (result.error) {
          throw toAuthClientError(result.error);
        }

        return result.data;
      },
      staleTime: ROUTE_QUERY_STALE_TIME_MS,
    }),
    {
      resources: [RESOURCE_TYPE.ORGANIZATION],
      scope: { type: "organization", organizationId },
    },
  );
