import type { ComponentType } from "react";
import { Suspense, use, useState, useTransition } from "react";

import { useRouter } from "expo-router";
import * as WebBrowser from "expo-web-browser";
import { ScrollView, View } from "react-native";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import {
  Sheet,
  SheetClose,
  SheetHeader,
  SheetPopup,
  SheetTitle,
} from "@stll/ui/sheet";
import { Switch } from "@stll/ui/switch";
import { Text } from "@stll/ui/text";

import { AppUpdateBanner } from "@/components/app-update-banner";
import { DevicePrivacySetting } from "@/components/device-privacy-setting";
import { DictationSetting } from "@/components/dictation-setting";
import { screenStyles } from "@/components/empty-state-screen";
import { LawSuggestionsOnComputerSetting } from "@/components/law-suggestions-on-computer-setting";
import { NotificationPreferencesSetting } from "@/components/notification-preferences-setting";
import { useCurrentUser } from "@/components/role";
import { UserAvatar } from "@/components/user-avatar";
import { accountPageUrl } from "@/connection/account-page";
import type { AccessTokenSource, StoredSession } from "@/connection/session";
import { useSession } from "@/connection/session-provider";
import {
  BellIcon,
  ChevronRightIcon,
  DictateIcon,
  ExternalLinkIcon,
  KeyboardIcon,
} from "@/icons.gen";
import { keyboardDictationAvailable } from "@/native/keyboard-dictation";
import { getPhonePush } from "@/native/push-device";
import {
  readTimerActivityDetails,
  TIMER_ACTIVITY_PUSH,
  writeTimerActivityDetails,
} from "@/native/timer-activity-device";
import { lawSuggestionComputerFor } from "@/state/law-suggestion-computer";
import { notificationPreferencesFor } from "@/state/notification-preferences";
import type { NotificationPreferencesStore } from "@/state/notification-preferences";
import { useUiColors } from "@/theme";

const serverHostOf = (serverUrl: string | null): string | null => {
  if (serverUrl === null) {
    return null;
  }
  try {
    return new URL(serverUrl).host;
  } catch {
    return serverUrl;
  }
};

