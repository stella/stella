import { Result } from "better-result";
import { and, isNull } from "drizzle-orm";

import { notifications } from "@/api/db/schema";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import {
  inNotificationInbox,
  readUnreadCountInTx,
} from "@/api/lib/notifications/notification-items";
import type { NotificationInbox } from "@/api/lib/notifications/notification-items";

const config = {
  effect: "write",
  contract: "patch",
  description:
    "Mark every unread notification the caller has in their active " +
    "organization as read. Notifications in the caller's other organizations " +
    "are untouched. Answers with how many were marked.",
  // permissions-exempt: the write touches only the caller's own notification
  // rows (user-scoped RLS); workspace:read is the access floor.
  permissions: { workspace: ["read"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: { type: "internal", reason: "native_tool_ui" },
  access: "write",
  aggregateMutation: {
    type: "independent",
    reason:
      "Marks the caller's unread notification rows read without modifying any shared aggregate.",
  },
} satisfies HandlerConfig;

const markAllNotificationsRead = createSafeRootHandler(
  config,
  async function* ({ safeDb, session, user }) {
    const inbox: NotificationInbox = {
      organizationId: session.activeOrganizationId,
      userId: user.id,
    };
    const { markedCount, unreadCount } = yield* Result.await(
      safeDb(async (tx) => {
        // audit: skip — per-user read-state bookkeeping; no shared resource changes
        const rows = await tx
          .update(notifications)
          .set({ readAt: new Date() })
          .where(
            and(
              // Rows kept out of the inbox wait for their push or email.
              inNotificationInbox(notifications, inbox),
              isNull(notifications.readAt),
            ),
          )
          .returning({ id: notifications.id });
        // Counted after the update rather than assumed to be zero: a notification
        // filed between the UPDATE and this read is genuinely unread, and a hard
        // zero would clear the badge and the favicon dot for it. Same read the
        // single-notification endpoint answers with, so the two cannot disagree.
        const unread = await readUnreadCountInTx(tx, inbox);
        return { markedCount: rows.length, unreadCount: unread };
      }),
    );

    return Result.ok({ markedCount, unreadCount });
  },
);

export default markAllNotificationsRead;
