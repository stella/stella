import { useSyncExternalStore } from "react";

import { useTranslations } from "use-intl";

import { ToggleRow } from "@stll/ui/rows";
import { stellaToast } from "@stll/ui/toast";

import {
  setChatTurnNotificationsEnabled,
  supportsChatTurnNotifications,
  useChatTurnNotificationsEnabled,
} from "@/features/chat/use-chat-turn-notifications";
import { detached } from "@/lib/detached";

const noopSubscribe = (_onStoreChange: () => void) => () => undefined;

/** Per-browser opt-in for system notifications when a chat turn ends while
 *  the page is out of sight. */
export const ChatNotificationsRow = () => {
  const t = useTranslations();
  const enabled = useChatTurnNotificationsEnabled();
  const supported = useSyncExternalStore(
    noopSubscribe,
    supportsChatTurnNotifications,
    () => false,
  );

  const handleChange = async (next: boolean) => {
    const outcome = await setChatTurnNotificationsEnabled(next);
    if (outcome === "denied") {
      stellaToast.add({
        title: t("settings.account.chatNotificationsBlocked"),
        type: "warning",
      });
    }
  };

  return (
    <ToggleRow
      checked={enabled}
      description={t("settings.account.chatNotificationsDescription")}
      onChange={(next) => {
        detached(handleChange(next), "chat-notifications-row.toggle");
      }}
      state={
        supported
          ? { type: "ready" }
          : {
              type: "disabled",
              reason: t("settings.account.chatNotificationsUnsupported"),
            }
      }
      title={t("settings.account.chatNotifications")}
    />
  );
};
