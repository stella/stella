import { createFileRoute } from "@tanstack/react-router";

import { SecurityGroupPage } from "@/routes/_protected.settings/-components/settings-shell/settings-group.page";
import { SecurityGroupPending } from "@/routes/_protected.settings/-components/settings-shell/settings-group.pending";
import {
  settingsPageTitle,
  settingsPresentation,
} from "@/routes/_protected.settings/-components/settings-shell/settings-presentation";

export const Route = createFileRoute(
  "/_protected/settings/organization/security",
)({
  staticData: {
    presentation: settingsPresentation("/settings/organization/security"),
  },
  head: () => ({
    meta: [{ title: settingsPageTitle("/settings/organization/security") }],
  }),
  component: SecurityGroupPage,
  pendingComponent: SecurityGroupPending,
});
