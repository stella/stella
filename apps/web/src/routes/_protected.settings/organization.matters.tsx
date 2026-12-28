import { createFileRoute } from "@tanstack/react-router";

import { MattersGroupPage } from "@/routes/_protected.settings/-components/settings-shell/settings-group.page";
import { MattersGroupPending } from "@/routes/_protected.settings/-components/settings-shell/settings-group.pending";
import {
  settingsPageTitle,
  settingsPresentation,
} from "@/routes/_protected.settings/-components/settings-shell/settings-presentation";

export const Route = createFileRoute(
  "/_protected/settings/organization/matters",
)({
  staticData: {
    presentation: settingsPresentation("/settings/organization/matters"),
  },
  head: () => ({
    meta: [{ title: settingsPageTitle("/settings/organization/matters") }],
  }),
  component: MattersGroupPage,
  pendingComponent: MattersGroupPending,
});
