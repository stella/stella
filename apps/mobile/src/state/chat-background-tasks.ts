import type { Result } from "better-result";

import {
  type ChatBackgroundTasks,
  chatBackgroundTasksSchema,
} from "@stll/api-contract/chat-background-tasks";

import type { Fetch } from "@/connection/http";
import type { AccessTokenSource } from "@/connection/session";
import { type ApiError, requestApi } from "@/state/api-request";

type BackgroundTasksRequest = {
  readonly fetch: Fetch;
  readonly source: AccessTokenSource;
  readonly threadId: string;
};

const backgroundTasksPath = (threadId: string) =>
  `/v1/chat/threads/${encodeURIComponent(threadId)}/background-tasks` as const;

/**
 * What the chat's coding agent left running in the background on the
 * member's computer, and how a stop of it goes.
 */
export const readChatBackgroundTasks = async ({
  fetch,
  source,
  threadId,
}: BackgroundTasksRequest): Promise<Result<ChatBackgroundTasks, ApiError>> =>
  await requestApi({
    fetch,
    path: backgroundTasksPath(threadId),
    schema: chatBackgroundTasksSchema,
    source,
  });

/** Ask the member's computer to end all of it. */
export const stopChatBackgroundTasks = async ({
  fetch,
  source,
  threadId,
}: BackgroundTasksRequest): Promise<Result<ChatBackgroundTasks, ApiError>> =>
  await requestApi({
    fetch,
    method: "POST",
    path: `${backgroundTasksPath(threadId)}/stop`,
    schema: chatBackgroundTasksSchema,
    source,
  });
