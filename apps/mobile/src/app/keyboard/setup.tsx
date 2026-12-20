import { useState, useTransition } from "react";

import { panic } from "better-result";
import { requestRecordingPermissionsAsync } from "expo-audio";
import * as Linking from "expo-linking";
import { ActionSheetIOS, Platform, ScrollView, View } from "react-native";
import { useFormatter, useLocale, useTranslations } from "use-intl";

import { displayLanguageName } from "@stll/locales";
import { Button } from "@stll/ui/button";
import { Text } from "@stll/ui/text";

import { screenStyles } from "@/components/empty-state-screen";
import { LinkedScreenHeader } from "@/components/linked-screen-header";
import { PickerRow } from "@/components/picker-row";
import { useKeyboardStatus } from "@/components/use-keyboard-status";
import { CheckIcon, ChevronDownIcon } from "@/icons.gen";
import {
  endKeyboardSession,
  openKeyboardInputMethodSettings,
  setKeepWarm,
  setKeyboardHaptics,
  setKeyboardLanguage,
  setKeyboardLayout,
  showKeyboardInputMethodPicker,
  startKeyboardSession,
} from "@/native/keyboard-dictation";
import {
  ANDROID_KEYBOARD_LAYOUTS,
  defaultKeyboardLayout,
  KEEP_WARM_CHOICES,
  KEYBOARD_HAPTICS,
  KEYBOARD_LANGUAGES,
  KEYBOARD_LAYOUTS,
} from "@/state/keyboard-dictation";
import type {
  KeepWarm,
  KeyboardHaptics,
  KeyboardLanguage,
  KeyboardLayout,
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
      <LinkedScreenHeader presentation="modal" title={t("title")} />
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
      {status === null ? null : (
        <HapticsSetting haptics={status.haptics} onChange={refresh} />
      )}
      {status === null ? null : (
        <LayoutSetting layout={status.layout} onChange={refresh} />
      )}
      {status === null ? null : (
        <LanguageSetting language={status.language} onChange={refresh} />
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
          <PickerRow
            accessibilityRole="radio"
            accessibilityState={{ selected: choice === haptics }}
            key={choice}
            onPress={() => {
              setKeyboardHaptics(choice);
              onChange();
            }}
            last={index === KEYBOARD_HAPTICS.length - 1}
          >
            <Text className="flex-1" variant="rowTitle">
              {t(HAPTICS_LABELS[choice])}
            </Text>
            {choice === haptics ? (
              <CheckIcon color={ui.foreground} size={18} />
            ) : null}
          </PickerRow>
        ))}
      </View>
      <View className="px-1">
        <Text variant="caption">{t("hapticsHint")}</Text>
      </View>
    </View>
  );
};

const LanguageSetting = ({
  language,
  onChange,
}: {
  language: KeyboardLanguage;
  onChange: () => void;
}) => {
  const t = useTranslations("keyboard");
  const ui = useUiColors();
  const label = (code: KeyboardLanguage) =>
    code === "auto" ? t("languageAuto") : displayLanguageName(code);
  const select = (choice: KeyboardLanguage) => {
    if (setKeyboardLanguage(choice)) {
      onChange();
    }
  };
  if (Platform.OS === "android") {
    return (
      <View className="gap-2">
        <Text accessibilityRole="header" variant="section">
          {t("language")}
        </Text>
        <View className="border-border bg-card rounded-xl border px-3">
          {KEYBOARD_LANGUAGES.map((choice, index) => (
            <PickerRow
              accessibilityRole="radio"
              accessibilityState={{ selected: choice === language }}
              key={choice}
              onPress={() => select(choice)}
              last={index === KEYBOARD_LANGUAGES.length - 1}
            >
              <Text className="flex-1" variant="rowTitle">
                {label(choice)}
              </Text>
              {choice === language ? (
                <CheckIcon color={ui.foreground} size={18} />
              ) : null}
            </PickerRow>
          ))}
        </View>
      </View>
    );
  }
  const choose = () => {
    ActionSheetIOS.showActionSheetWithOptions(
      {
        title: t("language"),
        options: [...KEYBOARD_LANGUAGES.map(label), t("cancel")],
        cancelButtonIndex: KEYBOARD_LANGUAGES.length,
      },
      (index) => {
        const choice = KEYBOARD_LANGUAGES.at(index);
        if (choice !== undefined) {
          select(choice);
        }
      },
    );
  };
  return (
    <View className="border-border bg-card rounded-xl border px-3">
      <Button onPress={choose} size="row" variant="ghost">
        <View className="flex-1 flex-row items-center gap-3">
          <Text className="flex-1" variant="rowTitle">
            {t("language")}
          </Text>
          <Text variant="caption">{label(language)}</Text>
          <ChevronDownIcon color={ui.foreground} size={18} />
        </View>
      </Button>
    </View>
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
  const ui = useUiColors();
  const keyboard = useTranslations("keyboard");
  const selected = layout ?? defaultKeyboardLayout(locale);
  const label = (choice: KeyboardLayout) => {
    if (choice === "qwertz") {
      return t("layoutQwertz");
    }
    if (choice === "qwerty") {
      return t("layoutQwerty");
    }
    return displayLanguageName(choice);
  };
  const select = (choice: KeyboardLayout) => {
    setKeyboardLayout(choice);
    onChange();
  };
  const chooseLayout = () => {
    ActionSheetIOS.showActionSheetWithOptions(
      {
        title: t("layoutTitle"),
        options: [...KEYBOARD_LAYOUTS.map(label), keyboard("cancel")],
        cancelButtonIndex: KEYBOARD_LAYOUTS.length,
      },
      (index) => {
        const choice = KEYBOARD_LAYOUTS.at(index);
        if (choice !== undefined) {
          select(choice);
        }
      },
    );
  };
  return (
    <View className="gap-2">
      <View className="px-1">
        <Text accessibilityRole="header" variant="section">
          {t("layoutTitle")}
        </Text>
      </View>
      <View className="border-border bg-card rounded-xl border px-3">
        {Platform.OS === "ios" ? (
          <Button onPress={chooseLayout} size="row" variant="ghost">
            <View className="flex-1 flex-row items-center gap-3">
              <Text className="flex-1" variant="rowTitle">
                {label(selected)}
              </Text>
              <ChevronDownIcon color={ui.foreground} size={18} />
            </View>
          </Button>
        ) : (
          ANDROID_KEYBOARD_LAYOUTS.map((choice, index) => (
            <PickerRow
              accessibilityRole="radio"
              accessibilityState={{ selected: choice === selected }}
              key={choice}
              onPress={() => select(choice)}
              last={index === ANDROID_KEYBOARD_LAYOUTS.length - 1}
            >
              <Text className="flex-1" variant="rowTitle">
                {label(choice)}
              </Text>
              {choice === selected ? (
                <CheckIcon color={ui.foreground} size={18} />
              ) : null}
            </PickerRow>
          ))
        )}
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
          <PickerRow
            accessibilityRole="radio"
            accessibilityState={{ selected: choice === keepWarm }}
            key={choice}
            onPress={() => {
              setKeepWarm(choice);
              onChange();
            }}
            last={index === KEEP_WARM_CHOICES.length - 1}
          >
            <Text className="flex-1" variant="rowTitle">
              {label(choice)}
            </Text>
            {choice === keepWarm ? (
              <CheckIcon color={ui.foreground} size={18} />
            ) : null}
          </PickerRow>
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
