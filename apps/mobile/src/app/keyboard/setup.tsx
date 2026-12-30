import { useState, useTransition } from "react";

import { requestRecordingPermissionsAsync } from "expo-audio";
import { useNavigation, useRouter } from "expo-router";
import { Platform, useWindowDimensions, View } from "react-native";
import { useFormatter, useLocale, useTranslations } from "use-intl";

import { displayLanguageName } from "@stll/locales";
import { Button } from "@stll/ui/button";
import { DottedDetail } from "@stll/ui/dotted-detail";
import { Text } from "@stll/ui/text";

import { KeyboardGuide } from "@/components/keyboard-guide";
import { KeyboardLanguageSetting } from "@/components/keyboard-language-setting";
import { PictureLayout } from "@/components/keyboard-picture";
import { LinkedScreenHeader } from "@/components/linked-screen-header";
import { SettingsLine } from "@/components/picker-row";
import { SettingMenu } from "@/components/setting-menu";
import { SettingSegments } from "@/components/setting-segments";
import { SettingSwitch } from "@/components/setting-switch";
import {
  SettingsCard,
  SettingsLabel,
  SettingsTitle,
} from "@/components/settings-card";
import { useKeyboardStatus } from "@/components/use-keyboard-status";
import { useSession } from "@/connection/session-provider";
import {
  endKeyboardSession,
  setKeepWarm,
  setKeyboardHaptics,
  setKeyboardLayout,
  startKeyboardSession,
} from "@/native/keyboard-dictation";
import {
  ANDROID_KEYBOARD_LAYOUTS,
  defaultKeyboardLayout,
  KEEP_WARM_CHOICES,
  KEYBOARD_HAPTICS,
  KEYBOARD_LAYOUTS,
} from "@/state/keyboard-dictation";
import type {
  KeepWarm,
  KeyboardHaptics,
  KeyboardLayout,
} from "@/state/keyboard-dictation";

/**
 * Settings › Dictation › stella keyboard: how to turn the keyboard on, why
 * it asks for Full Access, and how long the app keeps the microphone warm
 * for it.
 */
const KeyboardSetupScreen = () => {
  const t = useTranslations("keyboardDictation");
  const { refresh, status } = useKeyboardStatus();
  const isAndroid = Platform.OS === "android";
  const { state } = useSession();
  const navigation = useNavigation();
  const router = useRouter();
  const openDictation = () => {
    const stack = navigation.getState();
    if (stack?.routes[stack.index - 1]?.name === "dictation-settings") {
      router.back();
    } else {
      router.push("/dictation-settings");
    }
  };
  const session = state.status === "signed-in" ? state.source.session() : null;
  return (
    <PictureLayout value={status?.layout ?? null}>
      <KeyboardGuide
        header={(ready) => (
          <LinkedScreenHeader title={t("title")} right={ready} />
        )}
        dictationSettings={
          status ? (
            <>
              <KeyboardLanguageSetting
                last={isAndroid && !session}
                language={status.language}
                onChange={refresh}
              />

              {isAndroid ? null : (
                <KeepWarmSetting
                  last={!session}
                  keepWarm={status.keepWarm}
                  onChange={refresh}
                  warmUntil={
                    status.session.type === "warm"
                      ? status.session.warmUntil
                      : null
                  }
                />
              )}
            </>
          ) : null
        }
        seen={status !== null && status.keyboardSeenAt !== null}
        onDictation={session ? openDictation : undefined}
      >
        {status === null ? null : (
          <SettingsCard>
            <LayoutSetting layout={status.layout} onChange={refresh} />
            <HapticsSetting haptics={status.haptics} onChange={refresh} />
          </SettingsCard>
        )}
      </KeyboardGuide>
    </PictureLayout>
  );
};

const HAPTICS_LABELS = {
  light: "hapticsLight",
  medium: "hapticsMedium",
  strong: "hapticsStrong",
} as const satisfies Record<Exclude<KeyboardHaptics, "off">, string>;

