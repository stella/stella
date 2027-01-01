import { View } from "react-native";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { useExternalSyncEffect, useLatestCallback } from "@stll/ui/effects";

import { CancelDictation } from "@/components/cancel-dictation";
import { DictationSignal } from "@/components/dictation-signal";
import { KeptDictationBar } from "@/components/kept-dictation-bar";
import { dictationClock } from "@/components/kept-recording-words";
import { HOLD_TO_TALK_MS, useDictation } from "@/components/use-dictation";
import type { DictationNotice } from "@/components/use-dictation";
import { CheckIcon, DictateIcon } from "@/icons.gen";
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
  field,
  matterId,
  onBusyChange,
  onText,
}: {
  disabled?: boolean;
  atEdge?: boolean;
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
  const reportBusy = useLatestCallback((value: boolean) => {
    onBusyChange?.(value);
  });
  useExternalSyncEffect(() => {
    reportBusy(busy);
  }, [busy, reportBusy]);

  return (
    <View className="gap-1">
      <KeptDictationBar dictation={dictation} disabled={disabled} />
      <View className="flex-row items-center justify-end gap-2">
        {status === undefined ? null : (
          <View className="min-w-0 flex-1">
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
            disabled={dictation.phase !== "recording"}
            onCancel={dictation.cancel}
          />
        )}
        {/* One button, the microphone and then done, so a press held on
            the microphone is still the same press when recording starts. */}
        {dictation.phase === "idle" ? (
          <Button
            accessibilityHint={t("dictateHoldHint")}
            accessibilityLabel={t("dictate")}
            delayLongPress={HOLD_TO_TALK_MS}
            disabled={disabled}
            className={atEdge ? "justify-end" : ""}
            icon={<DictateIcon color={ui.foreground} size={18} />}
            key="microphone"
            onLongPress={dictation.hold}
            onPress={dictation.start}
            onPressOut={dictation.release}
            size="icon-sm"
            variant="ghost"
          />
        ) : (
          <Button
            accessibilityLabel={t("dictationFinish")}
            disabled={dictation.phase !== "recording"}
            icon={<CheckIcon color={ui.foreground} size={18} />}
            key="microphone"
            loading={dictation.phase === "transcribing"}
            onPress={dictation.finish}
            onPressOut={dictation.release}
            size="icon-sm"
            variant="outline"
          />
        )}
      </View>
    </View>
  );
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
  const noticeText = useDictationNotice(notice);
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
  return noticeText;
};

/** Why a dictation gave no text, in words. */
export const useDictationNotice = (
  notice: DictationNotice | undefined,
): string | undefined => {
  const t = useTranslations("chat");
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
