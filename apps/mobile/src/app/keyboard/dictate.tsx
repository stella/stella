import { useState } from "react";
import type { ReactElement, ReactNode } from "react";

import { panic } from "better-result";
import { requestRecordingPermissionsAsync } from "expo-audio";
import * as Linking from "expo-linking";
import { useLocalSearchParams, useNavigation } from "expo-router";
import { AppState, ScrollView, View } from "react-native";
import { useFormatter, useTranslations } from "use-intl";

import { sleep } from "@stll/concurrency/sleep";
import { Button } from "@stll/ui/button";
import { useMountEffect } from "@stll/ui/effects";
import { Loader } from "@stll/ui/loader";
import { Text } from "@stll/ui/text";

import { DictationLevel } from "@/components/dictation-signal";
import { screenStyles } from "@/components/empty-state-screen";
import { KeyboardCaptureButtons } from "@/components/keyboard-capture-buttons";
import { KeyboardHandoffHeader } from "@/components/keyboard-handoff-header";
import { RetryButton } from "@/components/retry-button";
import { SafeAreaView } from "@/components/ui/safe-area-view";
import { useKeyboardStatus } from "@/components/use-keyboard-status";
import { epochMilliseconds } from "@/connection/clock";
import { useSession } from "@/connection/session-provider";
import {
  cancelKeyboardCapture,
  claimKeyboardHandoff,
  readKeyboardStatus,
  startKeyboardCapture,
  startKeyboardSession,
  stopKeyboardCapture,
} from "@/native/keyboard-dictation";
import {
  handoffSession,
  readKeyboardHandoff,
  startKeyboardHandoff,
} from "@/state/keyboard-dictation";
import type {
  HandoffStart,
  RecordingRequest,
} from "@/state/keyboard-dictation";

/**
 * Where the stella keyboard opens the app when the microphone is not warm:
 * the app opens it, starts recording the dictation the keyboard named and
 * says how to go back. The person stops the dictation from the keyboard,
 * which inserts its text; this screen can stop or cancel it too.
 */
const KeyboardDictateScreen = () => {
  const { state } = useSession();
  const params = useLocalSearchParams();
  const signInId =
    state.status === "signed-in" ? state.source.session()?.signInId : undefined;
  return signInId !== undefined ? (
    <Handoff key={JSON.stringify([signInId, params["job"]])} params={params} />
  ) : (
    <KeyboardHandoffHeader session={undefined} />
  );
};

const HandoffBody = ({
  children,
  actions,
}: {
  children: ReactNode;
  actions: ReactElement | null;
}) =>
  actions !== null ? (
    <SafeAreaView>
      <View style={[screenStyles.content, { flex: 1, gap: 12 }]}>
        <ScrollView alwaysBounceVertical={false} style={{ flexGrow: 0 }}>
          {children}
        </ScrollView>
        {actions}
      </View>
    </SafeAreaView>
  ) : (
    <ScrollView
      alwaysBounceVertical={false}
      className="bg-background flex-1"
      contentContainerStyle={screenStyles.content}
      contentInsetAdjustmentBehavior="automatic"
    >
      {children}
    </ScrollView>
  );

const Handoff = ({
  params,
}: {
  params: Readonly<Record<string, string | string[] | undefined>>;
}) => {
  const t = useTranslations();
  const [outcome, setOutcome] = useState<HandoffStart>();
  const [retry, setRetry] = useState<RecordingRequest>();
  const { status } = useKeyboardStatus();
  const session =
    outcome?.type === "started"
      ? handoffSession(status, outcome.jobId)
      : undefined;
  let content;
  if (outcome === undefined) {
    content = (
      <StartHandoff params={params} retry={retry} onOutcome={setOutcome} />
    );
  } else if (outcome.type === "failed") {
    content = (
      <View>
        <Text>{t("keyboardDictation.micFailed")}</Text>
        <RetryButton
          label={t("chat.retry")}
          onPress={() => {
            setRetry(outcome.request);
            setOutcome(undefined);
          }}
        />
      </View>
    );
  } else {
    content = <HandoffStatus outcome={outcome} session={session} />;
  }
  return (
    <>
      <KeyboardHandoffHeader
        session={session}
        beforeClose={() => {
          const active = readKeyboardStatus()?.session;
          if (
            active?.type === "warm" &&
            (active.phase === "starting" || active.phase === "recording") &&
            active.jobId !== undefined &&
            active.jobId === params["job"]
          ) {
            if (active.phase === "starting") {
              cancelKeyboardCapture(active.jobId);
            } else {
              stopKeyboardCapture(active.jobId);
            }
          }
        }}
      />
      <HandoffBody
        actions={
          outcome?.type === "started" &&
          session?.type === "warm" &&
          session.phase === "recording" ? (
            <KeyboardCaptureButtons
              onCancel={() => {
                cancelKeyboardCapture(outcome.jobId);
              }}
              onStop={() => {
                stopKeyboardCapture(outcome.jobId);
              }}
            />
          ) : null
        }
      >
        {content}
      </HandoffBody>
    </>
  );
};

