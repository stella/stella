import { useState } from "react";

import { useWindowDimensions, View } from "react-native";
import type { TextStyle } from "react-native";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { Text } from "@stll/ui/text";

import { UnfoldIcon } from "@/components/direction-icons";
import { useKeptRecordingActions } from "@/components/kept-recording-actions";
import {
  useKeptReason,
  useKeptStamp,
  useKeptTitle,
  useWayOn,
} from "@/components/kept-recording-words";
import { KeptWayOn } from "@/components/kept-way-on";
import type { WaitingRecording } from "@/components/use-dictation";
import { useRecordingPlayback } from "@/components/use-recording-playback";
import { EllipsisIcon, PauseIcon, PlayIcon } from "@/icons.gen";
import { useUiColors } from "@/theme";

/** From this text size on, a row's words stand over its buttons. */
const STACKED_SCALE = 1.5;

/** The screen's first line, clearly above the rows' own. */
const TITLE = { fontSize: 22, letterSpacing: -0.5, lineHeight: 28 } as const;
/** A recording's date and length: a row's size in the title's weight. */
const STAMP = {
  fontSize: 16,
  fontVariant: ["tabular-nums"],
  lineHeight: 22,
} satisfies TextStyle;

/**
 * The recordings the phone keeps until they have a text, in one card: each
 * says when it was made and plays back; the open one says why it has no
 * text and is tried again.
 */
export const KeptRecordings = ({
  onDiscard,
  onRetry,
  recordings,
  shownId,
}: {
  onDiscard: (id: string) => void;
  onRetry: (id: string) => void;
  recordings: readonly WaitingRecording[];
  /** The one open until the person opens another. */
  shownId: string | undefined;
}) => {
  const title = useKeptTitle(recordings);
  const playback = useRecordingPlayback(recordings);
  const [picked, setPicked] = useState<string>();
  const openId = recordings.some(({ id }) => id === picked) ? picked : shownId;
  return (
    <View className="gap-3">
      <Text
        accessibilityLiveRegion="polite"
        accessibilityRole="header"
        style={TITLE}
        variant="headline"
      >
        {title}
      </Text>
      <View className="border-border rounded-2xl border px-3">
        {recordings.map((recording, index) => (
          <KeptRecording
            key={recording.id}
            first={index === 0}
            onDiscard={() => {
              playback.stop();
              onDiscard(recording.id);
            }}
            onOpen={() => {
              setPicked(recording.id);
            }}
            onRetry={() => {
              playback.stop();
              // The same one stays open, whichever comes first afterwards.
              setPicked(recording.id);
              onRetry(recording.id);
            }}
            onTogglePlay={() => {
              void playback.toggle(recording);
            }}
            open={recording.id === openId}
            playing={playback.playingId === recording.id}
            recording={recording}
          />
        ))}
      </View>
    </View>
  );
};

const KeptRecording = ({
  first,
  onDiscard,
  onOpen,
  onRetry,
  onTogglePlay,
  open,
  playing,
  recording,
}: {
  first: boolean;
  onDiscard: () => void;
  onOpen: () => void;
  onRetry: () => void;
  onTogglePlay: () => void;
  open: boolean;
  playing: boolean;
  recording: WaitingRecording;
}) => {
  const player = useTranslations("quickDictation");
  const ui = useUiColors();
  const { fontScale } = useWindowDimensions();
  const stamp = useKeptStamp(recording);
  const reason = useKeptReason(recording);
  const way = useWayOn(recording);
  const openActions = useKeptRecordingActions({
    onDiscard,
    onRetry,
    recording,
    stamp,
    way,
  });
  const stacked = fontScale > STACKED_SCALE;
  const words = (
    <Button
      accessibilityState={{ expanded: open }}
      className={stacked ? "" : "flex-1"}
      onPress={onOpen}
      variant="plain"
    >
      <View className="min-h-11 flex-row items-center gap-2">
        <View className="flex-1">
          <Text style={STAMP} variant="headline">
            {stamp}
          </Text>
          {open && reason !== undefined ? (
            <Text accessibilityLiveRegion="polite" variant="caption">
              {reason}
            </Text>
          ) : null}
        </View>
        {open ? null : (
          <View className="size-11 items-center justify-center">
            <UnfoldIcon color={ui.mutedForeground} size={20} />
          </View>
        )}
      </View>
    </Button>
  );
  const play =
    recording.uris.length === 0 ? null : (
      <Button
        accessibilityLabel={`${playing ? player("pause") : player("play")} · ${stamp}`}
        icon={
          playing ? (
            <PauseIcon color={ui.foreground} size={18} />
          ) : (
            <PlayIcon color={ui.foreground} size={18} />
          )
        }
        onPress={onTogglePlay}
        size="icon-xl"
        variant="secondary"
      />
    );
  const more = open ? <MoreButton onPress={openActions} stamp={stamp} /> : null;
  return (
    <View className={first ? "" : "border-border border-t"}>
      {stacked ? (
        <View className="gap-2 py-3">
          {words}
          <View className="flex-row items-center justify-between">
            {play}
            {more}
          </View>
        </View>
      ) : (
        <View className="min-h-[76px] flex-row items-center gap-3 py-3">
          {play}
          {words}
          {more}
        </View>
      )}
      {open ? (
        <View className="pb-3">
          <KeptWayOn
            fill
            onRetry={onRetry}
            retrying={recording.status === "retrying"}
            way={way}
          />
        </View>
      ) : null}
    </View>
  );
};

/** Opens what else can be done with the recording `stamp` names. */
export const MoreButton = ({
  disabled = false,
  onPress,
  stamp,
}: {
  disabled?: boolean;
  onPress: () => void;
  stamp: string;
}) => {
  const t = useTranslations("chat");
  const ui = useUiColors();
  return (
    <Button
      accessibilityLabel={`${t("dictationMoreOptions")} · ${stamp}`}
      disabled={disabled}
      icon={<EllipsisIcon color={ui.foreground} size={20} />}
      onPress={onPress}
      size="icon-xl"
      variant="ghost"
    />
  );
};
