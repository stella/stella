import { createFileRoute } from "@tanstack/react-router";

import {
  settingsPageTitle,
  settingsPresentation,
} from "@/routes/_protected.settings/-components/settings-shell/settings-presentation";

import { OrganizationTwoFactorPage } from "./-organization.two-factor.page";
import { OrganizationTwoFactorPending } from "./-organization.two-factor.pending";

export const Route = createFileRoute(
  "/_protected/settings/organization/two-factor",
)({
  staticData: {
    presentation: settingsPresentation("/settings/organization/two-factor"),
  },
  head: () => ({
    meta: [{ title: settingsPageTitle("/settings/organization/two-factor") }],
  }),
  component: OrganizationTwoFactorPage,
  pendingComponent: OrganizationTwoFactorPending,
});
