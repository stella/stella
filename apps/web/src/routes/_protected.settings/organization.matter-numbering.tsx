import { createFileRoute } from "@tanstack/react-router";

import {
  settingsPageTitle,
  settingsPresentation,
} from "@/routes/_protected.settings/-components/settings-shell/settings-presentation";

import { MatterNumberingPage } from "./-organization.matter-numbering.page";
import { MatterNumberingPending } from "./-organization.matter-numbering.pending";

export const Route = createFileRoute(
  "/_protected/settings/organization/matter-numbering",
)({
  staticData: {
    presentation: settingsPresentation(
      "/settings/organization/matter-numbering",
    ),
  },
  head: () => ({
    meta: [
      { title: settingsPageTitle("/settings/organization/matter-numbering") },
    ],
  }),
  component: MatterNumberingPage,
  pendingComponent: MatterNumberingPending,
});
