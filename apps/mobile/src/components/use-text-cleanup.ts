import { useState, useTransition } from "react";

import { Alert } from "react-native";
import { useLocale, useTranslations } from "use-intl";

import type { DesktopDictationCleanupStyle } from "@stll/api-contract/desktop-dictation-cleanup";
import { useMountEffect } from "@stll/ui/effects";

import type { AccessTokenSource } from "@/connection/session";
import { useSession } from "@/connection/session-provider";
import { deviceAccountStore } from "@/native/account-store";
import { cleanUpDictation } from "@/state/dictation";
import { readDictationChoice } from "@/state/dictation-preferences";

export const STYLE_LABELS = {
  polished: "dictationStylePolished",
  casual: "dictationStyleCasual",
  notes: "dictationStyleNotes",
  verbatim: "dictationStyleVerbatim",
} as const satisfies Record<DesktopDictationCleanupStyle, string>;

/**
 * Has stella AI write the transcript up, in the style chosen in Settings or
 * the one picked here. A new style starts from the transcript, so the
 * person's own edits are asked about before they are lost.
 */
export const useTextCleanup = ({
  edited,
  onCleaned,
  source,
  transcript,
}: {
  /** Whether the person changed the cleaned-up text. */
  edited: boolean;
  onCleaned: (text: string) => void;
  source: AccessTokenSource;
  transcript: string;
}) => {
  const t = useTranslations("quickDictation");
  const link = useTranslations("link");
  const settings = useTranslations("settings");
  const locale = useLocale();
  const { end } = useSession();
  const [style, setStyle] = useState<DesktopDictationCleanupStyle>();
  const [cleaning, startCleaning] = useTransition();
  const [cleanupFailed, setCleanupFailed] = useState(false);

  // The style the text was cleaned up in, as chosen in Settings.
  useMountEffect(() => {
    const read = async () => {
      const choice = await readDictationChoice(
        deviceAccountStore,
        source.session(),
      );
      if (choice.isOk()) {
        setStyle((chosen) => chosen ?? choice.value.style);
      }
    };
    void read();
  });

  const cleanUp = (wanted?: DesktopDictationCleanupStyle) => {
    startCleaning(async () => {
      setCleanupFailed(false);
      const session = source.session();
      if (session === undefined) {
        end(source);
        return;
      }
      const choice = await readDictationChoice(deviceAccountStore, session);
      if (choice.isErr()) {
        setCleanupFailed(true);
        return;
      }
      const result = await cleanUpDictation({
        fetch,
        source,
        locale,
        transcript,
        appKind: "document",
        style: wanted ?? choice.value.style,
        translateTo: choice.value.translateTo,
        customInstructions: choice.value.cleanupInstructions,
        cleanupModel: choice.value.cleanupModel,
      });
      if (result.isErr() || result.value === "") {
        if (result.isErr() && result.error._tag === "SignedOutError") {
          end(source);
        }
        setCleanupFailed(true);
        return;
      }
      setStyle(wanted ?? choice.value.style);
      onCleaned(result.value);
    });
  };

  const offerCleanup = () => {
    Alert.alert(
      settings("dictationCleanup"),
      [settings("dictationCleanupHint"), settings("cleanupPrivacy")].join(" "),
      [
        { text: link("cancel"), style: "cancel" },
        {
          text: settings("dictationCleanup"),
          onPress: () => {
            cleanUp();
          },
        },
      ],
    );
  };

  const restyle = (wanted: DesktopDictationCleanupStyle) => {
    if (wanted === style) {
      return;
    }
    if (!edited) {
      cleanUp(wanted);
      return;
    }
    Alert.alert(settings(STYLE_LABELS[wanted]), t("restyleConfirmation"), [
      { text: link("cancel"), style: "cancel" },
      {
        text: settings("dictationCleanup"),
        onPress: () => {
          cleanUp(wanted);
        },
      },
    ]);
  };

  return {
    cleaning,
    cleanupFailed,
    forgetFailure: () => {
      setCleanupFailed(false);
    },
    offerCleanup,
    restyle,
    style,
  };
};
