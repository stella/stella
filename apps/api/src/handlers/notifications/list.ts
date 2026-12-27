import { Result } from "better-result";
import type { SQL } from "drizzle-orm";
import { desc, eq } from "drizzle-orm";
import * as v from "valibot";

import { numberFromString } from "@stll/api-contract/http-input";

import { allOf } from "@/api/db/predicates";
import { notifications } from "@/api/db/schema";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import {
  paginationCursorSchema,
  paginationLimitSchema,
} from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { LIMITS } from "@/api/lib/limits";
import { createCursorPage } from "@/api/lib/pagination";
import { normalizeTenantPageLimit } from "@/api/lib/rate-limit/action-size-limits";

import {
  notificationCursor,
  readUnreadCountInTx,
  toNotificationListItem,
} from "./read-model";

const config = {
  effect: "unverified",
  contract: "patch",
  description:
    "List the caller's own notifications in their active organization, newest " +
    "first, with the unread count. Notifications are awareness pointers " +
    "(mentions, finished exports, flow-run outcomes, announcements) and carry " +
    "no work state; they are read or unread and nothing else.",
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
    const conditions: SQL[] = [
      eq(notifications.userId, user.id),
      eq(notifications.organizationId, session.activeOrganizationId),
      // A kind the person turned off in the app is filed only for push or
      // email, and stays out of the inbox.
      eq(notifications.inInbox, true),
    ];
    if (cursor) {
      const keysetCondition = notificationCursor.keysetAfter({
        cursor,
        idColumn: notifications.id,
        direction: "descending",
      });
      if (keysetCondition) {
        conditions.push(keysetCondition);
      }
    }

    const { rows, unreadCount } = yield* Result.await(
      safeDb(async (tx) => {
        const pageRows = await tx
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
          .where(allOf(conditions))
          .orderBy(desc(notifications.createdAt), desc(notifications.id))
          .limit(limit + 1);
        // Counted server-side on every page so the badge is the truth for the
        // whole history, not for the page the client happens to hold.
        const unread = await readUnreadCountInTx(tx, {
          organizationId: session.activeOrganizationId,
          userId: user.id,
        });
        return { rows: pageRows, unreadCount: unread };
      }),
    );

    const page = createCursorPage({
      rows,
      limit,
      cursorForItem: (item) =>
        notificationCursor.encode(item.createdAtCursor, item.id),
    });

    return Result.ok({
      items: page.items.map(toNotificationListItem),
      nextCursor: page.nextCursor,
      limit: page.limit,
      unreadCount,
    });
  },
);

export default listNotifications;
