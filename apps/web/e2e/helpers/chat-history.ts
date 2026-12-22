import { type APIRequestContext, expect } from "@playwright/test";

import {
  MOCK_CHAT_PROMPT,
  MOCK_CHAT_REPLY,
} from "@stll/api-contract/chat-mock-prompts";

import { apiGet } from "./api";
import type { ApiOk } from "./route-mock";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "./wait-budgets";

export const readChatHistory = async (
  request: APIRequestContext,
  path: string,
) =>
  await apiGet<ApiOk<"v1/chat/threads/:threadId/messages", "get">>(
    request,
    `/chat/threads/${path.slice("/chat/".length)}/messages`,
  );

/** Fresh, short text-only conversations. Pin the order and cardinality of
 * both sides, including partial replies retained by Stop. */
export const expectSavedTextTurns = async (
  request: APIRequestContext,
  path: string,
  questions: readonly string[],
) => {
  const read = async () => {
    const { activeTurnId, olderCursor, messages } = await readChatHistory(
      request,
      path,
    );
    return {
      activeTurnId,
      olderCursor,
      messages: messages.map(({ id, role, parts }) => ({
        id,
        role,
        text: parts
          .flatMap((part) => (part.type === "text" ? [part.content] : []))
          .join(""),
      })),
    };
  };
  const expected = {
    activeTurnId: null,
    olderCursor: null,
    messages: questions.flatMap((text) => [
      { id: expect.stringMatching(/\S/u), role: "user", text },
      {
        id: expect.stringMatching(/\S/u),
        role: "assistant",
        text:
          text === MOCK_CHAT_PROMPT.continuous
            ? expect.stringMatching(/^This mock reply streams back/u)
            : MOCK_CHAT_REPLY,
      },
    ]),
  };
  let saved: Awaited<ReturnType<typeof read>>["messages"] = [];
  await expect
    .poll(
      async () => {
        const thread = await read();
        saved = thread.messages;
        return thread;
      },
      { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS },
    )
    .toEqual(expected);
  expect(new Set(saved.map(({ id }) => id)).size).toBe(saved.length);
  return saved;
};
