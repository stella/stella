import { createFileRoute } from "@tanstack/react-router";

import { getAnalytics } from "@/lib/analytics/provider";
import { roleOptions } from "@/lib/auth-queries";
import {
  organizationGroupsOptions,
  organizationOptions,
} from "@/lib/organization/queries";
import { pageTitle } from "@/lib/page-title";
import { ensureRouteQueryData, prefetchRouteQuery } from "@/lib/react-query";
import { routePresentation } from "@/routes/-route-presentation";

import { MembersPage } from "./-organization.members.page";
import { MembersPending } from "./-organization.members.pending";

export const Route = createFileRoute(
  "/_protected/settings/organization/members",
)({
  staticData: {
    presentation: routePresentation({
      type: "label",
      labelKey: "common.members",
      to: "/settings/organization/members",
    }),
  },
  loader: async ({ context }) => {
    // The groups section can retry independently of the member directory.
    await Promise.all([
      ensureRouteQueryData(
        context.queryClient,
        organizationOptions(context.user.activeOrganizationId),
      ),
      ensureRouteQueryData(context.queryClient, roleOptions),
      prefetchRouteQuery(
        context.queryClient,
        organizationGroupsOptions({
          organizationId: context.user.activeOrganizationId,
          userId: context.user.id,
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
    ]);
  },
  component: MembersPage,
  pendingComponent: MembersPending,
  head: () => ({ meta: [{ title: pageTitle("common.members") }] }),
});
