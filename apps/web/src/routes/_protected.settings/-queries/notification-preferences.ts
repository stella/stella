import { queryOptions } from "@tanstack/react-query";

import { RESOURCE_TYPE } from "@stll/api-contract";
import type {
  NotificationPreferencesResponse,
  NotificationPreferenceUpdate,
} from "@stll/api-contract/notification-preferences";

import { api } from "@/lib/api";
import { invokeAppOnlyWrite } from "@/lib/capabilities/capability-request";
import { unwrapApiResponse } from "@/lib/errors/api";
import { notificationPreferencesKeys } from "@/lib/notifications/notification-preferences-keys";
import { ROUTE_QUERY_STALE_TIME_MS } from "@/lib/react-query";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

/**
 * How each kind of notification reaches the session user. Keyed by the
 * organization too: whether a phone is registered is per organization.
 */
export const notificationPreferencesOptions = ({
  organizationId,
  userId,
}: {
  organizationId: string;
  userId: string;
}) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: notificationPreferencesKeys.detail(organizationId, userId),
      staleTime: ROUTE_QUERY_STALE_TIME_MS,
      queryFn: async ({ signal }): Promise<NotificationPreferencesResponse> =>
        unwrapApiResponse(
          await api.me["notification-preferences"].get({ fetch: { signal } }),
        ),
    }),
    {
      resources: [RESOURCE_TYPE.USER],
      scope: { type: "user", userId },
      keptCurrentBy: ["saveNotificationPreference"],
    },
  );

// Not an agent capability: how a person is reached is theirs to set.
export const saveNotificationPreference = async (
  update: NotificationPreferenceUpdate,
) =>
  await invokeAppOnlyWrite("me.notification-preferences.update", async () =>
    unwrapApiResponse(await api.me["notification-preferences"].patch(update)),
  );
