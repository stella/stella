import { infiniteQueryOptions, queryOptions } from "@tanstack/react-query";
import type { QueryClient } from "@tanstack/react-query";

import {
  NOTIFICATION_ENTITY_TYPES,
  NOTIFICATION_KINDS,
  notificationItemKey,
} from "@stll/api-contract/notifications";
import { RESOURCE_TYPE } from "@stll/api-contract/resource-ref";
import { firstNotificationPage } from "@stll/ui/notification-history";

import { clientKeyedState } from "@/lib/account/query-client-state";
import { api } from "@/lib/api";
import { shouldRetryAPIRequest, unwrapApiResponse } from "@/lib/errors/api";
import { captureQueryError } from "@/lib/errors/query-result";
import { stringCursorSeed } from "@/lib/infinite-query";
import { toSafeId } from "@/lib/safe-id";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

type NotificationsKey = {
  organizationId: string;
  userId: string;
};

const notificationKeys = {
  all: ({ organizationId, userId }: NotificationsKey) =>
    ["notifications", organizationId, userId] as const,
  list: (key: NotificationsKey) => [...notificationKeys.all(key), "list"],
  /** Whether the reader silenced each task that is open. */
  taskMuteStates: (key: NotificationsKey) =>
    [...notificationKeys.all(key), "task-mute-states"] as const,
};

// Prefetch, older pages and realtime refreshes share this visit. Keep the
// unrecognized values here only. Analytics receives just the field name.
const reportedFields = clientKeyedState(() => new Set<string>());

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
      queryFn: async ({ client, queryKey, pageParam, signal }) => {
        const reported = reportedFields(client, queryKey);
        const reportOnce = (field: "kind" | "entityType", value: string) => {
          const key = `${field}:${value}`;
          if (reported.has(key)) {
            return;
          }
          reported.add(key);
          captureQueryError(
            new Error(`Unsupported notification fields: ${field}`),
            {
              fingerprintKey: "NotificationBell:unsupported",
              scope: {
                type: "handler",
                handlerId: "NotificationBell:unsupported",
              },
            },
          );
        };
        const page = unwrapApiResponse(
          await api.notifications.get({
            query: { ...(pageParam ? { cursor: pageParam } : {}) },
            fetch: { signal },
          }),
        );
        // Across releases the server may group news this build cannot
        // describe. Keep one readable row per item and the server's total.
        const items = page.items.map((row) => {
          const { entityType } = row;
          const knownKind = NOTIFICATION_KINDS.includes(row.kind);
          const knownType =
            entityType === null ||
            NOTIFICATION_ENTITY_TYPES.includes(entityType);
          if (knownKind && knownType) {
            return row;
          }
          if (!knownKind) {
            reportOnce("kind", row.kind);
          }
          if (!knownType) {
            reportOnce("entityType", entityType);
          }
          return {
            ...row,
            groupKey: notificationItemKey(row),
            kind: null,
            entityType: null,
            muteState: null,
            item: { status: "none" as const },
          };
        });
        return { ...page, items };
      },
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

type TaskMuteStateKey = NotificationsKey & {
  taskId: string;
  workspaceId: string;
};

/** Whether the reader silenced one task, for a view of the task itself. */
export const taskMuteStateOptions = ({
  organizationId,
  taskId,
  userId,
  workspaceId,
}: TaskMuteStateKey) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: [
        ...notificationKeys.taskMuteStates({ organizationId, userId }),
        workspaceId,
        taskId,
      ],
      retry: shouldRetryAPIRequest,
      queryFn: async ({ signal }) => {
        const task = api.tasks({
          workspaceId: toSafeId<"workspace">(workspaceId),
        })({ taskId: toSafeId<"entity">(taskId) });
        return unwrapApiResponse(
          await task["mute-state"].get({ fetch: { signal } }),
        );
      },
    }),
    {
      resources: [RESOURCE_TYPE.ENTITY],
      scope: { type: "workspace", workspaceId },
    },
  );

/** Every open task's mute state, read again when any device changes one. */
export const taskMuteStatesRefresh = (key: NotificationsKey) => ({
  queryKey: notificationKeys.taskMuteStates(key),
});

type NotificationsQueryFn = NonNullable<
  ReturnType<typeof notificationsOptions>["queryFn"]
>;
type NotificationsPage = Awaited<ReturnType<NotificationsQueryFn>>;
export type Notification = NotificationsPage["items"][number];
