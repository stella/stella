import { useRef, useState } from "react";
import type { ReactNode } from "react";

import { panic } from "better-result";
import { AccessibilityInfo, ScrollView, View } from "react-native";
import { useFormatter, useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { useLayoutSyncEffect, useMountEffect } from "@stll/ui/effects";
import { Loader } from "@stll/ui/loader";
import { Text } from "@stll/ui/text";

import { DictationLevel } from "@/components/dictation-signal";
import { screenStyles } from "@/components/empty-state-screen";
import { KeyboardCaptureButtons } from "@/components/keyboard-capture-buttons";
import { SafeAreaView } from "@/components/ui/safe-area-view";
import { readKeyboardStatus } from "@/native/keyboard-dictation";
import type { handoffSession } from "@/state/keyboard-dictation";

type Session = ReturnType<typeof handoffSession>;

const useStatus = (
  label: string | undefined,
  capturing: boolean,
  kind: Session["type"] | undefined,
  refresh: () => void,
) => {
  const node = useRef<React.ComponentRef<typeof View>>(null);
  const reader = useRef(false);
  useMountEffect(() => {
    let initial = true;
    const subscription = AccessibilityInfo.addEventListener(
      "screenReaderChanged",
      (enabled) => {
        initial = false;
        reader.current = enabled;
      },
    );
    void AccessibilityInfo.isScreenReaderEnabled()
      .then((enabled) => {
        if (initial) {
          reader.current = enabled;
        }
        return undefined;
      })
      .catch(() => {
        initial = false;
      });
    return () => {
      initial = false;
      subscription.remove();
    };
  });

  // A local press and the synchronous native status read commit together.
  // Consume the press even if the status has not changed.
  const [press, markPressed] = useState(0);
  const last = useRef({ press, label });
  useLayoutSyncEffect(() => {
    const previous = last.current;
    last.current = { press, label };
    if (
      !label ||
      label === previous.label ||
      capturing ||
      !reader.current ||
      (previous.label === undefined && kind === "warm")
    ) {
      return undefined;
    }
    // VoiceOver can still see the old native label during layout.
    const frame = requestAnimationFrame(() => {
      if (!reader.current || !node.current) {
        return;
      }
      // Another job also looks off to this handoff. Never speak over it.
      const current = readKeyboardStatus()?.session;
      if (
        (kind === "off" && current?.type !== "off") ||
        (current?.type === "warm" &&
          (current.phase === "starting" || current.phase === "recording"))
      ) {
        return;
      }
      if (previous.press !== press) {
        AccessibilityInfo.sendAccessibilityEvent(node.current, "focus");
      } else {
        AccessibilityInfo.announceForAccessibilityWithOptions(label, {
          queue: true,
        });
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [label, capturing, kind, press]);

  const finish = (action: () => boolean) => {
    if (action()) {
      if (reader.current) {
        markPressed((n) => n + 1);
      }
      refresh();
    }
  };
  return { node, finish };
};

const useStatusWords = (session: Session | undefined) => {
  const t = useTranslations();
  const format = useFormatter();
  if (!session) {
    return undefined;
  }
  if (session.type === "failed") {
    return t("keyboardDictation.micFailed");
  }
  if (session.type === "off") {
    return t("keyboardDictation.micOff");
  }
  switch (session.phase) {
    case "starting":
      return t("keyboard.starting");
    case "recording":
      return t("keyboardDictation.recordingHere");
    case "transcribing":
      return t("keyboard.transcribing");
    case "ready":
      return t("keyboardDictation.warmReady", {
        time: format.dateTime(new Date(session.warmUntil), {
          timeStyle: "short",
        }),
      });
    default:
      session.phase satisfies never;
      return panic(`No status for the phase ${String(session.phase)}`);
  }
};

export const KeyboardHandoffBody = ({
  session,
  onCancel,
  onStop,
  refresh,
  children,
}: {
  session: Session | undefined;
  onCancel: () => boolean;
  onStop: () => boolean;
  refresh: () => void;
  children?: ReactNode;
}) => {
  const t = useTranslations();
  const words = useStatusWords(session);
  const starting = session?.type === "warm" && session.phase === "starting";
  const recording = session?.type === "warm" && session.phase === "recording";
  // Both starting and recording can capture speech. Only speak on exploration.
  const label = recording ? t("quickDictation.activityRecording") : words;
  const { node, finish } = useStatus(
    label,
    starting || recording,
    session?.type,
    refresh,
  );
  return (
    <SafeAreaView>
      <View style={[screenStyles.content, { flex: 1, gap: 12 }]}>
        <ScrollView alwaysBounceVertical={false} style={{ flexGrow: 0 }}>
          {session ? (
            <View className="gap-3">
              <View
                ref={node}
                accessible
                accessibilityLabel={label}
                className={starting ? "flex-row items-center gap-2" : "gap-3"}
              >
                {starting && <Loader />}
                {recording && session.audioLevel !== undefined && (
                  <DictationLevel level={session.audioLevel} />
                )}
                <Text>{words}</Text>
              </View>
              {starting && (
                <Button onPress={() => finish(onCancel)} variant="outline">
                  {t("keyboard.cancel")}
                </Button>
              )}
              {session.type === "failed" && (
                <Text>{t("keyboardDictation.handoffFailed")}</Text>
              )}
            </View>
          ) : (
            children
          )}
        </ScrollView>
        {recording && (
          <KeyboardCaptureButtons
            onCancel={() => finish(onCancel)}
            onStop={() => finish(onStop)}
          />
        )}
      </View>
    </SafeAreaView>
  );
};
