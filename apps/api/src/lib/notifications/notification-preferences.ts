import { Result } from "better-result";

import {
  NOTIFICATION_CHANNEL,
  NOTIFICATION_CHANNELS,
} from "@stll/api-contract/notification-preferences";
import type {
  NotificationChannel,
  NotificationChannelSet,
  NotificationPreferenceMatrix,
  NotificationPreferencesResponse,
} from "@stll/api-contract/notification-preferences";
import {
  NOTIFICATION_KIND,
  NOTIFICATION_KINDS,
} from "@stll/api-contract/notifications";
import type { NotificationKind } from "@stll/api-contract/notifications";

import { isRecord } from "@/api/lib/type-guards";

/*
 * The one owner of how notifications reach a person. Every kind has a default
 * per channel; a person's changes are stored as overrides of those defaults
 * (`user.notification_overrides`) and every delivery decision reads them
 * through `notificationChannelEnabled`.
 */

const channels = (
  inApp: boolean,
  push: boolean,
  email: boolean,
): NotificationChannelSet => ({
  [NOTIFICATION_CHANNEL.IN_APP]: inApp,
  [NOTIFICATION_CHANNEL.PUSH]: push,
  [NOTIFICATION_CHANNEL.EMAIL]: email,
});

/**
 * Every kind shows in the app. A phone buzzes and an email goes out for what
 * asks something of the person; a chat they asked to hear about once their
 * agent can continue also reaches their phone, and an export they started
 * mails them its outcome, since they asked for both. A comment that names
 * nobody reaches the phone but sends no email unless they ask for it, and
 * neither does a chat shared with them. What moves through the Inbox stays in
 * the app unless they ask for more. An email of theirs that was refused also
 * reaches their phone: they still have it and can send it again.
 */
export const NOTIFICATION_CHANNEL_DEFAULTS = {
  [NOTIFICATION_KIND.MENTION]: channels(true, true, true),
  [NOTIFICATION_KIND.COMMENT]: channels(true, true, false),
  [NOTIFICATION_KIND.CHAT_COMMENT]: channels(true, true, false),
  [NOTIFICATION_KIND.CHAT_SHARED]: channels(true, true, false),
  [NOTIFICATION_KIND.TASK_ASSIGNED]: channels(true, true, true),
  [NOTIFICATION_KIND.INBOX_ITEM_PASSED_ON]: channels(true, false, false),
  [NOTIFICATION_KIND.REQUEST_ACCEPTED]: channels(true, false, false),
  [NOTIFICATION_KIND.REQUEST_DECLINED]: channels(true, false, false),
  [NOTIFICATION_KIND.REQUEST_REOPENED]: channels(true, false, false),
  [NOTIFICATION_KIND.LOCAL_RUN_LIMIT_RESET]: channels(true, true, false),
  [NOTIFICATION_KIND.INBOUND_EMAIL_REFUSED]: channels(true, true, false),
  [NOTIFICATION_KIND.DRAFT_KEPT]: channels(true, true, true),
  [NOTIFICATION_KIND.REPORT_EXPORT_SUCCEEDED]: channels(true, false, true),
  [NOTIFICATION_KIND.REPORT_EXPORT_FAILED]: channels(true, false, true),
  [NOTIFICATION_KIND.ANNOUNCEMENT]: channels(true, false, false),
} as const satisfies NotificationPreferenceMatrix;

/** What one person changed: only the cells that differ from the defaults. */
export type NotificationOverrides = Partial<
  Record<NotificationKind, Partial<NotificationChannelSet>>
>;

/** Builds overrides holding only the cells `cell` sets away from the default. */
const normalizeOverrides = (
  cell: (kind: NotificationKind, channel: NotificationChannel) => boolean,
): NotificationOverrides =>
  Object.fromEntries(
    NOTIFICATION_KINDS.flatMap((kind) => {
      const changed = NOTIFICATION_CHANNELS.flatMap((channel) => {
        const enabled = cell(kind, channel);
        return enabled === NOTIFICATION_CHANNEL_DEFAULTS[kind][channel]
          ? []
          : [[channel, enabled] as const];
      });
      return changed.length === 0
        ? []
        : [[kind, Object.fromEntries(changed)] as const];
    }),
  );

/** Whether `kind` reaches the person on `channel`. */
export const notificationChannelEnabled = (
  overrides: NotificationOverrides,
  kind: NotificationKind,
  channel: NotificationChannel,
): boolean =>
  overrides[kind]?.[channel] ?? NOTIFICATION_CHANNEL_DEFAULTS[kind][channel];

