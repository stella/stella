import { createFileRoute, redirect } from "@tanstack/react-router";

import { env } from "@/env";
import { ensureMemberPermission } from "@/lib/auth-queries";

import { PersonalActivityPage } from "./-components/monthly-activity.page";
import { PersonalActivityPending } from "./-components/monthly-activity.pending";
import {
  settingsPageTitle,
  settingsPresentation,
} from "./-components/settings-shell/settings-presentation";

export const Route = createFileRoute("/_protected/settings/account/activity")({
  staticData: {
    presentation: settingsPresentation("/settings/account/activity"),
  },
  beforeLoad: async ({ context }) => {
    if (
      !env.VITE_FEATURE_USAGE ||
      !(await ensureMemberPermission({
        queryClient: context.queryClient,
        permissions: { chat: ["create"] },
      }))
    ) {
      redirect({ to: "/settings/account/profile", replace: true, throw: true });
    }
  },
  pendingComponent: PersonalActivityPending,
  component: PersonalActivityPage,
  head: () => ({
    meta: [{ title: settingsPageTitle("/settings/account/activity") }],
  }),
});
