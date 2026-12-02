import { useRef } from "react";

import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import { forkChatThread } from "@/components/chat/chat-message-actions-menu";
import { getAnalytics } from "@/lib/analytics/provider";
import type { ChatThreadId, ChatThreadRef } from "@/lib/chat-thread-ref";
import { chatThreadRoute, createChatThreadId } from "@/lib/chat-thread-ref";
import { notifyUserError } from "@/lib/errors/user-toast";
import { useIdempotentMutation } from "@/lib/idempotency/use-idempotent-mutation";
import { resourceMutation } from "@/lib/workspace-realtime";
import { invalidateWorkspaceActivity } from "@/lib/workspaces/queries";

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

  const continueInOwnChat = resourceMutation({
    mutation: "forkChatThread",
    queryClient,
    scope: { type: "organization" },
    mutationFn: async (newThreadId: ChatThreadId) =>
      await forkChatThread({ newThreadId, threadRef }),
  });

  const fork = useIdempotentMutation({
    idempotencyScope: `chat.${threadRef.threadId}.continue-in-own-chat`,
    mutationFn: continueInOwnChat,
    onSuccess: async ({ threadId }) => {
      pendingThreadId.current = null;
      // The chat lists refresh as a chat-thread write; a copy in a matter
      // also joins that matter's activity.
      if (workspaceId !== undefined) {
        await invalidateWorkspaceActivity(queryClient, workspaceId);
      }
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
  return {
    isPending: fork.isPending,
    /** Called from a click: a retry after a lost answer reuses the new
     * chat's id, so it never makes two copies. */
    mutate: () => {
      if (pendingThreadId.current === null) {
        pendingThreadId.current = createChatThreadId();
      }
      fork.mutate(pendingThreadId.current);
    },
  };
};
