import { useWindowDimensions, View } from "react-native";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { Text } from "@stll/ui/text";

import {
  useKeptRecordingActions,
  useKeptTextActions,
} from "@/components/kept-recording-actions";
import {
  useKeptReason,
  useKeptStamp,
  useKeptTitle,
  useWayOn,
} from "@/components/kept-recording-words";
import { MoreButton } from "@/components/kept-recordings";
import { KeptWayOn } from "@/components/kept-way-on";
import type {
  useDictation,
  WaitingRecording,
} from "@/components/use-dictation";
import { useRecordingPlayback } from "@/components/use-recording-playback";

/** A text needs none any more. */
const NO_RECORDINGS: readonly string[] = [];

/** From this text size on, the words stand over the buttons. */
const STACKED_SCALE = 1.3;

/**
 * A dictation field's kept dictations, in one row above it while it is
 * idle: a text recovered from a closed field of the same kind, to paste, or
 * one not transcribed yet, to try again.
 */
export const KeptDictationBar = ({
  dictation,
  disabled = false,
}: {
  dictation: ReturnType<typeof useDictation>;
  disabled?: boolean;
}) => {
  const { offered, phase, shownId, waiting } = dictation;
  if (phase !== "idle") {
    return null;
  }
  if (offered) {
    return (
      <OfferedRow
        disabled={disabled}
        keptAt={offered.keptAt}
        onDiscard={dictation.discardOffered}
        onPaste={dictation.pasteOffered}
      />
    );
  }
  const shown = waiting.find(({ id }) => id === shownId);
  return shown === undefined ? null : (
    <WaitingRow
      key={shown.id}
      all={waiting}
      disabled={disabled}
      onDiscard={() => {
        dictation.discardWaiting(shown.id);
      }}
      onRetry={() => {
        dictation.retryWaiting(shown.id);
      }}
      recording={shown}
    />
  );
};

const OfferedRow = ({
  disabled,
  keptAt,
  onDiscard,
  onPaste,
}: {
  disabled: boolean;
  keptAt: number;
  onDiscard: () => void;
  onPaste: () => void;
}) => {
  const t = useTranslations("chat");
  const quick = useTranslations("quickDictation");
  const stamp = useKeptStamp({ keptAt, uris: NO_RECORDINGS });
  const openActions = useKeptTextActions({ onDiscard, stamp });
  return (
    <View className="border-border mb-2 flex-row flex-wrap items-center justify-end gap-1 rounded-2xl border p-2 ps-3">
      <Text className="grow" variant="rowTitle">
        {quick("activityReady")}
      </Text>
      <MoreButton onPress={openActions} stamp={stamp} />
      <Button disabled={disabled} onPress={onPaste}>
        {t("dictationPaste")}
      </Button>
    </View>
  );
};

const WaitingRow = ({
  all,
  disabled,
  onDiscard,
  onRetry,
  recording,
}: {
  all: readonly WaitingRecording[];
  disabled: boolean;
  onDiscard: () => void;
  onRetry: () => void;
  recording: WaitingRecording;
}) => {
  const { fontScale } = useWindowDimensions();
  const title = useKeptTitle(all);
  const reason = useKeptReason(recording);
  const stamp = useKeptStamp(recording);
  const playback = useRecordingPlayback(all);
  const way = useWayOn(recording);
  const tryAgain = () => {
    playback.stop();
    onRetry();
  };
  const openActions = useKeptRecordingActions({
    onDiscard: () => {
      playback.stop();
      onDiscard();
    },
    playback: {
      playing: playback.playingId === recording.id,
      toggle: () => {
        void playback.toggle(recording);
      },
    },
    onRetry: tryAgain,
    recording,
    stamp,
    way,
  });
  const stacked = fontScale > STACKED_SCALE || way === "model-or-retry";
  return (
    <View
      className={
        stacked
          ? "border-border mb-2 gap-1 rounded-2xl border p-2 ps-3"
          : "border-border mb-2 flex-row items-center gap-1 rounded-2xl border p-2 ps-3"
      }
    >
      <View
        accessibilityLiveRegion="polite"
        className={stacked ? "" : "min-w-0 flex-1"}
      >
        <Text variant="rowTitle">{title}</Text>
        {reason === undefined ? null : <Text variant="caption">{reason}</Text>}
      </View>
      <View className="flex-row flex-wrap items-center justify-end gap-1">
        <MoreButton onPress={openActions} stamp={stamp} />
        <KeptWayOn
          disabled={disabled}
          onRetry={tryAgain}
          retrying={recording.status === "retrying"}
          way={way}
        />
      </View>
    </View>
  );
};
