import { queryOptions, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import {
  CHAT_BACKGROUND_STOP_CONFIRM_MS,
  type ChatBackgroundTasks,
} from "@stll/api-contract/chat-background-tasks";

import { chatKeys } from "@/features/chat/chat-query-contract";
import { getAnalytics } from "@/lib/analytics/provider";
import { api } from "@/lib/api";
import { invokeAppOnlyWrite } from "@/lib/capabilities/capability-request";
import { unwrapApiResponse } from "@/lib/errors/api";
import { notifyUserError } from "@/lib/errors/user-toast";
import { toSafeId } from "@/lib/safe-id";
import { useResourceMutation } from "@/lib/workspace-realtime";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

export type ChatBackgroundTasksThread = {
  activeOrganizationId: string;
  userId: string;
  threadId: string;
};

/**
 * What the chat's coding agent left running in the background on the
 * member's computer. Read again when the user stream says a computer's
 * background work changed (`USER_EVENT_READ.CHAT_BACKGROUND_TASKS`): the
 * computer reports the count, so no write of this client changes it.
 */
export const chatBackgroundTasksOptions = ({
  activeOrganizationId,
  userId,
  threadId,
}: ChatBackgroundTasksThread) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: chatKeys.backgroundTasks(
        activeOrganizationId,
        userId,
        threadId,
      ),
      queryFn: async ({ signal }): Promise<ChatBackgroundTasks> => {
        const thread = api.chat.threads({
          threadId: toSafeId<"chatThread">(threadId),
        });
        return unwrapApiResponse(
          await thread["background-tasks"].get({ fetch: { signal } }),
        );
      },
      // The computer's answer is announced; that none came in time is not.
      refetchInterval: ({ state }) =>
        state.data?.stop === "stopping"
          ? CHAT_BACKGROUND_STOP_CONFIRM_MS
          : false,
    }),
    { type: "independent" },
  );

/**
 * Ask the member's computer to end what the chat's agent left running there.
 * The count is read again rather than taken from the answer: the work may
 * have ended, and been read as ended, while the answer was on its way.
 */
export const useStopChatBackgroundTasks = (
  thread: ChatBackgroundTasksThread,
) => {
  const t = useTranslations();
  const queryClient = useQueryClient();
  const { queryKey } = chatBackgroundTasksOptions(thread);
  return useResourceMutation({
    resource: {
      type: "none",
      reason:
        "Asks the member's computer to end a chat's background work; the chat's own count is read again in onSettled.",
    },
    mutationFn: async (_shown: { count: number }) => {
      const chat = api.chat.threads({
        threadId: toSafeId<"chatThread">(thread.threadId),
      });
      return await invokeAppOnlyWrite("chat.background-tasks.stop", async () =>
        unwrapApiResponse(await chat["background-tasks"].stop.post()),
      );
    },
    onError: (error, { count }) => {
      getAnalytics().captureError(error, {
        fingerprintKey: "useStopChatBackgroundTasks:failure",
        scope: {
          type: "handler",
          handlerId: "useStopChatBackgroundTasks:failure",
        },
      });
      notifyUserError(
        error,
        t("chat.localRun.backgroundStopFailed", { count }),
      );
    },
    onSettled: async () => {
      await queryClient.invalidateQueries({ queryKey });
    },
  });
};
