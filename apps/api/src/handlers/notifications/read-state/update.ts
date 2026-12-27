import { Result } from "better-result";
import { and, eq, exists, isNull, or } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import { resultTx } from "@/api/db/safe-db";
import { notifications } from "@/api/db/schema";
import { notificationParamsSchema } from "@/api/handlers/notifications/read-model";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { isLiveNotification } from "@/api/lib/notifications/live-notifications";
import {
  isLaterNotification,
  readUnreadCountInTx,
  sameNotificationItem,
} from "@/api/lib/notifications/notification-items";
import { noResourceSetUpdates } from "@/api/lib/resource-set-realtime";

const config = {
  effect: "write",
  contract: "patch",
  description:
    "Mark one of the caller's notifications read, with every earlier one " +
    "about the same item. News that came after it stays unread. Idempotent: " +
    "marking an already-read notification succeeds and changes nothing. " +
    "Answers with how many items are still unread.",
  // permissions-exempt: the write touches only the caller's own notification
  // rows (user-scoped RLS); workspace:read is the access floor.
  permissions: { workspace: ["read"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: {
    type: "capability",
    reason: "notification_inbox",
    consumesServices: false,
  },
  realtime: noResourceSetUpdates(
    "Read state belongs only to the caller, who receives the updated unread count in this response.",
  ),
  access: "write",
  params: notificationParamsSchema,
  aggregateMutation: {
    type: "independent",
    reason:
      "Updates the caller's own notifications of one item idempotently; unread count is a read-only response projection.",
  },
} satisfies HandlerConfig;

/** The notification the reader opened: the newest one of its item on screen. */
const opened = alias(notifications, "opened");

const markNotificationRead = createSafeRootHandler(
  config,
  async function* ({ params, safeDb, session, user }) {
    const unreadCount = yield* Result.await(
      resultTx(safeDb, async (tx) => {
        // audit: skip — per-user read-state bookkeeping; no shared resource changes
        const rows = await tx
          .update(notifications)
          .set({ readAt: new Date() })
          .where(
            and(
              eq(notifications.userId, user.id),
              eq(notifications.organizationId, session.activeOrganizationId),
              isLiveNotification(notifications),
              // Preserve the original read instant on a repeat click.
              isNull(notifications.readAt),
              exists(
                tx
                  .select({ id: opened.id })
                  .from(opened)
                  .where(
                    and(
                      eq(opened.id, params.notificationId),
                      isLiveNotification(opened),
                      or(
                        eq(notifications.id, opened.id),
                        and(
                          // Rows kept out of the inbox were not on screen, and
                          // wait for their push or email.
                          eq(notifications.inInbox, true),
                          sameNotificationItem(notifications, opened),
                          isLaterNotification(opened, notifications),
                        ),
                      ),
                    ),
                  ),
              ),
            ),
          )
          .returning({ id: notifications.id });

        if (rows.length === 0) {
          // Either already read or not the caller's. Distinguish so a stale panel
          // does not surface an error for a notification it already marked.
          const known = await tx.$count(
            notifications,
            and(
              eq(notifications.id, params.notificationId),
              eq(notifications.userId, user.id),
              eq(notifications.organizationId, session.activeOrganizationId),
              isLiveNotification(notifications),
            ),
          );
          if (known === 0) {
            return Result.err(
              new HandlerError({
                status: 404,
                message: "Notification not found",
              }),
            );
          }
        }

        return Result.ok(
          await readUnreadCountInTx(tx, {
            organizationId: session.activeOrganizationId,
            userId: user.id,
          }),
        );
      }),
    );
    return Result.ok({ unreadCount });
  },
);

export default markNotificationRead;
