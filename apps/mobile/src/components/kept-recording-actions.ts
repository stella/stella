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

const showActions = (title: string, actions: Action[], cancel: string) => {
  if (Platform.OS !== "ios") {
    // Room for three there; going back closes it.
    Alert.alert(title, undefined, actions, { cancelable: true });
    return;
  }
  ActionSheetIOS.showActionSheetWithOptions(
    {
      cancelButtonIndex: actions.length,
      destructiveButtonIndex: actions.length - 1,
      options: [...actions.map(({ text }) => text), cancel],
      title,
    },
    (index) => {
      actions.at(index)?.onPress();
    },
  );
};

/** Discards one after asking, with what would be gone. */
const useDiscardAction = (onDiscard: () => void, gone: string): Action => {
  const t = useTranslations("chat");
  return {
    onPress: () => {
      Alert.alert(t("dictationDiscardTitle"), gone, [
        { style: "cancel", text: t("dictationKeep") },
        {
          onPress: onDiscard,
          style: "destructive",
          text: t("dictationDiscard"),
        },
      ]);
    },
    style: "destructive",
    text: t("dictationDiscard"),
  };
};

/** Opens what else can be done with a text that waits to be pasted. */
export const useKeptTextActions = ({
  onDiscard,
  stamp,
}: {
  onDiscard: () => void;
  stamp: string;
}) => {
  const link = useTranslations("link");
  const discard = useDiscardAction(onDiscard, stamp);
  return () => {
    showActions(stamp, [discard], link("cancel"));
  };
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

  const discard = useDiscardAction(
    onDiscard,
    `${stamp}\n${t("dictationDiscardMessage")}`,
  );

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
      discard,
    ];
    showActions(stamp, actions, link("cancel"));
  };
};
