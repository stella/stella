import { createFileRoute } from "@tanstack/react-router";

import { ensureRouteQueryData } from "@/lib/react-query";
import {
  settingsPageTitle,
  settingsPresentation,
} from "@/routes/_protected.settings/-components/settings-shell/settings-presentation";
import { notificationPreferencesOptions } from "@/routes/_protected.settings/-queries/notification-preferences";

import { NotificationsPage } from "./-account.notifications.page";
import { NotificationsPending } from "./-account.notifications.pending";

export const Route = createFileRoute(
  "/_protected/settings/account/notifications",
)({
  staticData: {
    presentation: settingsPresentation("/settings/account/notifications"),
  },
  loader: async ({ context }) => {
    await ensureRouteQueryData(
      context.queryClient,
      notificationPreferencesOptions({
        organizationId: context.user.activeOrganizationId,
        userId: context.user.id,
      }),
    );
  },
  component: NotificationsPage,
  head: () => ({
    meta: [{ title: settingsPageTitle("/settings/account/notifications") }],
  }),
  pendingComponent: NotificationsPending,
});
