import type { APIRequestContext } from "@playwright/test";

import { apiGet } from "./api";
import type { ApiOk } from "./route-mock";

export const readChatHistory = async (
  request: APIRequestContext,
  path: string,
) =>
  await apiGet<ApiOk<"v1/chat/threads/:threadId/messages", "get">>(
    request,
    `/chat/threads/${path.slice("/chat/".length)}/messages`,
  );

export const savedQuestions = async (
  request: APIRequestContext,
  path: string,
) => {
  const thread = await readChatHistory(request, path);
  return thread.messages
    .filter((message) => message.role === "user")
    .map((message) =>
      message.parts
        .flatMap((part) => (part.type === "text" ? [part.content] : []))
        .join(""),
    );
};
