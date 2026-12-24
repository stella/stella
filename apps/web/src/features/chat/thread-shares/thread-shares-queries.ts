import {
  queryOptions,
  useMutation,
  useQueryClient,
} from "@tanstack/react-query";
import { panic } from "better-result";

import { RESOURCE_TYPE } from "@stll/api-contract";
import type { ChatThreadParticipantRole } from "@stll/api-contract/chat-thread-shares";

import { chatKeys } from "@/features/chat/chat-query-contract";
import { endSharedChatThreadOnDevice } from "@/features/chat/chat-runtime-registry";
import type { ChatThreadRef } from "@/features/chat/chat-thread-ref-types";
import { api } from "@/lib/api";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { invokeAppOnlyWrite } from "@/lib/capabilities/capability-request";
import { STALE_TIME } from "@/lib/consts";
import { unwrapApiResponse } from "@/lib/errors/api";
import { toSafeId } from "@/lib/safe-id";
import { resourceMutation } from "@/lib/workspace-realtime";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

// Only the owner's own clicks share a chat, and only the reader's own click
// leaves one, so these writes have no automation capability.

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
  resourceQueryOptions(
    queryOptions({
      queryKey: chatKeys.shares(activeOrganizationId, threadRef),
      queryFn: async ({ signal }) =>
        unwrapApiResponse(
          await api.chat
            .threads({ threadId: toSafeId<"chatThread">(threadRef.threadId) })
            .shares.get({ fetch: { signal } }),
        ),
      staleTime: STALE_TIME.FIVE.MINUTES,
    }),
    // Whom the chat is shared with changes with its shares.
    {
      resources: [RESOURCE_TYPE.CHAT_THREAD],
      scope: { type: "organization", organizationId: activeOrganizationId },
    },
  );

export type ChatThreadShares = Awaited<
  ReturnType<NonNullable<ReturnType<typeof chatThreadSharesOptions>["queryFn"]>>
>;

/**
 * A change to whom one thread is shared with, and what they may do in it. The
 * matter share is set with its role, so changing that role sets it again.
 */
export type ChatThreadShareChange =
  | { type: "addMember"; userId: string; role: ChatThreadParticipantRole }
  | {
      type: "changeMemberRole";
      userId: string;
      role: ChatThreadParticipantRole;
    }
  | { type: "removeMember"; userId: string }
  | { type: "shareWithMatter"; role: ChatThreadParticipantRole }
  | { type: "stopSharingWithMatter" };

/**
 * Changes whom one thread is shared with. As a chat-thread write it refreshes
 * every read of the organization's chats: the share list, the thread page
 * (whose access says whether it is shared) and the chat lists. A refusal is
 * left to the caller: the dialog shows it beside the control that caused it.
 */
export const useChangeChatThreadShares = ({
  activeOrganizationId,
  threadRef,
}: ChatThreadSharesKey) => {
  const queryClient = useQueryClient();
  const changeShares = resourceMutation({
    mutation: "changeChatThreadShares",
    queryClient,
    scope: { type: "organization" },
    mutationFn: async (change: ChatThreadShareChange) => {
      const threadId = toSafeId<"chatThread">(threadRef.threadId);
      switch (change.type) {
        case "addMember":
          await invokeAppOnlyWrite("chat.threads.shares.create", async () =>
            unwrapApiResponse(
              await api.chat.threads({ threadId }).shares.post({
                userId: toSafeId<"user">(change.userId),
                role: change.role,
              }),
            ),
          );
          return;
        case "changeMemberRole":
          await invokeAppOnlyWrite(
            "chat.threads.shares.members.update",
            async () =>
              unwrapApiResponse(
                await api.chat
                  .threads({ threadId })
                  .shares.members({ userId: toSafeId<"user">(change.userId) })
                  .patch({ role: change.role }),
              ),
          );
          return;
        case "removeMember":
          await invokeAppOnlyWrite(
            "chat.threads.shares.members.delete",
            async () =>
              unwrapApiResponse(
                await api.chat
                  .threads({ threadId })
                  .shares.members({ userId: toSafeId<"user">(change.userId) })
                  .delete(),
              ),
          );
          return;
        case "shareWithMatter":
          await invokeAppOnlyWrite("chat.threads.shares.matter.set", async () =>
            unwrapApiResponse(
              await api.chat
                .threads({ threadId })
                .shares.matter.put({ role: change.role }),
            ),
          );
          return;
        case "stopSharingWithMatter":
          await invokeAppOnlyWrite(
            "chat.threads.shares.matter.delete",
            async () =>
              unwrapApiResponse(
                await api.chat.threads({ threadId }).shares.matter.delete(),
              ),
          );
          return;
        default:
          change satisfies never;
          panic("Unhandled chat thread share change");
      }
    },
  });
  return useMutation({
    mutationFn: changeShares,
    // A chat in a matter is read under the matter, which an organization
    // write does not reach; its page says whether it is shared.
    onSettled: async () => {
      await queryClient.invalidateQueries({
        queryKey: chatKeys.threadPrefix(activeOrganizationId, threadRef),
        refetchType: "active",
      });
    },
  });
};

/**
 * Leaves a thread shared with the reader by name. Once the server confirms,
 * ends the shared chat on this device (evicting cached server reads, runtimes,
 * and consult state, and stripping attachments and mention chips from any
 * unsent draft while preserving the reader's own plain text).
 */
export const useLeaveChatThread = () => {
  const queryClient = useQueryClient();
  const { activeOrganizationId } = useAuthenticatedUser();
  const leave = resourceMutation({
    mutation: "leaveChatThread",
    queryClient,
    scope: { type: "organization" },
    mutationFn: async (threadRef: ChatThreadRef) => {
      await invokeAppOnlyWrite("chat.threads.shares.leave", async () =>
        unwrapApiResponse(
          await api.chat
            .threads({ threadId: toSafeId<"chatThread">(threadRef.threadId) })
            .shares.me.delete(),
        ),
      );
      endSharedChatThreadOnDevice({
        activeOrganizationId,
        keepMainQuery: false,
        queryClient,
        threadRef,
      });
    },
  });
  return useMutation({ mutationFn: leave });
};
