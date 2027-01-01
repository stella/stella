import { useRouter } from "expo-router";
import { ActionSheetIOS, Alert, Platform } from "react-native";
import { useTranslations } from "use-intl";

import { takesOtherModel } from "@/components/kept-recording-words";
import type { WayOn } from "@/components/kept-recording-words";
import type { WaitingRecording } from "@/components/use-dictation";

type Action = {
  readonly text: string;
  readonly onPress: () => void;
  readonly style?: "destructive";
};

/**
 * Opens what else can be done with one kept recording, in the platform's
 * own short sheet. Discarding asks first: the recording is the only copy of
 * what was said.
 */
export const useKeptRecordingActions = ({
  onDiscard,
  onRetry,
  playback,
  recording,
  stamp,
  way,
}: {
  onDiscard: () => void;
  onRetry: () => void;
  /** Where the recording has no play button of its own. */
  playback?: { playing: boolean; toggle: () => void } | undefined;
  recording: WaitingRecording;
  stamp: string;
  /** What the recording offers openly already. */
  way: WayOn;
}) => {
  const t = useTranslations("chat");
  const player = useTranslations("quickDictation");
  const link = useTranslations("link");
  const router = useRouter();

  const askToDiscard = () => {
    Alert.alert(
      t("dictationDiscardTitle"),
      `${stamp}\n${t("dictationDiscardMessage")}`,
      [
        { style: "cancel", text: t("dictationKeep") },
        {
          onPress: onDiscard,
          style: "destructive",
          text: t("dictationDiscard"),
        },
      ],
    );
  };

  return () => {
    const actions: Action[] = [
      ...(playback === undefined || recording.uris.length === 0
        ? []
        : [
            {
              onPress: playback.toggle,
              text: playback.playing ? player("pause") : player("play"),
            },
          ]),
      // The server may offer the same model again.
      ...(way === "model" ? [{ onPress: onRetry, text: t("retry") }] : []),
      ...(way === "retry" && takesOtherModel(recording)
        ? [
            {
              onPress: () => {
                router.push("/dictation-settings");
              },
              text: t("dictationOtherModel"),
            },
          ]
        : []),
      {
        onPress: askToDiscard,
        style: "destructive",
        text: t("dictationDiscard"),
      },
    ];
    if (Platform.OS !== "ios") {
      // Room for three there; going back closes it.
      Alert.alert(stamp, undefined, actions, { cancelable: true });
      return;
    }
    ActionSheetIOS.showActionSheetWithOptions(
      {
        cancelButtonIndex: actions.length,
        destructiveButtonIndex: actions.length - 1,
        options: [...actions.map(({ text }) => text), link("cancel")],
        title: stamp,
      },
      (index) => {
        actions.at(index)?.onPress();
      },
    );
  };
};
