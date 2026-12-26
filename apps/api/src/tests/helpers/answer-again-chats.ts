import { panic } from "better-result";
import { afterAll, expect } from "bun:test";
import { asc, eq, inArray } from "drizzle-orm";

import type { ChatRunTarget } from "@stll/api-contract/chat-run-target";

import type { SafeDb } from "@/api/db/safe-db";
import {
  chatMessageRevisions,
  chatMessageRewrites,
  chatMessages,
  chatQueuedMessages,
  chatThreads,
  chatThreadShares,
  chatTurns,
  desktopRunnerRuns,
  legalHolds,
} from "@/api/db/schema";
import { createSafeDb, createScopedDb } from "@/api/db/scoped";
import { chatMessageFromPersisted } from "@/api/handlers/chat/chat-message-parts";
import { ASK_USER_TOOL_NAME } from "@/api/handlers/chat/tools/native-chat-tool-names";
import { toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { createApprovalHarness } from "@/api/tests/helpers/chat-approval-harness";
import type { ChatHarness } from "@/api/tests/helpers/chat-approval-harness";
import { installScriptedProvider } from "@/api/tests/helpers/chat-scripted-provider";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { driverScopedDb } from "@/api/tests/helpers/test-transaction";
import { webChatRunId } from "@/api/tests/helpers/web-chat-run-id";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

export const newMessageId = () => toSafeId<"chatMessage">(Bun.randomUUIDv7());

export const SIDE = {
  question: "Which side do we act for?",
  callId: "call-side",
};

export const LAW = { question: "Which law governs it?", callId: "call-law" };

export type Question = typeof SIDE;

export const answerTo = ({ question }: Question, answer: string) => ({
  answers: [{ question, answer }],
});

export const asks = ({ callId, question }: Question) => ({
  arguments: JSON.stringify({
    analysis: "The draft depends on it.",
    questions: [{ question, reason: "It decides the draft." }],
  }),
  toolCallId: callId,
  toolName: ASK_USER_TOOL_NAME,
  type: "tool-call" as const,
});

export const says = (text: string) => ({
  finishReason: "stop" as const,
  text,
  type: "text" as const,
});

export type Shown =
  | { answer: unknown; call: string }
  | { result: unknown; of: string }
  | { text: string }
  | { other: string };

export type AnswerAgainRequest = {
  answer: string;
  id?: SafeId<"chatMessage">;
  messageId: SafeId<"chatMessage">;
  question: Question;
  runTarget?: ChatRunTarget | undefined;
  threadId: SafeId<"chatThread">;
};

export const answerAgainContext = (
  harness: ChatHarness,
  {
    answer,
    id = newMessageId(),
    messageId,
    question,
    runTarget,
    threadId,
  }: AnswerAgainRequest,
) =>
  harness.sendContext({
    answerAgain: {
      messageId,
      output: answerTo(question, answer),
      toolCallId: question.callId,
    },
    message: { id, parts: [], role: "assistant" },
    runId: webChatRunId(),
    runTarget,
    threadId,
  });

export const refusalOf = (
  outcome: Awaited<ReturnType<ChatHarness["send"]>>,
): unknown =>
  outcome.status === "rejected" ? outcome.rejection : outcome.status;

export const refused = (code: number, reason: string): unknown => {
  const response: unknown = expect.objectContaining({ code: reason });
  return expect.objectContaining({ code, response });
};

type AnswerAgainTestState = Parameters<
  typeof installScriptedProvider
>[0]["testState"] & {
  beforeAll: (setup: () => Promise<void>) => void;
};

/**
 * Chats whose reply asked two questions, for the tests that answer one of
 * them again, and what each leaves stored.
 */
export const createAnswerAgainChats = (testState: AnswerAgainTestState) => {
  let testDb: TestDatabase;
  let ids: TestIds;
  const seededThreadIds: SafeId<"chatThread">[] = [];
  const seededHoldIds: SafeId<"legalHold">[] = [];

  testState.beforeAll(async () => {
    const fixture = await getRlsFixture();
    testDb = fixture.testDb;
    ids = fixture.ids;
  });

  afterAll(async () => {
    if (seededHoldIds.length > 0) {
      await testDb
        .delete(legalHolds)
        .where(inArray(legalHolds.id, seededHoldIds));
    }
    if (seededThreadIds.length > 0) {
      await testDb
        .delete(chatThreads)
        .where(inArray(chatThreads.id, seededThreadIds));
    }
    await releaseRlsFixture();
  });

  const harnessOf = (userId: SafeId<"user">): ChatHarness => {
    const workspaceIds = [ids.wsA1, ids.wsA2];
    return createApprovalHarness({
      model: installScriptedProvider({ testState }),
      ids,
      safeDb: asTestRaw<SafeDb>(
        createSafeDb(testDb, workspaceIds, ids.orgA, userId),
      ),
      scopedDb: driverScopedDb(
        createScopedDb(testDb, workspaceIds, ids.orgA, userId),
      ),
      testDb,
      user: { id: userId },
    });
  };

  /** A thread whose reply asked both questions, one after the other. */
  const answeredThread = async (harness: ChatHarness) => {
    const threadId = toSafeId<"chatThread">(Bun.randomUUIDv7());
    seededThreadIds.push(threadId);
    const page = await harness.openWebClient(threadId);
    try {
      harness.script(threadId, [asks(SIDE)]);
      await page.sendUserMessage(newMessageId(), "Draft a supply agreement");
      harness.script(threadId, [asks(LAW)]);
      await page.answer(SIDE.callId, answerTo(SIDE, "The buyer"));
      harness.script(threadId, [says("Here is the first draft.")]);
      await page.answer(LAW.callId, answerTo(LAW, "Czech law"));
      await harness.expectSoundWebClient({ client: page, threadId });
    } finally {
      page.dispose();
    }
    const asked = await harness.lastAssistant(threadId);
    return { asked: { id: toSafeId<"chatMessage">(asked.id) }, threadId };
  };

  const storedRows = async (threadId: SafeId<"chatThread">) =>
    await testDb
      .select()
      .from(chatMessages)
      .where(eq(chatMessages.threadId, threadId))
      .orderBy(asc(chatMessages.createdAt), asc(chatMessages.id));

  const storedTurns = async (threadId: SafeId<"chatThread">) =>
    await testDb
      .select({
        assistantMessageId: chatTurns.assistantMessageId,
        id: chatTurns.id,
        status: chatTurns.status,
        userMessageId: chatTurns.userMessageId,
      })
      .from(chatTurns)
      .where(eq(chatTurns.threadId, threadId));

  /** Everything a refused request must leave as it was. */
  const storedChat = async (threadId: SafeId<"chatThread">) => ({
    messages: await storedRows(threadId),
    queued: await testDb
      .select()
      .from(chatQueuedMessages)
      .where(eq(chatQueuedMessages.threadId, threadId)),
    revisions: await testDb
      .select()
      .from(chatMessageRevisions)
      .where(eq(chatMessageRevisions.threadId, threadId)),
    rewrites: await testDb
      .select()
      .from(chatMessageRewrites)
      .where(eq(chatMessageRewrites.threadId, threadId)),
    runs: await testDb
      .select()
      .from(desktopRunnerRuns)
      .where(eq(desktopRunnerRuns.chatThreadId, threadId)),
    turns: await storedTurns(threadId),
  });

  /** The latest stored message, as what it says and answers. */
  const latestReply = async (threadId: SafeId<"chatThread">) => {
    const row =
      (await storedRows(threadId)).at(-1) ?? panic("The chat has no message");
    const { id, metadata, parts, role } = chatMessageFromPersisted(row);
    return {
      id,
      metadata,
      parts: parts.map((part): Shown => {
        if (part.type === "tool-call") {
          return { answer: part.output, call: part.id };
        }
        if (part.type === "tool-result") {
          return {
            of: part.toolCallId,
            result:
              typeof part.content === "string"
                ? JSON.parse(part.content)
                : part.content,
          };
        }
        return part.type === "text"
          ? { text: part.content }
          : { other: part.type };
      }),
      role,
    };
  };

  const inHarness = async <T>(
    userId: SafeId<"user">,
    run: (harness: ChatHarness) => Promise<T>,
  ): Promise<T> => {
    const harness = harnessOf(userId);
    try {
      return await run(harness);
    } finally {
      await harness.close();
    }
  };

  const shareWith = async ({
    role,
    threadId,
    userId,
  }: {
    role: "cowork" | "view";
    threadId: SafeId<"chatThread">;
    userId: SafeId<"user">;
  }) => {
    await testDb.insert(chatThreadShares).values({
      invitedByUserId: ids.userA1,
      organizationId: ids.orgA,
      role,
      targetKind: "member",
      threadId,
      userId,
    });
  };

  return {
    get ids() {
      return ids;
    },
    get testDb() {
      return testDb;
    },
    seededHoldIds,
    seededThreadIds,
    harnessOf,
    answeredThread,
    storedRows,
    storedTurns,
    storedChat,
    latestReply,
    inHarness,
    shareWith,
  };
};
