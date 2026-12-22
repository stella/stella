import type { QueryClient } from "@tanstack/react-query";

import { getAnalytics } from "@/lib/analytics/provider";
import { roleOptions } from "@/lib/auth-queries";
import { detached } from "@/lib/detached";
import {
  organizationGroupsOptions,
  organizationOptions,
} from "@/lib/organization/queries";
import { ensureRouteQueryData, prefetchRouteQuery } from "@/lib/react-query";

export const loadOrganizationMembers = async (
  queryClient: QueryClient,
  user: { activeOrganizationId: string; id: string },
) => {
  // The group list has its own pending and retry UI.
  detached(
    prefetchRouteQuery(
      queryClient,
      organizationGroupsOptions({
        organizationId: user.activeOrganizationId,
        userId: user.id,
      }),
      (error) =>
        getAnalytics().captureError(error, {
          fingerprintKey: "organization.groups.loader:failure",
          scope: {
            type: "request",
            method: "GET",
            routeTemplate: "/_protected/settings/organization/members",
          },
        }),
    ),
    "organization-settings.groups-prefetch",
  );
  await Promise.all([
    ensureRouteQueryData(
      queryClient,
      organizationOptions(user.activeOrganizationId),
    ),
    ensureRouteQueryData(queryClient, roleOptions),
  ]);
};
