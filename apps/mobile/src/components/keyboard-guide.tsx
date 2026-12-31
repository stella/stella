import { useState } from "react";
import type { ReactNode } from "react";

import {
  getRecordingPermissionsAsync,
  requestRecordingPermissionsAsync,
} from "expo-audio";
import * as Linking from "expo-linking";
import { AppState, Platform, ScrollView, View } from "react-native";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { useExternalSyncEffect, useMountEffect } from "@stll/ui/effects";
import { Text } from "@stll/ui/text";

import { DisclosureIcon, OnwardIcon } from "@/components/direction-icons";
import { screenStyles } from "@/components/empty-state-screen";
import {
  Arrive,
  KeyboardDemo,
  useGuideMotion,
} from "@/components/keyboard-picture";
import { KeyboardPractice } from "@/components/keyboard-practice";
import { PickerCard, PickerRow } from "@/components/picker-row";
import { CheckIcon, DictateIcon, KeyboardIcon, LockIcon } from "@/icons.gen";
import {
  keyboardInstallation,
  keyboardPracticeAvailable,
  onKeyboardDictation,
  openKeyboardInputMethodSettings,
  showKeyboardInputMethodPicker,
} from "@/native/keyboard-dictation";
import { firstVisit, missingStep } from "@/state/keyboard-guide";
import type { GuideStep } from "@/state/keyboard-guide";
import { useUiColors } from "@/theme";

type Page = "demo" | "setup" | "practice" | "settings";
const android = Platform.OS === "android";
const permissionState = ({
  granted,
  canAskAgain,
}: {
  granted: boolean;
  canAskAgain: boolean;
}) => {
  if (granted) {
    return "allowed";
  }
  return canAskAgain ? "ask" : "denied";
};

