import { useSyncExternalStore } from "react";

import { panic } from "better-result";
import { useRouter } from "expo-router";
import { Alert, View } from "react-native";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { useExternalSyncEffect, useLatestCallback } from "@stll/ui/effects";
import { Text } from "@stll/ui/text";

import { CancelDictation } from "@/components/cancel-dictation";
import { DictationSignal } from "@/components/dictation-signal";
import { HOLD_TO_TALK_MS, useDictation } from "@/components/use-dictation";
import type {
  DictationNotice,
  DictationWaiting,
} from "@/components/use-dictation";
import { CheckIcon, DictateIcon, Trash2Icon } from "@/icons.gen";
import { isOffline, subscribeConnectivity } from "@/state/connectivity";
import type { Dictated } from "@/state/dictation";
import { DICTATION_TOTAL_MAX_MS } from "@/state/dictation-chunks";
import type { DictationField } from "@/state/dictation-kept";
import { useUiColors } from "@/theme";

/**
 * A microphone beside a text field: tap to dictate, done to transcribe,
 * the cross to drop the recording; or hold it to dictate while it is held.
 * While recording a meter shows how loud it hears the person. The text goes to `onText`, which adds it
 * to the field; while recording it says how long it has listened, and when
 * a dictation gives no text it says why. A dictation not transcribed yet
 * says so, with a retry and a discard; a text recovered from a closed field
 * of the same `field` kind can be pasted. Dictation as set up in Settings,
 * with the matter's names when the field belongs to one. `onBusyChange`
 * hears when a dictation starts recording and when it has settled, so the
 * form can hold its submit until the text has landed: a form that closes
 * mid-dictation drops the recording.
 */
export const DictateButton = ({
  atEdge = false,
  disabled = false,
  recordLabel,
  field,
  matterId,
  onBusyChange,
  onText,
}: {
  disabled?: boolean;
  atEdge?: boolean;
  recordLabel?: string;
  field: DictationField;
  matterId?: string | undefined;
  onBusyChange?: ((busy: boolean) => void) | undefined;
  onText: (dictated: Dictated) => void;
}) => {
  const t = useTranslations("chat");
  const ui = useUiColors();
  const dictation = useDictation(onText, { disabled, field, matterId });
  const status = useDictationStatus(dictation);
  const busy = dictation.phase !== "idle";
  const standalone = recordLabel !== undefined;
  const main = standalone && !busy;
  const alignWithWave = standalone && dictation.phase === "recording";
  const row = alignWithWave
    ? "flex-row items-start justify-end gap-2"
    : "flex-row items-center justify-end gap-2";
  // Centre the 34 pt wave against the 36 pt controls, independently of caption wrapping.
  const signal = alignWithWave ? "min-w-0 flex-1 pt-px" : "min-w-0 flex-1";
  const reportBusy = useLatestCallback((value: boolean) => {
    onBusyChange?.(value);
  });
  useExternalSyncEffect(() => {
    reportBusy(busy);
  }, [busy, reportBusy]);

  return (
    <View className={standalone ? "gap-8" : "gap-1"}>
      <KeptDictationBar dictation={dictation} disabled={disabled} />
      <View className={main ? "items-center gap-3" : row}>
        {status === undefined ? null : (
          <View className={main ? "w-full" : signal}>
            <DictationSignal
              level={
                dictation.phase === "recording" ? dictation.level : undefined
              }
              status={status}
              warning={dictation.notice !== undefined || dictation.noSignal}
            />
          </View>
        )}
        {dictation.phase === "idle" ? null : (
          <CancelDictation
            standalone={standalone}
            disabled={dictation.phase !== "recording"}
            onCancel={dictation.cancel}
          />
        )}
        {/* One button, the microphone and then done, so a press held on
            the microphone is still the same press when recording starts. */}
        {dictation.phase === "idle" ? (
          <Button
            accessibilityHint={t("dictateHoldHint")}
            accessibilityLabel={recordLabel ?? t("dictate")}
            delayLongPress={HOLD_TO_TALK_MS}
            disabled={disabled}
            className={`${atEdge ? "justify-end" : ""} ${main ? "size-20" : ""}`}
            icon={
              <DictateIcon
                color={main ? ui.primaryForeground : ui.foreground}
                size={main ? 36 : 18}
              />
            }
            key="microphone"
            onLongPress={dictation.hold}
            onPress={dictation.start}
            onPressOut={dictation.release}
            size={main ? "icon-xl" : "icon-sm"}
            variant={main ? "default" : "ghost"}
          />
        ) : (
          <Button
            accessibilityLabel={t("dictationFinish")}
            disabled={dictation.phase !== "recording"}
            className={standalone ? "size-9 rounded-full" : ""}
            icon={
              <CheckIcon
                color={standalone ? ui.primaryForeground : ui.foreground}
                size={18}
              />
            }
            key="microphone"
            loading={dictation.phase === "transcribing"}
            onPress={dictation.finish}
            onPressOut={dictation.release}
            size="icon-sm"
            variant={standalone ? "default" : "outline"}
          />
        )}
        {main ? (
          <Text variant="title" accessible={false}>
            {recordLabel}
          </Text>
        ) : null}
      </View>
    </View>
  );
};

