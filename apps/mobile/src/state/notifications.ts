import { Result } from "better-result";
import * as v from "valibot";

import {
  NOTIFICATION_ENTITY_TYPES,
  NOTIFICATION_KINDS,
  NOTIFICATION_MUTE_STATE,
  notificationItemKey,
} from "@stll/api-contract/notifications";

import type { Fetch } from "@/connection/http";
import type { AccessTokenSource } from "@/connection/session";
import { requestApi } from "@/state/api-request";
import type { ApiError } from "@/state/api-request";

const NOTIFICATIONS_PATH = "/v1/notifications";

const itemSchema = v.variant("status", [
  v.object({ status: v.literal("none") }),
  v.object({ status: v.literal("available"), name: v.nullable(v.string()) }),
  v.object({ status: v.literal("unavailable") }),
]);

/**
 * One item with its newest news. A newer server may tell of a kind, or point
 * at a type of item, this build does not know: the kind reads as null, so the
 * item is listed without words for its news, and the item opens its matter.
 */
const notificationSchema = v.object({
  id: v.pipe(v.string(), v.minLength(1)),
  kind: v.fallback(v.nullable(v.picklist(NOTIFICATION_KINDS)), null),
  metadata: v.record(v.string(), v.union([v.string(), v.number()])),
  entityType: v.fallback(
    v.nullable(v.picklist(NOTIFICATION_ENTITY_TYPES)),
    null,
  ),
  entityId: v.nullable(v.string()),
  workspaceId: v.nullable(v.string()),
  commentId: v.nullable(v.string()),
  documentComment: v.nullable(
    v.object({
      date: v.nullable(v.string()),
      paraId: v.string(),
      propertyId: v.string(),
    }),
  ),
  readAt: v.nullable(v.string()),
  createdAt: v.string(),
  item: itemSchema,
  unreadEventCount: v.number(),
  // Null for an item whose news cannot be silenced.
  muteState: v.nullable(v.picklist(Object.values(NOTIFICATION_MUTE_STATE))),
});

const notificationsPageSchema = v.object({
  items: v.array(notificationSchema),
  nextCursor: v.nullable(v.string()),
  unreadCount: v.number(),
});

export type NotificationSummary = v.InferOutput<typeof notificationSchema>;
export type NotificationsPage = v.InferOutput<typeof notificationsPageSchema>;

type NotificationsTarget = {
  readonly fetch: Fetch;
  readonly source: AccessTokenSource;
};

/**
 * One page of the person's notifications in their organization, one row per
 * item, newest first, with how many items are unread in all.
 */
export const listNotifications = async ({
  cursor = null,
  fetch,
  source,
}: NotificationsTarget & { cursor?: string | null }): Promise<
  Result<NotificationsPage, ApiError>
> =>
  await requestApi({
    fetch,
    path:
      cursor === null
        ? NOTIFICATIONS_PATH
        : `${NOTIFICATIONS_PATH}?cursor=${encodeURIComponent(cursor)}`,
    schema: notificationsPageSchema,
    source,
  });

/** How many items hold something unread. */
export const readUnreadNotificationCount = async ({
  fetch,
  source,
}: NotificationsTarget): Promise<Result<number, ApiError>> =>
  Result.map(
    await requestApi({
      fetch,
      path: `${NOTIFICATIONS_PATH}?limit=1`,
      schema: v.object({ unreadCount: v.number() }),
      source,
    }),
    ({ unreadCount }) => unreadCount,
  );

/** Marks a notification read, with every earlier one about the same item. */
export const markNotificationRead = async ({
  fetch,
  notificationId,
  source,
}: NotificationsTarget & { notificationId: string }): Promise<
  Result<unknown, ApiError>
> =>
  await requestApi({
    fetch,
    method: "PATCH",
    path: `${NOTIFICATIONS_PATH}/${encodeURIComponent(notificationId)}/read`,
    schema: v.object({ unreadCount: v.number() }),
    source,
  });

export const markAllNotificationsRead = async ({
  fetch,
  source,
}: NotificationsTarget): Promise<Result<unknown, ApiError>> =>
  await requestApi({
    fetch,
    method: "POST",
    path: `${NOTIFICATIONS_PATH}/read-all`,
    schema: v.object({ unreadCount: v.number() }),
    source,
  });

/**
 * The rows with an older page after them. An item stands once, where the
 * earlier page has it: a page may repeat one whose newest news was deleted
 * in between.
 */
export const appendNotifications = (
  shown: readonly NotificationSummary[],
  older: readonly NotificationSummary[],
): NotificationSummary[] => {
  const known = new Set(shown.map(notificationItemKey));
  return [
    ...shown,
    ...older.filter((row) => !known.has(notificationItemKey(row))),
  ];
};
