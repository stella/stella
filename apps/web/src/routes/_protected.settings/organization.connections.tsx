import { createFileRoute } from "@tanstack/react-router";

import { prefetchSharepointAccess } from "@/features/sharepoint/sharepoint-queries";
import { pageTitle } from "@/lib/page-title";
import { routePresentation } from "@/routes/-route-presentation";

import { OrganizationConnectionsPage } from "./-organization.connections.page";
import { OrganizationConnectionsPending } from "./-organization.connections.pending";

export const Route = createFileRoute(
  "/_protected/settings/organization/connections",
)({
  staticData: {
    presentation: routePresentation({
      type: "label",
      labelKey: "settings.connections.title",
      to: "/settings/organization/connections",
    }),
  },
  loader: ({ context }) => {
    prefetchSharepointAccess({
      queryClient: context.queryClient,
      viewer: {
        organizationId: context.user.activeOrganizationId,
        userId: context.user.id,
      },
      routeTemplate: "/_protected/settings/organization/connections",
    });
  },
  head: () => ({
    meta: [{ title: pageTitle("settings.connections.title") }],
  }),
  component: OrganizationConnectionsPage,
  pendingComponent: OrganizationConnectionsPending,
});