const HapticsSetting = ({
  haptics,
  onChange,
}: {
  haptics: KeyboardHaptics;
  onChange: () => void;
}) => {
  const t = useTranslations("keyboardDictation");
  const { fontScale, width } = useWindowDimensions();
  const ios = Platform.OS === "ios";
  const set = (value: KeyboardHaptics | "on") => {
    if (setKeyboardHaptics(value)) {
      onChange();
    }
  };
  return (
    <>
      <SettingSwitch
        variant="settings"
        title={ios ? t("hapticsIos") : t("hapticsTitle")}
        hint={
          ios
            ? t("hapticsAccess", { name: t("guideFullAccess") })
            : t("hapticsHint")
        }
        checked={haptics !== "off"}
        onCheckedChange={(enabled) => set(enabled ? "on" : "off")}
        last={haptics === "off"}
      />
      {haptics !== "off" ? (
        <SettingsLine last>
          <View
            className={
              fontScale > 1.15 || width < 375
                ? "flex-1 gap-2"
                : "flex-1 flex-row items-center gap-3"
            }
          >
            <SettingsTitle>{t("strength")}</SettingsTitle>
            <View className="shrink grow">
              <SettingSegments
                label={t("strength")}
                role="radiogroup"
                items={KEYBOARD_HAPTICS.filter((id) => id !== "off").map(
                  (id) => ({ value: id, label: t(HAPTICS_LABELS[id]) }),
                )}
                selected={haptics}
                onSelect={set}
              />
            </View>
          </View>
        </SettingsLine>
      ) : null}
    </>
  );
};
const LayoutSetting = ({
  layout,
  onChange,
}: {
  layout: KeyboardLayout | null;
  onChange: () => void;
}) => {
  const t = useTranslations("keyboardDictation");
  const locale = useLocale();

  const selected = layout ?? defaultKeyboardLayout(locale);
  const label = (choice: KeyboardLayout) => {
    if (choice === "qwertz") {
      return [displayLanguageName("cs"), "(QWERTZ)"].join(" ");
    }
    if (choice === "qwerty") {
      return [displayLanguageName("en"), "(QWERTY)"].join(" ");
    }
    return displayLanguageName(choice);
  };
  const select = (choice: KeyboardLayout) => {
    setKeyboardLayout(choice);
    onChange();
  };
  const android = Platform.OS === "android";
  return (
    <SettingMenu
      title={t("layoutTitle")}
      selected={selected}
      onPick={select}
      value={
        selected === "qwertz" || selected === "qwerty"
          ? selected.toUpperCase()
          : label(selected)
      }
      detail={t("layoutHint")}
      rows={(android ? ANDROID_KEYBOARD_LAYOUTS : KEYBOARD_LAYOUTS).map(
        (id) => ({ id, title: label(id) }),
      )}
    />
  );
};
/** Why the microphone could not be warmed up. */
type WarmNotice = "denied" | "failed";

const KeepWarmSetting = ({
  keepWarm,
  onChange,
  warmUntil,
  last,
}: {
  last: boolean;
  keepWarm: KeepWarm;
  onChange: () => void;
  warmUntil: number | null;
}) => {
  const t = useTranslations("keyboardDictation");
  const format = useFormatter();
  const keyboard = useTranslations("keyboard");

  const [notice, setNotice] = useState<WarmNotice>();
  const [starting, startWarming] = useTransition();

  const label = (choice: KeepWarm) => {
    if (choice === 0) {
      return t("warmOff");
    }
    return format.number(choice === 3600 ? 1 : choice / 60, {
      style: "unit",
      unit: choice === 3600 ? "hour" : "minute",
      unitDisplay: "short",
    });
  };

  let hint = keepWarm === 0 ? undefined : t("warmQuiet");
  if (warmUntil !== null) {
    hint = t("warmActive", {
      time: format.dateTime(new Date(warmUntil), { timeStyle: "short" }),
    });
  }
  return (
    <SettingsLine last={last}>
      <View className="flex-1 gap-2.5">
        <View className="flex-row">
          <SettingsLabel
            hint={warmUntil === null ? undefined : hint}
            title={
              <DottedDetail
                size="settings"
                hint={warmUntil === null ? hint : undefined}
                title={t("warmTitle")}
                detail={
                  keepWarm === 0
                    ? t("warmOffHint", { action: keyboard("openToDictate") })
                    : t("warmHint")
                }
              >
                {t("warmTitle")}
              </DottedDetail>
            }
          />
        </View>
        <SettingSegments
          label={t("warmTitle")}
          role="radiogroup"
          items={KEEP_WARM_CHOICES.map((value) => ({
            value,
            label: label(value),
          }))}
          selected={keepWarm}
          onSelect={(choice) => {
            setKeepWarm(choice);
            onChange();
          }}
        />
        {warmUntil === null && keepWarm !== 0 ? (
          <Button
            disabled={starting}
            loading={starting}
            onPress={() => {
              startWarming(async () => {
                const permission = await requestRecordingPermissionsAsync();
                const started = permission.granted
                  ? startKeyboardSession(keepWarm)
                  : "denied";
                setNotice(started === "started" ? undefined : started);
                onChange();
              });
            }}
            variant="outline"
          >
            {t("warmStart")}
          </Button>
        ) : null}
        {warmUntil === null ? null : (
          <View className="gap-2">
            <Button
              onPress={() => {
                endKeyboardSession();
                onChange();
              }}
              variant="outline"
            >
              {t("warmStop")}
            </Button>
          </View>
        )}
        {notice === undefined ? null : (
          <View className="px-1">
            <Text variant="caption">
              {t(notice === "denied" ? "micDenied" : "micFailed")}
            </Text>
          </View>
        )}
      </View>
    </SettingsLine>
  );
};
export default KeyboardSetupScreen;
