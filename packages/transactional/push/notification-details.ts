import type { NotificationKind } from "@stll/api-contract/notifications";

import { getTranslator } from "../i18n/translate";
import type { SupportedLang } from "../i18n/translate";
import { pushAlertBody } from "./push-alert";

/**
 * What a notification email or push alert may name about the thing it is
 * about. Closed, so every field has a label in every language.
 */
export const NOTIFICATION_DETAIL_FIELD = {
  /** The task that was assigned. */
  TASK: "task",
  /** The item a comment mentioning the person sits on. */
  ITEM: "item",
  WORKFLOW: "workflow",
  REPORT: "report",
  CHAT: "chat",
  ANNOUNCEMENT: "announcement",
  MENTIONED_BY: "mentionedBy",
  ASSIGNED_BY: "assignedBy",
  COMMENT_BY: "commentBy",
  SHARED_BY: "sharedBy",
  MATTER: "matter",
} as const;
export type NotificationDetailField =
  (typeof NOTIFICATION_DETAIL_FIELD)[keyof typeof NOTIFICATION_DETAIL_FIELD];

export type NotificationDetail = {
  field: NotificationDetailField;
  /** Plain text, already capped; rendering escapes it. */
  value: string;
};

/**
 * What a notification is about, in display order, or null when its
 * organization keeps details out of emails and alerts.
 */
export type NotificationDetails = readonly NotificationDetail[] | null;

const LABEL_KEYS = {
  [NOTIFICATION_DETAIL_FIELD.TASK]: "notificationDetails.task",
  [NOTIFICATION_DETAIL_FIELD.ITEM]: "notificationDetails.item",
  [NOTIFICATION_DETAIL_FIELD.WORKFLOW]: "notificationDetails.workflow",
  [NOTIFICATION_DETAIL_FIELD.REPORT]: "notificationDetails.report",
  [NOTIFICATION_DETAIL_FIELD.CHAT]: "notificationDetails.chat",
  [NOTIFICATION_DETAIL_FIELD.ANNOUNCEMENT]: "notificationDetails.announcement",
  [NOTIFICATION_DETAIL_FIELD.MENTIONED_BY]: "notificationDetails.mentionedBy",
  [NOTIFICATION_DETAIL_FIELD.ASSIGNED_BY]: "notificationDetails.assignedBy",
  [NOTIFICATION_DETAIL_FIELD.COMMENT_BY]: "notificationDetails.commentBy",
  [NOTIFICATION_DETAIL_FIELD.SHARED_BY]: "notificationDetails.sharedBy",
  [NOTIFICATION_DETAIL_FIELD.MATTER]: "notificationDetails.matter",
} as const satisfies Record<
  NotificationDetailField,
  `notificationDetails.${string}`
>;

/** The label a detail is shown under, in `lang`. */
export const notificationDetailLabel = (
  lang: SupportedLang,
  field: NotificationDetailField,
): string => getTranslator(lang)(LABEL_KEYS[field]);

const isPerson = (field: NotificationDetailField) =>
  field === NOTIFICATION_DETAIL_FIELD.MENTIONED_BY ||
  field === NOTIFICATION_DETAIL_FIELD.ASSIGNED_BY ||
  field === NOTIFICATION_DETAIL_FIELD.COMMENT_BY ||
  field === NOTIFICATION_DETAIL_FIELD.SHARED_BY;

export type PushAlert = { title?: string; subtitle?: string; body: string };

/**
 * A push alert for a notification: the kind's fixed sentence, and with
 * details the item as the title, its matter as the subtitle and who caused
 * it under the sentence.
 */
export const pushAlert = (
  lang: SupportedLang,
  kind: NotificationKind,
  details: NotificationDetails,
): PushAlert => {
  const sentence = pushAlertBody(lang, kind);
  if (details === null) {
    return { body: sentence };
  }
  const matter = details.find(
    ({ field }) => field === NOTIFICATION_DETAIL_FIELD.MATTER,
  );
  const subject = details.find(
    ({ field }) =>
      field !== NOTIFICATION_DETAIL_FIELD.MATTER && !isPerson(field),
  );
  const person = details.find(({ field }) => isPerson(field));
  const title = subject?.value ?? matter?.value;
  const subtitle = subject === undefined ? undefined : matter?.value;
  return {
    ...(title === undefined ? {} : { title }),
    ...(subtitle === undefined ? {} : { subtitle }),
    body:
      person === undefined
        ? sentence
        : `${sentence}\n${notificationDetailLabel(lang, person.field)}: ${person.value}`,
  };
};
