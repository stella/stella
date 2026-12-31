import { panic } from "better-result";
import { afterAll, describe, expect, test } from "bun:test";
import { and, asc, eq, inArray } from "drizzle-orm";

import { CHAT_SEND_QUEUES_INSTEAD_CODE } from "@stll/api-contract/chat-queue";
import { CHAT_THREAD_SHARE_REFUSAL_CODE } from "@stll/api-contract/chat-thread-shares";
import { CHAT_TURN_INTENT } from "@stll/api-contract/chat-turn-request";
import { createTestState } from "@stll/test-state";

import type { SafeDb } from "@/api/db/safe-db";
import {
  chatMessageRewrites,
  chatMessages,
  chatQueuedMessages,
  chatThreads,
  chatThreadShares,
  chatTurns,
} from "@/api/db/schema";
import { createSafeDb, createScopedDb } from "@/api/db/scoped";
import { env } from "@/api/env";
import getMessages from "@/api/handlers/chat/messages/list";
import { toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import {
  APPROVAL_TOOL_NAME,
  approvalToolArguments,
  createApprovalHarness,
  pendingApprovalCallOf,
} from "@/api/tests/helpers/chat-approval-harness";
import type { ChatHarness } from "@/api/tests/helpers/chat-approval-harness";
import { installScriptedProvider } from "@/api/tests/helpers/chat-scripted-provider";
import {
  createOrganizationScopedTestDb,
  createTestHandlerContext,
  NO_AUDIT,
} from "@/api/tests/helpers/handler-context";
import { storeAnswerMatter } from "@/api/tests/helpers/stored-answer-matters";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { driverScopedDb } from "@/api/tests/helpers/test-transaction";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

const testState = createTestState({ file: import.meta.path, config: env });

// A colleague a thread is shared with to co-work sends into it through the
// real send handler and its scripted model: their turn and both its messages
// are theirs, never the owner's; once their share is only `view`, the same
// send is refused and stores nothing.

let testDb: TestDatabase;
let ids: TestIds;
const seededThreadIds: SafeId<"chatThread">[] = [];

testState.beforeAll(async () => {
  const fixture = await getRlsFixture();
  testDb = fixture.testDb;
  ids = fixture.ids;
});

afterAll(async () => {
  if (seededThreadIds.length > 0) {
    await testDb
      .delete(chatThreads)
      .where(inArray(chatThreads.id, seededThreadIds));
  }
  await releaseRlsFixture();
});

/** A harness sending as `userId`, who can open `workspaceIds`. */
const harnessOf = (
  userId: SafeId<"user">,
  workspaceIds: SafeId<"workspace">[],
): ChatHarness => {
  const scopedDb = driverScopedDb(
    createScopedDb(testDb, workspaceIds, ids.orgA, userId),
  );
  const safeDb = asTestRaw<SafeDb>(
    createSafeDb(testDb, workspaceIds, ids.orgA, userId),
  );
  return createApprovalHarness({
    model: installScriptedProvider({ testState }),
    ids,
    safeDb,
    scopedDb,
    testDb,
    user: { id: userId },
    workspaceId: ids.wsA2,
  });
};

const ask = (
  harness: ChatHarness,
  threadId: SafeId<"chatThread">,
  content: string,
) =>
  harness.sendContext({
    message: {
      id: toSafeId<"chatMessage">(Bun.randomUUIDv7()),
      parts: [{ content, type: "text" }],
      role: "user",
    },
    runId: `run-${Bun.randomUUIDv7()}`,
    threadId,
  });

/** Sends one question and closes the harness, whatever the send answered. */
const sendAs = async (
  userId: SafeId<"user">,
  workspaceIds: SafeId<"workspace">[],
  threadId: SafeId<"chatThread">,
) => {
  const harness = harnessOf(userId, workspaceIds);
  try {
    harness.script(threadId, [
      { finishReason: "stop", text: "Lhůta běží dva roky.", type: "text" },
    ]);
    return await harness.send(ask(harness, threadId, "Jak dlouho běží lhůta?"));
  } finally {
    await harness.close();
  }
};

const turnSendersOf = async (threadId: SafeId<"chatThread">) =>
  (
    await testDb
      .select({ userId: chatTurns.userId })
      .from(chatTurns)
      .where(eq(chatTurns.threadId, threadId))
      .orderBy(asc(chatTurns.ordinal))
  ).map(({ userId }) => userId);

const messageAuthorsOf = async (threadId: SafeId<"chatThread">) =>
  (
    await testDb
      .select({ role: chatMessages.role, userId: chatMessages.userId })
      .from(chatMessages)
      .where(eq(chatMessages.threadId, threadId))
      .orderBy(asc(chatMessages.createdAt), asc(chatMessages.id))
  ).map(({ role, userId }) => `${role}:${userId}`);

/**
 * A thread shared to co-work with A2 and the admin, whose latest answer waits
 * on an approval only A2, who asked for it, may give.
 */
const coworkersWaitingApproval = async () => {
  const threadId = toSafeId<"chatThread">(Bun.randomUUIDv7());
  seededThreadIds.push(threadId);
  const runId = `run-${Bun.randomUUIDv7()}`;
  // The approval turn is made in the private thread, where the approval
  // tool is offered, and then handed to the first co-worker (A2) as if
  // they had sent it once the thread was shared.
  const owner = harnessOf(ids.userA1, [ids.wsA1, ids.wsA2]);
  try {
    owner.script(threadId, [
      {
        arguments: approvalToolArguments("NDA"),
        toolCallId: "call-NDA",
        toolName: APPROVAL_TOOL_NAME,
        type: "tool-call",
      },
    ]);
    expect(
      await owner.send(
        owner.sendContext({
          message: {
            id: toSafeId<"chatMessage">(Bun.randomUUIDv7()),
            parts: [{ content: "Smaž NDA", type: "text" }],
            role: "user",
          },
          runId,
          threadId,
        }),
      ),
    ).toEqual({ status: "streamed" });
  } finally {
    await owner.close();
  }
  await testDb
    .update(chatTurns)
    .set({ userId: ids.userA2 })
    .where(eq(chatTurns.threadId, threadId));
  await testDb
    .update(chatMessages)
    .set({ userId: ids.userA2 })
    .where(eq(chatMessages.threadId, threadId));
  await testDb.insert(chatThreadShares).values(
    [ids.userA2, ids.userAdmin].map((userId) => ({
      threadId,
      organizationId: ids.orgA,
      targetKind: "member" as const,
      userId,
      role: "cowork" as const,
      invitedByUserId: ids.userA1,
    })),
  );
  return { runId, threadId };
};

describe("a send into a thread shared to co-work", () => {
  test("runs as its sender, and is refused once their share is view only", async () => {
    const threadId = toSafeId<"chatThread">(Bun.randomUUIDv7());
    seededThreadIds.push(threadId);
    expect(await sendAs(ids.userA1, [ids.wsA1, ids.wsA2], threadId)).toEqual({
      status: "streamed",
    });
    await testDb.insert(chatThreadShares).values({
      threadId,
      organizationId: ids.orgA,
      targetKind: "member",
      userId: ids.userA2,
      role: "cowork",
      invitedByUserId: ids.userA1,
    });

    expect(await sendAs(ids.userA2, [ids.wsA2], threadId)).toEqual({
      status: "streamed",
    });
    expect(await turnSendersOf(threadId)).toEqual([ids.userA1, ids.userA2]);
    const authors = await messageAuthorsOf(threadId);
    expect(authors).toHaveLength(4);
    expect(authors.slice(2).toSorted()).toEqual(
      [`assistant:${ids.userA2}`, `user:${ids.userA2}`].toSorted(),
    );
    const [thread] = await testDb
      .select({ userId: chatThreads.userId })
      .from(chatThreads)
      .where(eq(chatThreads.id, threadId));
    expect(thread?.userId ?? panic("The thread is gone")).toBe(ids.userA1);

    await testDb
      .update(chatThreadShares)
      .set({ role: "view" })
      .where(eq(chatThreadShares.threadId, threadId));
    expect(await sendAs(ids.userA2, [ids.wsA2], threadId)).toEqual({
      rejection: {
        code: 403,
        response: expect.objectContaining({
          code: CHAT_THREAD_SHARE_REFUSAL_CODE.viewOnly,
        }),
      },
      status: "rejected",
    });
    expect(await turnSendersOf(threadId)).toEqual([ids.userA1, ids.userA2]);
  });

  test("a second co-worker can neither answer the first's approval nor rewrite the history while it waits", async () => {
    const { runId, threadId } = await coworkersWaitingApproval();

    const second = harnessOf(ids.userAdmin, [ids.wsA1, ids.wsA2]);
    try {
      const pending = await second.lastAssistant(threadId);
      const call = pendingApprovalCallOf(pending.parts);
      expect(
        await second.send(
          second.approveContext({
            call,
            interruptedRunId: runId,
            messageId: pending.id,
            parts: pending.parts,
            threadId,
          }),
        ),
      ).toMatchObject({ status: "rejected" });
      expect(second.executions).toEqual([]);

      const [question] = await testDb
        .select({ id: chatMessages.id })
        .from(chatMessages)
        .where(
          and(
            eq(chatMessages.threadId, threadId),
            eq(chatMessages.role, "user"),
          ),
        );
      const regenerate = second.sendContext({
        message: {
          id: question?.id ?? panic("The thread holds no question"),
          parts: [{ content: "Smaž NDA", type: "text" }],
          role: "user",
        },
        runId: `run-${Bun.randomUUIDv7()}`,
        threadId,
      });
      for (const props of [
        regenerate.body.forwardedProps,
        regenerate.body.data,
      ]) {
        if (props !== undefined) {
          Object.assign(props, { turnIntent: CHAT_TURN_INTENT.regenerate });
        }
      }
      // A rewrite waits for the turn: the first co-worker's approval is
      // still theirs to give.
      expect(await second.send(regenerate)).toMatchObject({
        rejection: { code: 409 },
        status: "rejected",
      });
    } finally {
      await second.close();
    }
    const [turn] = await testDb
      .select({ status: chatTurns.status, userId: chatTurns.userId })
      .from(chatTurns)
      .where(eq(chatTurns.threadId, threadId));
    expect(turn).toEqual({ status: "awaiting-user", userId: ids.userA2 });
    expect(await messageAuthorsOf(threadId)).toEqual([
      `user:${ids.userA2}`,
      `assistant:${ids.userA2}`,
    ]);
  });

  test("another member's message neither replaces a co-worker's waiting answer nor, once it was ended, streams it back other than their page shows it", async () => {
    const { threadId } = await coworkersWaitingApproval();
    const owner = harnessOf(ids.userA1, [ids.wsA1, ids.wsA2]);
    const second = harnessOf(ids.userAdmin, [ids.wsA1, ids.wsA2]);
    try {
      const waiting = await owner.lastAssistant(threadId);
      // What only the member who asked is shown.
      const [stored] = await testDb
        .select({ content: chatMessages.content })
        .from(chatMessages)
        .where(eq(chatMessages.id, waiting.id));
      const content = stored?.content ?? panic("The waiting answer is gone");
      await testDb
        .update(chatMessages)
        .set({
          content: {
            ...content,
            metadata: {
              ...content.metadata,
              localRunNotices: [{ kind: "agent_notice" }],
            },
          },
        })
        .where(eq(chatMessages.id, waiting.id));

      for (const harness of [owner, second]) {
        expect(
          await harness.send(ask(harness, threadId, "A co výpověď?")),
        ).toMatchObject({
          rejection: {
            code: 409,
            response: {
              code: CHAT_SEND_QUEUES_INSTEAD_CODE.turnAwaitingMember,
            },
          },
          status: "rejected",
        });
      }

      const [turn] = await testDb
        .select({ id: chatTurns.id, status: chatTurns.status })
        .from(chatTurns)
        .where(eq(chatTurns.threadId, threadId));
      expect(turn?.status).toBe("awaiting-user");
      const stopped = await owner.stopTurn({
        threadId,
        turnId: turn?.id ?? panic("The thread holds no turn"),
      });
      expect(stopped.status).toBe(200);
      // Private again, the thread offers the approval tool, whose interrupt
      // streams a snapshot of the history the run was handed.
      await testDb
        .delete(chatThreadShares)
        .where(eq(chatThreadShares.threadId, threadId));
      owner.script(threadId, [
        {
          arguments: approvalToolArguments("DPA"),
          toolCallId: "call-DPA",
          toolName: APPROVAL_TOOL_NAME,
          type: "tool-call",
        },
      ]);
      const answer = await owner.sendUnchecked(
        ask(owner, threadId, "Smaž DPA"),
      );
      const streamed =
        answer instanceof Response
          ? await answer.text()
          : panic("The owner's message was refused");
      await owner.awaitSettledTurns(threadId);
      expect(streamed).toContain("MESSAGES_SNAPSHOT");
      expect(streamed).not.toContain(waiting.id);
      expect(streamed).not.toContain("agent_notice");

      const page = await getMessages.handler(
        createTestHandlerContext<Parameters<typeof getMessages.handler>[0]>({
          audit: NO_AUDIT,
          getWorkspaceAccess: async (id) =>
            await Promise.resolve({ id, status: "active" }),
          memberRole: sessionMemberRole("member"),
          params: { threadId },
          query: { workspaceId: ids.wsA2 },
          route: "/v1/chat/threads/:threadId/messages",
          safeDb: asTestRaw<SafeDb>(
            createSafeDb(testDb, [ids.wsA1, ids.wsA2], ids.orgA, ids.userA1),
          ),
          scopedDb: createOrganizationScopedTestDb(testDb, {
            organizationId: ids.orgA,
            userId: ids.userA1,
          }),
          session: { activeOrganizationId: ids.orgA },
          user: { id: ids.userA1 },
        }),
      );
      const shown = (
        "messages" in page
          ? page.messages
          : panic("The owner's page was not read")
      ).find(({ id }) => id === waiting.id);
      expect(shown?.metadata?.turnOutcome).toMatchObject({ type: "cancelled" });
      expect(shown?.metadata).not.toHaveProperty("localRunNotices");
    } finally {
      // Each harness gives back the `fetch` it replaced, the last one first.
      await second.close();
      await owner.close();
    }
  });
});

/** The thread's question and answer, in thread order. */
const storedOf = async (threadId: SafeId<"chatThread">) =>
  await testDb
    .select({
      id: chatMessages.id,
      role: chatMessages.role,
      userId: chatMessages.userId,
    })
    .from(chatMessages)
    .where(eq(chatMessages.threadId, threadId))
    .orderBy(asc(chatMessages.createdAt), asc(chatMessages.id));

/**
 * `userId` rewrites the thread's message `messageId`: an edit to `text`, or
 * a regeneration of its answer, with whatever else the request adds.
 */
const rewriteAs = async ({
  extra = {},
  intent,
  messageId,
  text,
  threadId,
  userId,
  workspaceIds,
}: {
  extra?: Record<string, unknown>;
  intent: "edit" | "regenerate";
  messageId: SafeId<"chatMessage">;
  text: string;
  threadId: SafeId<"chatThread">;
  userId: SafeId<"user">;
  workspaceIds: SafeId<"workspace">[];
}) => {
  const harness = harnessOf(userId, workspaceIds);
  try {
    harness.script(threadId, [
      { finishReason: "stop", text: "Lhůta běží tři roky.", type: "text" },
    ]);
    const context = harness.sendContext({
      message: {
        id: messageId,
        parts: [{ content: text, type: "text" }],
        role: "user",
      },
      runId: `run-${Bun.randomUUIDv7()}`,
      threadId,
    });
    for (const props of [context.body.forwardedProps, context.body.data]) {
      if (props !== undefined) {
        Object.assign(props, {
          turnIntent:
            intent === "edit"
              ? CHAT_TURN_INTENT.edit
              : CHAT_TURN_INTENT.regenerate,
          ...(intent === "edit" ? { truncateAfterMessageId: messageId } : {}),
          ...extra,
        });
      }
    }
    return await harness.send(context);
  } finally {
    await harness.close();
  }
};

const rewritesOf = async (threadId: SafeId<"chatThread">) =>
  await testDb
    .select({
      rewriteId: chatMessageRewrites.rewriteId,
      messageId: chatMessageRewrites.messageId,
      fate: chatMessageRewrites.fate,
      kind: chatMessageRewrites.kind,
      role: chatMessageRewrites.role,
      authorUserId: chatMessageRewrites.authorUserId,
      editorUserId: chatMessageRewrites.editorUserId,
      content: chatMessageRewrites.content,
    })
    .from(chatMessageRewrites)
    .where(eq(chatMessageRewrites.threadId, threadId))
    .orderBy(asc(chatMessageRewrites.messageCreatedAt));

/** A thread the owner (A1) asked one question in, shared to co-work with A2 and to view with the admin. */
const sharedQuestion = async () => {
  const threadId = toSafeId<"chatThread">(Bun.randomUUIDv7());
  seededThreadIds.push(threadId);
  expect(await sendAs(ids.userA1, [ids.wsA1, ids.wsA2], threadId)).toEqual({
    status: "streamed",
  });
  await testDb.insert(chatThreadShares).values([
    {
      threadId,
      organizationId: ids.orgA,
      targetKind: "member",
      userId: ids.userA2,
      role: "cowork",
      invitedByUserId: ids.userA1,
    },
    {
      threadId,
      organizationId: ids.orgA,
      targetKind: "member",
      userId: ids.userAdmin,
      role: "view",
      invitedByUserId: ids.userA1,
    },
  ]);
  const [question, answer] = await storedOf(threadId);
  if (question === undefined || answer === undefined) {
    return panic("The owner's question was not answered");
  }
  return { answer, question, threadId };
};

const textOf = (content: unknown) => JSON.stringify(content);

test("the owner continues a private conversation immediately after sharing it", async () => {
  const { question, answer, threadId } = await sharedQuestion();
  const owner = harnessOf(ids.userA1, [ids.wsA1, ids.wsA2]);
  try {
    const reply = "Počítá se od následujícího dne.";
    owner.script(threadId, [
      { finishReason: "stop", text: reply, type: "text" },
    ]);
    const sent = await owner.sendUnchecked(ask(owner, threadId, "A odkdy?"));
    const stream =
      sent instanceof Response
        ? await sent.text()
        : panic("Follow-up refused", sent);
    await owner.awaitSettledTurns(threadId);
    expect(stream).not.toContain("RUN_ERROR");
    expect(stream).toContain(reply);
    const stored = await storedOf(threadId);
    expect(stored).toEqual([
      question,
      answer,
      expect.objectContaining({ role: "user", userId: ids.userA1 }),
      expect.objectContaining({ role: "assistant", userId: ids.userA1 }),
    ]);
    const saved = await owner.lastAssistant(threadId);
    expect(saved.metadata?.turnOutcome).toEqual({ type: "completed" });
    expect(textOf(saved.parts)).toContain(reply);
  } finally {
    await owner.close();
  }
});

describe("rewriting a thread shared to co-work", () => {
  test("a co-worker edits the owner's question: it runs as them, the owner stays its author, and the question and answer it replaced are kept with the editor", async () => {
    const { answer, question, threadId } = await sharedQuestion();
    expect(
      await rewriteAs({
        intent: "edit",
        messageId: question.id,
        text: "Jak dlouho běží promlčecí lhůta?",
        threadId,
        userId: ids.userA2,
        workspaceIds: [ids.wsA2],
        // A request naming someone else as the editor changes nothing: the
        // server records the sender.
        extra: { editorUserId: ids.userA1 },
      }),
    ).toEqual({ status: "streamed" });

    // The edited question keeps its author; the new answer is the editor's.
    const stored = await storedOf(threadId);
    expect(stored.map(({ id, role, userId }) => [id, role, userId])).toEqual([
      [question.id, "user", ids.userA1],
      [expect.any(String), "assistant", ids.userA2],
    ]);
    expect(stored.map(({ id }) => id)).not.toContain(answer.id);
    // The replaced answer's turn goes with it; the answer itself is kept.
    expect(await turnSendersOf(threadId)).toEqual([ids.userA2]);

    const kept = await rewritesOf(threadId);
    expect(
      kept.map(
        ({ authorUserId, editorUserId, fate, kind, messageId, role }) => ({
          authorUserId,
          editorUserId,
          fate,
          kind,
          messageId,
          role,
        }),
      ),
    ).toEqual([
      {
        authorUserId: ids.userA1,
        editorUserId: ids.userA2,
        fate: "replaced",
        kind: "edit",
        messageId: question.id,
        role: "user",
      },
      {
        authorUserId: ids.userA1,
        editorUserId: ids.userA2,
        fate: "removed",
        kind: "edit",
        messageId: answer.id,
        role: "assistant",
      },
    ]);
    expect(new Set(kept.map(({ rewriteId }) => rewriteId)).size).toBe(1);
    expect(textOf(kept[0]?.content)).toContain("Jak dlouho běží lhůta?");
    expect(textOf(kept[1]?.content)).toContain("Lhůta běží dva roky.");
  });

  test("a view reader, a removed and a downgraded co-worker cannot rewrite, nor can a co-worker draw on a matter only the author can open", async () => {
    const { question, threadId } = await sharedQuestion();
    const edit = async (userId: SafeId<"user">, extra = {}) =>
      await rewriteAs({
        extra,
        intent: "edit",
        messageId: question.id,
        text: "Upraveno",
        threadId,
        userId,
        workspaceIds: userId === ids.userA2 ? [ids.wsA2] : [ids.wsA1, ids.wsA2],
      });
    const refusal = (code: number, refusalCode: string) => ({
      rejection: {
        code,
        response: expect.objectContaining({ code: refusalCode }),
      },
      status: "rejected",
    });

    expect(await edit(ids.userAdmin)).toMatchObject(
      refusal(403, CHAT_THREAD_SHARE_REFUSAL_CODE.viewOnly),
    );
    // The original author's matter (wsA1) is not the co-worker's to open.
    expect(
      await edit(ids.userA2, { contextMatterIds: [ids.wsA1] }),
    ).toMatchObject({ status: "rejected" });

    await testDb
      .update(chatThreadShares)
      .set({ role: "view" })
      .where(
        and(
          eq(chatThreadShares.threadId, threadId),
          eq(chatThreadShares.userId, ids.userA2),
        ),
      );
    expect(await edit(ids.userA2)).toMatchObject(
      refusal(403, CHAT_THREAD_SHARE_REFUSAL_CODE.viewOnly),
    );
    await testDb
      .delete(chatThreadShares)
      .where(
        and(
          eq(chatThreadShares.threadId, threadId),
          eq(chatThreadShares.userId, ids.userA2),
        ),
      );
    expect(await edit(ids.userA2)).toMatchObject({
      rejection: { code: 404 },
      status: "rejected",
    });

    expect(await rewritesOf(threadId)).toEqual([]);
    expect(
      (await storedOf(threadId)).map(({ role, userId }) => [role, userId]),
    ).toEqual([
      ["user", ids.userA1],
      ["assistant", ids.userA1],
    ]);
  });

  test("a rewrite waits for other people's queued messages, and regenerates once the queue holds only the editor's", async () => {
    const { question, threadId } = await sharedQuestion();
    const queued = toSafeId<"chatMessage">(Bun.randomUUIDv7());
    await testDb.insert(chatQueuedMessages).values({
      id: queued,
      organizationId: ids.orgA,
      userId: ids.userA2,
      workspaceId: ids.wsA2,
      threadId,
      position: 1,
      request: {},
    });
    const regenerate = async () =>
      await rewriteAs({
        intent: "regenerate",
        messageId: question.id,
        text: "Jak dlouho běží lhůta?",
        threadId,
        userId: ids.userA1,
        workspaceIds: [ids.wsA1, ids.wsA2],
      });
    expect(await regenerate()).toEqual({
      rejection: {
        code: 409,
        response: expect.objectContaining({
          code: CHAT_THREAD_SHARE_REFUSAL_CODE.rewriteWhileQueued,
        }),
      },
      status: "rejected",
    });
    expect(await rewritesOf(threadId)).toEqual([]);

    await testDb
      .delete(chatQueuedMessages)
      .where(eq(chatQueuedMessages.id, queued));
    expect(await regenerate()).toEqual({ status: "streamed" });
    expect(
      (await rewritesOf(threadId)).map(({ editorUserId, fate, kind }) => [
        editorUserId,
        fate,
        kind,
      ]),
    ).toEqual([
      [ids.userA1, "replaced", "regenerate"],
      [ids.userA1, "removed", "regenerate"],
    ]);
  });

  test("a thread that keeps rewrites keeps every later one once no one shares it, and its data scope keeps the matters the kept answers drew on", async () => {
    const { question, threadId } = await sharedQuestion();
    expect(
      await rewriteAs({
        intent: "edit",
        messageId: question.id,
        text: "Jak dlouho běží promlčecí lhůta?",
        threadId,
        userId: ids.userA2,
        workspaceIds: [ids.wsA2],
      }),
    ).toEqual({ status: "streamed" });
    // Nobody shares it any more, and the answer the next rewrite removes is
    // the only message that names one of its matters.
    await testDb
      .delete(chatThreadShares)
      .where(eq(chatThreadShares.threadId, threadId));
    await testDb
      .update(chatThreads)
      .set({ dataWorkspaceIds: [ids.wsA2, ids.wsA1] })
      .where(eq(chatThreads.id, threadId));
    await storeAnswerMatter({
      messageId:
        (await storedOf(threadId)).at(-1)?.id ?? panic("No answer stored"),
      testDb,
      workspaceId: ids.wsA1,
    });

    expect(
      await rewriteAs({
        intent: "regenerate",
        messageId: question.id,
        text: "Jak dlouho běží promlčecí lhůta?",
        threadId,
        userId: ids.userA1,
        workspaceIds: [ids.wsA1, ids.wsA2],
      }),
    ).toEqual({ status: "streamed" });
    expect(
      (await rewritesOf(threadId))
        .map(
          ({ editorUserId, fate, kind }) =>
            `${fate} ${kind} ${editorUserId ?? "no editor"}`,
        )
        .toSorted(),
    ).toEqual(
      [
        `replaced edit ${ids.userA2}`,
        `removed edit ${ids.userA2}`,
        `replaced regenerate ${ids.userA1}`,
        `removed regenerate ${ids.userA1}`,
      ].toSorted(),
    );
    const [scope] = await testDb
      .select({ dataWorkspaceIds: chatThreads.dataWorkspaceIds })
      .from(chatThreads)
      .where(eq(chatThreads.id, threadId));
    expect(scope?.dataWorkspaceIds).toEqual(
      expect.arrayContaining([ids.wsA2, ids.wsA1]),
    );
  });
});
