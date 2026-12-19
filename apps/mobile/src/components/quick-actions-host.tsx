import * as QuickActions from "expo-quick-actions";
import { useRouter } from "expo-router";
import { Platform } from "react-native";
import { useTranslations } from "use-intl";

import { useExternalSyncEffect, useLatestCallback } from "@stll/ui/effects";

import { useNewChat } from "@/components/new-chat";
import { useScan } from "@/components/use-scan";
import { canScan } from "@/native/document-scanner";

const QUICK_ACTION_ID = {
  dictate: "dictate",
  newChat: "new-chat",
  scan: "scan",
  startTimer: "start-timer",
} as const;

/**
 * Registers Home Screen Quick Actions (iOS & Android long-press app icon
 * shortcuts) via `expo-quick-actions` and routes taps straight into the
 * matching screen.
 */
export const QuickActionsHost = () => {
  const t = useTranslations();
  const router = useRouter();
  const openNewChat = useNewChat();
  const openScan = useScan();
  const scanAvailable = canScan();

  const newChatTitle = t("chat.newChat");
  const dictateTitle = t("settings.dictationTitle");
  const scanTitle = t("scan.title");
  const startTimerTitle = t("timers.startTimer");

  const handleAction = useLatestCallback((action: QuickActions.Action) => {
    switch (action.id) {
      case QUICK_ACTION_ID.newChat:
        openNewChat();
        return;
      case QUICK_ACTION_ID.dictate:
        router.push("/dictation");
        return;
      case QUICK_ACTION_ID.scan:
        if (scanAvailable) {
          openScan();
        }
        return;
      case QUICK_ACTION_ID.startTimer:
        router.push("/timers/new");
        return;
      default:
        return;
    }
  });

  useExternalSyncEffect(() => {
    if (Platform.OS === "web") {
      return undefined;
    }
    const items: QuickActions.Action[] = [
      {
        icon: Platform.OS === "ios" ? "symbol:square.and.pencil" : null,
        id: QUICK_ACTION_ID.newChat,
        title: newChatTitle,
      },
      {
        icon: Platform.OS === "ios" ? "symbol:mic" : null,
        id: QUICK_ACTION_ID.dictate,
        title: dictateTitle,
      },
      ...(scanAvailable
        ? [
            {
              icon:
                Platform.OS === "ios"
                  ? ("symbol:doc.text.viewfinder" as const)
                  : null,
              id: QUICK_ACTION_ID.scan,
              title: scanTitle,
            },
          ]
        : []),
      {
        icon: Platform.OS === "ios" ? "symbol:timer" : null,
        id: QUICK_ACTION_ID.startTimer,
        title: startTimerTitle,
      },
    ];
    void QuickActions.setItems(items).catch(() => undefined);

    if (QuickActions.initial !== undefined) {
      handleAction(QuickActions.initial);
    }
    const sub = QuickActions.addListener((action) => {
      handleAction(action);
    });
    return () => {
      sub.remove();
    };
  }, [
    dictateTitle,
    handleAction,
    newChatTitle,
    scanAvailable,
    scanTitle,
    startTimerTitle,
  ]);

  return null;
};
