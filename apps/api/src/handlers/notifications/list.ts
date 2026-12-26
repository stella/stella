import { panic, Result } from "better-result";
import { and, count, desc, inArray, isNull, notExists, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import * as v from "valibot";

import { numberFromString } from "@stll/api-contract/http-input";
import { NOTIFICATION_KIND } from "@stll/api-contract/notifications";
import type { NotificationMetadataValue } from "@stll/api-contract/notifications";

import { notifications } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import type { SafeId } from "@/api/lib/branded-types";
import {
  paginationCursorSchema,
  paginationLimitSchema,
} from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { LIMITS } from "@/api/lib/limits";
import {
  inNotificationInbox,
  isLaterNotification,
  notificationItemKeySql,
  readNotificationItems,
  readUnreadCountInTx,
  sameNotificationItem,
} from "@/api/lib/notifications/notification-items";
import type { NotificationInbox } from "@/api/lib/notifications/notification-items";
import { readMuteStates } from "@/api/lib/notifications/notification-mutes";
import { createCursorPage } from "@/api/lib/pagination";
import { normalizeTenantPageLimit } from "@/api/lib/rate-limit/action-size-limits";

import { notificationCursor, toNotificationListItem } from "./read-model";
import type { UnreadNotificationEvents } from "./read-model";

const config = {
  effect: "unverified",
  contract: "patch",
  description:
    "List the caller's own notifications in their active organization, one row " +
    "per item they are about, newest first, with how many items are unread. " +
    "Each row says the item's newest news and how many of its events are " +
    "unread, and whether the caller silenced the item. Notifications are " +
    "awareness pointers (mentions, comments, " +
    "finished exports, flow-run outcomes, announcements) and carry no work " +
    "state; they are read or unread and nothing else.",
  permissions: { workspace: ["read"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: {
    type: "capability",
    readClass: "tenant",
    reason: "notification_inbox",
    consumesServices: false,
  },
  access: "read",
  query: v.object({
    limit: v.optional(
      numberFromString(paginationLimitSchema(LIMITS.notificationsPageSizeMax)),
    ),
    cursor: v.optional(paginationCursorSchema()),
  }),
} satisfies HandlerConfig;

const newer = alias(notifications, "newer");

const newestFirst = sql`order by ${notifications.createdAt} desc, ${notifications.id} desc`;

/** What is unread in each of these items, by item; an item all read has no entry. */
const readUnreadEvents = async (
  tx: Transaction,
  inbox: NotificationInbox,
  itemKeys: readonly string[],
): Promise<Map<string, UnreadNotificationEvents>> => {
  if (itemKeys.length === 0) {
    return new Map();
  }
  const key = notificationItemKeySql(notifications);
  const rows = await tx
    .select({
      key: key.as("item_key"),
      count: count(),
      commentId: sql<SafeId<"comment"> | null>`(array_agg(${notifications.commentId} ${newestFirst}) filter (where ${notifications.commentId} is not null))[1]`,
      mentionMetadata: sql<NotificationMetadataValue | null>`(array_agg(${notifications.metadata} ${newestFirst}) filter (where ${notifications.kind} = ${NOTIFICATION_KIND.MENTION}))[1]`,
    })
    .from(notifications)
    .where(
      and(
        inNotificationInbox(notifications, inbox),
        isNull(notifications.readAt),
        inArray(key, [...itemKeys]),
      ),
    )
    .groupBy(sql`1`)
    .limit(itemKeys.length);
  return new Map(rows.map(({ key: itemKey, ...unread }) => [itemKey, unread]));
};

const listNotifications = createSafeRootHandler(
  config,
  async function* ({
    query: { cursor: encodedCursor, limit: requestedLimit },
    safeDb,
    session,
    user,
  }) {
    const limit = normalizeTenantPageLimit(
      requestedLimit ?? LIMITS.notificationsPageSizeDefault,
    );

    const cursor = encodedCursor
      ? notificationCursor.decode(encodedCursor)
      : null;
    if (encodedCursor && !cursor) {
      return Result.err(
        new HandlerError({ status: 400, message: "Invalid cursor" }),
      );
    }

    // RLS already pins every row to this user. The organization filter is the
    // product rule on top of it: somebody who belongs to several firms sees
    // only what happened in the firm they are working in.
    const inbox: NotificationInbox = {
      organizationId: session.activeOrganizationId,
      userId: user.id,
    };

    const { items, rows, unreadByItem, unreadCount } = yield* Result.await(
      safeDb(async (tx) => {
        const pageRows = await tx
          .select({
            id: notifications.id,
            kind: notifications.kind,
            metadata: notifications.metadata,
            entityType: notifications.entityType,
            entityId: notifications.entityId,
            workspaceId: notifications.workspaceId,
            commentId: notifications.commentId,
            readAt: notifications.readAt,
            createdAt: notifications.createdAt,
            createdAtCursor:
              notificationCursor.cursorValue.as("created_at_cursor"),
            itemKey: notificationItemKeySql(notifications).as("item_key"),
          })
          .from(notifications)
          .where(
            and(
              inNotificationInbox(notifications, inbox),
              cursor === null
                ? undefined
                : notificationCursor.keysetAfter({
                    cursor,
                    idColumn: notifications.id,
                    direction: "descending",
                  }),
              // An item stands where its newest event does, on one page only.
              notExists(
                tx
                  .select({ id: newer.id })
                  .from(newer)
                  .where(
                    and(
                      inNotificationInbox(newer, inbox),
                      sameNotificationItem(newer, notifications),
                      isLaterNotification(newer, notifications),
                    ),
                  ),
              ),
            ),
          )
          .orderBy(desc(notifications.createdAt), desc(notifications.id))
          .limit(limit + 1);
        const muteStates = await readMuteStates(
          tx,
          pageRows.map(({ entityId, entityType }) => ({
            entityId,
            entityType,
            userId: user.id,
          })),
        );
        return {
          rows: pageRows.map((row, index) => ({
            ...row,
            muteState: muteStates[index] ?? null,
          })),
          items: await readNotificationItems(tx, pageRows),
          unreadByItem: await readUnreadEvents(
            tx,
            inbox,
            pageRows.map(({ itemKey }) => itemKey),
          ),
          // Counted server-side on every page so the badge is the truth for the
          // whole history, not for the page the client happens to hold.
          unreadCount: await readUnreadCountInTx(tx, inbox),
        };
      }),
    );

    const page = createCursorPage({
      rows: rows.map((row, index) => ({ row, item: items[index] })),
      limit,
      cursorForItem: ({ row }) =>
        notificationCursor.encode(row.createdAtCursor, row.id),
    });

    return Result.ok({
      items: page.items.map(({ item, row }) => ({
        ...toNotificationListItem(
          row,
          unreadByItem.get(row.itemKey),
          item ?? panic("Every listed row has its item read"),
        ),
        // Null for what cannot be silenced: some item types, and an item
        // that is gone or out of the caller's reach.
        muteState: item?.status === "unavailable" ? null : row.muteState,
      })),
      nextCursor: page.nextCursor,
      limit: page.limit,
      unreadCount,
    });
  },
);

export default listNotifications;