const StartHandoff = ({
  params,
  retry,
  onOutcome,
}: {
  params: Readonly<Record<string, string | string[] | undefined>>;
  retry: RecordingRequest | undefined;
  onOutcome: (outcome: HandoffStart) => void;
}) => {
  const navigation = useNavigation();
  const { state } = useSession();
  useMountEffect(() => {
    let mounted = true;
    const source = state.status === "signed-in" ? state.source : null;
    const signInId = source?.session()?.signInId;
    const current = () =>
      mounted &&
      navigation.isFocused() &&
      signInId !== undefined &&
      source?.session()?.signInId === signInId;
    void startKeyboardHandoff({
      current,
      active: () => AppState.currentState === "active",
      wait: sleep,
      claim: () =>
        retry ??
        readKeyboardHandoff(params, epochMilliseconds(), claimKeyboardHandoff),
      permission: requestRecordingPermissionsAsync,
      open: (request) => {
        const session = startKeyboardSession(
          readKeyboardStatus()?.keepWarm ?? 0,
          request.jobId,
        );
        if (session !== "started") {
          return session;
        }
        if (
          startKeyboardCapture(request.jobId, request.language, request.modelId)
        ) {
          return "started";
        }
        const active = readKeyboardStatus()?.session;
        return active?.type === "warm" && active.jobId === request.jobId
          ? "started"
          : "failed";
      },
    })
      .then((outcome) => {
        if (mounted) {
          onOutcome(outcome);
        }
        return outcome;
      })
      .catch(() => {
        if (mounted) {
          onOutcome({ type: "ignored" });
        }
      });
    return () => {
      mounted = false;
    };
  });
  return <Loader />;
};

const HandoffStatus = ({
  outcome,
  session,
}: {
  outcome: Exclude<HandoffStart, { type: "failed" }>;
  session: ReturnType<typeof handoffSession> | undefined;
}) => {
  const t = useTranslations();
  const format = useFormatter();
  if (outcome.type === "ignored") {
    return <Text>{t("keyboardDictation.handoffFailed")}</Text>;
  }
  if (outcome.type === "denied") {
    return (
      <View className="gap-3">
        <Text>{t("keyboardDictation.micDenied")}</Text>
        <Button
          onPress={() => {
            void Linking.openSettings();
          }}
          variant="outline"
        >
          {t("keyboardDictation.openSettings")}
        </Button>
      </View>
    );
  }
  if (!session || session.type === "failed") {
    return (
      <View className="gap-3">
        <Text>{t("keyboardDictation.micFailed")}</Text>
        <Text>{t("keyboardDictation.handoffFailed")}</Text>
      </View>
    );
  }
  if (session.type === "off") {
    return <Text>{t("keyboardDictation.micOff")}</Text>;
  }
  switch (session.phase) {
    case "starting":
      return (
        <View className="gap-3">
          <View className="flex-row items-center gap-2">
            <Loader />
            <Text>{t("keyboard.starting")}</Text>
          </View>
          <Button
            onPress={() => {
              cancelKeyboardCapture(outcome.jobId);
            }}
            variant="outline"
          >
            {t("keyboard.cancel")}
          </Button>
        </View>
      );
    case "recording":
      return (
        <View className="gap-3">
          {session.audioLevel === undefined ? null : (
            <DictationLevel level={session.audioLevel} />
          )}
          <Text>{t("keyboardDictation.recordingHere")}</Text>
        </View>
      );
    case "transcribing":
      return <Text>{t("keyboard.transcribing")}</Text>;
    case "ready":
      return (
        <Text>
          {t("keyboardDictation.warmReady", {
            time: format.dateTime(new Date(session.warmUntil), {
              timeStyle: "short",
            }),
          })}
        </Text>
      );
    default:
      session.phase satisfies never;
      return panic(`No status for the phase ${String(session.phase)}`);
  }
};

export default KeyboardDictateScreen;
