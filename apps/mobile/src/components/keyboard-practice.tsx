import { useCallback, useRef, useState } from "react";

import { getRecordingPermissionsAsync } from "expo-audio";
import * as Linking from "expo-linking";
import { useFocusEffect } from "expo-router";
import { AppState, Platform, ScrollView, View } from "react-native";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { Text } from "@stll/ui/text";
import { Textarea } from "@stll/ui/textarea";

import { screenStyles } from "@/components/empty-state-screen";
import { KeyboardAvoidingPane } from "@/components/keyboard-avoiding-pane";
import { Arrive, KeyboardCoach } from "@/components/keyboard-picture";
import { epochMilliseconds } from "@/connection/clock";
import { CheckIcon } from "@/icons.gen";
import {
  cancelKeyboardCapture,
  closeTrialMicrophone,
  keyboardInstallation,
  observeKeyboardSwitch,
  onKeyboardDictation,
  openTrialMicrophone,
  readKeyboardStatus,
} from "@/native/keyboard-dictation";
import {
  keyboardTrial,
  observeTrialResults,
  PRACTICE_SECONDS,
} from "@/state/keyboard-guide";
import type { TrialResult } from "@/state/keyboard-guide";
import { useUiColors } from "@/theme";

export const KeyboardPractice = ({
  motion,
  finish,
}: {
  motion: boolean;
  finish: () => void;
}) => {
  const t = useTranslations("keyboardDictation");
  const edit = useTranslations("document.edit");
  const chat = useTranslations("chat");
  const ui = useUiColors();
  const [value, setValue] = useState("");
  const [focused, focus] = useState(false);
  const [visible, show] = useState(false);
  const [attempt, retry] = useState(0);
  const [openedAt] = useState(epochMilliseconds);
  const [state, notice] = useState<TrialResult | "guide" | "access" | "denied">(
    "guide",
  );
  const field = useRef("");
  const complete = state === "complete";
  const [trial] = useState(() =>
    keyboardTrial({
      now: epochMilliseconds,
      start: openTrialMicrophone,
      end: closeTrialMicrophone,
      cancel: (id) => {
        cancelKeyboardCapture(id);
      },
      notify: notice,
    }),
  );

  useFocusEffect(
    useCallback(() => {
      if (!focused || complete) {
        return undefined;
      }
      let current = true;
      let generation = 0;
      let entered = 0;
      let timeout: ReturnType<typeof setTimeout> | undefined;
      let warning: ReturnType<typeof setTimeout> | undefined;
      const refresh = () => {
        if (!current || !entered) {
          return;
        }
        const status = readKeyboardStatus();
        if (!status) {
          return;
        }
        if (
          Platform.OS === "android" ||
          (status.keyboardSeenAt ?? 0) >= entered
        ) {
          const up =
            Platform.OS === "android"
              ? keyboardInstallation().selected === true
              : true;
          show(up);
          if (up) {
            clearTimeout(warning);
            notice((old) => (old === "access" ? "guide" : old));
          }
        }
        if (
          status.session.type === "warm" &&
          (status.session.phase === "starting" ||
            status.session.phase === "recording") &&
          status.session.jobId
        ) {
          trial.recording(status.session.jobId);
        }
        if (status.failedStartJobId) {
          trial.failedStart(status.failedStartJobId);
        }
        trial.inserted(status.inserted);
      };
      const enter = () => {
        const turn = ++generation;
        // The extension can appear just before the field focus reaches React.
        entered = attempt === 0 && turn === 1 ? openedAt : epochMilliseconds();
        show(
          Platform.OS === "android" && keyboardInstallation().selected === true,
        );
        notice("guide");
        const grant = async () => {
          const permission = await getRecordingPermissionsAsync().catch(
            () => null,
          );
          if (!current || turn !== generation) {
            return;
          }
          if (!permission) {
            notice("failed");
            return;
          }
          if (!permission.granted) {
            notice("denied");
            return;
          }
          const session = readKeyboardStatus()?.session;
          trial.open(
            field.current,
            session?.type === "warm" ? session.jobId : undefined,
          );
          if (Platform.OS === "ios") {
            clearTimeout(timeout);
            timeout = setTimeout(trial.timeout, PRACTICE_SECONDS * 1000);
          }
          refresh();
        };
        void grant();
      };
      const detach = observeTrialResults(trial.result);
      const unsubscribe = onKeyboardDictation("onStatus", refresh);
      const switched = observeKeyboardSwitch(() => {
        if (!entered || epochMilliseconds() - entered < 1200) {
          return;
        }
        entered = epochMilliseconds() - 500;
        clearTimeout(warning);
        show(false);
        refresh();
        warning = setTimeout(() => {
          if (!current || !entered) {
            return;
          }
          if ((readKeyboardStatus()?.keyboardSeenAt ?? 0) < entered) {
            notice((old) => (old === "guide" ? "access" : old));
          }
        }, 3500);
      });
      const app = AppState.addEventListener("change", (next) => {
        if (next === "active") {
          enter();
        } else {
          generation += 1;
          entered = 0;
          clearTimeout(warning);
          clearTimeout(timeout);
          trial.lock();
        }
      });
      if (AppState.currentState === "active") {
        enter();
      }
      return () => {
        current = false;
        clearTimeout(warning);
        clearTimeout(timeout);
        detach();
        unsubscribe();
        switched();
        app.remove();
        trial.leave();
      };
    }, [attempt, complete, focused, openedAt, trial]),
  );

  return (
    <KeyboardAvoidingPane>
      <ScrollView
        contentContainerStyle={[screenStyles.content, { flexGrow: 1 }]}
        keyboardShouldPersistTaps="handled"
        alwaysBounceVertical={false}
      >
        <Arrive motion={motion} order={0}>
          <View className="flex-row items-center gap-2">
            {complete ? <CheckIcon color={ui.success} size={24} /> : null}
            <Text
              accessibilityRole="header"
              accessibilityLiveRegion="polite"
              className="flex-1"
              variant="title"
            >
              {complete ? t("guideSuccess") : t("guideTry")}
            </Text>
            {complete ? null : (
              <Button onPress={finish} size="sm" variant="ghost">
                {t("guideSkip")}
              </Button>
            )}
          </View>
          {complete ? <Text>{t("guideEverywhere")}</Text> : null}
        </Arrive>
        <Arrive motion={motion} order={1}>
          <Textarea
            accessibilityLabel={t("guideField")}
            autoFocus
            onBlur={() => focus(false)}
            onFocus={() => focus(true)}
            placeholder={t("guideField")}
            value={value}
            onChangeText={(text) => {
              field.current = text;
              setValue(text);
              trial.change(text);
            }}
          />
        </Arrive>
        {complete ? <Button onPress={finish}>{edit("done")}</Button> : null}
        {state === "guide" ? (
          <View className="flex-1 justify-center gap-3">
            <KeyboardCoach motion={motion} visible={visible} />
            {Platform.OS === "ios" && focused ? (
              <Text variant="caption" className="text-center">
                {t("guideStandby")}
              </Text>
            ) : null}
          </View>
        ) : null}
        {state === "access" || state === "denied" ? (
          <View className="gap-2">
            <Text>
              {state === "denied" ? t("micDenied") : t("guideAccess")}
            </Text>
            <Button
              variant="outline"
              onPress={() => {
                void Linking.openSettings();
              }}
            >
              {t("openSettings")}
            </Button>
          </View>
        ) : null}
        {state === "silent" || state === "failed" || state === "expired" ? (
          <View className="gap-2">
            <Text>
              {state === "expired" ? t("guideExpired") : null}
              {state === "silent" ? t("guideSilent") : null}
              {state === "failed" ? t("handoffFailed") : null}
            </Text>
            <Button variant="outline" onPress={() => retry((i) => i + 1)}>
              {chat("retry")}
            </Button>
          </View>
        ) : null}
      </ScrollView>
    </KeyboardAvoidingPane>
  );
};
