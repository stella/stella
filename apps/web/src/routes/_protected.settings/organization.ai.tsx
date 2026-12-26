import { createFileRoute } from "@tanstack/react-router";

import { AIGroupPage } from "@/routes/_protected.settings/-components/settings-shell/settings-group.page";
import { AIGroupPending } from "@/routes/_protected.settings/-components/settings-shell/settings-group.pending";
import {
  settingsPageTitle,
  settingsPresentation,
} from "@/routes/_protected.settings/-components/settings-shell/settings-presentation";

export const Route = createFileRoute("/_protected/settings/organization/ai")({
  staticData: {
    presentation: settingsPresentation("/settings/organization/ai"),
  },
  head: () => ({
    meta: [{ title: settingsPageTitle("/settings/organization/ai") }],
  }),
  component: AIGroupPage,
  pendingComponent: AIGroupPending,
});