const SettingsScreen = () => {
  const t = useTranslations();
  const ui = useUiColors();
  const router = useRouter();
  const currentUser = useCurrentUser();
  const { signOut, state } = useSession();
  const [pending, startTransition] = useTransition();
  const [signOutFailed, setSignOutFailed] = useState(false);
  const [accountOpen, setAccountOpen] = useState(false);
  const [dictationOpen, setDictationOpen] = useState(false);
  const [notificationsOpen, setNotificationsOpen] = useState(false);
  const session =
    state.status === "signed-in" ? (state.source.session() ?? null) : null;
  const serverUrl = session?.serverUrl ?? null;
  const serverHost = serverHostOf(serverUrl);
  const showKeyboard = session !== null && keyboardDictationAvailable();

  return (
    <>
      <ScrollView
        alwaysBounceVertical={false}
        className="bg-background flex-1"
        contentContainerStyle={[screenStyles.content, { gap: 24 }]}
        contentInsetAdjustmentBehavior="automatic"
      >
        <AppUpdateBanner />
        {session === null ? null : (
          <View className="border-border/60 bg-card overflow-hidden rounded-2xl border">
            <Button
              className="active:bg-accent/60 w-full rounded-none border-0"
              onPress={() => {
                setAccountOpen(true);
              }}
              variant="plain"
            >
              <View className="flex-row items-center gap-3.5 pl-4">
                <UserAvatar size={36} user={currentUser} />
                <View className="min-h-16 flex-1 flex-row items-center gap-2 py-3 pr-4">
                  <View className="flex-1 gap-0.5">
                    <Text numberOfLines={1} variant="rowTitle">
                      {currentUser?.name?.trim() || t("settings.accountTitle")}
                    </Text>
                    <Text numberOfLines={1} variant="caption">
                      {currentUser?.email?.trim() || serverHost}
                    </Text>
                  </View>
                  <ChevronRightIcon color={ui.mutedForeground} size={18} />
                </View>
              </View>
            </Button>
          </View>
        )}

        {session !== null && state.status === "signed-in" ? (
          <View className="border-border/60 bg-card overflow-hidden rounded-2xl border">
            <SettingsDisclosureRow
              Icon={BellIcon}
              label={t("notifications.title")}
              last={false}
              onPress={() => {
                // Each opening reads what other devices saved; a save still
                // on its way keeps the value it shows.
                void notificationPreferencesFor(state.source).refresh();
                void getPhonePush().refresh();
                setNotificationsOpen(true);
              }}
            />
            <SettingsDisclosureRow
              Icon={DictateIcon}
              label={t("settings.dictationTitle")}
              last={!showKeyboard}
              onPress={() => {
                setDictationOpen(true);
              }}
            />
            {showKeyboard ? (
              <SettingsDisclosureRow
                Icon={KeyboardIcon}
                label={t("keyboardDictation.title")}
                last
                onPress={() => {
                  router.push("/keyboard/setup");
                }}
              />
            ) : null}
          </View>
        ) : null}

        {session !== null && state.status === "signed-in" ? (
          <LawSuggestionsOnComputerSetting
            key={`law-suggestions-${session.signInId}`}
            store={lawSuggestionComputerFor(state.source)}
          />
        ) : null}

        {session === null ? null : (
          <DevicePrivacySetting
            key={`privacy-${session.signInId}`}
            session={session}
          />
        )}

        {TIMER_ACTIVITY_PUSH && session !== null ? (
          <TimerDetailsSetting key={session.signInId} session={session} />
        ) : null}

        <View className="gap-2">
          <View className="border-border/60 bg-card overflow-hidden rounded-2xl border">
            <Button
              className="active:bg-accent/60 min-h-13 w-full items-center justify-center rounded-none border-0 px-4"
              disabled={pending}
              loading={pending}
              onPress={() => {
                startTransition(async () => {
                  const outcome = await signOut();
                  setSignOutFailed(outcome.isErr());
                });
              }}
              variant="destructive-ghost"
            >
              {t("settings.signOut")}
            </Button>
          </View>
          {signOutFailed ? (
            <View className="px-2">
              <Text variant="error">{t("settings.signOutFailed")}</Text>
            </View>
          ) : null}
        </View>
      </ScrollView>

      {session === null ? null : (
        <AccountSheet
          onOpenChange={setAccountOpen}
          open={accountOpen}
          serverUrl={serverUrl}
          session={session}
        />
      )}

      {session !== null && state.status === "signed-in" ? (
        <DictationSheet
          onOpenChange={setDictationOpen}
          open={dictationOpen}
          session={session}
          source={state.source}
        />
      ) : null}

      {session !== null && state.status === "signed-in" ? (
        <NotificationsSheet
          onOpenChange={setNotificationsOpen}
          open={notificationsOpen}
          store={notificationPreferencesFor(state.source)}
        />
      ) : null}
    </>
  );
};

const SettingsDisclosureRow = ({
  Icon,
  label,
  last,
  onPress,
  subtitle,
}: {
  readonly Icon: ComponentType<{ color: string; size: number }>;
  readonly label: string;
  readonly last: boolean;
  readonly onPress: () => void;
  readonly subtitle?: string | undefined;
}) => {
  const ui = useUiColors();
  return (
    <Button
      className="active:bg-accent/60 w-full rounded-none border-0"
      onPress={onPress}
      variant="plain"
    >
      <View className="flex-row items-center gap-3.5 pl-4">
        <Icon color={ui.mutedForeground} size={20} />
        <View
          className={`min-h-14 flex-1 flex-row items-center gap-2 py-3 pr-4 ${last ? "" : "border-border/60 border-b"}`}
        >
          <View className="flex-1 gap-0.5">
            <Text variant="rowTitle">{label}</Text>
            {subtitle === undefined ? null : (
              <Text numberOfLines={1} variant="caption">
                {subtitle}
              </Text>
            )}
          </View>
          <ChevronRightIcon color={ui.mutedForeground} size={18} />
        </View>
      </View>
    </Button>
  );
};

