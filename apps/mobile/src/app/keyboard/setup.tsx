import { useState, useTransition } from "react";

import { panic } from "better-result";
import { requestRecordingPermissionsAsync } from "expo-audio";
import * as Linking from "expo-linking";
import { Stack } from "expo-router";
import { Platform, ScrollView, View } from "react-native";
import { useFormatter, useLocale, useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { Text } from "@stll/ui/text";

import { screenStyles } from "@/components/empty-state-screen";
import { useKeyboardStatus } from "@/components/use-keyboard-status";
import { CheckIcon } from "@/icons.gen";
import {
  endKeyboardSession,
  openKeyboardInputMethodSettings,
  setKeepWarm,
  setKeyboardHaptics,
  setKeyboardLayout,
  setKeyboardMode,
  showKeyboardInputMethodPicker,
  startKeyboardSession,
} from "@/native/keyboard-dictation";
import {
  defaultKeyboardLayout,
  KEEP_WARM_CHOICES,
  KEYBOARD_HAPTICS,
  KEYBOARD_LAYOUTS,
  KEYBOARD_MODES,
} from "@/state/keyboard-dictation";
import type {
  KeepWarm,
  KeyboardHaptics,
  KeyboardLayout,
  KeyboardMode,
} from "@/state/keyboard-dictation";
import { useUiColors } from "@/theme";

/**
 * Settings › Dictation › stella keyboard: how to turn the keyboard on, why
 * it asks for Full Access, and how long the app keeps the microphone warm
 * for it.
 */
const KeyboardSetupScreen = () => {
  const t = useTranslations("keyboardDictation");
  const { refresh, status } = useKeyboardStatus();
  const isAndroid = Platform.OS === "android";
  const setupSteps = isAndroid
    ? [t("androidSetupEnable"), t("androidSetupMic"), t("androidSetupSwitch")]
    : [t("setupAdd"), t("setupFullAccess"), t("setupSwitch")];

  return (
    <ScrollView
      alwaysBounceVertical={false}
      className="bg-background flex-1"
      contentContainerStyle={screenStyles.content}
      contentInsetAdjustmentBehavior="automatic"
    >
      <Stack.Screen options={{ title: t("title") }} />
      <View className="gap-2">
        <View className="px-1">
          <Text accessibilityRole="header" variant="section">
            {t("setupTitle")}
          </Text>
        </View>
        <View className="border-border bg-card gap-3 rounded-xl border p-4">
          {setupSteps.map((step, index) => (
            <View className="flex-row gap-3" key={step}>
              <Text variant="rowTitle">{index + 1}.</Text>
              <Text className="flex-1">{step}</Text>
            </View>
          ))}
          {isAndroid ? (
            <View className="gap-2">
              <Button
                onPress={() => {
                  if (!openKeyboardInputMethodSettings()) {
                    void Linking.openSettings();
                  }
                }}
                variant="outline"
              >
                {t("openKeyboardSettings")}
              </Button>
              <Button
                onPress={() => {
                  void requestRecordingPermissionsAsync();
                  showKeyboardInputMethodPicker();
                }}
                variant="outline"
              >
                {t("switchKeyboard")}
              </Button>
            </View>
          ) : (
            <Button
              onPress={() => {
                void Linking.openSettings();
              }}
              variant="outline"
            >
              {t("openSettings")}
            </Button>
          )}
        </View>
        {isAndroid ? null : (
          <View className="px-1">
            <Text variant="caption">
              {status === null || status.keyboardSeenAt === null
                ? t("fullAccessNotSeen")
                : t("fullAccessOn")}
            </Text>
          </View>
        )}
      </View>
      {isAndroid ? null : (
        <View className="gap-2">
          <View className="px-1">
            <Text accessibilityRole="header" variant="section">
              {t("fullAccessTitle")}
            </Text>
          </View>
          <View className="border-border bg-card rounded-xl border p-4">
            <Text>{t("fullAccessBody")}</Text>
          </View>
        </View>
      )}
      {isAndroid || status === null ? null : (
        <ModeSetting mode={status.mode} onChange={refresh} />
      )}
      {isAndroid || status === null ? null : (
        <HapticsSetting haptics={status.haptics} onChange={refresh} />
      )}
      {status === null ? null : (
        <ModeSetting mode={status.mode} onChange={refresh} />
      )}
      {status === null ? null : (
        <HapticsSetting haptics={status.haptics} onChange={refresh} />
      )}
      {status === null ? null : (
        <LayoutSetting layout={status.layout} onChange={refresh} />
      )}
      {isAndroid || status === null ? null : (
        <KeepWarmSetting
          keepWarm={status.keepWarm}
          onChange={refresh}
          warmUntil={
            status.session.type === "warm" ? status.session.warmUntil : null
          }
        />
      )}
    </ScrollView>
  );
};

const MODE_LABELS = {
  full: "modeFull",
  "dictation-bar": "modeDictationBar",
} as const satisfies Record<KeyboardMode, string>;

const ModeSetting = ({
  mode,
  onChange,
}: {
  mode: KeyboardMode;
  onChange: () => void;
}) => {
  const t = useTranslations("keyboardDictation");
  const ui = useUiColors();
  return (
    <View className="gap-2">
      <View className="px-1">
        <Text accessibilityRole="header" variant="section">
          {t("modeTitle")}
        </Text>
      </View>
      <View className="border-border bg-card rounded-xl border px-3">
        {KEYBOARD_MODES.map((choice, index) => (
          <Button
            accessibilityRole="radio"
            accessibilityState={{ selected: choice === mode }}
            key={choice}
            onPress={() => {
              setKeyboardMode(choice);
              onChange();
            }}
            size="row"
            variant="ghost"
          >
            <View
              className={`flex-1 flex-row items-center gap-3 ${
                index === KEYBOARD_MODES.length - 1
                  ? ""
                  : "border-border border-b"
              }`}
            >
              <Text className="flex-1" variant="rowTitle">
                {t(MODE_LABELS[choice])}
              </Text>
              {choice === mode ? (
                <CheckIcon color={ui.foreground} size={18} />
              ) : null}
            </View>
          </Button>
        ))}
      </View>
      <View className="px-1">
        <Text variant="caption">{t("modeHint")}</Text>
      </View>
    </View>
  );
};

const HAPTICS_LABELS = {
  off: "hapticsOff",
  light: "hapticsLight",
  medium: "hapticsMedium",
  strong: "hapticsStrong",
} as const satisfies Record<KeyboardHaptics, string>;

const HapticsSetting = ({
  haptics,
  onChange,
}: {
  haptics: KeyboardHaptics;
  onChange: () => void;
}) => {
  const t = useTranslations("keyboardDictation");
  const ui = useUiColors();
  return (
    <View className="gap-2">
      <View className="px-1">
        <Text accessibilityRole="header" variant="section">
          {t("hapticsTitle")}
        </Text>
      </View>
      <View className="border-border bg-card rounded-xl border px-3">
        {KEYBOARD_HAPTICS.map((choice, index) => (
          <Button
            accessibilityRole="radio"
            accessibilityState={{ selected: choice === haptics }}
            key={choice}
            onPress={() => {
              setKeyboardHaptics(choice);
              onChange();
            }}
            size="row"
            variant="ghost"
          >
            <View
              className={`flex-1 flex-row items-center gap-3 ${
                index === KEYBOARD_HAPTICS.length - 1
                  ? ""
                  : "border-border border-b"
              }`}
            >
              <Text className="flex-1" variant="rowTitle">
                {t(HAPTICS_LABELS[choice])}
              </Text>
              {choice === haptics ? (
                <CheckIcon color={ui.foreground} size={18} />
              ) : null}
            </View>
          </Button>
        ))}
      </View>
      <View className="px-1">
        <Text variant="caption">{t("hapticsHint")}</Text>
      </View>
    </View>
  );
};

const LAYOUT_LABELS = {
  qwertz: "layoutQwertz",
  qwerty: "layoutQwerty",
} as const satisfies Record<KeyboardLayout, string>;

/** The letters the keyboard types; before a pick, the one for the app's language. */
const LayoutSetting = ({
  layout,
  onChange,
}: {
  layout: KeyboardLayout | null;
  onChange: () => void;
}) => {
  const t = useTranslations("keyboardDictation");
  const locale = useLocale();
  const ui = useUiColors();
  const selected = layout ?? defaultKeyboardLayout(locale);
  return (
    <View className="gap-2">
      <View className="px-1">
        <Text accessibilityRole="header" variant="section">
          {t("layoutTitle")}
        </Text>
      </View>
      <View className="border-border bg-card rounded-xl border px-3">
        {KEYBOARD_LAYOUTS.map((choice, index) => (
          <Button
            accessibilityRole="radio"
            accessibilityState={{ selected: choice === selected }}
            key={choice}
            onPress={() => {
              setKeyboardLayout(choice);
              onChange();
            }}
            size="row"
            variant="ghost"
          >
            <View
              className={`flex-1 flex-row items-center gap-3 ${
                index === KEYBOARD_LAYOUTS.length - 1
                  ? ""
                  : "border-border border-b"
              }`}
            >
              <Text className="flex-1" variant="rowTitle">
                {t(LAYOUT_LABELS[choice])}
              </Text>
              {choice === selected ? (
                <CheckIcon color={ui.foreground} size={18} />
              ) : null}
            </View>
          </Button>
        ))}
      </View>
      <View className="px-1">
        <Text variant="caption">{t("layoutHint")}</Text>
      </View>
    </View>
  );
};

/** Why the microphone could not be warmed up. */
type WarmNotice = "denied" | "failed";

const KeepWarmSetting = ({
  keepWarm,
  onChange,
  warmUntil,
}: {
  keepWarm: KeepWarm;
  onChange: () => void;
  warmUntil: number | null;
}) => {
  const t = useTranslations("keyboardDictation");
  const format = useFormatter();
  const ui = useUiColors();
  const [notice, setNotice] = useState<WarmNotice>();
  const [starting, startWarming] = useTransition();

  const label = (choice: KeepWarm) => {
    switch (choice) {
      case 0:
        return t("warmOff");
      case 300:
      case 900:
        return t("warmMinutes", { minutes: choice / 60 });
      case 3600:
        return t("warmHours", { hours: choice / 3600 });
      default:
        choice satisfies never;
        return panic(
          `No label for keeping the microphone warm ${String(choice)} s`,
        );
    }
  };

  return (
    <View className="gap-2">
      <View className="px-1">
        <Text accessibilityRole="header" variant="section">
          {t("warmTitle")}
        </Text>
      </View>
      <View className="border-border bg-card rounded-xl border px-3">
        {KEEP_WARM_CHOICES.map((choice, index) => (
          <Button
            accessibilityRole="radio"
            accessibilityState={{ selected: choice === keepWarm }}
            key={choice}
            onPress={() => {
              setKeepWarm(choice);
              onChange();
            }}
            size="row"
            variant="ghost"
          >
            <View
              className={`flex-1 flex-row items-center gap-3 ${
                index === KEEP_WARM_CHOICES.length - 1
                  ? ""
                  : "border-border border-b"
              }`}
            >
              <Text className="flex-1" variant="rowTitle">
                {label(choice)}
              </Text>
              {choice === keepWarm ? (
                <CheckIcon color={ui.foreground} size={18} />
              ) : null}
            </View>
          </Button>
        ))}
      </View>
      <View className="px-1">
        <Text variant="caption">{t("warmHint")}</Text>
      </View>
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
          <View className="px-1">
            <Text variant="caption">
              {t("warmActive", {
                time: format.dateTime(new Date(warmUntil), {
                  timeStyle: "short",
                }),
              })}
            </Text>
          </View>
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
  );
};

export default KeyboardSetupScreen;
