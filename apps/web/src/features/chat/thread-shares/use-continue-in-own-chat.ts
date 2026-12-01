import { useRef } from "react";

import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import { invalidateChatThreadLists } from "@/features/chat/queries";
import { getAnalytics } from "@/lib/analytics/provider";
import { api } from "@/lib/api";
import type { ChatThreadId, ChatThreadRef } from "@/lib/chat-thread-ref";
import { chatThreadRoute, createChatThreadId } from "@/lib/chat-thread-ref";
import { unwrapApiResponse } from "@/lib/errors/api";
import { notifyUserError } from "@/lib/errors/user-toast";
import { useIdempotentMutation } from "@/lib/idempotency/use-idempotent-mutation";
import { toSafeId } from "@/lib/safe-id";

/**
 * Copies a chat shared with the reader, whole, into a private chat of their
 * own and opens it: the same fork the answers' "Continue from here" makes,
 * up to the end of the chat. A retry after a lost answer reuses the new
 * chat's id, so it never makes two copies.
 */
export const useContinueInOwnChat = (threadRef: ChatThreadRef) => {
  const t = useTranslations();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const pendingThreadId = useRef<ChatThreadId | null>(null);
  const workspaceId =
    threadRef.scope === "workspace" ? threadRef.workspaceId : undefined;

  return useIdempotentMutation({
    idempotencyScope: `chat.${threadRef.threadId}.continue-in-own-chat`,
    mutationFn: async () => {
      if (pendingThreadId.current === null) {
        pendingThreadId.current = createChatThreadId();
      }
      const response = await api.chat
        .threads({ threadId: toSafeId<"chatThread">(threadRef.threadId) })
        .fork.post(
          { newThreadId: pendingThreadId.current },
          {
            query: workspaceId
              ? { workspaceId: toSafeId<"workspace">(workspaceId) }
              : {},
          },
        );
      return unwrapApiResponse(response);
    },
    onSuccess: async ({ threadId }) => {
      pendingThreadId.current = null;
      await invalidateChatThreadLists({ queryClient, workspaceId });
      await navigate(chatThreadRoute({ threadId, workspaceId }));
    },
    onError: (error) => {
      getAnalytics().captureError(error, {
        fingerprintKey: "useContinueInOwnChat:failure",
        scope: { type: "handler", handlerId: "useContinueInOwnChat:failure" },
      });
      notifyUserError(error, t("errors.actionFailed"));
    },
  });
};
