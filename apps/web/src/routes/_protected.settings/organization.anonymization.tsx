import { createFileRoute } from "@tanstack/react-router";

import {
  settingsPageTitle,
  settingsPresentation,
} from "@/routes/_protected.settings/-components/settings-shell/settings-presentation";

import { OrganizationAnonymizationPage } from "./-organization.anonymization.page";
import { AnonymizationPending } from "./-organization.anonymization.pending";

export const Route = createFileRoute(
  "/_protected/settings/organization/anonymization",
)({
  staticData: {
    presentation: settingsPresentation("/settings/organization/anonymization"),
  },
  head: () => ({
    meta: [
      { title: settingsPageTitle("/settings/organization/anonymization") },
    ],
  }),
  component: OrganizationAnonymizationPage,
  pendingComponent: AnonymizationPending,
});