/**
 * A dictation field's kept dictations, above it while it is idle: one not
 * transcribed yet, with a retry and a discard, and a text recovered from a
 * closed field of the same kind, to paste.
 */
export const KeptDictationBar = ({
  dictation,
  disabled = false,
}: {
  dictation: ReturnType<typeof useDictation>;
  disabled?: boolean;
}) => {
  const t = useTranslations("chat");
  const ui = useUiColors();
  const router = useRouter();
  const { offered, phase, waiting } = dictation;
  const waitingText = useWaitingText(waiting);
  const confirmDiscard = useConfirmDiscard(dictation.discardWaiting);
  if (phase !== "idle" || (waiting === undefined && !offered)) {
    return null;
  }
  return (
    <View className="gap-2 pb-2">
      {waitingText === undefined ? null : (
        <Text
          accessibilityLiveRegion="polite"
          variant={
            waiting?.status === "needs-person" ||
            waiting?.status === "needs-model" ||
            waiting?.status === "unanswered"
              ? "error"
              : "caption"
          }
        >
          {waitingText}
        </Text>
      )}
      {/* Discarding stands alone at the far side from the retry. */}
      <View className="flex-row items-center gap-2">
        {waiting === undefined ? null : (
          <Button
            accessibilityLabel={t("dictationDiscard")}
            disabled={waiting.status === "retrying"}
            icon={<Trash2Icon color={ui.foreground} size={18} />}
            onPress={confirmDiscard}
            size="icon"
            variant="ghost"
          />
        )}
        <View className="flex-1 flex-row flex-wrap items-center justify-end gap-2">
          {waiting?.status === "needs-model" ||
          waiting?.status === "unanswered" ? (
            <Button
              onPress={() => {
                router.push("/dictation-settings");
              }}
              size="sm"
              variant="outline"
            >
              {t("dictationChooseModel")}
            </Button>
          ) : null}
          {waiting === undefined ? null : (
            <Button
              disabled={disabled || waiting.status === "retrying"}
              loading={waiting.status === "retrying"}
              onPress={dictation.retryWaiting}
              size="sm"
              variant={offered ? "outline" : "default"}
            >
              {t("retry")}
            </Button>
          )}
          {offered ? (
            <Button
              disabled={disabled}
              onPress={dictation.pasteOffered}
              size="sm"
            >
              {t("dictationPaste")}
            </Button>
          ) : null}
        </View>
      </View>
    </View>
  );
};

/**
 * Asks before a kept dictation is discarded: its recording is the only
 * copy of what was said.
 */
const useConfirmDiscard = (discard: () => void) => {
  const t = useTranslations("chat");
  return () => {
    Alert.alert(t("dictationDiscardTitle"), t("dictationDiscardMessage"), [
      { style: "cancel", text: t("dictationKeep") },
      { onPress: discard, style: "destructive", text: t("dictationDiscard") },
    ]);
  };
};

/** What the microphone says next to it: how long it listened, or why a dictation gave no text. */
const useDictationStatus = ({
  elapsedMs,
  noSignal,
  notice,
  phase,
}: Pick<
  ReturnType<typeof useDictation>,
  "elapsedMs" | "noSignal" | "notice" | "phase"
>): string | undefined => {
  const t = useTranslations("chat");
  if (noSignal) {
    return t("dictationNoSignal");
  }
  if (phase === "recording") {
    return t("dictationListening", {
      elapsed: dictationClock(elapsedMs),
      limit: dictationClock(DICTATION_TOTAL_MAX_MS),
    });
  }
  if (phase === "transcribing") {
    return t("dictationTranscribing");
  }
  if (notice === undefined) {
    return undefined;
  }
  const noticeText = {
    denied: t("dictationDenied"),
    failed: t("dictationFailed"),
    silent: t("dictationSilent"),
  } as const satisfies Record<DictationNotice, string>;
  return noticeText[notice];
};

/** What a field says of a dictation not transcribed yet. */
const useWaitingText = (
  waiting: DictationWaiting | undefined,
): string | undefined => {
  const t = useTranslations("chat");
  const offline = useSyncExternalStore(subscribeConnectivity, isOffline);
  if (waiting === undefined) {
    return undefined;
  }
  switch (waiting.status) {
    case "retrying":
      return t("dictationTranscribing");
    case "waiting":
      if (waiting.earlier) {
        return t("dictationKeptEarlier");
      }
      return t(offline ? "dictationKept" : "dictationKeptRetrying");
    case "needs-person":
      return t("dictationKeptRefused");
    case "needs-model":
      return t("dictationKeptModelWithdrawn");
    case "unanswered":
      return t("dictationKeptUnanswered");
    default:
      waiting.status satisfies never;
      return panic("A kept dictation has no known status");
  }
};

/** Minutes and seconds, as a recorder counts: 0:07, 1:00. */
export const dictationClock = (milliseconds: number): string => {
  const seconds = Math.floor(milliseconds / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
};
