import * as Linking from "expo-linking";
import { usePathname, useRouter } from "expo-router";
import { Alert, AppState } from "react-native";
import { useTranslations } from "use-intl";

import { useExternalSyncEffect, useLatestCallback } from "@stll/ui/effects";

import { useSession } from "@/connection/session-provider";
import {
  clearQuickDictation,
  configureQuickDictation,
  QUICK_DICTATION_AVAILABLE,
  quickDictationPhase,
  watchQuickDictation,
} from "@/native/quick-dictation";
import {
  DICTATION_ROUTE,
  quickDictationConfiguration,
  quickDictationOpener,
} from "@/state/quick-dictation";
import { DictationActivity } from "@/widgets/dictation-activity";

/**
 * Keeps the native side of a dictation started outside the app
 * (`modules/quick-dictation`) in step with the app: signed in, it holds the
 * Live Activity's words in the app's language; signed out, it holds
 * nothing, so a press opens the sign-in instead, and whatever was recorded
 * is deleted. A finished dictation opens its sheet as soon as the app is in
 * front. Renders nothing; a build without it skips it all.
 */
export const QuickDictationSync = () => {
  const { state } = useSession();
  const t = useTranslations("quickDictation");
  const chat = useTranslations("chat");
  const router = useRouter();
  const pathname = usePathname();
  const source = state.status === "signed-in" ? state.source : null;
  // Registers the activity's layout, which the native side starts by name.
  const available = QUICK_DICTATION_AVAILABLE && DictationActivity !== null;

  useExternalSyncEffect(() => {
    if (!available) {
      return;
    }
    if (source === null) {
      void clearQuickDictation().catch(() => {
        Alert.alert(t("discardFailed"));
      });
      return;
    }
    configureQuickDictation(
      quickDictationConfiguration({
        labels: {
          cancel: chat("dictationCancel"),
          finish: chat("dictationFinish"),
          readyDetail: t("activityReadyDetail"),
          readyTitle: t("activityReady"),
          recordingDetail: t("activityRecordingDetail"),
          recordingTitle: t("activityRecording"),
        },
        link: Linking.createURL(DICTATION_ROUTE),
      }),
    );
  }, [available, chat, source, t]);

  const canOpen = useLatestCallback(
    () =>
      AppState.currentState === "active" && pathname !== `/${DICTATION_ROUTE}`,
  );
  useExternalSyncEffect(() => {
    if (!available || source === null) {
      return undefined;
    }
    const opener = quickDictationOpener({
      canOpen: () => source.session() !== undefined && canOpen(),
      finished: async () => (await quickDictationPhase()) === "finished",
      open: () => {
        router.navigate(`/${DICTATION_ROUTE}`);
      },
      failed: () => {
        Alert.alert(t("openFailed"));
      },
    });
    const check = () => {
      void opener.check().catch(() => {
        Alert.alert(t("openFailed"));
      });
    };
    const returns = AppState.addEventListener("change", (next) => {
      if (next === "active") {
        check();
      } else {
        opener.invalidate();
      }
    });
    const changes = watchQuickDictation((phase) => {
      if (phase === "finished") {
        check();
      } else {
        opener.invalidate();
      }
    });
    check();
    return () => {
      opener.invalidate();
      returns.remove();
      changes?.remove();
    };
  }, [available, canOpen, router, source, t]);

  return null;
};
