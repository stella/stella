import { infiniteQueryOptions } from "@tanstack/react-query";
import type { QueryClient } from "@tanstack/react-query";

import { RESOURCE_TYPE } from "@stll/api-contract/resource-ref";
import { firstNotificationPage } from "@stll/ui/notification-history";

import { api } from "@/lib/api";
import { unwrapApiResponse } from "@/lib/errors/api";
import { stringCursorSeed } from "@/lib/infinite-query";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

type NotificationsKey = {
  organizationId: string;
  userId: string;
};

const notificationKeys = {
  all: ({ organizationId, userId }: NotificationsKey) =>
    ["notifications", organizationId, userId] as const,
  list: (key: NotificationsKey) => [...notificationKeys.all(key), "list"],
};

/**
 * The bell's history, newest first.
 *
 * One page loads with the panel; older pages load only when the reader scrolls
 * for them, so opening the bell never drains a long history. The unread count
 * rides on every page and is computed server-side, so the badge stays right
 * however little of the history the client holds.
 */
export const notificationsOptions = ({
  organizationId,
  userId,
}: NotificationsKey) =>
  resourceQueryOptions(
    infiniteQueryOptions({
      queryKey: notificationKeys.list({ organizationId, userId }),
      initialPageParam: stringCursorSeed(),
      queryFn: async ({ pageParam, signal }) =>
        unwrapApiResponse(
          await api.notifications.get({
            query: { ...(pageParam ? { cursor: pageParam } : {}) },
            fetch: { signal },
          }),
        ),
      getNextPageParam: ({ nextCursor }) => nextCursor ?? undefined,
    }),
    {
      // A notification loses its link with the matter it points at.
      resources: [RESOURCE_TYPE.WORKSPACE],
      scope: { type: "organization", organizationId, userId },
    },
  );

/**
 * Drop every page but the first and refetch it.
 *
 * Used for both the realtime ping and after a mutation. Refetching only the
 * first page is the point: a reader who has paged back through months of
 * history must not trigger that whole walk again because one new notification
 * arrived.
 */
export const refetchFirstNotificationsPage = async ({
  organizationId,
  queryClient,
  userId,
}: NotificationsKey & {
  queryClient: QueryClient;
}): Promise<void> => {
  const { prepare, queryKey } = firstNotificationsPageRefresh({
    organizationId,
    queryClient,
    userId,
  });
  prepare();
  await queryClient.invalidateQueries({ queryKey, refetchType: "active" });
};

export const firstNotificationsPageRefresh = ({
  organizationId,
  queryClient,
  userId,
}: NotificationsKey & { queryClient: QueryClient }) => {
  const queryKey = notificationsOptions({ organizationId, userId }).queryKey;
  return {
    queryKey,
    prepare: () => {
      queryClient.setQueryData(queryKey, (cached) =>
        cached === undefined ? cached : firstNotificationPage(cached),
      );
    },
  };
};

type NotificationsQueryFn = NonNullable<
  ReturnType<typeof notificationsOptions>["queryFn"]
>;
type NotificationsPage = Awaited<ReturnType<NotificationsQueryFn>>;
export type Notification = NotificationsPage["items"][number];
