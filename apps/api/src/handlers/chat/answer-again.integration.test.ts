import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";

import { CHAT_ANSWER_AGAIN_ERROR_CODE } from "@stll/api-contract";
import { CHAT_MESSAGE_EDIT_TYPE } from "@stll/api-contract/chat-message-revisions";
import { stableStringify } from "@stll/stable-stringify";
import { createTestClock } from "@stll/test-kit";
import { createTestState } from "@stll/test-state";

import { user } from "@/api/db/auth-schema";
import {
  chatMessageRevisions,
  chatThreads,
  legalHolds,
  organizationSettings,
} from "@/api/db/schema";
import { env } from "@/api/env";
import { createSafeId, toSafeId } from "@/api/lib/branded-types";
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
  says,
  SIDE,
} from "@/api/tests/helpers/answer-again-chats";
import type { Question, Shown } from "@/api/tests/helpers/answer-again-chats";
import {
  PLAIN_TOOL_ARGUMENTS,
  PLAIN_TOOL_NAME,
} from "@/api/tests/helpers/chat-approval-harness";
import type { ChatHarness } from "@/api/tests/helpers/chat-approval-harness";

const testState = createTestState({ file: import.meta.path, config: env });
const chats = createAnswerAgainChats(testState);
const clock = createTestClock();

/** The organization's own switch, on a deployment that has memory. */
const setMemory = async (enabled: boolean) => {
  testState.setConfig("FEATURE_AI_MEMORY", true);
  // The feature admits verified addresses only.
  await chats.testDb
    .update(user)
    .set({ emailVerified: enabled })
    .where(eq(user.id, chats.ids.userA1));
  const memory = {
    memoryExtractionEnabled: enabled,
    memoryExtractionEnabledAt: enabled ? new Date(clock.now()) : null,
  };
  await chats.testDb
    .insert(organizationSettings)
    .values({ organizationId: chats.ids.orgA, ...memory })
    .onConflictDoUpdate({
      target: organizationSettings.organizationId,
      set: memory,
    });
};

