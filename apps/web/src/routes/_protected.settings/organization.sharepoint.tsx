import { createFileRoute } from "@tanstack/react-router";

import { prefetchSharepointAccess } from "@/features/sharepoint/sharepoint-queries";
import {
  settingsPageTitle,
  settingsPresentation,
} from "@/routes/_protected.settings/-components/settings-shell/settings-presentation";

import { OrganizationSharepointPage } from "./-organization.sharepoint.page";
import { OrganizationSharepointPending } from "./-organization.sharepoint.pending";

export const Route = createFileRoute(
  "/_protected/settings/organization/sharepoint",
)({
  staticData: {
    presentation: settingsPresentation("/settings/organization/sharepoint"),
  },
  loader: ({ context }) => {
    prefetchSharepointAccess({
      queryClient: context.queryClient,
      viewer: {
        organizationId: context.user.activeOrganizationId,
        userId: context.user.id,
      },
      routeTemplate: "/_protected/settings/organization/sharepoint",
    });
  },
  head: () => ({
    meta: [{ title: settingsPageTitle("/settings/organization/sharepoint") }],
  }),
  component: OrganizationSharepointPage,
  pendingComponent: OrganizationSharepointPending,
});
