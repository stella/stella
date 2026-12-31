import type { NotificationChannel } from "@stll/api-contract/notification-preferences";
import {
  NOTIFICATION_KIND,
  NOTIFICATION_KIND_MESSAGE_KEY,
} from "@stll/api-contract/notifications";
import type { NotificationKind } from "@stll/api-contract/notifications";

/** The message keys of one kind's title and description. */
const labelsOf = <TKind extends NotificationKind>(kind: TKind) => {
  const key = NOTIFICATION_KIND_MESSAGE_KEY[kind];
  return {
    title: `notifications.preferences.kinds.${key}.title` as const,
    description: `notifications.preferences.kinds.${key}.description` as const,
  };
};

/** What each kind of notification is called where a person chooses how it
 *  reaches them. */
export const NOTIFICATION_KIND_LABELS = {
  [NOTIFICATION_KIND.MENTION]: labelsOf(NOTIFICATION_KIND.MENTION),
  [NOTIFICATION_KIND.COMMENT]: labelsOf(NOTIFICATION_KIND.COMMENT),
  [NOTIFICATION_KIND.CHAT_COMMENT]: labelsOf(NOTIFICATION_KIND.CHAT_COMMENT),
  [NOTIFICATION_KIND.CHAT_SHARED]: labelsOf(NOTIFICATION_KIND.CHAT_SHARED),
  [NOTIFICATION_KIND.TASK_ASSIGNED]: labelsOf(NOTIFICATION_KIND.TASK_ASSIGNED),
  [NOTIFICATION_KIND.INBOX_ITEM_PASSED_ON]: labelsOf(
    NOTIFICATION_KIND.INBOX_ITEM_PASSED_ON,
  ),
  [NOTIFICATION_KIND.INBOUND_EMAIL_REFUSED]: labelsOf(
    NOTIFICATION_KIND.INBOUND_EMAIL_REFUSED,
  ),
  [NOTIFICATION_KIND.REQUEST_ACCEPTED]: labelsOf(
    NOTIFICATION_KIND.REQUEST_ACCEPTED,
  ),
  [NOTIFICATION_KIND.REQUEST_DECLINED]: labelsOf(
    NOTIFICATION_KIND.REQUEST_DECLINED,
  ),
  [NOTIFICATION_KIND.REQUEST_REOPENED]: labelsOf(
    NOTIFICATION_KIND.REQUEST_REOPENED,
  ),
  [NOTIFICATION_KIND.REPORT_EXPORT_SUCCEEDED]: labelsOf(
    NOTIFICATION_KIND.REPORT_EXPORT_SUCCEEDED,
  ),
  [NOTIFICATION_KIND.REPORT_EXPORT_FAILED]: labelsOf(
    NOTIFICATION_KIND.REPORT_EXPORT_FAILED,
  ),
  [NOTIFICATION_KIND.LOCAL_RUN_LIMIT_RESET]: labelsOf(
    NOTIFICATION_KIND.LOCAL_RUN_LIMIT_RESET,
  ),
  [NOTIFICATION_KIND.DRAFT_KEPT]: labelsOf(NOTIFICATION_KIND.DRAFT_KEPT),
  [NOTIFICATION_KIND.ANNOUNCEMENT]: labelsOf(NOTIFICATION_KIND.ANNOUNCEMENT),
} as const satisfies Record<
  NotificationKind,
  {
    title: `notifications.preferences.kinds.${string}.title`;
    description: `notifications.preferences.kinds.${string}.description`;
  }
>;

/** Kinds whose title says all there is to say. */
const TITLE_ONLY_KINDS: ReadonlySet<NotificationKind> = new Set([
  NOTIFICATION_KIND.TASK_ASSIGNED,
  NOTIFICATION_KIND.INBOX_ITEM_PASSED_ON,
]);

/** The line under a kind's title, for the kinds that need one. */
export const notificationKindDescription = (kind: NotificationKind) =>
  TITLE_ONLY_KINDS.has(kind)
    ? undefined
    : NOTIFICATION_KIND_LABELS[kind].description;

/** What each channel's column is called, in the order the columns show. Keys
 *  are the channel values themselves, so this module stays safe for pending
 *  views. */
export const NOTIFICATION_CHANNEL_LABELS = {
  in_app: "notifications.preferences.channel.inApp",
  push: "notifications.preferences.channel.push",
  email: "common.email",
} as const satisfies Record<
  NotificationChannel,
  `notifications.preferences.channel.${string}` | "common.email"
>;
