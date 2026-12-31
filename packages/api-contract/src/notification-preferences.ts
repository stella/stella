/**
 * How each notification reaches a person: per kind, on which channels. The
 * server owns the defaults and stores only what a person changed; clients
 * read and write the resolved matrix through `/v1/me/notification-preferences`.
 */

import * as v from "valibot";

import { NOTIFICATION_KINDS } from "./notifications";
import type {
  NotificationKind,
  RetiredNotificationKind,
} from "./notifications";

export const NOTIFICATION_CHANNEL = {
  /** The inbox under the bell, on web, desktop and mobile. */
  IN_APP: "in_app",
  /** An alert on the person's registered phones. */
  PUSH: "push",
  EMAIL: "email",
} as const;
export type NotificationChannel =
  (typeof NOTIFICATION_CHANNEL)[keyof typeof NOTIFICATION_CHANNEL];
export const NOTIFICATION_CHANNELS = [
  NOTIFICATION_CHANNEL.IN_APP,
  NOTIFICATION_CHANNEL.PUSH,
  NOTIFICATION_CHANNEL.EMAIL,
] as const satisfies readonly NotificationChannel[];

/** Whether one kind reaches the person on each channel. */
export type NotificationChannelSet = Record<NotificationChannel, boolean>;

/** Every kind on every channel, defaults already applied. */
export type NotificationPreferenceMatrix = Record<
  NotificationKind,
  NotificationChannelSet
>;

/** `GET` and `PATCH /v1/me/notification-preferences`. */
export type NotificationPreferencesResponse = {
  /**
   * Retired kinds are answered too, always off: installed phone builds refuse
   * an answer without them. Drop them once no build older than 2027 is in use.
   */
  preferences: NotificationPreferenceMatrix &
    Record<RetiredNotificationKind, NotificationChannelSet>;
  /** Whether the person has a phone registered for alerts. */
  pushDeviceRegistered: boolean;
};

/** `PATCH /v1/me/notification-preferences`: one kind on one channel. */
export const notificationPreferenceUpdateSchema = v.strictObject({
  kind: v.picklist(NOTIFICATION_KINDS),
  channel: v.picklist(NOTIFICATION_CHANNELS),
  enabled: v.boolean(),
});
export type NotificationPreferenceUpdate = v.InferOutput<
  typeof notificationPreferenceUpdateSchema
>;
