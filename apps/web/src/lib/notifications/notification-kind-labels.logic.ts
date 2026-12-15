import type { NotificationChannel } from "@stll/api-contract/notification-preferences";
import {
  NOTIFICATION_KIND,
  NOTIFICATION_KINDS,
} from "@stll/api-contract/notifications";
import type { NotificationKind } from "@stll/api-contract/notifications";

/** What each kind of notification is called where a person chooses how it
 *  reaches them. */
export const NOTIFICATION_KIND_LABELS = {
  [NOTIFICATION_KIND.MENTION]: {
    title: "notifications.preferences.kinds.mention.title",
    description: "notifications.preferences.kinds.mention.description",
  },
  [NOTIFICATION_KIND.TASK_ASSIGNED]: {
    title: "notifications.preferences.kinds.taskAssigned.title",
    description: "notifications.preferences.kinds.taskAssigned.description",
  },
  [NOTIFICATION_KIND.REPORT_EXPORT_SUCCEEDED]: {
    title: "notifications.preferences.kinds.reportExportSucceeded.title",
    description:
      "notifications.preferences.kinds.reportExportSucceeded.description",
  },
  [NOTIFICATION_KIND.REPORT_EXPORT_FAILED]: {
    title: "notifications.preferences.kinds.reportExportFailed.title",
    description:
      "notifications.preferences.kinds.reportExportFailed.description",
  },
  [NOTIFICATION_KIND.FLOW_RUN_COMPLETED]: {
    title: "notifications.preferences.kinds.flowRunCompleted.title",
    description: "notifications.preferences.kinds.flowRunCompleted.description",
  },
  [NOTIFICATION_KIND.FLOW_RUN_FAILED]: {
    title: "notifications.preferences.kinds.flowRunFailed.title",
    description: "notifications.preferences.kinds.flowRunFailed.description",
  },
  [NOTIFICATION_KIND.FLOW_RUN_AWAITING_APPROVAL]: {
    title: "notifications.preferences.kinds.flowRunAwaitingApproval.title",
    description:
      "notifications.preferences.kinds.flowRunAwaitingApproval.description",
  },
  [NOTIFICATION_KIND.LOCAL_RUN_LIMIT_RESET]: {
    title: "notifications.preferences.kinds.localRunLimitReset.title",
    description:
      "notifications.preferences.kinds.localRunLimitReset.description",
  },
  [NOTIFICATION_KIND.ANNOUNCEMENT]: {
    title: "notifications.preferences.kinds.announcement.title",
    description: "notifications.preferences.kinds.announcement.description",
  },
} as const satisfies Record<
  NotificationKind,
  {
    title: `notifications.preferences.kinds.${string}.title`;
    description: `notifications.preferences.kinds.${string}.description`;
  }
>;

// Where each kind sits, by who causes it: someone asking something of you
// first, then your own work's results, then what the organization posts. A
// kind added to the contract fails to compile here until it has a place.
const NOTIFICATION_KIND_RANK = {
  [NOTIFICATION_KIND.MENTION]: 1,
  [NOTIFICATION_KIND.TASK_ASSIGNED]: 2,
  [NOTIFICATION_KIND.FLOW_RUN_AWAITING_APPROVAL]: 3,
  [NOTIFICATION_KIND.FLOW_RUN_FAILED]: 4,
  [NOTIFICATION_KIND.FLOW_RUN_COMPLETED]: 5,
  [NOTIFICATION_KIND.LOCAL_RUN_LIMIT_RESET]: 6,
  [NOTIFICATION_KIND.REPORT_EXPORT_SUCCEEDED]: 7,
  [NOTIFICATION_KIND.REPORT_EXPORT_FAILED]: 8,
  [NOTIFICATION_KIND.ANNOUNCEMENT]: 9,
} as const satisfies Record<NotificationKind, number>;

/** The order kinds are listed in where a person chooses how each reaches
 *  them. */
export const NOTIFICATION_KIND_ORDER: readonly NotificationKind[] =
  NOTIFICATION_KINDS.toSorted(
    (left, right) =>
      NOTIFICATION_KIND_RANK[left] - NOTIFICATION_KIND_RANK[right],
  );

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
