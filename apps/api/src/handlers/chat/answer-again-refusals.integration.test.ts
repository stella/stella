import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";

import { CHAT_ANSWER_AGAIN_ERROR_CODE } from "@stll/api-contract";
import { CHAT_THREAD_SHARE_REFUSAL_CODE } from "@stll/api-contract/chat-thread-shares";
import { createTestState } from "@stll/test-state";

import { chatTurns } from "@/api/db/schema";
import { env } from "@/api/env";
import { chatMessageFromPersisted } from "@/api/handlers/chat/chat-message-parts";
import type { SafeId } from "@/api/lib/branded-types";
import {
  answerAgainContext,
  answerTo,
  asks,
  createAnswerAgainChats,
  LAW,
  newMessageId,
  refusalOf,
  refused,
  SIDE,
} from "@/api/tests/helpers/answer-again-chats";
import type { AnswerAgainRequest } from "@/api/tests/helpers/answer-again-chats";

const testState = createTestState({ file: import.meta.path, config: env });
const chats = createAnswerAgainChats(testState);

describe("a refused new answer leaves the chat as it was", () => {
  type Refusal = { code: number; name: string; reason: string };

  const REQUEST_REFUSALS: (Refusal & {
    request: (
      stored: Awaited<ReturnType<typeof chats.storedRows>>,
    ) => Partial<AnswerAgainRequest>;
  })[] = [
    {
      code: 404,
      name: "a message the chat does not hold",
      reason: CHAT_ANSWER_AGAIN_ERROR_CODE.targetMissing,
      request: () => ({ messageId: newMessageId() }),
    },
    {
      code: 404,
      name: "a user message",
      reason: CHAT_ANSWER_AGAIN_ERROR_CODE.targetMissing,
      request: ([question]) => ({
        messageId: question?.id ?? panic("No user message"),
      }),
    },
    {
      code: 404,
      name: "a call the message did not make",
      reason: CHAT_ANSWER_AGAIN_ERROR_CODE.targetMissing,
      request: () => ({ question: { ...SIDE, callId: "call-elsewhere" } }),
    },
    {
      code: 400,
      name: "an answer to other questions",
      reason: CHAT_ANSWER_AGAIN_ERROR_CODE.answerInvalid,
      request: () => ({
        question: { ...SIDE, question: "Which court has jurisdiction?" },
      }),
    },
    {
      code: 409,
      name: "an id the chat already uses",
      reason: CHAT_ANSWER_AGAIN_ERROR_CODE.messageIdTaken,
      request: ([, reply]) => ({ id: reply?.id ?? panic("No reply") }),
    },
  ];

  const REFUSALS: (Refusal & {
    arrange?: (chat: { threadId: SafeId<"chatThread"> }) => Promise<unknown>;
    as?: () => SafeId<"user">;
  })[] = [
    {
      as: () => chats.ids.userA2,
      code: 404,
      name: "another member's private chat",
      reason: CHAT_ANSWER_AGAIN_ERROR_CODE.targetMissing,
    },
    {
      arrange: async ({ threadId }) =>
        await chats.shareWith({
          role: "view",
          threadId,
          userId: chats.ids.userA2,
        }),
      as: () => chats.ids.userA2,
      code: 403,
      name: "a chat shared to view",
      reason: CHAT_THREAD_SHARE_REFUSAL_CODE.viewOnly,
    },
    {
      arrange: async ({ threadId }) =>
        await chats.shareWith({
          role: "cowork",
          threadId,
          userId: chats.ids.userA2,
        }),
      as: () => chats.ids.userA2,
      code: 403,
      name: "a question put to the chat's owner",
      reason: CHAT_THREAD_SHARE_REFUSAL_CODE.notTurnSender,
    },
    {
      // The owner may not answer for a co-worker either.
      arrange: async ({ threadId }) => {
        await chats.shareWith({
          role: "cowork",
          threadId,
          userId: chats.ids.userA2,
        });
        await chats.testDb
          .update(chatTurns)
          .set({ userId: chats.ids.userA2 })
          .where(eq(chatTurns.threadId, threadId));
      },
      code: 403,
      name: "a question put to a co-worker, answered by the owner",
      reason: CHAT_THREAD_SHARE_REFUSAL_CODE.notTurnSender,
    },
    {
      arrange: async ({ threadId }) =>
        await chats.testDb
          .update(chatTurns)
          .set({
            activeStartedAt: sql`now()`,
            assistantMessageId: null,
            executionId: Bun.randomUUIDv7(),
            leaseExpiresAt: sql`now() + interval '1 minute'`,
            settledAt: null,
            status: "running",
          })
          .where(eq(chatTurns.threadId, threadId)),
      code: 409,
      name: "while a turn runs",
      reason: CHAT_ANSWER_AGAIN_ERROR_CODE.turnRunning,
    },
  ];

  // These change nothing but the request, and each leaves the chat as it was
  // for the next.
  test("a request that names nothing it may answer", async () => {
    const { asked, threadId } = await chats.inHarness(
      chats.ids.userA1,
      chats.answeredThread,
    );
    const before = await chats.storedChat(threadId);
    await chats.inHarness(chats.ids.userA1, async (harness) => {
      for (const { code, name, reason, request } of REQUEST_REFUSALS) {
        const outcome = await harness.send(
          answerAgainContext(harness, {
            answer: "The seller",
            messageId: asked.id,
            question: SIDE,
            threadId,
            ...request(before.messages),
          }),
        );
        expect({ name, refusal: refusalOf(outcome) }).toEqual({
          name,
          refusal: refused(code, reason),
        });
        expect(await chats.storedChat(threadId)).toEqual(before);
      }
    });
  });

  test.each(REFUSALS)(
    "$name",
    async ({ arrange, as = () => chats.ids.userA1, code, reason }) => {
      const { asked, threadId } = await chats.inHarness(
        chats.ids.userA1,
        chats.answeredThread,
      );
      await arrange?.({ threadId });
      const before = await chats.storedChat(threadId);
      await chats.inHarness(as(), async (harness) => {
        expect(
          refusalOf(
            await harness.send(
              answerAgainContext(harness, {
                answer: "The seller",
                messageId: asked.id,
                question: SIDE,
                threadId,
              }),
            ),
          ),
        ).toEqual(refused(code, reason));
      });
      expect(await chats.storedChat(threadId)).toEqual(before);
    },
  );

  test("a question still waiting for its first answer", async () => {
    await chats.inHarness(chats.ids.userA1, async (harness) => {
      const { asked, threadId } = await chats.answeredThread(harness);
      const waiting = { ...LAW, callId: "call-law-again" };
      harness.script(threadId, [asks(waiting)]);
      const id = newMessageId();
      await harness.send(
        answerAgainContext(harness, {
          answer: "The seller",
          id,
          messageId: asked.id,
          question: SIDE,
          threadId,
        }),
      );
      const before = await chats.storedChat(threadId);
      expect(
        refusalOf(
          await harness.send(
            answerAgainContext(harness, {
              answer: "Austrian law",
              messageId: id,
              question: waiting,
              threadId,
            }),
          ),
        ),
      ).toEqual(refused(409, CHAT_ANSWER_AGAIN_ERROR_CODE.notAnswered));
      expect(await chats.storedChat(threadId)).toEqual(before);
    });
  });

  test("a message that brings content of its own", async () => {
    await chats.inHarness(chats.ids.userA1, async (harness) => {
      const { asked, threadId } = await chats.answeredThread(harness);
      const before = await chats.storedChat(threadId);
      const context = harness.sendContext({
        answerAgain: {
          messageId: asked.id,
          output: answerTo(SIDE, "The seller"),
          toolCallId: SIDE.callId,
        },
        message: {
          id: newMessageId(),
          parts: [{ content: "The seller won.", type: "text" }],
          role: "assistant",
        },
        runId: `run-${Bun.randomUUIDv7()}`,
        threadId,
      });
      expect(refusalOf(await harness.send(context))).toMatchObject({
        code: 400,
      });
      expect(await chats.storedChat(threadId)).toEqual(before);
    });
  });

  test("an ordinary continuation cannot change a stored answer", async () => {
    await chats.inHarness(chats.ids.userA1, async (harness) => {
      const { asked, threadId } = await chats.answeredThread(harness);
      const before = await chats.storedChat(threadId);
      const reply = chatMessageFromPersisted(
        before.messages.at(-1) ?? panic("No reply"),
      );
      const output = answerTo(SIDE, "The seller");
      expect(
        (
          await harness.send(
            harness.sendContext({
              message: {
                id: asked.id,
                parts: reply.parts.map((part) =>
                  part.type === "tool-call" && part.id === SIDE.callId
                    ? { ...part, output }
                    : part,
                ),
                role: "assistant",
              },
              runId: `run-${Bun.randomUUIDv7()}`,
              threadId,
            }),
          )
        ).status,
      ).toBe("rejected");
      expect(await chats.storedChat(threadId)).toEqual(before);
    });
  });
});
