import { Suspense, use, useRef, useState } from "react";

import type { Result } from "better-result";
import { View } from "react-native";
import { useTranslations } from "use-intl";

import {
  NOTIFICATION_CHANNEL,
  NOTIFICATION_CHANNELS,
} from "@stll/api-contract/notification-preferences";
import type { NotificationChannel } from "@stll/api-contract/notification-preferences";
import { NOTIFICATION_KIND_MESSAGE_KEY } from "@stll/api-contract/notifications";
import type { NotificationKind } from "@stll/api-contract/notifications";
import { Loader } from "@stll/ui/loader";
import { Switch } from "@stll/ui/switch";
import { Text } from "@stll/ui/text";

import { LoadFailedCard } from "@/components/load-failure";
import { writeFailure, WriteFailureNotice } from "@/components/write-failure";
import type { WriteFailure } from "@/components/write-failure";
import type { AccessTokenSource } from "@/connection/session";
import type { ApiError } from "@/state/api-request";
import {
  readNotificationPreferences,
  withChannel,
  writeNotificationPreference,
} from "@/state/notification-preferences";
import type {
  NotificationPreferenceRow,
  NotificationPreferences,
} from "@/state/notification-preferences";

/** What each channel's column is called, the same words the web uses. */
const CHANNEL_LABEL_KEYS = {
  [NOTIFICATION_CHANNEL.IN_APP]: "channel.inApp",
  [NOTIFICATION_CHANNEL.PUSH]: "channel.push",
  [NOTIFICATION_CHANNEL.EMAIL]: "channel.email",
} as const satisfies Record<NotificationChannel, string>;

// Wide enough for the platform's switch and a short column heading above it.
const COLUMN_WIDTH = 60;

/**
 * How each kind of notification reaches the person: in the app, on this
 * phone and by email, one switch per kind and channel, in the order the web
 * lists them. Each switch saves on its own.
 */
export const NotificationPreferencesSetting = ({
  source,
}: {
  readonly source: AccessTokenSource;
}) => {
  const read = async () => await readNotificationPreferences({ fetch, source });
  const [loaded, setLoaded] = useState(read);
  return (
    <Suspense fallback={<Loader />}>
      <LoadedPreferences
        loaded={loaded}
        onRetry={() => {
          setLoaded(read());
        }}
        source={source}
      />
    </Suspense>
  );
};

const LoadedPreferences = ({
  loaded,
  onRetry,
  source,
}: {
  readonly loaded: Promise<Result<NotificationPreferences, ApiError>>;
  readonly onRetry: () => void;
  readonly source: AccessTokenSource;
}) => {
  const t = useTranslations("notifications.preferences");
  const errors = useTranslations("errors");
  const result = use(loaded);
  if (result.isErr()) {
    return (
      <LoadFailedCard
        error={result.error}
        onRetry={onRetry}
        retryLabel={errors("reload")}
        title={t("loadFailed")}
      />
    );
  }
  return <PreferenceMatrix initial={result.value} source={source} />;
};

const cellKey = (kind: NotificationKind, channel: NotificationChannel) =>
  `${kind}:${channel}`;

const PreferenceMatrix = ({
  initial,
  source,
}: {
  readonly initial: NotificationPreferences;
  readonly source: AccessTokenSource;
}) => {
  const t = useTranslations("notifications.preferences");
  const [rows, setRows] = useState(initial.rows);
  const [saving, setSaving] = useState<ReadonlySet<string>>(new Set());
  const [failure, setFailure] = useState<WriteFailure | null>(null);
  // Cells with a save on its way, read before the switch's disabled state
  // reaches the native control, so a quick second tap cannot race the first.
  const inFlight = useRef(new Set<string>());
  const pushOff = !initial.pushDeviceRegistered;

  const setCell = (
    kind: NotificationKind,
    channel: NotificationChannel,
    enabled: boolean,
  ) => {
    setRows((current) =>
      current.map((row) =>
        row.kind === kind ? withChannel(row, channel, enabled) : row,
      ),
    );
  };

  const toggle = async (
    kind: NotificationKind,
    channel: NotificationChannel,
    enabled: boolean,
  ) => {
    const key = cellKey(kind, channel);
    if (inFlight.current.has(key)) {
      return;
    }
    inFlight.current.add(key);
    setFailure(null);
    setCell(kind, channel, enabled);
    setSaving((current) => new Set(current).add(key));
    const saved = await writeNotificationPreference({
      fetch,
      source,
      update: { channel, enabled, kind },
    });
    inFlight.current.delete(key);
    setSaving((current) => {
      const next = new Set(current);
      next.delete(key);
      return next;
    });
    if (saved.isErr()) {
      setCell(kind, channel, !enabled);
      setFailure(writeFailure(saved.error));
      return;
    }
    setCell(kind, channel, saved.value);
  };

  return (
    <View className="gap-2">
      <View className="border-border/60 bg-card overflow-hidden rounded-2xl border">
        <View className="border-border/60 flex-row items-end gap-1 border-b py-2 pr-3 pl-4">
          <View className="flex-1" />
          {NOTIFICATION_CHANNELS.map((channel) => (
            <View key={channel} style={{ width: COLUMN_WIDTH }}>
              <Text className="text-center" variant="caption">
                {t(CHANNEL_LABEL_KEYS[channel])}
              </Text>
            </View>
          ))}
        </View>
        {rows.map((row, index) => (
          <KindRow
            disabledChannels={pushOff ? [NOTIFICATION_CHANNEL.PUSH] : []}
            key={row.kind}
            last={index === rows.length - 1}
            onToggle={(channel, enabled) => {
              void toggle(row.kind, channel, enabled);
            }}
            row={row}
            saving={saving}
          />
        ))}
      </View>
      {pushOff ? (
        <View className="px-1">
          <Text variant="caption">{t("pushUnavailable")}</Text>
        </View>
      ) : null}
      <View className="px-1">
        <WriteFailureNotice failure={failure} message={t("saveFailed")} />
      </View>
    </View>
  );
};

const KindRow = ({
  disabledChannels,
  last,
  onToggle,
  row,
  saving,
}: {
  readonly disabledChannels: readonly NotificationChannel[];
  readonly last: boolean;
  readonly onToggle: (channel: NotificationChannel, enabled: boolean) => void;
  readonly row: NotificationPreferenceRow;
  readonly saving: ReadonlySet<string>;
}) => {
  const t = useTranslations("notifications.preferences");
  const key = NOTIFICATION_KIND_MESSAGE_KEY[row.kind];
  const title = t(`kinds.${key}.title`);
  return (
    <View
      className={`min-h-16 flex-row items-center gap-1 py-3 pr-3 pl-4 ${last ? "" : "border-border/60 border-b"}`}
    >
      <View className="flex-1 gap-0.5 pr-1">
        <Text variant="rowTitle">{title}</Text>
        <Text variant="caption">{t(`kinds.${key}.description`)}</Text>
      </View>
      {NOTIFICATION_CHANNELS.map((channel) => (
        <View
          className="items-center"
          key={channel}
          style={{ width: COLUMN_WIDTH }}
        >
          <Switch
            accessibilityLabel={`${title}, ${t(CHANNEL_LABEL_KEYS[channel])}`}
            checked={row.channels[channel]}
            disabled={
              disabledChannels.includes(channel) ||
              saving.has(cellKey(row.kind, channel))
            }
            onCheckedChange={(enabled) => {
              onToggle(channel, enabled);
            }}
          />
        </View>
      ))}
    </View>
  );
};
