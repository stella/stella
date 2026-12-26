import { createFileRoute } from "@tanstack/react-router";

import {
  settingsPageTitle,
  settingsPresentation,
} from "@/routes/_protected.settings/-components/settings-shell/settings-presentation";

import { OrganizationDictationPage } from "./-organization.dictation.page";
import { DictationPending } from "./-organization.dictation.pending";

export const Route = createFileRoute(
  "/_protected/settings/organization/dictation",
)({
  staticData: {
    presentation: settingsPresentation("/settings/organization/dictation"),
  },
  head: () => ({
    meta: [{ title: settingsPageTitle("/settings/organization/dictation") }],
  }),
  component: OrganizationDictationPage,
  pendingComponent: DictationPending,
});