describe("answering a question of the chat again", () => {
  test("the first answer drops the second question and the reply", async () => {
    await chats.inHarness(chats.ids.userA1, async (harness) => {
      const { asked, threadId } = await chats.answeredThread(harness);
      const [question] = await chats.storedRows(threadId);
      // The reply was edited by hand before the question is answered again.
      await chats.testDb.insert(chatMessageRevisions).values({
        content:
          (await chats.storedRows(threadId))[1]?.content ?? panic("No reply"),
        createdBy: chats.ids.userA1,
        edit: { type: CHAT_MESSAGE_EDIT_TYPE.revert, toRevision: 0 },
        messageId: asked.id,
        revision: 0,
        threadId,
        workspaceId: null,
      });
      const id = newMessageId();
      harness.script(threadId, [says("Here is the seller's draft.")]);

      expect(
        await harness.send(
          answerAgainContext(harness, {
            answer: "The seller",
            id,
            messageId: asked.id,
            question: SIDE,
            threadId,
          }),
        ),
      ).toEqual({ status: "streamed" });

      const reply = await chats.latestReply(threadId);
      expect(reply).toMatchObject({ id, role: "assistant" });
      expect(reply.parts).toEqual([
        { answer: answerTo(SIDE, "The seller"), call: SIDE.callId },
        { of: SIDE.callId, result: answerTo(SIDE, "The seller") },
        { text: "Here is the seller's draft." },
      ]);
      const { messages, revisions, rewrites, turns } =
        await chats.storedChat(threadId);
      expect(messages.map((message) => message.id)).toEqual([
        question?.id ?? panic("The user's message stays"),
        id,
      ]);
      expect(turns).toMatchObject([
        {
          assistantMessageId: id,
          status: "completed",
          userMessageId: question?.id,
        },
      ]);
      // A private chat no hold retains keeps nothing of the old reply.
      expect({ revisions, rewrites }).toEqual({ revisions: [], rewrites: [] });
      // The model read the new answer and nothing of what it replaced.
      const prompt = JSON.stringify(harness.promptsOf(threadId).at(-1));
      expect(prompt).toContain("The seller");
      expect(prompt).not.toContain("The buyer");
      expect(prompt).not.toContain("Czech law");
    });
  });

  test("the last answer keeps the question before it", async () => {
    await chats.inHarness(chats.ids.userA1, async (harness) => {
      const { asked, threadId } = await chats.answeredThread(harness);
      harness.script(threadId, [says("Here is the Austrian draft.")]);
      expect(
        await harness.send(
          answerAgainContext(harness, {
            answer: "Austrian law",
            messageId: asked.id,
            question: LAW,
            threadId,
          }),
        ),
      ).toEqual({ status: "streamed" });
      expect((await chats.latestReply(threadId)).parts).toEqual([
        { answer: answerTo(SIDE, "The buyer"), call: SIDE.callId },
        { of: SIDE.callId, result: answerTo(SIDE, "The buyer") },
        { answer: answerTo(LAW, "Austrian law"), call: LAW.callId },
        { of: LAW.callId, result: answerTo(LAW, "Austrian law") },
        { text: "Here is the Austrian draft." },
      ]);
    });
  });

  test("another call of the asking step keeps its result and does not run again", async () => {
    await chats.inHarness(chats.ids.userA1, async (harness) => {
      const threadId = toSafeId<"chatThread">(Bun.randomUUIDv7());
      chats.seededThreadIds.push(threadId);
      const page = await harness.openWebClient(threadId);
      const { arguments: input, toolCallId, toolName } = asks(SIDE);
      harness.script(threadId, [
        {
          toolCalls: [
            {
              arguments: PLAIN_TOOL_ARGUMENTS,
              toolCallId: "call-templates",
              toolName: PLAIN_TOOL_NAME,
            },
            { arguments: input, toolCallId, toolName },
          ],
          type: "step",
        },
      ]);
      await page.sendUserMessage(newMessageId(), "Draft a supply agreement");
      harness.script(threadId, [says("Here is the first draft.")]);
      await page.answer(SIDE.callId, answerTo(SIDE, "The buyer"));
      page.dispose();
      const before = await chats.latestReply(threadId);
      const templatesOf = (parts: readonly Shown[]) =>
        parts.filter(
          (part) =>
            ("call" in part && part.call === "call-templates") ||
            ("of" in part && part.of === "call-templates"),
        );
      expect(templatesOf(before.parts)).toHaveLength(2);

      harness.script(threadId, [says("Here is the seller's draft.")]);
      expect(
        await harness.send(
          answerAgainContext(harness, {
            answer: "The seller",
            messageId: toSafeId<"chatMessage">(before.id),
            question: SIDE,
            threadId,
          }),
        ),
      ).toEqual({ status: "streamed" });
      const { parts } = await chats.latestReply(threadId);
      expect(templatesOf(parts)).toEqual(templatesOf(before.parts));
      expect(parts.at(-1)).toEqual({ text: "Here is the seller's draft." });
    });
  });

  test("a turn waiting on a later question gives way to the new answer", async () => {
    await chats.inHarness(chats.ids.userA1, async (harness) => {
      const { asked, threadId } = await chats.answeredThread(harness);
      harness.script(threadId, [asks(LAW)]);
      const id = newMessageId();
      const again = { messageId: asked.id, question: SIDE, threadId };
      expect(
        await harness.send(
          answerAgainContext(harness, { ...again, answer: "The seller", id }),
        ),
      ).toEqual({ status: "streamed" });
      expect(await chats.storedTurns(threadId)).toMatchObject([
        { assistantMessageId: id, status: "awaiting-user" },
      ]);

      harness.script(threadId, [says("Here is a neutral draft.")]);
      expect(
        await harness.send(
          answerAgainContext(harness, {
            ...again,
            answer: "Neither",
            messageId: id,
          }),
        ),
      ).toEqual({ status: "streamed" });
      expect((await chats.latestReply(threadId)).parts.at(-1)).toEqual({
        text: "Here is a neutral draft.",
      });
      expect(await chats.storedTurns(threadId)).toMatchObject([
        { status: "completed" },
      ]);
    });
  });

  // A thread names each call once, so an id a replaced question had is not
  // given to the next one.
  test.each([
    { given: LAW.callId, kept: `${LAW.callId}_2`, named: "the same id" },
    { given: "call-law-anew", kept: "call-law-anew", named: "a new id" },
  ])(
    "a later question asked anew under $named reads its own answer last",
    async ({ given, kept }) => {
      await chats.inHarness(chats.ids.userA1, async (harness) => {
        const { threadId } = await chats.answeredThread(harness);
        const page = await harness.openWebClient(threadId);
        try {
          harness.script(threadId, [asks({ ...LAW, callId: given })]);
          expect(
            await page.answerAgain(SIDE.callId, answerTo(SIDE, "The seller")),
          ).toEqual({ delivery: "sent", error: undefined });
          harness.script(threadId, [says("Here is the seller's draft.")]);
          await page.answer(kept, answerTo(LAW, "Austrian law"));

          const asked = (id: string): unknown =>
            expect.objectContaining({
              role: "assistant",
              toolCalls: [expect.objectContaining({ id })],
            });
          const answered = (question: Question, answer: string): unknown =>
            expect.objectContaining({
              content: stableStringify(
                stableStringify(answerTo(question, answer)),
              ),
              role: "tool",
              toolCallId: question.callId,
            });
          const prompt = harness.promptsOf(threadId).at(-1) ?? [];
          expect(prompt.map((message): unknown => JSON.parse(message))).toEqual(
            [
              expect.objectContaining({ role: "user" }),
              asked(SIDE.callId),
              answered(SIDE, "The seller"),
              asked(kept),
              answered({ ...LAW, callId: kept }, "Austrian law"),
            ],
          );
          expect((await chats.latestReply(threadId)).parts.at(-1)).toEqual({
            text: "Here is the seller's draft.",
          });
          await harness.expectSoundWebClient({ client: page, threadId });
        } finally {
          page.dispose();
        }
      });
    },
  );

  test("of two answers sent at once one is stored and the other refused", async () => {
    await chats.inHarness(chats.ids.userA1, async (harness) => {
      const { asked, threadId } = await chats.answeredThread(harness);
      const again = { messageId: asked.id, question: SIDE, threadId };
      const winner = newMessageId();
      harness.script(threadId, [says("Here is the seller's draft.")]);
      harness.raceNextAcceptance(async () => {
        expect(
          await harness.send(
            answerAgainContext(harness, {
              ...again,
              answer: "The seller",
              id: winner,
            }),
          ),
        ).toEqual({ status: "streamed" });
      });
      expect(
        refusalOf(
          await harness.send(
            answerAgainContext(harness, { ...again, answer: "Neither" }),
          ),
        ),
      ).toEqual(refused(409, CHAT_ANSWER_AGAIN_ERROR_CODE.historyChanged));
      const reply = await chats.latestReply(threadId);
      expect(reply.id).toBe(winner);
      expect(reply.parts.at(-1)).toEqual({
        text: "Here is the seller's draft.",
      });
      expect(await chats.storedTurns(threadId)).toHaveLength(1);
    });
  });

  test.each([
    { stored: "off", now: "on", eligible: false },
    { stored: "on", now: "on", eligible: true },
    { stored: "on", now: "off", eligible: false },
  ])(
    "content stored with memory $stored and answered again with it $now may become memory: $eligible",
    async ({ eligible, now, stored }) => {
      await chats.inHarness(chats.ids.userA1, async (harness) => {
        const eligibility = async (threadId: SafeId<"chatThread">) =>
          (await chats.storedRows(threadId)).map(
            ({ memoryExtractionEligible, role }) => ({
              memoryExtractionEligible,
              role,
            }),
          );
        try {
          await setMemory(stored === "on");
          const { asked, threadId } = await chats.answeredThread(harness);
          const question = {
            memoryExtractionEligible: stored === "on",
            role: "user" as const,
          };
          expect(await eligibility(threadId)).toEqual([
            question,
            { memoryExtractionEligible: stored === "on", role: "assistant" },
          ]);

          await setMemory(now === "on");
          harness.script(threadId, [says("Here is the seller's draft.")]);
          expect(
            await harness.send(
              answerAgainContext(harness, {
                answer: "The seller",
                messageId: asked.id,
                question: SIDE,
                threadId,
              }),
            ),
          ).toEqual({ status: "streamed" });
          expect(await eligibility(threadId)).toEqual([
            question,
            { memoryExtractionEligible: eligible, role: "assistant" },
          ]);
        } finally {
          await setMemory(false);
        }
      });
    },
  );

  test("a chat a legal hold retains keeps the reply it replaces", async () => {
    await chats.inHarness(chats.ids.userA1, async (harness) => {
      const { asked, threadId } = await chats.answeredThread(harness);
      await chats.testDb
        .update(chatThreads)
        .set({ dataWorkspaceIds: [chats.ids.wsA1] })
        .where(eq(chatThreads.id, threadId));
      const holdId = createSafeId<"legalHold">();
      chats.seededHoldIds.push(holdId);
      await chats.testDb.insert(legalHolds).values({
        id: holdId,
        organizationId: chats.ids.orgA,
        placedBy: chats.ids.userA2,
        reason: "Preserve the drafting history",
        scopeType: "matter",
        workspaceId: chats.ids.wsA1,
      });
      const replaced =
        (await chats.storedRows(threadId)).at(-1)?.content ?? panic("No reply");
      harness.script(threadId, [says("Here is the seller's draft.")]);
      expect(
        await harness.send(
          answerAgainContext(harness, {
            answer: "The seller",
            messageId: asked.id,
            question: SIDE,
            threadId,
          }),
        ),
      ).toEqual({ status: "streamed" });
      const { rewrites } = await chats.storedChat(threadId);
      expect(rewrites.map(({ content }) => content)).toContainEqual(replaced);
      expect(rewrites.map(({ keptFor, kind }) => ({ keptFor, kind }))).toEqual(
        rewrites.map(() => ({ keptFor: "legal_hold", kind: "regenerate" })),
      );
      // What is kept still draws on the held matter.
      const [thread] = await chats.testDb
        .select({ matters: chatThreads.dataWorkspaceIds })
        .from(chatThreads)
        .where(eq(chatThreads.id, threadId));
      expect(thread?.matters).toContain(chats.ids.wsA1);
    });
  });

  test("a shared chat keeps the reply it replaces", async () => {
    await chats.inHarness(chats.ids.userA1, async (harness) => {
      const { asked, threadId } = await chats.answeredThread(harness);
      await chats.shareWith({
        role: "cowork",
        threadId,
        userId: chats.ids.userA2,
      });
      const replaced =
        (await chats.storedRows(threadId)).at(-1)?.content ?? panic("No reply");
      harness.script(threadId, [says("Here is the seller's draft.")]);
      expect(
        await harness.send(
          answerAgainContext(harness, {
            answer: "The seller",
            messageId: asked.id,
            question: SIDE,
            threadId,
          }),
        ),
      ).toEqual({ status: "streamed" });
      const { rewrites } = await chats.storedChat(threadId);
      expect(rewrites.map(({ content }) => content)).toContainEqual(replaced);
      expect(new Set(rewrites.map(({ editorUserId }) => editorUserId))).toEqual(
        new Set([chats.ids.userA1]),
      );
    });
  });
});

