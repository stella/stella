import { useState } from "react";

import { requestRecordingPermissionsAsync } from "expo-audio";
import * as Linking from "expo-linking";
import { useLocalSearchParams, useNavigation } from "expo-router";
import { AppState, View } from "react-native";
import { useTranslations } from "use-intl";

import { sleep } from "@stll/concurrency/sleep";
import { Button } from "@stll/ui/button";
import { useMountEffect } from "@stll/ui/effects";
import { Loader } from "@stll/ui/loader";
import { Text } from "@stll/ui/text";

import { KeyboardHandoffBody } from "@/components/keyboard-handoff-body";
import { KeyboardHandoffHeader } from "@/components/keyboard-handoff-header";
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

const Handoff = ({
  params,
}: {
  params: Readonly<Record<string, string | string[] | undefined>>;
}) => {
  const t = useTranslations();
  const [outcome, setOutcome] = useState<HandoffStart>();
  const [retry, setRetry] = useState<RecordingRequest>();
  const { status, refresh } = useKeyboardStatus();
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
  } else if (outcome.type === "ignored") {
    content = <Text>{t("keyboardDictation.handoffFailed")}</Text>;
  } else if (outcome.type === "denied") {
    content = (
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
      <KeyboardHandoffBody
        session={session}
        refresh={refresh}
        onCancel={() =>
          outcome?.type === "started" && cancelKeyboardCapture(outcome.jobId)
        }
        onStop={() =>
          outcome?.type === "started" && stopKeyboardCapture(outcome.jobId)
        }
      >
        {content}
      </KeyboardHandoffBody>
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

export default KeyboardDictateScreen;
