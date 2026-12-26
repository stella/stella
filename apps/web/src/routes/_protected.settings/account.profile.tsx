import { createFileRoute } from "@tanstack/react-router";

import { sessionOptions } from "@/lib/auth-query-options";
import { ensureRouteQueryData } from "@/lib/react-query";
import {
  settingsPageTitle,
  settingsPresentation,
} from "@/routes/_protected.settings/-components/settings-shell/settings-presentation";

import { ProfilePage } from "./-account.profile.page";
import { ProfilePending } from "./-account.profile.pending";

export const Route = createFileRoute("/_protected/settings/account/profile")({
  loader: async ({ context }) => {
    // Prime the session query the page suspends on so the fetch starts during
    // navigation instead of after the component mounts and suspends.
    await ensureRouteQueryData(context.queryClient, sessionOptions);
  },
  staticData: {
    presentation: settingsPresentation("/settings/account/profile"),
  },
  component: ProfilePage,
  pendingComponent: ProfilePending,
  head: () => ({
    meta: [{ title: settingsPageTitle("/settings/account/profile") }],
  }),
});
