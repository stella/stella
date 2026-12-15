import { createFileRoute } from "@tanstack/react-router";

import { pageTitle } from "@/lib/page-title";
import { ensureRouteQueryData } from "@/lib/react-query";
import { routePresentation } from "@/routes/-route-presentation";
import { notificationPreferencesOptions } from "@/routes/_protected.settings/-queries/notification-preferences";

import { NotificationsPage } from "./-account.notifications.page";
import { NotificationsPending } from "./-account.notifications.pending";

export const Route = createFileRoute(
  "/_protected/settings/account/notifications",
)({
  staticData: {
    presentation: routePresentation({
      type: "label",
      labelKey: "notifications.title",
      to: "/settings/account/notifications",
    }),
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
  head: () => ({ meta: [{ title: pageTitle("notifications.title") }] }),
  pendingComponent: NotificationsPending,
});
