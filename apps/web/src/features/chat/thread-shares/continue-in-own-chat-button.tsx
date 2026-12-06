import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";

import type { ChatThreadRef } from "@/features/chat/chat-thread-ref-types";
import { useContinueInOwnChat } from "@/features/chat/thread-shares/use-continue-in-own-chat";

/**
 * "Continue in my own chat": copies a chat shared with the member into a
 * private one of their own and opens it. The one control for it wherever a
 * shared chat offers it (the viewer's footer, a co-worker's refused send).
 */
export const ContinueInOwnChatButton = ({
  threadRef,
  variant = "outline",
}: {
  threadRef: ChatThreadRef;
  variant?: "outline" | "destructive-outline";
}) => {
  const t = useTranslations();
  const continueInOwnChat = useContinueInOwnChat(threadRef);
  return (
    <Button
      loading={continueInOwnChat.isPending}
      onClick={() => {
        continueInOwnChat.mutate();
      }}
      size="sm"
      variant={variant}
    >
      {t("chat.share.continueInOwnChat")}
    </Button>
  );
};
