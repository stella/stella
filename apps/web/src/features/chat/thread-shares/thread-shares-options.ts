import { queryOptions } from "@tanstack/react-query";

import { RESOURCE_TYPE } from "@stll/api-contract";
import { readerAccessOf } from "@stll/api-contract/chat-thread-seat";
import {
  CHAT_THREAD_PARTICIPANT_ROLE,
  type ChatThreadAccess,
} from "@stll/api-contract/chat-thread-shares";

import { chatKeys } from "@/features/chat/chat-query-contract";
import type { ChatThreadRef } from "@/features/chat/chat-thread-ref-types";
import { api } from "@/lib/api";
import { STALE_TIME } from "@/lib/consts";
import { unwrapApiResponse } from "@/lib/errors/api";
import { toSafeId } from "@/lib/safe-id";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

export type ChatThreadSharesKey = {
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
 * Whether people co-work in a chat, as far as this page has read: its reader
 * came through a share, or its owner's read of the shares names a co-worker.
 * Shares to view do not count: such a chat runs on its owner's computer too.
 */
export const isCoworkedChat = ({
  access,
  shares,
}: {
  access: ChatThreadAccess;
  /** Undefined until the owner's page has read them. */
  shares: ChatThreadShares | undefined;
}): boolean =>
  readerAccessOf(access) !== null ||
  (shares !== undefined &&
    [...shares.participants, shares.matterShare].some(
      (share) => share?.role === CHAT_THREAD_PARTICIPANT_ROLE.cowork,
    ));