/** Every kind on every channel, as the person has it now. */
export const resolveNotificationPreferences = (
  overrides: NotificationOverrides,
): NotificationPreferenceMatrix => {
  const entry = (kind: NotificationKind): NotificationChannelSet =>
    channels(
      notificationChannelEnabled(overrides, kind, NOTIFICATION_CHANNEL.IN_APP),
      notificationChannelEnabled(overrides, kind, NOTIFICATION_CHANNEL.PUSH),
      notificationChannelEnabled(overrides, kind, NOTIFICATION_CHANNEL.EMAIL),
    );
  return {
    [NOTIFICATION_KIND.MENTION]: entry(NOTIFICATION_KIND.MENTION),
    [NOTIFICATION_KIND.COMMENT]: entry(NOTIFICATION_KIND.COMMENT),
    [NOTIFICATION_KIND.CHAT_COMMENT]: entry(NOTIFICATION_KIND.CHAT_COMMENT),
    [NOTIFICATION_KIND.CHAT_SHARED]: entry(NOTIFICATION_KIND.CHAT_SHARED),
    [NOTIFICATION_KIND.TASK_ASSIGNED]: entry(NOTIFICATION_KIND.TASK_ASSIGNED),
    [NOTIFICATION_KIND.INBOX_ITEM_PASSED_ON]: entry(
      NOTIFICATION_KIND.INBOX_ITEM_PASSED_ON,
    ),
    [NOTIFICATION_KIND.REQUEST_ACCEPTED]: entry(
      NOTIFICATION_KIND.REQUEST_ACCEPTED,
    ),
    [NOTIFICATION_KIND.REQUEST_DECLINED]: entry(
      NOTIFICATION_KIND.REQUEST_DECLINED,
    ),
    [NOTIFICATION_KIND.REQUEST_REOPENED]: entry(
      NOTIFICATION_KIND.REQUEST_REOPENED,
    ),
    [NOTIFICATION_KIND.REPORT_EXPORT_SUCCEEDED]: entry(
      NOTIFICATION_KIND.REPORT_EXPORT_SUCCEEDED,
    ),
    [NOTIFICATION_KIND.REPORT_EXPORT_FAILED]: entry(
      NOTIFICATION_KIND.REPORT_EXPORT_FAILED,
    ),
    [NOTIFICATION_KIND.LOCAL_RUN_LIMIT_RESET]: entry(
      NOTIFICATION_KIND.LOCAL_RUN_LIMIT_RESET,
    ),
    [NOTIFICATION_KIND.INBOUND_EMAIL_REFUSED]: entry(
      NOTIFICATION_KIND.INBOUND_EMAIL_REFUSED,
    ),
    [NOTIFICATION_KIND.DRAFT_KEPT]: entry(NOTIFICATION_KIND.DRAFT_KEPT),
    [NOTIFICATION_KIND.ANNOUNCEMENT]: entry(NOTIFICATION_KIND.ANNOUNCEMENT),
  };
};

/** The preferences as the API answers them, retired kinds included. */
export const answerNotificationPreferences = (
  overrides: NotificationOverrides,
): NotificationPreferencesResponse["preferences"] => ({
  ...resolveNotificationPreferences(overrides),
  flow_run_completed: channels(false, false, false),
  flow_run_failed: channels(false, false, false),
  flow_run_awaiting_approval: channels(false, false, false),
});

/** The overrides with `kind` on `channel` set to `enabled`. */
export const withNotificationChannel = (
  overrides: NotificationOverrides,
  kind: NotificationKind,
  channel: NotificationChannel,
  enabled: boolean,
): NotificationOverrides =>
  normalizeOverrides((cellKind, cellChannel) =>
    cellKind === kind && cellChannel === channel
      ? enabled
      : notificationChannelEnabled(overrides, cellKind, cellChannel),
  );

/** The overrides with email off for every kind; other channels unchanged. */
export const withEveryEmailOff = (
  overrides: NotificationOverrides,
): NotificationOverrides =>
  normalizeOverrides((kind, channel) =>
    channel === NOTIFICATION_CHANNEL.EMAIL
      ? false
      : notificationChannelEnabled(overrides, kind, channel),
  );

/**
 * The stored overrides. The column is written only through
 * {@link serializeNotificationOverrides}; a kind or channel that no longer
 * exists is dropped, and a value that is not the stored shape reads as no
 * overrides rather than holding back the notification being filed.
 */
export const parseNotificationOverrides = (
  stored: string | null,
): NotificationOverrides => {
  if (stored === null) {
    return {};
  }
  const parsed = Result.try((): unknown => JSON.parse(stored));
  if (Result.isError(parsed) || !isRecord(parsed.value)) {
    return {};
  }
  const value = parsed.value;
  return normalizeOverrides((kind, channel) => {
    const forKind = Object.hasOwn(value, kind) ? value[kind] : undefined;
    const enabled =
      isRecord(forKind) && Object.hasOwn(forKind, channel)
        ? forKind[channel]
        : undefined;
    return typeof enabled === "boolean"
      ? enabled
      : NOTIFICATION_CHANNEL_DEFAULTS[kind][channel];
  });
};

/** The column value: canonical JSON, or null when nothing differs. */
export const serializeNotificationOverrides = (
  overrides: NotificationOverrides,
): string | null => {
  const normalized = normalizeOverrides((kind, channel) =>
    notificationChannelEnabled(overrides, kind, channel),
  );
  return Object.keys(normalized).length === 0
    ? null
    : JSON.stringify(normalized);
};
