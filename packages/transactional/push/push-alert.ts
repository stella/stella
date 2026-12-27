import { NOTIFICATION_KIND } from "@stll/api-contract/notifications";
import type { NotificationKind } from "@stll/api-contract/notifications";

import { getTranslator } from "../i18n/translate";
import type { SupportedLang } from "../i18n/translate";

/**
 * One fixed sentence per notification kind, with no parameters. What the
 * alert is about travels beside it as separate, capped details
 * (`./notification-details.ts`), and only when the organization allows
 * them; with details off, this sentence is the whole alert. A report export
 * reuses its parameter-free email subject.
 */
const PUSH_ALERT_KEYS = {
  [NOTIFICATION_KIND.MENTION]: "pushAlert.mention",
  [NOTIFICATION_KIND.COMMENT]: "pushAlert.comment",
  [NOTIFICATION_KIND.CHAT_COMMENT]: "pushAlert.chatComment",
  [NOTIFICATION_KIND.CHAT_SHARED]: "pushAlert.chatShared",
  [NOTIFICATION_KIND.REPORT_EXPORT_SUCCEEDED]:
    "reportExportStatus.completedSubject",
  [NOTIFICATION_KIND.REPORT_EXPORT_FAILED]: "reportExportStatus.failedSubject",
  [NOTIFICATION_KIND.FLOW_RUN_COMPLETED]: "pushAlert.flowRunCompleted",
  [NOTIFICATION_KIND.FLOW_RUN_FAILED]: "pushAlert.flowRunFailed",
  [NOTIFICATION_KIND.FLOW_RUN_AWAITING_APPROVAL]:
    "pushAlert.flowRunAwaitingApproval",
  [NOTIFICATION_KIND.ANNOUNCEMENT]: "pushAlert.announcement",
  [NOTIFICATION_KIND.TASK_ASSIGNED]: "pushAlert.taskAssigned",
  [NOTIFICATION_KIND.INBOX_ITEM_PASSED_ON]: "pushAlert.inboxItemPassedOn",
  [NOTIFICATION_KIND.REQUEST_ACCEPTED]: "pushAlert.requestAccepted",
  [NOTIFICATION_KIND.REQUEST_DECLINED]: "pushAlert.requestDeclined",
  [NOTIFICATION_KIND.REQUEST_REOPENED]: "pushAlert.requestReopened",
  [NOTIFICATION_KIND.LOCAL_RUN_LIMIT_RESET]: "pushAlert.localRunLimitReset",
} as const satisfies Record<
  NotificationKind,
  `pushAlert.${string}` | `reportExportStatus.${string}Subject`
>;

/** The alert text for a notification of `kind`, in `lang`. */
export const pushAlertBody = (
  lang: SupportedLang,
  kind: NotificationKind,
): string => getTranslator(lang)(PUSH_ALERT_KEYS[kind]);
