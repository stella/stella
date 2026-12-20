import { useState } from "react";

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

import { screenStyles } from "@/components/empty-state-screen";
import { LinkedScreenHeader } from "@/components/linked-screen-header";
import { RetryButton } from "@/components/retry-button";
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
  const t = useTranslations("keyboardDictation");
  const { state } = useSession();
  const params = useLocalSearchParams();
  return (
    <ScrollView
      alwaysBounceVertical={false}
      className="bg-background flex-1"
      contentContainerStyle={screenStyles.content}
      contentInsetAdjustmentBehavior="automatic"
    >
      <LinkedScreenHeader
        presentation="modal"
        title={t("title")}
        beforeClose={() => {
          const session = readKeyboardStatus()?.session;
          if (
            session?.type === "warm" &&
            session.phase === "recording" &&
            session.jobId !== undefined &&
            session.jobId === params["job"]
          ) {
            stopKeyboardCapture(session.jobId);
          }
        }}
      />
      {state.status === "signed-in" ? (
        <Handoff key={String(params["job"])} params={params} />
      ) : null}
    </ScrollView>
  );
};

const Handoff = ({
  params,
}: {
  params: Readonly<Record<string, string | string[] | undefined>>;
}) => {
  const t = useTranslations();
  const [outcome, setOutcome] = useState<HandoffStart>();
  const [retry, setRetry] = useState<RecordingRequest>();
  if (outcome?.type === "failed") {
    return (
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
  }
  if (outcome === undefined) {
    return (
      <StartHandoff params={params} retry={retry} onOutcome={setOutcome} />
    );
  }
  return <HandoffStatus outcome={outcome} />;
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
  useMountEffect(() => {
    let mounted = true;
    const current = () => mounted && navigation.isFocused();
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
}: {
  outcome: Exclude<HandoffStart, { type: "failed" }>;
}) => {
  const t = useTranslations();
  const format = useFormatter();
  const { status } = useKeyboardStatus();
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
  const session = status?.session ?? { type: "off" };
  if (session.type === "off") {
    return <Text>{t("keyboardDictation.micOff")}</Text>;
  }
  switch (session.phase) {
    case "recording":
      return (
        <View className="gap-3">
          <Text>{t("keyboardDictation.recordingHere")}</Text>
          {session.jobId === undefined ? null : (
            <CaptureButtons jobId={session.jobId} />
          )}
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

const CaptureButtons = ({ jobId }: { jobId: string }) => {
  const t = useTranslations("keyboard");
  return (
    <View className="flex-row gap-3">
      <Button
        className="flex-1"
        onPress={() => {
          stopKeyboardCapture(jobId);
        }}
      >
        {t("stop")}
      </Button>
      <Button
        className="flex-1"
        onPress={() => {
          cancelKeyboardCapture(jobId);
        }}
        variant="outline"
      >
        {t("cancel")}
      </Button>
    </View>
  );
};

export default KeyboardDictateScreen;
