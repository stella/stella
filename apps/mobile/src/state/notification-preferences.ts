import { Result } from "better-result";
import * as v from "valibot";

import {
  NOTIFICATION_CHANNEL,
  type NotificationChannel,
  type NotificationChannelSet,
  type NotificationPreferenceUpdate,
} from "@stll/api-contract/notification-preferences";
import {
  NOTIFICATION_KIND,
  NOTIFICATION_KIND_ORDER,
  type NotificationKind,
} from "@stll/api-contract/notifications";

import type { Fetch } from "@/connection/http";
import type { AccessTokenSource } from "@/connection/session";
import { requestApi } from "@/state/api-request";
import type { ApiError } from "@/state/api-request";

/** How each kind of notification reaches the person, on every device. */
const NOTIFICATION_PREFERENCES_PATH = "/v1/me/notification-preferences";

/** One kind with the channels it reaches the person on. */
export type NotificationPreferenceRow = {
  readonly kind: NotificationKind;
  readonly channels: NotificationChannelSet;
};

export type NotificationPreferences = {
  /** Every kind, in the order every client lists them. */
  readonly rows: readonly NotificationPreferenceRow[];
  /** Whether a phone is registered for alerts in this organization. */
  readonly pushDeviceRegistered: boolean;
};

// An older app meets a newer server: channels and kinds it does not know yet
// are left out rather than failing the whole answer, since it could not
// label them anyway. Every kind it does know must be there.
const channelSetSchema = v.object({
  [NOTIFICATION_CHANNEL.IN_APP]: v.boolean(),
  [NOTIFICATION_CHANNEL.PUSH]: v.boolean(),
  [NOTIFICATION_CHANNEL.EMAIL]: v.boolean(),
}) satisfies v.GenericSchema<unknown, NotificationChannelSet>;

const kindEntries = {
  [NOTIFICATION_KIND.MENTION]: channelSetSchema,
  [NOTIFICATION_KIND.TASK_ASSIGNED]: channelSetSchema,
  [NOTIFICATION_KIND.REPORT_EXPORT_SUCCEEDED]: channelSetSchema,
  [NOTIFICATION_KIND.REPORT_EXPORT_FAILED]: channelSetSchema,
  [NOTIFICATION_KIND.FLOW_RUN_COMPLETED]: channelSetSchema,
  [NOTIFICATION_KIND.FLOW_RUN_FAILED]: channelSetSchema,
  [NOTIFICATION_KIND.FLOW_RUN_AWAITING_APPROVAL]: channelSetSchema,
  [NOTIFICATION_KIND.LOCAL_RUN_LIMIT_RESET]: channelSetSchema,
  [NOTIFICATION_KIND.ANNOUNCEMENT]: channelSetSchema,
} as const satisfies Record<NotificationKind, typeof channelSetSchema>;

const matrixSchema = v.pipe(
  v.object(kindEntries),
  v.transform((matrix): readonly NotificationPreferenceRow[] =>
    NOTIFICATION_KIND_ORDER.map((kind) => ({ kind, channels: matrix[kind] })),
  ),
);

const readSchema = v.pipe(
  v.object({
    preferences: matrixSchema,
    pushDeviceRegistered: v.boolean(),
  }),
  v.transform(
    ({ preferences, pushDeviceRegistered }): NotificationPreferences => ({
      rows: preferences,
      pushDeviceRegistered,
    }),
  ),
);

const updateSchema = v.object({ preferences: matrixSchema });

export const readNotificationPreferences = async ({
  fetch,
  source,
}: {
  readonly fetch: Fetch;
  readonly source: AccessTokenSource;
}): Promise<Result<NotificationPreferences, ApiError>> =>
  await requestApi({
    fetch,
    path: NOTIFICATION_PREFERENCES_PATH,
    schema: readSchema,
    source,
  });

/**
 * Turns one kind on or off on one channel. Answers with whether that cell is
 * now on, as the server stored it: cells save one at a time, so the rest of
 * the answer may predate a change still on its way.
 */
export const writeNotificationPreference = async ({
  fetch,
  source,
  update,
}: {
  readonly fetch: Fetch;
  readonly source: AccessTokenSource;
  readonly update: NotificationPreferenceUpdate;
}): Promise<Result<boolean, ApiError>> =>
  await Result.gen(async function* () {
    const answer = yield* Result.await(
      requestApi({
        body: update,
        fetch,
        method: "PATCH",
        path: NOTIFICATION_PREFERENCES_PATH,
        schema: updateSchema,
        source,
      }),
    );
    const row = answer.preferences.find(({ kind }) => kind === update.kind);
    return Result.ok(row?.channels[update.channel] ?? update.enabled);
  });

/** One row with one channel changed. */
export const withChannel = (
  row: NotificationPreferenceRow,
  channel: NotificationChannel,
  enabled: boolean,
): NotificationPreferenceRow => ({
  ...row,
  channels: { ...row.channels, [channel]: enabled },
});
