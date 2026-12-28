import { createFileRoute } from "@tanstack/react-router";

import { organizationOptions } from "@/lib/organization/queries";
import { ensureRouteQueryData } from "@/lib/react-query";
import {
  settingsPageTitle,
  settingsPresentation,
} from "@/routes/_protected.settings/-components/settings-shell/settings-presentation";

import { OrganizationGeneralPage } from "./-organization.general.page";
import { OrganizationGeneralPending } from "./-organization.general.pending";

export const Route = createFileRoute(
  "/_protected/settings/organization/general",
)({
  staticData: {
    presentation: settingsPresentation("/settings/organization/general"),
  },
  loader: async ({ context }) => {
    await ensureRouteQueryData(
      context.queryClient,
      organizationOptions(context.user.activeOrganizationId),
    );
  },
  head: () => ({
    meta: [{ title: settingsPageTitle("/settings/organization/general") }],
  }),
  component: OrganizationGeneralPage,
  pendingComponent: OrganizationGeneralPending,
});
