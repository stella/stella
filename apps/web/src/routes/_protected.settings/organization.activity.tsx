import { createFileRoute, redirect } from "@tanstack/react-router";

import { env } from "@/env";

import { FirmActivityPage } from "./-components/monthly-activity.page";
import { FirmActivityPending } from "./-components/monthly-activity.pending";
import {
  settingsPageTitle,
  settingsPresentation,
} from "./-components/settings-shell/settings-presentation";

export const Route = createFileRoute(
  "/_protected/settings/organization/activity",
)({
  staticData: {
    presentation: settingsPresentation("/settings/organization/activity"),
  },
  beforeLoad: () => {
    if (!env.VITE_FEATURE_USAGE) {
      redirect({ to: "/settings/account/profile", replace: true, throw: true });
    }
  },
  pendingComponent: FirmActivityPending,
  component: FirmActivityPage,
  head: () => ({
    meta: [{ title: settingsPageTitle("/settings/organization/activity") }],
  }),
});
