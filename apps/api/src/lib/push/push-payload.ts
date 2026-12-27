import { documentCommentKey } from "@stll/api-contract/document-comment";
import {
  MOBILE_PUSH_DATA_KEY,
  MOBILE_PUSH_DATA_VERSION,
} from "@stll/api-contract/mobile-push";
import type { MobilePushPayload } from "@stll/api-contract/mobile-push";
import type {
  DocumentCommentRef,
  NotificationEntityType,
  NotificationKind,
} from "@stll/api-contract/notifications";
import { resolveUiLocale } from "@stll/locales";
import { pushAlert } from "@stll/transactional/push/notification-details";
import type { NotificationDetails } from "@stll/transactional/push/notification-details";

/**
 * The parts of a notification an alert may name: its pointer, and what it is
 * about as `readNotificationDetails` decided at send time (null when the
 * organization keeps details out of alerts).
 */
export type PushNotificationPointer = {
  id: string;
  kind: NotificationKind;
  organizationId: string;
  workspaceId: string | null;
  entityType: NotificationEntityType | null;
  entityId: string | null;
  commentId: string | null;
  documentComment: DocumentCommentRef | null;
  details: NotificationDetails;
};

/** iOS shows at most this on the app icon; the in-app badge is exact. */
const BADGE_MAX = 999;

/**
 * The APNs payload for one notification on one device: the kind's fixed
 * sentence in the device's language, with the item, its matter and who
 * caused it unless the organization keeps details out, how many items hold
 * unread news as the badge, and the opaque ids the app opens the notification by.
 */
export const buildMobilePushPayload = ({
  notification,
  locale,
  unreadCount,
}: {
  notification: PushNotificationPointer;
  locale: string;
  unreadCount: number | null;
}): MobilePushPayload => ({
  aps: {
    alert: pushAlert(
      resolveUiLocale(locale) ?? "en",
      notification.kind,
      notification.details,
    ),
    sound: "default",
    ...(unreadCount === null
      ? {}
      : { badge: Math.min(Math.max(unreadCount, 0), BADGE_MAX) }),
  },
  [MOBILE_PUSH_DATA_KEY]: {
    v: MOBILE_PUSH_DATA_VERSION,
    kind: notification.kind,
    notificationId: notification.id,
    organizationId: notification.organizationId,
    workspaceId: notification.workspaceId,
    entityType: notification.entityType,
    entityId: notification.entityId,
    commentId: notification.commentId,
    documentCommentId:
      notification.documentComment === null
        ? null
        : documentCommentKey(notification.documentComment),
    documentPropertyId: notification.documentComment?.propertyId ?? null,
  },
});
