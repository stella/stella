import type { ComponentType, PropsWithChildren } from "react";
import { Suspense, use, useState, useTransition } from "react";

import { useRouter } from "expo-router";
import * as WebBrowser from "expo-web-browser";
import { Platform, ScrollView, View } from "react-native";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import {
  Sheet,
  SheetClose,
  SheetHeader,
  SheetPanel,
  SheetPopup,
  SheetTitle,
} from "@stll/ui/sheet";
import { Switch } from "@stll/ui/switch";
import { Text } from "@stll/ui/text";

import { AppUpdateBanner } from "@/components/app-update-banner";
import { DevicePrivacySetting } from "@/components/device-privacy-setting";
import { DictationSetting } from "@/components/dictation-setting";
import { OnwardIcon } from "@/components/direction-icons";
import { LawSuggestionsOnComputerSetting } from "@/components/law-suggestions-on-computer-setting";
import { NotificationPreferencesSetting } from "@/components/notification-preferences-setting";
import {
  PickerRow,
  SettingsLine,
  useSettingsBackground,
} from "@/components/picker-row";
import { useCurrentUser } from "@/components/role";
import {
  SettingsCard,
  settingsContent,
  SettingsLabel,
  SettingsNote,
  SettingsTitle,
} from "@/components/settings-card";
import { UserAvatar } from "@/components/user-avatar";
import { accountPageUrl } from "@/connection/account-page";
import type { AccessTokenSource, StoredSession } from "@/connection/session";
import { useSession } from "@/connection/session-provider";
import {
  BellIcon,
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
  const background = useSettingsBackground();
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
        className={`flex-1 ${background}`}
        contentContainerStyle={settingsContent}
        contentInsetAdjustmentBehavior="automatic"
      >
        <AppUpdateBanner />
        {session === null ? null : (
          <SettingsCard>
            <PickerRow last onPress={() => setAccountOpen(true)}>
              <UserAvatar size={40} user={currentUser} />
              <SettingsLabel
                hint={currentUser?.email?.trim() || serverHost}
                title={currentUser?.name?.trim() || t("settings.accountTitle")}
              />
              <OnwardIcon color={ui.mutedForeground} size={18} />
            </PickerRow>
          </SettingsCard>
        )}

        {session !== null && state.status === "signed-in" ? (
          <SettingsCard>
            <SettingsDisclosureRow
              Icon={BellIcon}
              label={t("notifications.title")}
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
          </SettingsCard>
        ) : null}

        {session === null ? null : (
          <DevicePrivacySetting
            key={`privacy-${session.signInId}`}
            session={session}
          />
        )}

        {Platform.OS === "ios" && TIMER_ACTIVITY_PUSH && session !== null ? (
          <TimerDetailsSetting key={session.signInId} session={session} />
        ) : null}

        {session !== null && state.status === "signed-in" ? (
          <LawSuggestionsOnComputerSetting
            key={`law-suggestions-${session.signInId}`}
            store={lawSuggestionComputerFor(state.source)}
          />
        ) : null}

        <View className="gap-2">
          <SettingsCard>
            <Button
              className="active:bg-accent/60 min-h-[54px] w-full items-center justify-center rounded-none border-0 px-4"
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
          </SettingsCard>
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
  onPress,
  last = false,
}: {
  readonly Icon: ComponentType<{ color: string; size: number }>;
  readonly label: string;
  readonly onPress: () => void;
  readonly last?: boolean;
}) => {
  const ui = useUiColors();
  return (
    <PickerRow last={last} leadingIcon onPress={onPress}>
      <Icon color={ui.mutedForeground} size={20} />
      <SettingsLabel title={label} />
      <OnwardIcon color={ui.mutedForeground} size={18} />
    </PickerRow>
  );
};

// The light settings tint is translucent, so give each modal its own base.
const SettingsPopup = ({ children }: PropsWithChildren) => {
  const background = useSettingsBackground();
  return (
    <View className="bg-background flex-1">
      <SheetPopup className={`${background} px-4`}>{children}</SheetPopup>
    </View>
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
  const openProfile = () => {
    void WebBrowser.openBrowserAsync(accountPageUrl(session.issuer));
  };
  return (
    <Sheet onOpenChange={onOpenChange} open={open}>
      <SettingsPopup>
        <SheetHeader className="flex-wrap gap-y-1">
          <SheetTitle className="max-w-full">
            {t("settings.accountTitle")}
          </SheetTitle>
          <SheetClose>{t("signIn.done")}</SheetClose>
        </SheetHeader>
        <SheetPanel contentContainerClassName="gap-5">
          <SettingsCard>
            <View className="gap-1 px-4 py-3.5">
              <SettingsNote>{t("settings.server")}</SettingsNote>
              <SettingsTitle selectable>{serverUrl}</SettingsTitle>
            </View>
          </SettingsCard>
          <SettingsCard>
            <PickerRow last onPress={openProfile}>
              <SettingsLabel title={t("settings.manageProfile")} />
              <ExternalLinkIcon color={ui.mutedForeground} size={18} />
            </PickerRow>
          </SettingsCard>
          <View className="gap-2">
            <SettingsCard>
              <PickerRow last onPress={openProfile}>
                <SettingsLabel
                  title={
                    <SettingsTitle danger>
                      {t("settings.deleteAccount")}
                    </SettingsTitle>
                  }
                />
                <ExternalLinkIcon color={ui.destructiveForeground} size={18} />
              </PickerRow>
            </SettingsCard>
            <View className="px-4">
              <SettingsNote>{t("settings.deleteAccountHint")}</SettingsNote>
            </View>
          </View>
        </SheetPanel>
      </SettingsPopup>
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
          <SheetClose
            variant="plain"
            className="min-h-11 min-w-11 items-end justify-center"
          >
            {t("signIn.done")}
          </SheetClose>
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
      <SettingsPopup>
        <SheetHeader className="flex-wrap gap-y-1">
          <SheetTitle className="max-w-full">
            {t("notifications.title")}
          </SheetTitle>
          <SheetClose
            variant="plain"
            className="min-h-11 min-w-11 items-end justify-center"
          >
            {t("signIn.done")}
          </SheetClose>
        </SheetHeader>
        <NotificationPreferencesSetting
          phonePush={getPhonePush()}
          store={store}
        />
      </SettingsPopup>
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
      <SettingsCard title={t("lockScreenTitle")}>
        <SettingsLine last>
          <SettingsLabel title={t("timerDetails")} />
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
        </SettingsLine>
      </SettingsCard>
      <View className="px-4">
        <SettingsNote>{t("timerDetailsHint")}</SettingsNote>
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