export const KeyboardGuide = ({
  seen,
  children,
}: {
  seen: boolean;
  children: ReactNode;
}) => {
  const t = useTranslations("keyboardDictation");
  const ui = useUiColors();
  const chat = useTranslations("chat");
  const [installation, setInstallation] = useState(keyboardInstallation);
  const [page, go] = useState<Page>(() =>
    firstVisit(installation, seen) ? "demo" : "settings",
  );
  const [permission, setPermission] = useState<
    "allowed" | "denied" | "ask" | null
  >(null);
  const { motion, known } = useGuideMotion();
  const microphone = permission === null ? null : permission === "allowed";
  const missing = missingStep({ ...installation, microphone, android, seen });
  const practice = keyboardPracticeAvailable();
  const afterSetup = practice ? "practice" : "settings";
  const showGuide =
    missing === null ||
    (!practice && missing === "practice") ||
    (!seen && installation.added !== true);
  const finish = () => go("settings");
  useMountEffect(() => {
    let active = true;
    const readPermission = async () => {
      const result = await getRecordingPermissionsAsync().catch(() => null);
      if (active) {
        setPermission(result ? permissionState(result) : null);
      }
    };
    const refresh = () => {
      setInstallation(keyboardInstallation());
      void readPermission();
    };
    void readPermission();
    const foreground = AppState.addEventListener("change", (next) => {
      if (next === "active") {
        refresh();
      }
    });
    const focus = android ? AppState.addEventListener("focus", refresh) : null;
    const stop = android
      ? onKeyboardDictation("onStatus", () =>
          setInstallation(keyboardInstallation()),
        )
      : null;
    return () => {
      active = false;
      foreground.remove();
      focus?.remove();
      stop?.();
    };
  });
  const done =
    installation.added === true &&
    microphone === true &&
    (!android || installation.selected === true);
  useExternalSyncEffect(() => {
    if (page !== "setup" || !done) {
      return undefined;
    }
    const timer = setTimeout(() => go(afterSetup), 650);
    return () => clearTimeout(timer);
  }, [done, afterSetup, page]);
  const request = () => {
    if (permission === "denied") {
      void Linking.openSettings();
      return;
    }
    void requestRecordingPermissionsAsync().then(
      (result) => setPermission(permissionState(result)),
      () => setPermission("denied"),
    );
  };
  const act = (step: GuideStep) => {
    switch (step) {
      case "keyboard":
        if (!android || !openKeyboardInputMethodSettings()) {
          void Linking.openSettings();
        }
        break;
      case "microphone":
        request();
        break;
      case "choose":
        if (!showKeyboardInputMethodPicker()) {
          void Linking.openSettings();
        }
        break;
      case "practice":
        go(afterSetup);
        break;
    }
  };
  if (page === "practice") {
    return <KeyboardPractice finish={finish} motion={motion} />;
  }
  return (
    <ScrollView
      key={page}
      className="bg-background flex-1"
      alwaysBounceVertical={false}
      contentContainerStyle={[screenStyles.content, { flexGrow: 1 }]}
      contentInsetAdjustmentBehavior="automatic"
    >
      {page === "settings" ? (
        <>
          <PickerCard>
            {done && missing === null ? (
              <View className="flex-row items-center gap-2 p-3">
                <CheckIcon size={20} color={ui.success} />
                <Text>{t("guideReady")}</Text>
              </View>
            ) : null}
            <PickerRow
              last
              onPress={() => {
                if (showGuide) {
                  go("demo");
                } else if (missing === "practice") {
                  go(afterSetup);
                } else {
                  go("setup");
                  if (missing !== "keyboard") {
                    act(missing);
                  }
                }
              }}
            >
              <Text variant="rowTitle" className="flex-1">
                {showGuide ? t("guideShow") : t("guideFinish")}
              </Text>
              <OnwardIcon size={18} color={ui.mutedForeground} />
            </PickerRow>
          </PickerCard>
          {children}
        </>
      ) : null}
      {page === "demo" ? (
        <>
          <Arrive motion={motion} order={0}>
            <View className="gap-2">
              <Text accessibilityRole="header" variant="title">
                {t("guideTitle")}
              </Text>
              <Text>{t("guideSpeak")}</Text>
            </View>
          </Arrive>
          {known ? (
            <Arrive motion={motion} order={1}>
              <KeyboardDemo motion={motion} />
            </Arrive>
          ) : null}
          <View className="mt-auto">
            <Arrive motion={motion} order={2}>
              <Button onPress={() => go("setup")}>{t("guideSetup")}</Button>
              <Button variant="ghost" onPress={finish}>
                {t("guideLater")}
              </Button>
            </Arrive>
          </View>
        </>
      ) : null}
      {page === "setup" ? (
        <>
          <Arrive motion={motion} order={0}>
            <Text accessibilityRole="header" variant="title">
              {android ? t("guideThree") : t("guideTwo")}
            </Text>
          </Arrive>
          <Arrive motion={motion} order={1}>
            <PickerCard>
              <Step
                title={t("guideKeyboard")}
                label={t("openSettings")}
                done={installation.added === true}
                first
                icon={<KeyboardIcon color={ui.foreground} size={19} />}
                onPress={() => act("keyboard")}
              />
              <Step
                title={t("guideMic")}
                label={
                  permission === "denied"
                    ? t("openSettings")
                    : chat("questionContinue")
                }
                hint={t("guideMicHint")}
                icon={<DictateIcon color={ui.foreground} size={19} />}
                first={installation.added === true}
                done={microphone === true}
                onPress={request}
                last={!android}
              />
              {android ? (
                <Step
                  title={t("guideDefault")}
                  label={t("guideChoose")}
                  icon={<KeyboardIcon color={ui.foreground} size={19} />}
                  first={installation.added === true && microphone === true}
                  done={installation.selected === true}
                  onPress={() => act("choose")}
                  last
                />
              ) : null}
            </PickerCard>
          </Arrive>
          {!android && installation.added !== true ? (
            <Arrive motion={motion} order={2}>
              <View className="gap-2">
                <Text>{t("guidePath")}</Text>
                <View
                  accessible={false}
                  accessibilityElementsHidden
                  importantForAccessibility="no-hide-descendants"
                  pointerEvents="none"
                  className="bg-muted rounded-xl p-3"
                >
                  <PickerCard>
                    {["stella", t("guideFullAccess")].map((label) => (
                      <View
                        key={label}
                        className="flex-row items-center justify-between gap-2 px-3 py-2"
                      >
                        <Text className="flex-1">{label}</Text>
                        <View className="bg-success h-6 w-10 items-end justify-center rounded-full px-0.5">
                          <View className="bg-background size-5 rounded-full" />
                        </View>
                      </View>
                    ))}
                  </PickerCard>
                </View>
                <Fold title={t("guideFallback")}>
                  <Text variant="caption">{t("guideLongPath")}</Text>
                </Fold>
              </View>
            </Arrive>
          ) : null}
          <View className="mt-auto gap-3">
            <Arrive motion={motion} order={3}>
              <View className="flex-row gap-2">
                <LockIcon size={16} color={ui.mutedForeground} />
                <Text variant="caption" className="flex-1">
                  {t("guidePrivacy")}
                </Text>
              </View>
              <Fold title={t("guideWhat")}>
                <Text variant="caption">{t("guideDetail")}</Text>
                {android ? null : (
                  <>
                    <Text variant="caption">{t("guideStandby")}</Text>
                    <Text variant="caption">{t("guideTyping")}</Text>
                    <Text variant="caption">{t("fullAccessBody")}</Text>
                    <Text variant="caption">{t("fullAccessMicOff")}</Text>
                  </>
                )}
              </Fold>
            </Arrive>
            <Button onPress={() => go(afterSetup)}>{t("guideNext")}</Button>
          </View>
        </>
      ) : null}
    </ScrollView>
  );
};

const Step = ({
  title,
  hint,
  label,
  icon,
  done,
  last = false,
  first,
  onPress,
}: {
  title: string;
  hint?: string;
  label: string;
  icon: ReactNode;
  done: boolean;
  last?: boolean;
  first: boolean;
  onPress: () => void;
}) => {
  const ui = useUiColors();
  const edit = useTranslations("document.edit");
  return (
    <PickerRow disabled={done} last={last} onPress={onPress}>
      {icon}
      <View className="min-h-12 flex-1 justify-center">
        <Text variant="rowTitle">{title}</Text>
        {hint ? <Text variant="caption">{hint}</Text> : null}
      </View>
      {done ? (
        <CheckIcon
          accessibilityLabel={edit("done")}
          color={ui.success}
          size={21}
        />
      ) : (
        <View
          className={
            first
              ? "bg-primary rounded-full px-3 py-2"
              : "bg-muted rounded-full px-3 py-2"
          }
        >
          <Text
            className={first ? "text-primary-foreground" : "text-foreground"}
            variant="caption"
          >
            {label}
          </Text>
        </View>
      )}
    </PickerRow>
  );
};

const Fold = ({
  title,
  children,
}: React.PropsWithChildren<{ title: string }>) => {
  const [expanded, toggle] = useState(false);
  const ui = useUiColors();
  return (
    <View className="gap-1">
      <Button
        accessibilityState={{ expanded }}
        variant="ghost"
        className="self-start px-0"
        onPress={() => toggle(!expanded)}
      >
        <Text variant="caption">{title}</Text>
        <DisclosureIcon open={expanded} size={15} color={ui.mutedForeground} />
      </Button>
      {expanded ? children : null}
    </View>
  );
};
