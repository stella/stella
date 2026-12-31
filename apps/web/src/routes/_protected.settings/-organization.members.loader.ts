import type { QueryClient } from "@tanstack/react-query";

import { getAnalytics } from "@/lib/analytics/provider";
import { roleOptions } from "@/lib/auth-queries";
import { organizationAiClientAccessOptions } from "@/lib/organization/ai-client-access";
import {
  organizationGroupsOptions,
  organizationOptions,
} from "@/lib/organization/queries";
import { hasOrganizationManagementAccess } from "@/lib/organization/role-assignment.logic";
import {
  ensureRouteQueryData,
  prefetchRouteQuery,
  settlePageParts,
} from "@/lib/react-query";

const reportPrefetchError = (error: unknown) => {
  getAnalytics().captureError(error, {
    fingerprintKey: "organization.members.loader:prefetch-failure",
    scope: {
      type: "request",
      method: "GET",
      routeTemplate: "/_protected/settings/organization/members",
    },
  });
};

/**
 * The page is drawn once, with the sections under the member list in place:
 * read later, each would push the next one down. A section whose read fails
 * says so itself and offers the retry.
 */
export const loadOrganizationMembers = async (
  queryClient: QueryClient,
  user: { activeOrganizationId: string; id: string },
) => {
  const caller = { organizationId: user.activeOrganizationId, userId: user.id };
  const loadAiClientAccess = async () => {
    const role = await ensureRouteQueryData(queryClient, roleOptions);
    // Only owners and admins may read who may connect AI assistants.
    if (!hasOrganizationManagementAccess(role)) {
      return;
    }
    await prefetchRouteQuery(
      queryClient,
      organizationAiClientAccessOptions(caller),
      reportPrefetchError,
    );
  };
  await Promise.all([
    ensureRouteQueryData(
      queryClient,
      organizationOptions(user.activeOrganizationId),
    ),
    ensureRouteQueryData(queryClient, roleOptions),
    settlePageParts(
      async () =>
        await Promise.all([
          prefetchRouteQuery(
            queryClient,
            organizationGroupsOptions(caller),
            reportPrefetchError,
          ),
          loadAiClientAccess(),
        ]),
      reportPrefetchError,
    ),
  ]);
};
