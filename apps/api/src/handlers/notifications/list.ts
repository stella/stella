import { panic, Result } from "better-result";
import { and, count, desc, eq, gt, inArray, isNull, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import * as v from "valibot";

import { numberFromString } from "@stll/api-contract/http-input";
import { NOTIFICATION_KIND } from "@stll/api-contract/notifications";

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
  toLiveKind,
  toLiveNotification,
} from "@/api/lib/notifications/live-notifications";
import type { LiveNotification } from "@/api/lib/notifications/live-notifications";
import {
  inNotificationInbox,
  readNotificationItems,
  readUnreadCountInTx,
  sameNotificationItem,
} from "@/api/lib/notifications/notification-items";
import type { NotificationInbox } from "@/api/lib/notifications/notification-items";
import { readMuteStates } from "@/api/lib/notifications/notification-mutes";
import { createCursorPage } from "@/api/lib/pagination";
import { normalizeTenantPageLimit } from "@/api/lib/rate-limit/action-size-limits";

import {
  notificationCursor,
  notificationCursorOn,
  toNotificationListItem,
} from "./read-model";
import type { UnreadNotificationEvents } from "./read-model";

const config = {
  effect: "unverified",
  contract: "patch",
  description:
    "List the caller's own notifications in their active organization, one row " +
    "per item they are about, newest first, with how many items are unread. " +
    "Each row says the item's newest news and how many of its events are " +
    "unread, and whether the caller silenced the item. Notifications are " +
    "awareness pointers (mentions, comments, finished exports, " +
    "announcements) and carry no work state; they are read or unread and " +
    "nothing else.",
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

/** An event of the inbox, beside the one a page lists. */
const event = alias(notifications, "event");

type ItemPage = {
  cursor: ReturnType<typeof notificationCursor.decode>;
  inbox: NotificationInbox;
  limit: number;
};

/**
 * The newest event of each item, newest first, `limit` of them after `cursor`.
 *
 * One pass over the inbox: an item's events are sorted, never compared with
 * each other, so an item with thousands of them costs what as many items do.
 */
const newestEventIds = (
  tx: Transaction,
  { cursor, inbox, limit }: ItemPage,
) => {
  // What points at nothing is an item of its own.
  const ownItem = sql`case when ${event.entityId} is null then ${event.id} end`;
  const newest = tx
    .selectDistinctOn([event.entityType, event.entityId, ownItem], {
      id: event.id,
      createdAt: event.createdAt,
    })
    .from(event)
    .where(inNotificationInbox(event, inbox))
    // SAFETY: one person's inbox, cut to the page by the query around it; a
    // limit here would cut items by their id.
    // oxlint-disable-next-line require-query-limit/require-query-limit -- the enclosing page query applies the limit; see SAFETY above
    .orderBy(
      desc(event.entityType),
      desc(event.entityId),
      desc(ownItem),
      desc(event.createdAt),
      desc(event.id),
    )
    .as("newest_event");
  return tx
    .select({ id: newest.id })
    .from(newest)
    .where(
      cursor === null
        ? undefined
        : notificationCursorOn(newest.createdAt).keysetAfter({
            cursor,
            idColumn: newest.id,
            direction: "descending",
          }),
    )
    .orderBy(desc(newest.createdAt), desc(newest.id))
    .limit(limit);
};

type PageRow = LiveNotification<
  Pick<
    typeof notifications.$inferSelect,
    | "commentId"
    | "documentComment"
    | "entityId"
    | "entityType"
    | "id"
    | "kind"
    | "metadata"
    | "readAt"
  >
>;

/**
 * What is unread in the item of each row, by the row's id; an item all read
 * has no entry. Every item is looked up by its pointer, through
 * `notifications_item_idx`.
 */
const readUnreadEvents = async (
  tx: Transaction,
  inbox: NotificationInbox,
  rows: readonly PageRow[],
): Promise<Map<string, UnreadNotificationEvents>> => {
  const unread = new Map<string, UnreadNotificationEvents>();
  const pointing: SafeId<"notification">[] = [];
  for (const row of rows) {
    if (row.entityId !== null) {
      pointing.push(row.id);
    } else if (row.readAt === null) {
      // It points at nothing, so it is all there is to its item.
      unread.set(row.id, {
        count: 1,
        told: {
          kind: row.kind,
          metadata: row.metadata,
          commentId: row.commentId,
          documentComment: row.documentComment,
        },
      });
    }
  }
  if (pointing.length === 0) {
    return unread;
  }
  const unreadOfItem = and(
    inNotificationInbox(event, inbox),
    sameNotificationItem(event, notifications),
    isNull(event.readAt),
  );
  const total = tx
    .select({ count: count().as("unread_count") })
    .from(event)
    .where(unreadOfItem)
    .as("total");
  // A mention of the reader outranks whatever came after it.
  const told = tx
    .select({
      kind: event.kind,
      metadata: event.metadata,
      commentId: event.commentId,
      documentComment: event.documentComment,
    })
    .from(event)
    .where(unreadOfItem)
    .orderBy(
      desc(eq(event.kind, NOTIFICATION_KIND.MENTION)),
      desc(event.createdAt),
      desc(event.id),
    )
    .limit(1)
    .as("told_event");
  const found = await tx
    .select({
      id: notifications.id,
      count: total.count,
      kind: told.kind,
      metadata: told.metadata,
      commentId: told.commentId,
      documentComment: told.documentComment,
    })
    .from(notifications)
    .innerJoinLateral(total, gt(total.count, 0))
    .innerJoinLateral(told, sql`true`)
    .where(inArray(notifications.id, pointing))
    .limit(pointing.length);
  for (const { id, count: unreadEvents, ...toldEvent } of found) {
    const kind =
      toLiveKind(toldEvent.kind) ?? panic("The inbox holds only live kinds");
    unread.set(id, { count: unreadEvents, told: { ...toldEvent, kind } });
  }
  return unread;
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

    const { items, rows, unreadByRow, unreadCount } = yield* Result.await(
      safeDb(async (tx) => {
        const storedRows = await tx
          .select({
            id: notifications.id,
            kind: notifications.kind,
            metadata: notifications.metadata,
            entityType: notifications.entityType,
            entityId: notifications.entityId,
            commentId: notifications.commentId,
            documentComment: notifications.documentComment,
            workspaceId: notifications.workspaceId,
            readAt: notifications.readAt,
            createdAt: notifications.createdAt,
            createdAtCursor:
              notificationCursor.cursorValue.as("created_at_cursor"),
          })
          .from(notifications)
          .where(
            inArray(
              notifications.id,
              newestEventIds(tx, { cursor, inbox, limit: limit + 1 }),
            ),
          )
          .orderBy(desc(notifications.createdAt), desc(notifications.id))
          .limit(limit + 1);
        const pageRows = storedRows.map(
          (row) =>
            toLiveNotification(row) ?? panic("The inbox holds only live kinds"),
        );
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
          unreadByRow: await readUnreadEvents(tx, inbox, pageRows),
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
          unreadByRow.get(row.id),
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
