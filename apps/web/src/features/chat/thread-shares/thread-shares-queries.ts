import {
  queryOptions,
  useMutation,
  useQueryClient,
} from "@tanstack/react-query";
import { panic } from "better-result";

import type { ChatThreadParticipantRole } from "@stll/api-contract/chat-thread-shares";

import { chatKeys } from "@/features/chat/chat-query-contract";
import type { ChatThreadRef } from "@/features/chat/chat-thread-ref-types";
import {
  invalidateChatThreadAcrossScopes,
  invalidateGroupedChatThreads,
  matchesChatThreadAcrossScopes,
} from "@/features/chat/queries";
import { api } from "@/lib/api";
import { STALE_TIME } from "@/lib/consts";
import { unwrapApiResponse } from "@/lib/errors/api";
import { toSafeId } from "@/lib/safe-id";

/** The only role a share holds in this version: the colleague reads. */
export const CHAT_THREAD_SHARE_ROLE =
  "view" satisfies ChatThreadParticipantRole;

const shareRoutes = (threadRef: ChatThreadRef) =>
  api.chat.threads({ threadId: toSafeId<"chatThread">(threadRef.threadId) })
    .shares;

type ChatThreadSharesKey = {
  activeOrganizationId: string;
  threadRef: ChatThreadRef;
};

/**
 * Whom the owner shared one of their threads with. Only the owner can read
 * it, so only the share dialog, which only the owner opens, reads it.
 */
export const chatThreadSharesOptions = ({
  activeOrganizationId,
  threadRef,
}: ChatThreadSharesKey) =>
  queryOptions({
    queryKey: chatKeys.shares(activeOrganizationId, threadRef),
    queryFn: async ({ signal }) =>
      unwrapApiResponse(
        await shareRoutes(threadRef).get({ fetch: { signal } }),
      ),
    staleTime: STALE_TIME.FIVE.MINUTES,
  });

export type ChatThreadShares = Awaited<
  ReturnType<NonNullable<ReturnType<typeof chatThreadSharesOptions>["queryFn"]>>
>;

/** A change to whom one thread is shared with. */
export type ChatThreadShareChange =
  | { type: "addMember"; userId: string }
  | { type: "removeMember"; userId: string }
  | { type: "shareWithMatter" }
  | { type: "stopSharingWithMatter" };

const applyShareChange = async (
  threadRef: ChatThreadRef,
  change: ChatThreadShareChange,
) => {
  const routes = shareRoutes(threadRef);
  switch (change.type) {
    case "addMember":
      unwrapApiResponse(
        await routes.post({
          userId: toSafeId<"user">(change.userId),
          role: CHAT_THREAD_SHARE_ROLE,
        }),
      );
      return;
    case "removeMember":
      unwrapApiResponse(
        await routes
          .members({ userId: toSafeId<"user">(change.userId) })
          .delete(),
      );
      return;
    case "shareWithMatter":
      unwrapApiResponse(
        await routes.matter.put({ role: CHAT_THREAD_SHARE_ROLE }),
      );
      return;
    case "stopSharingWithMatter":
      unwrapApiResponse(await routes.matter.delete());
      return;
    default:
      change satisfies never;
      panic("Unhandled chat thread share change");
  }
};

/**
 * Changes whom one thread is shared with, then re-reads what says so: the
 * thread's own reads (its share list, and its page, whose access says
 * whether it is shared) and the owner's chat lists. A refusal is left to the
 * caller: the dialog shows it beside the control that caused it.
 */
export const useChangeChatThreadShares = (threadRef: ChatThreadRef) => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (change: ChatThreadShareChange) => {
      await applyShareChange(threadRef, change);
    },
    onSettled: async () => {
      await Promise.all([
        invalidateChatThreadAcrossScopes({
          queryClient,
          refetchType: "active",
          threadId: threadRef.threadId,
        }),
        invalidateGroupedChatThreads(queryClient),
      ]);
    },
  });
};

/**
 * Leaves a thread shared with the reader by name. The reader's lists drop it
 * and the thread's cached reads go, since the reader can no longer open it.
 */
export const useLeaveChatThread = () => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (threadRef: ChatThreadRef) => {
      unwrapApiResponse(await shareRoutes(threadRef).me.delete());
    },
    onSuccess: (_left, threadRef) => {
      queryClient.removeQueries({
        predicate: (query) =>
          matchesChatThreadAcrossScopes(query.queryKey, threadRef.threadId),
      });
    },
    onSettled: async () => {
      await invalidateGroupedChatThreads(queryClient);
    },
  });
};
