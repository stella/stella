import { type APIRequestContext, expect } from "@playwright/test";
import { panic } from "better-result";
import * as v from "valibot";

import { askUserOutputSchema } from "@stll/api-contract/chat-ask-user";
import {
  MOCK_CHAT_PROMPT,
  MOCK_CHAT_REPLY,
} from "@stll/api-contract/chat-mock-prompts";

import { apiGet, apiStatus } from "./api";
import type { ApiOk } from "./route-mock";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "./wait-budgets";

type ChatHistory = ApiOk<"v1/chat/threads/:threadId/messages", "get">;

const CHAT_PATH =
  /^\/chat\/(?:workspaces\/(?<workspaceId>[^/]+)\/)?(?<threadId>[^/]+)$/u;

/**
 * Reads a chat by the path of its page. A matter's chat is read in its matter.
 *
 * A page moves to a new chat before the server has stored it, so a chat that
 * is not found is asked for again. One that never appears fails here.
 */
export const readChatHistory = async (
  request: APIRequestContext,
  path: string,
) => {
  const page = CHAT_PATH.exec(path)?.groups;
  const threadId =
    page?.["threadId"] ?? panic(`Not the page of a chat: ${path}`);
  const workspaceId = page?.["workspaceId"];
  const scope = workspaceId === undefined ? "" : `?workspaceId=${workspaceId}`;
  const messages = `/chat/threads/${threadId}/messages${scope}`;
  await expect
    .poll(async () => await apiStatus(request, messages), {
      message: `the server stored the chat of ${path}`,
      timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
    })
    .not.toBe(404);
  return await apiGet<ChatHistory>(request, messages);
};

/** What a stored message says, without its steps and files. */
export const messageText = ({
  parts,
}: Pick<ChatHistory["messages"][number], "parts">) =>
  parts
    .flatMap((part) => (part.type === "text" ? [part.content] : []))
    .join("");

const answerInResult = v.pipe(v.string(), v.parseJson(), askUserOutputSchema);

/**
 * What each stored message says, and the answers its questions hold. An
 * answer is stored twice, on the question's call and as that call's result;
 * an open question holds `null` on its call and has no result.
 */
export const readChatAnswers = async (
  request: APIRequestContext,
  path: string,
) =>
  (await readChatHistory(request, path)).messages.map(({ role, parts }) => ({
    role,
    text: messageText({ parts }),
    questions: parts.flatMap((part) => {
      if (part.type !== "tool-call") {
        return [];
      }
      return part.state === "complete"
        ? [v.parse(askUserOutputSchema, part.output).answers]
        : [null];
    }),
    results: parts.flatMap((part) =>
      part.type === "tool-result"
        ? [v.parse(answerInResult, part.content).answers]
        : [],
    ),
  }));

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
        text: messageText({ parts }),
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
