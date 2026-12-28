import { useSyncExternalStore } from "react";

import { Linking, View } from "react-native";
import { useTranslations } from "use-intl";

import {
  NOTIFICATION_CHANNEL,
  NOTIFICATION_CHANNELS,
} from "@stll/api-contract/notification-preferences";
import type { NotificationChannel } from "@stll/api-contract/notification-preferences";
import { NOTIFICATION_KIND_MESSAGE_KEY } from "@stll/api-contract/notifications";
import { Button } from "@stll/ui/button";
import { Loader } from "@stll/ui/loader";
import { Switch } from "@stll/ui/switch";
import { Text } from "@stll/ui/text";

import { LoadFailedCard } from "@/components/load-failure";
import { writeFailure, WriteFailureNotice } from "@/components/write-failure";
import { notificationCell } from "@/state/notification-preferences";
import type {
  NotificationCell,
  NotificationNotice,
  NotificationPreferenceRow,
  NotificationPreferencesStore,
} from "@/state/notification-preferences";
import { pushSettings } from "@/state/phone-push";
import type { PhonePushStore } from "@/state/phone-push";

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
 * lists them. The store keeps the state, so a save outlives the sheet.
 */
export const NotificationPreferencesSetting = ({
  phonePush,
  store,
}: {
  readonly phonePush: PhonePushStore;
  readonly store: NotificationPreferencesStore;
}) => {
  const t = useTranslations("notifications.preferences");
  const errors = useTranslations("errors");
  const view = useSyncExternalStore(store.subscribe, store.read);
  const phone = useSyncExternalStore(phonePush.subscribe, phonePush.read);

  if (view.status === "loading") {
    return <Loader />;
  }
  if (view.status === "failed") {
    return (
      <LoadFailedCard
        error={view.error}
        onRetry={() => {
          void store.retry();
        }}
        retryLabel={errors("reload")}
        title={t("loadFailed")}
      />
    );
  }
  const push = pushSettings({
    accountHasPhone: view.pushDeviceRegistered,
    phone,
  });
  return (
    <View className="gap-2">
      <View className="border-border bg-background overflow-hidden rounded-xl border">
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
        {view.rows.map((row, index) => (
          <KindRow
            disabledChannels={
              push.switches === "closed" ? [NOTIFICATION_CHANNEL.PUSH] : []
            }
            key={row.kind}
            last={index === view.rows.length - 1}
            onToggle={(channel, enabled) => {
              void store.toggle(row.kind, channel, enabled);
            }}
            row={row}
            saving={view.saving}
            unconfirmed={view.unconfirmed}
          />
        ))}
      </View>
      {push.guidance === null ? null : <PushOffNotice reason={push.guidance} />}
      {view.notices.map((notice) => (
        <SaveNotice
          key={notice.kind}
          notice={notice}
          onReload={() => {
            void store.refresh();
          }}
        />
      ))}
    </View>
  );
};

const SaveNotice = ({
  notice,
  onReload,
}: {
  readonly notice: NotificationNotice;
  readonly onReload: () => void;
}) => {
  const t = useTranslations("notifications.preferences");
  const errors = useTranslations("errors");
  if (notice.kind === "refused") {
    return (
      <View className="px-1">
        <WriteFailureNotice
          failure={writeFailure(notice.error)}
          message={t("saveFailed")}
        />
      </View>
    );
  }
  return (
    <View className="gap-3 px-1">
      <Text variant="caption">{t("saveUnconfirmed")}</Text>
      <Button onPress={onReload} variant="outline">
        {errors("reload")}
      </Button>
    </View>
  );
};

/** Why push does not reach this phone, and what to change. */
const PushOffNotice = ({
  reason,
}: {
  readonly reason: "unsupported" | "not-allowed";
}) => {
  const t = useTranslations("notifications.preferences");
  const keyboard = useTranslations("keyboardDictation");
  if (reason === "unsupported") {
    return (
      <View className="px-1">
        <Text variant="caption">{t("pushUnsupported")}</Text>
      </View>
    );
  }
  return (
    <View className="gap-3 px-1">
      <Text variant="caption">{t("pushNotAllowed")}</Text>
      <Button
        onPress={() => {
          void Linking.openSettings();
        }}
        variant="outline"
      >
        {keyboard("openSettings")}
      </Button>
    </View>
  );
};

const KindRow = ({
  disabledChannels,
  last,
  onToggle,
  row,
  saving,
  unconfirmed,
}: {
  readonly disabledChannels: readonly NotificationChannel[];
  readonly last: boolean;
  readonly onToggle: (channel: NotificationChannel, enabled: boolean) => void;
  readonly row: NotificationPreferenceRow;
  readonly saving: ReadonlySet<NotificationCell>;
  readonly unconfirmed: ReadonlySet<NotificationCell>;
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
      {NOTIFICATION_CHANNELS.map((channel) => {
        const cell = notificationCell(row.kind, channel);
        return (
          <View
            className={`items-center ${unconfirmed.has(cell) ? "opacity-50" : ""}`}
            key={channel}
            style={{ width: COLUMN_WIDTH }}
          >
            <Switch
              accessibilityLabel={`${title}, ${t(CHANNEL_LABEL_KEYS[channel])}`}
              checked={row.channels[channel]}
              disabled={disabledChannels.includes(channel) || saving.has(cell)}
              onCheckedChange={(enabled) => {
                onToggle(channel, enabled);
              }}
            />
          </View>
        );
      })}
    </View>
  );
};
