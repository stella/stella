import { useState, useTransition } from "react";

import { Alert } from "react-native";
import { useTranslations } from "use-intl";

import { useKeptDictations } from "@/components/kept-dictations";
import { useSession } from "@/connection/session-provider";
import { quickDictationPhase } from "@/native/quick-dictation";
import { signOutTelling } from "@/state/sign-out";

/**
 * Signs out, the only way a screen does it: signing out deletes the
 * account's dictations kept on this phone, their only copy, so it asks
 * first when there are any.
 */
export const useSignOut = () => {
  const t = useTranslations("settings");
  const link = useTranslations("link");
  const { signOut } = useSession();
  const kept = useKeptDictations();
  const [leaving, startLeaving] = useTransition();
  const [failed, setFailed] = useState(false);

  const agrees = async (count: number) =>
    await new Promise<boolean>((resolve) => {
      Alert.alert(
        t("signOutDictationsTitle", { count }),
        t("signOutDictationsMessage", { count }),
        [
          {
            onPress: () => {
              resolve(false);
            },
            style: "cancel",
            text: link("cancel"),
          },
          {
            onPress: () => {
              resolve(true);
            },
            style: "destructive",
            text: t("signOut"),
          },
        ],
        {
          cancelable: true,
          onDismiss: () => {
            resolve(false);
          },
        },
      );
    });

  return {
    failed,
    leaving,
    /** `onLeft` runs once the account is signed out. */
    leave: (onLeft?: () => void) => {
      startLeaving(async () => {
        const outcome = await signOutTelling({
          asks: agrees,
          kept: kept?.views().length ?? 0,
          quickDictation: quickDictationPhase,
          signOut,
        });
        if (outcome === undefined) {
          return;
        }
        setFailed(outcome.isErr());
        if (outcome.isOk()) {
          onLeft?.();
        }
      });
    },
  };
};
