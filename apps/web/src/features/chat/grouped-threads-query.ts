import { infiniteQueryOptions } from "@tanstack/react-query";

import { RESOURCE_TYPE } from "@stll/api-contract";
import type { ChatThreadPinState } from "@stll/api-contract/chat-thread-state";
import { clampSearchQueryParam } from "@stll/api-contract/limits";

import { api } from "@/lib/api";
import { STALE_TIME } from "@/lib/consts";
import { unwrapApiResponse } from "@/lib/errors/api";
import { stringCursorSeed } from "@/lib/infinite-query";
import { toSafeId } from "@/lib/safe-id";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

import { chatKeys } from "./chat-query-contract";
import type { GroupedChatThreadsKey } from "./chat-query-contract";

const CHAT_THREADS_PAGE_SIZE = 50;

const fetchGroupedChatThreads = async ({
  cursor,
  pinState,
  search,
  signal,
  workspaceId,
}: {
  cursor?: string | undefined;
  pinState?: ChatThreadPinState | undefined;
  search?: string | undefined;
  signal?: AbortSignal | undefined;
  workspaceId?: string | undefined;
} = {}) => {
  const response = await api.chat.threads.get({
    ...(signal !== undefined && { fetch: { signal } }),
    query: {
      limit: CHAT_THREADS_PAGE_SIZE,
      ...(cursor !== undefined && { cursor }),
      ...(pinState !== undefined && { pinState }),
      ...(search !== undefined && { search: clampSearchQueryParam(search) }),
      ...(workspaceId !== undefined && {
        workspaceId: toSafeId<"workspace">(workspaceId),
      }),
    },
  });

  return unwrapApiResponse(response);
};

export type GroupedChatThreadsPage = Awaited<
  ReturnType<typeof fetchGroupedChatThreads>
>;
export type GroupedChatThreads = Pick<
  GroupedChatThreadsPage,
  "global" | "workspaces"
>;

export const groupedChatThreadsOptions = ({
  activeOrganizationId,
  pinState,
  search,
  userId,
  workspaceId,
}: GroupedChatThreadsKey) => {
  const normalizedSearch = search || undefined;
  return resourceQueryOptions(
    infiniteQueryOptions({
      queryKey: chatKeys.groupedThreads({
        activeOrganizationId,
        pinState,
        search: normalizedSearch,
        userId,
        workspaceId,
      }),
      staleTime: STALE_TIME.FIVETEEN.MINUTES,
      refetchOnWindowFocus: false,
      queryFn: async ({ pageParam, signal }): Promise<GroupedChatThreadsPage> =>
        await fetchGroupedChatThreads({
          cursor: pageParam,
          pinState,
          search: normalizedSearch,
          signal,
          workspaceId,
        }),
      initialPageParam: stringCursorSeed(),
      getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
    }),
    {
      // Each chat shows the matters it draws on.
      // Not refreshed by entity: every change of a document would load the chats again; its name follows with the next change of a chat.
      resources: [RESOURCE_TYPE.CHAT_THREAD, RESOURCE_TYPE.WORKSPACE],
      scope: {
        type: "organization",
        organizationId: activeOrganizationId,
        userId,
      },
    },
  );
};
