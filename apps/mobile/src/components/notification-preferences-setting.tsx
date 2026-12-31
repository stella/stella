import { useState, useSyncExternalStore } from "react";

import { Linking, ScrollView, View } from "react-native";
import { useTranslations } from "use-intl";

import {
  NOTIFICATION_CHANNEL,
  NOTIFICATION_CHANNELS,
} from "@stll/api-contract/notification-preferences";
import type { NotificationChannel } from "@stll/api-contract/notification-preferences";
import { NOTIFICATION_KIND_MESSAGE_KEY } from "@stll/api-contract/notifications";
import { Button } from "@stll/ui/button";
import { Loader } from "@stll/ui/loader";
import { Text } from "@stll/ui/text";

import { LoadFailedCard } from "@/components/load-failure";
import { PushOffer } from "@/components/push-offer";
import { SettingSwitch } from "@/components/setting-switch";
import { writeFailure, WriteFailureNotice } from "@/components/write-failure";
import { notificationCell } from "@/state/notification-preferences";
import type {
  NotificationNotice,
  NotificationPreferencesStore,
} from "@/state/notification-preferences";
import { pushSettings } from "@/state/phone-push";
import type { PhonePushStore } from "@/state/phone-push";

/** What each channel's tab is called, the same words the web uses. */
const CHANNEL_LABEL_KEYS = {
  [NOTIFICATION_CHANNEL.IN_APP]: "channel.inApp",
  [NOTIFICATION_CHANNEL.PUSH]: "channel.push",
  [NOTIFICATION_CHANNEL.EMAIL]: "channel.email",
} as const satisfies Record<NotificationChannel, string>;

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
  const [channel, setChannel] = useState<NotificationChannel>(
    NOTIFICATION_CHANNEL.IN_APP,
  );
  const view = useSyncExternalStore(store.subscribe, store.read);
  const phone = useSyncExternalStore(phonePush.subscribe, phonePush.read);

  if (view.status === "loading") {
    return <Loader />;
  }
  if (view.status === "failed") {
    return (
      <ScrollView>
        <LoadFailedCard
          error={view.error}
          onRetry={() => {
            void store.retry();
          }}
          retryLabel={errors("reload")}
          title={t("loadFailed")}
        />
      </ScrollView>
    );
  }
  const push = pushSettings({
    accountHasPhone: view.pushDeviceRegistered,
    phone,
  });
  const pushClosed =
    channel === NOTIFICATION_CHANNEL.PUSH && push.switches === "closed";
  return (
    <View className="shrink gap-3">
      <View
        accessibilityRole="tablist"
        className="bg-muted flex-row flex-wrap gap-1 rounded-xl p-1"
      >
        {NOTIFICATION_CHANNELS.map((option) => (
          <Button
            key={option}
            variant="plain"
            accessibilityRole="tab"
            accessibilityState={{ selected: option === channel }}
            className={
              option === channel
                ? "bg-background min-h-11 min-w-20 flex-1 items-center justify-center rounded-lg px-2"
                : "min-h-11 min-w-20 flex-1 items-center justify-center px-2"
            }
            onPress={() => setChannel(option)}
          >
            <Text
              className="text-center"
              variant={option === channel ? "rowTitle" : "body"}
            >
              {t(CHANNEL_LABEL_KEYS[option])}
            </Text>
          </Button>
        ))}
      </View>
      <ScrollView
        key={channel}
        alwaysBounceVertical={false}
        contentContainerStyle={{ paddingBottom: 24 }}
        showsVerticalScrollIndicator={false}
      >
        {channel === NOTIFICATION_CHANNEL.PUSH &&
        push.guidance === "undecided" ? (
          <PushOffer phonePush={phonePush} />
        ) : null}
        {channel === NOTIFICATION_CHANNEL.PUSH &&
        push.guidance !== null &&
        push.guidance !== "undecided" ? (
          <PushOffNotice
            reason={push.guidance}
            accountRegistered={view.pushDeviceRegistered}
          />
        ) : null}
        {view.notices.map((notice) => (
          <View
            key={notice.kind}
            className="gap-1 py-2"
            accessibilityLiveRegion="polite"
          >
            {view.rows.flatMap((row) =>
              NOTIFICATION_CHANNELS.map((option) => {
                const cell = notificationCell(row.kind, option);
                const affected =
                  notice.kind === "refused"
                    ? cell === notice.cell
                    : view.unconfirmed.has(cell);
                return affected ? (
                  <Text key={cell} variant="rowTitle">
                    {t(CHANNEL_LABEL_KEYS[option])} ·{" "}
                    {t(
                      `kinds.${NOTIFICATION_KIND_MESSAGE_KEY[row.kind]}.title`,
                    )}
                  </Text>
                ) : null;
              }),
            )}
            <SaveNotice
              notice={notice}
              onReload={() => {
                void store.refresh();
              }}
            />
          </View>
        ))}
        {view.rows.map((row, index) => {
          const key = NOTIFICATION_KIND_MESSAGE_KEY[row.kind];
          const title = t(`kinds.${key}.title`);
          const cell = notificationCell(row.kind, channel);
          const detail =
            key === "comment" ||
            key === "chatComment" ||
            key === "chatShared" ||
            key === "localRunLimitReset"
              ? t(`kinds.${key}.description`)
              : undefined;
          return (
            <SettingSwitch
              key={row.kind}
              title={title}
              detail={detail}
              label={`${title}, ${t(CHANNEL_LABEL_KEYS[channel])}`}
              checked={row.channels[channel]}
              faded={pushClosed || view.unconfirmed.has(cell)}
              disabled={view.saving.has(cell) || pushClosed}
              last={index === view.rows.length - 1}
              onCheckedChange={(enabled) => {
                void store.toggle(row.kind, channel, enabled);
              }}
            />
          );
        })}
      </ScrollView>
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
      <View className="py-1">
        <WriteFailureNotice
          failure={writeFailure(notice.error)}
          message={t("saveFailed")}
        />
      </View>
    );
  }
  return (
    <View className="gap-3">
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
  accountRegistered,
}: {
  accountRegistered: boolean;
  readonly reason: "unsupported" | "not-allowed";
}) => {
  const t = useTranslations("notifications.preferences");
  const keyboard = useTranslations("keyboardDictation");
  if (reason === "unsupported") {
    return (
      <View className="py-1">
        <Text variant="caption">{t("pushUnsupported")}</Text>
      </View>
    );
  }
  return (
    <View className="flex-row flex-wrap items-center justify-end gap-2 pb-2">
      <Text className="grow basis-48" variant="caption">
        {accountRegistered ? t("pushAllPhones") : t("pushNotAllowed")}
      </Text>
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