/** The live view's latest message, and the one a fresh page loads. */
const liveAndReloaded = async (
  harness: ChatHarness,
  page: Awaited<ReturnType<ChatHarness["openWebClient"]>>,
  threadId: SafeId<"chatThread">,
) => {
  const reloaded = await harness.openWebClient(threadId);
  const saidBy = (client: typeof page) => {
    const message = client.messages().at(-1) ?? panic("The page is empty");
    return {
      count: client.messages().length,
      id: message.id,
      parts: message.parts.flatMap((part): Record<string, unknown>[] => {
        if (part.type === "tool-call") {
          return [{ call: part.id, output: part.output }];
        }
        return part.type === "text" ? [{ text: part.content }] : [];
      }),
    };
  };
  const views = { live: saidBy(page), reloaded: saidBy(reloaded) };
  reloaded.dispose();
  return views;
};

describe("the page answers a question again", () => {
  test("live and reloaded chats agree after each new answer", async () => {
    await chats.inHarness(chats.ids.userA1, async (harness) => {
      const { threadId } = await chats.answeredThread(harness);
      const page = await harness.openWebClient(threadId);

      harness.script(threadId, [says("Here is the Austrian draft.")]);
      expect(
        await page.answerAgain(LAW.callId, answerTo(LAW, "Austrian law")),
      ).toEqual({
        delivery: "sent",
        error: undefined,
      });
      await harness.expectSoundWebClient({ client: page, threadId });
      const last = await liveAndReloaded(harness, page, threadId);
      expect(last.live).toEqual(last.reloaded);
      expect(last.live.parts).toEqual([
        { call: SIDE.callId, output: answerTo(SIDE, "The buyer") },
        { call: LAW.callId, output: answerTo(LAW, "Austrian law") },
        { text: "Here is the Austrian draft." },
      ]);

      // The next question waits while the first is answered yet again.
      const waiting = { ...LAW, callId: "call-law-again" };
      harness.script(threadId, [asks(waiting)]);
      await page.answerAgain(SIDE.callId, answerTo(SIDE, "The seller"));
      expect(page.cards().map(({ toolCallId }) => toolCallId)).toEqual([
        waiting.callId,
      ]);
      harness.script(threadId, [says("Here is a neutral draft.")]);
      expect(
        await page.answerAgain(SIDE.callId, answerTo(SIDE, "Neither")),
      ).toEqual({
        delivery: "sent",
        error: undefined,
      });
      await harness.expectSoundWebClient({ client: page, threadId });
      const first = await liveAndReloaded(harness, page, threadId);
      expect(first.live).toEqual(first.reloaded);
      expect(first.live.parts).toEqual([
        { call: SIDE.callId, output: answerTo(SIDE, "Neither") },
        { text: "Here is a neutral draft." },
      ]);
      page.dispose();
    });
  });

  test("a question is answered again after the reply to it was stopped", async () => {
    await chats.inHarness(chats.ids.userA1, async (harness) => {
      const { threadId } = await chats.answeredThread(harness);
      const page = await harness.openWebClient(threadId);
      const toolCallId = "call-stopped";
      harness.streamLive(threadId);
      try {
        harness.script(threadId, [
          {
            quietUntilAborted: "after-tool-end",
            text: "Checking the templates",
            toolCalls: [
              {
                arguments: PLAIN_TOOL_ARGUMENTS,
                toolCallId,
                toolName: PLAIN_TOOL_NAME,
              },
            ],
            type: "step",
          },
        ]);
        await page.startAnswerAgain(
          SIDE.callId,
          answerTo(SIDE, "Neither"),
          (messages) =>
            messages.some(({ parts }) =>
              parts.some(
                (part) => part.type === "tool-call" && part.id === toolCallId,
              ),
            ),
        );
        await page.stop();
      } finally {
        harness.streamWhole(threadId);
      }

      harness.script(threadId, [says("Here is the seller's draft.")]);
      expect(
        await page.answerAgain(SIDE.callId, answerTo(SIDE, "The seller")),
      ).toEqual({ delivery: "sent", error: undefined });
      await harness.expectSoundWebClient({ client: page, threadId });
      const { live, reloaded } = await liveAndReloaded(harness, page, threadId);
      expect(live).toEqual(reloaded);
      expect(live.parts).toEqual([
        { call: SIDE.callId, output: answerTo(SIDE, "The seller") },
        { text: "Here is the seller's draft." },
      ]);
      page.dispose();
    });
  });

  test("a refused answer shows the stored chat again and says why", async () => {
    await chats.inHarness(chats.ids.userA1, async (harness) => {
      const { asked, threadId } = await chats.answeredThread(harness);
      const page = await harness.openWebClient(threadId);
      harness.script(threadId, [says("Here is the seller's draft.")]);
      harness.raceNextAcceptance(async () => {
        await harness.send(
          answerAgainContext(harness, {
            answer: "The seller",
            messageId: asked.id,
            question: SIDE,
            threadId,
          }),
        );
      });
      const { delivery, error } = await page.answerAgain(
        SIDE.callId,
        answerTo(SIDE, "Neither"),
      );
      expect(delivery).toBe("not_sent");
      expect(error).toMatchObject({
        cause: { code: CHAT_ANSWER_AGAIN_ERROR_CODE.historyChanged },
      });
      const { live, reloaded } = await liveAndReloaded(harness, page, threadId);
      expect(live).toEqual(reloaded);
      expect(live.parts.at(-1)).toEqual({
        text: "Here is the seller's draft.",
      });
      page.takeErrors();
      page.dispose();
    });
  });
});