const AccountSheet = ({
  onOpenChange,
  open,
  serverUrl,
  session,
}: {
  readonly onOpenChange: (open: boolean) => void;
  readonly open: boolean;
  readonly serverUrl: string | null;
  readonly session: StoredSession;
}) => {
  const t = useTranslations();
  const ui = useUiColors();
  return (
    <Sheet onOpenChange={onOpenChange} open={open}>
      <SheetPopup>
        <SheetHeader>
          <SheetTitle>{t("settings.accountTitle")}</SheetTitle>
          <SheetClose>{t("signIn.done")}</SheetClose>
        </SheetHeader>
        <View className="gap-5">
          <View className="border-border/60 bg-card gap-1 rounded-2xl border p-4">
            <Text variant="caption">{t("settings.server")}</Text>
            <Text selectable>{serverUrl}</Text>
          </View>
          <View className="gap-2">
            <Button
              icon={
                <ExternalLinkIcon color={ui.destructiveForeground} size={16} />
              }
              onPress={() => {
                void WebBrowser.openBrowserAsync(
                  accountPageUrl(session.issuer),
                );
              }}
              variant="destructive-outline"
            >
              {t("settings.deleteAccount")}
            </Button>
            <View className="px-1">
              <Text variant="caption">{t("settings.deleteAccountHint")}</Text>
            </View>
          </View>
        </View>
      </SheetPopup>
    </Sheet>
  );
};

const DictationSheet = ({
  onOpenChange,
  open,
  session,
  source,
}: {
  readonly onOpenChange: (open: boolean) => void;
  readonly open: boolean;
  readonly session: StoredSession;
  readonly source: AccessTokenSource;
}) => {
  const t = useTranslations();
  return (
    <Sheet onOpenChange={onOpenChange} open={open}>
      <SheetPopup>
        <SheetHeader>
          <SheetTitle>{t("settings.dictationTitle")}</SheetTitle>
          <SheetClose>{t("signIn.done")}</SheetClose>
        </SheetHeader>
        <ScrollView
          alwaysBounceVertical={false}
          contentContainerStyle={{ gap: 20, paddingBottom: 24 }}
          showsVerticalScrollIndicator={false}
        >
          <DictationSetting
            key={session.signInId}
            session={session}
            source={source}
          />
        </ScrollView>
      </SheetPopup>
    </Sheet>
  );
};

const NotificationsSheet = ({
  onOpenChange,
  open,
  store,
}: {
  readonly onOpenChange: (open: boolean) => void;
  readonly open: boolean;
  readonly store: NotificationPreferencesStore;
}) => {
  const t = useTranslations();
  return (
    <Sheet onOpenChange={onOpenChange} open={open}>
      <SheetPopup>
        <SheetHeader>
          <SheetTitle>{t("notifications.title")}</SheetTitle>
          <SheetClose>{t("signIn.done")}</SheetClose>
        </SheetHeader>
        <ScrollView
          alwaysBounceVertical={false}
          contentContainerStyle={{ paddingBottom: 24 }}
          showsVerticalScrollIndicator={false}
        >
          <NotificationPreferencesSetting
            phonePush={getPhonePush()}
            store={store}
          />
        </ScrollView>
      </SheetPopup>
    </Sheet>
  );
};

/**
 * Whether a timer changed on another device reaches the Lock Screen with its
 * description and matter, which then pass through Apple's notification
 * service, or with the time alone. The account's own choice on this phone.
 */
const TimerDetailsSetting = ({ session }: { session: StoredSession }) => {
  const t = useTranslations("settings");
  const read = async () =>
    await readTimerActivityDetails(session).catch(() => null);
  const [stored, setStored] = useState(read);
  const [saving, startSaving] = useTransition();

  return (
    <View className="gap-2">
      <View className="px-1">
        <Text accessibilityRole="header" variant="section">
          {t("lockScreenTitle")}
        </Text>
      </View>
      <View className="border-border/60 bg-card min-h-14 flex-row items-center gap-3 rounded-2xl border px-4 py-3">
        <Text className="flex-1" variant="rowTitle">
          {t("timerDetails")}
        </Text>
        <Suspense fallback={null}>
          <StoredSwitch
            disabled={saving}
            label={t("timerDetails")}
            onChange={(next) => {
              startSaving(async () => {
                await writeTimerActivityDetails(session, next).catch(
                  () => undefined,
                );
                const kept = read();
                await kept;
                setStored(kept);
              });
            }}
            stored={stored}
          />
        </Suspense>
      </View>
      <View className="px-1">
        <Text variant="caption">{t("timerDetailsHint")}</Text>
      </View>
    </View>
  );
};

const StoredSwitch = ({
  disabled,
  label,
  onChange,
  stored,
}: {
  disabled: boolean;
  label: string;
  onChange: (next: boolean) => void;
  stored: Promise<boolean | null>;
}) => {
  const checked = use(stored);
  return checked === null ? null : (
    <Switch
      accessibilityLabel={label}
      checked={checked}
      disabled={disabled}
      onCheckedChange={onChange}
    />
  );
};

export default SettingsScreen;
