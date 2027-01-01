import { panic, Result } from "better-result";
import { afterAll, describe, expect, test } from "bun:test";
import { asc, eq, inArray, sql } from "drizzle-orm";

import { CHAT_SEND_MODE } from "@stll/anonymize-chat";
import { CHAT_HISTORY_CHANGED_ERROR_CODE } from "@stll/api-contract";
import {
  CHAT_QUEUE_ERROR_CODE,
  CHAT_QUEUE_HOLD_REASON,
  CHAT_SEND_QUEUES_INSTEAD_CODE,
} from "@stll/api-contract/chat-queue";
import {
  CHAT_CLOUD_RUN_TARGET,
  chatCloudRunTarget,
  type ChatLocalRunApprovalCeiling,
  type ChatLocalRunTarget,
  type ChatRunTarget,
} from "@stll/api-contract/chat-run-target";
import {
  CHAT_MESSAGE_REWRITE_KIND,
  CHAT_THREAD_CONTEXT_MODE,
  CHAT_THREAD_SHARE_REFUSAL_CODE,
} from "@stll/api-contract/chat-thread-shares";
import {
  CHAT_RUN_MODE,
  type ChatRunMode,
} from "@stll/api-contract/chat-turn-request";
import { createTestState } from "@stll/test-state";

import type { SafeDb, ScopedDb } from "@/api/db/safe-db";
import {
  chatKeptQueuedMessages,
  chatMessages,
  chatQueuedMessages,
  chatQueueHolds,
  chatThreads,
  chatThreadShares,
  chatTurns,
  entityDeletionCleanupRequests,
  organizationSettings,
  userFiles,
} from "@/api/db/schema";
import { createScopedDb } from "@/api/db/scoped";
import { env } from "@/api/env";
import {
  toPersistableChatMessage,
  toPersistedChatMessageContentV3,
} from "@/api/handlers/chat/chat-message-parts";
import {
  CHAT_MEMBER_MESSAGE_PLACEMENT,
  persistAcceptedMessageWithClaim,
  ServerStartedTurnPlaceChangedError,
} from "@/api/handlers/chat/chat-message-persistence";
import { createChatTurnAcceptance } from "@/api/handlers/chat/chat-turn-persistence";
import {
  EMPTY_CHAT_HISTORY_SNAPSHOT,
  resolveTruncationTarget,
} from "@/api/handlers/chat/history-window";
import { enqueueChatMessageOnTx } from "@/api/handlers/chat/queue/chat-queue-store";
import enqueueChatMessage from "@/api/handlers/chat/queue/enqueue";
import { unwrapStatus } from "@/api/http/status";
import { toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { storedChatRunTarget, turnRunTarget } from "@/api/lib/chat/run-target";
import { holdChatQueueOnTx } from "@/api/lib/db/chat-queue-gate";
import { createApprovalHarness } from "@/api/tests/helpers/chat-approval-harness";
import type { ChatHarness } from "@/api/tests/helpers/chat-approval-harness";
import { installScriptedProvider } from "@/api/tests/helpers/chat-scripted-provider";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { driverScopedDb } from "@/api/tests/helpers/test-transaction";
import { toSafeDbMock } from "@/api/tests/scoped-db-mock";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

const testState = createTestState({ file: import.meta.path, config: env });

// A send plans its turn on the history it read: the model's context, and for a
// replay the rows it deletes. Another turn can run to its end between that
// read and the send's claim. The claim must then refuse the stale plan rather
// than answer without the turn that won, or delete and replay around it.

let testDb: TestDatabase;
let ids: TestIds;
let safeDb: SafeDb;
let scopedDb: ScopedDb;
const seededThreadIds: SafeId<"chatThread">[] = [];

testState.beforeAll(async () => {
  const fixture = await getRlsFixture();
  testDb = fixture.testDb;
  ids = fixture.ids;
  scopedDb = driverScopedDb(
    createScopedDb(testDb, [ids.wsA1, ids.wsA2], ids.orgA, ids.userA1),
  );
  safeDb = toSafeDbMock(scopedDb);
});

afterAll(async () => {
  if (seededThreadIds.length > 0) {
    await testDb
      .delete(chatThreads)
      .where(inArray(chatThreads.id, seededThreadIds));
  }
  await releaseRlsFixture();
});

const newThreadId = (): SafeId<"chatThread"> => {
  const threadId = toSafeId<"chatThread">(Bun.randomUUIDv7());
  seededThreadIds.push(threadId);
  return threadId;
};

const storedThread = async (threadId: SafeId<"chatThread">) =>
  await testDb
    .select({ id: chatMessages.id, role: chatMessages.role })
    .from(chatMessages)
    .where(eq(chatMessages.threadId, threadId))
    .orderBy(asc(chatMessages.createdAt), asc(chatMessages.id));

const turnsOf = async (threadId: SafeId<"chatThread">) =>
  await testDb
    .select({
      status: chatTurns.status,
      userMessageId: chatTurns.userMessageId,
    })
    .from(chatTurns)
    .where(eq(chatTurns.threadId, threadId));

const sendText = ({
  harness,
  messageId,
  text,
  threadId,
}: {
  harness: ChatHarness;
  messageId: SafeId<"chatMessage">;
  text: string;
  threadId: SafeId<"chatThread">;
}) =>
  harness.sendContext({
    message: {
      id: messageId,
      parts: [{ content: text, type: "text" }],
      role: "user",
    },
    runId: `run-${Bun.randomUUIDv7()}`,
    threadId,
  });

describe("a send whose thread changed between its read and its claim", () => {
  test("is refused, and its retry answers after the turn that won", async () => {
    const harness = createApprovalHarness({
      model: installScriptedProvider({ testState }),
      ids,
      safeDb,
      scopedDb,
      testDb,
    });
    const threadId = newThreadId();
    try {
      harness.script(threadId, [
        { finishReason: "stop", text: "First answer.", type: "text" },
      ]);
      expect(
        await harness.send(
          sendText({
            harness,
            messageId: toSafeId<"chatMessage">(Bun.randomUUIDv7()),
            text: "First question",
            threadId,
          }),
        ),
      ).toEqual({ status: "streamed" });

      const winningMessageId = toSafeId<"chatMessage">(Bun.randomUUIDv7());
      const racedMessageId = toSafeId<"chatMessage">(Bun.randomUUIDv7());
      let raceRan = false;
      harness.raceNextAcceptance(async () => {
        harness.script(threadId, [
          { finishReason: "stop", text: "Winning answer.", type: "text" },
        ]);
        expect(
          await harness.send(
            sendText({
              harness,
              messageId: winningMessageId,
              text: "Winning question",
              threadId,
            }),
          ),
        ).toEqual({ status: "streamed" });
        raceRan = true;
      });
      const refused = await harness.send(
        sendText({
          harness,
          messageId: racedMessageId,
          text: "Raced question",
          threadId,
        }),
      );

      // The fixture must reach the fault: the other turn settled in between.
      expect(raceRan).toBe(true);
      expect(refused).toEqual({
        rejection: {
          code: 409,
          response: {
            code: CHAT_HISTORY_CHANGED_ERROR_CODE,
            message:
              "The chat changed while this message was being sent; send it again",
          },
        },
        status: "rejected",
      });
      const afterRefusal = await storedThread(threadId);
      expect(afterRefusal.map(({ role }) => role)).toEqual([
        "user",
        "assistant",
        "user",
        "assistant",
      ]);
      expect(afterRefusal.map(({ id }) => id)).not.toContain(racedMessageId);
      expect(
        (await turnsOf(threadId)).map(({ userMessageId }) => userMessageId),
      ).not.toContain(racedMessageId);

      harness.script(threadId, [
        { finishReason: "stop", text: "Raced answer.", type: "text" },
      ]);
      expect(
        await harness.send(
          sendText({
            harness,
            messageId: racedMessageId,
            text: "Raced question",
            threadId,
          }),
        ),
      ).toEqual({ status: "streamed" });

      // The accepted retry hands the model the thread as it is now.
      const prompt = harness.promptsOf(threadId).at(-1) ?? [];
      const position = (text: string) =>
        prompt.findIndex((message) => message.includes(text));
      expect(position("Winning question")).toBeGreaterThan(-1);
      expect(position("Winning answer.")).toBeGreaterThan(
        position("Winning question"),
      );
      expect(position("Raced question")).toBeGreaterThan(
        position("Winning answer."),
      );
      expect((await storedThread(threadId)).map(({ role }) => role)).toEqual([
        "user",
        "assistant",
        "user",
        "assistant",
        "user",
        "assistant",
      ]);
    } finally {
      await harness.close();
    }
  });
});

describe("a regeneration of the latest user turn", () => {
  test.each([
    ["no turn settles in between", "none"],
    ["a newer turn settles in between", "turn"],
    ["the thread is first shared in between", "share"],
  ] as const)("claims its plan when %s", async (_name, between) => {
    const threadId = newThreadId();
    await testDb.insert(chatThreads).values({
      id: threadId,
      organizationId: ids.orgA,
      title: "Acceptance race test",
      userId: ids.userA1,
      workspaceId: null,
    });
    const messageId = () => toSafeId<"chatMessage">(Bun.randomUUIDv7());
    const regenerated = messageId();
    const staleAnswer = messageId();
    const newerQuestion = messageId();
    const newerAnswer = messageId();
    const insertMessage = async ({
      id,
      offset,
      role,
    }: {
      id: SafeId<"chatMessage">;
      offset: number;
      role: "assistant" | "user";
    }) => {
      await testDb.insert(chatMessages).values({
        content: toPersistedChatMessageContentV3({
          data: [{ content: `message ${offset}`, type: "text" }],
        }),
        createdAt: new Date(Date.parse("2026-08-03T12:00:00.000Z") + offset),
        id,
        role,
        threadId,
        userId: ids.userA1,
        workspaceId: null,
      });
    };
    await insertMessage({ id: regenerated, offset: 0, role: "user" });
    await insertMessage({ id: staleAnswer, offset: 1, role: "assistant" });

    // The regeneration's read: its target is the latest user turn.
    const target = await resolveTruncationTarget({
      safeDb,
      targetMessageId: regenerated,
      threadId,
    });
    if (Result.isError(target) || target.value === null) {
      throw new Error("seed precondition failed: the target resolves");
    }
    expect(target.value.hasLaterUserMessage).toBe(false);
    expect(target.value.deleteMessageIdsBeforeLatest).toEqual([staleAnswer]);

    if (between === "turn") {
      await insertMessage({ id: newerQuestion, offset: 2, role: "user" });
      await insertMessage({ id: newerAnswer, offset: 3, role: "assistant" });
    }
    // The plan was made in a private thread, with its owner's personal
    // context; once the thread is shared that plan may no longer run.
    if (between === "share") {
      await testDb.insert(chatThreadShares).values({
        invitedByUserId: ids.userA1,
        organizationId: ids.orgA,
        role: "view",
        targetKind: "member",
        threadId,
        userId: ids.userA2,
      });
    }

    const accepted = await persistAcceptedMessageWithClaim({
      deleteMessageIds: target.value.deleteMessageIdsBeforeLatest,
      flushSearchRepairs: async () => await Promise.resolve(undefined),
      persistencePlan: {
        message: toPersistableChatMessage({
          id: regenerated,
          parts: [{ content: "message 0", type: "text" }],
          role: "user",
        }),
        messageId: regenerated,
        type: "update",
      },
      placement: {
        type: CHAT_MEMBER_MESSAGE_PLACEMENT.rewrite,
        kind: CHAT_MESSAGE_REWRITE_KIND.regenerate,
      },
      plannedContextMode: CHAT_THREAD_CONTEXT_MODE.private,
      plannedOnHistory: target.value.snapshot,
      recordAuditEvent: async () => await Promise.resolve(),
      safeDb,
      threadId,
      threadSettings: {
        adoption: null,
        matters: { type: "created" },
        runTarget: { requested: undefined, resumed: false },
      },
      turnAcceptance: createChatTurnAcceptance({
        source: { type: "member" },
        organizationId: ids.orgA,
        threadId,
        userId: ids.userA1,
        userMessageId: regenerated,
        workspaceId: null,
      }),
      userId: ids.userA1,
      workspaceId: null,
    });

    expect({
      refusal: Result.isError(accepted) ? accepted.error.message : null,
      stored: (await storedThread(threadId)).map(({ id }) => id),
      turns: await turnsOf(threadId),
    }).toEqual(
      between === "none"
        ? {
            refusal: null,
            stored: [regenerated],
            turns: [{ status: "running", userMessageId: regenerated }],
          }
        : {
            refusal:
              "The chat changed while this message was being sent; send it again",
            stored:
              between === "turn"
                ? [regenerated, staleAnswer, newerQuestion, newerAnswer]
                : [regenerated, staleAnswer],
            turns: [],
          },
    );
  });
});

const LOCAL_CODEX: ChatLocalRunTarget = {
  kind: "local",
  harness: "codex",
  model: "gpt-5-codex",
  approvals: "ask",
  reasoningEffort: null,
};

const LOCAL_CODEX_FULL_AUTO: ChatLocalRunTarget = {
  ...LOCAL_CODEX,
  approvals: "full_auto",
};

const setLimit = async (limit: ChatLocalRunApprovalCeiling) => {
  await testDb
    .insert(organizationSettings)
    .values({
      id: toSafeId<"organizationSettings">(Bun.randomUUIDv7()),
      organizationId: ids.orgA,
      localRunMaxApprovalMode: limit,
    })
    .onConflictDoUpdate({
      target: organizationSettings.organizationId,
      set: { localRunMaxApprovalMode: limit },
    });
};

describe("queued message acceptance follows the chat's current place", () => {
  test.each([
    {
      name: "cloud -> local refuses queued message without named target",
      initialThread: CHAT_CLOUD_RUN_TARGET,
      movedThread: LOCAL_CODEX,
      sendRunTarget: undefined,
      sendRunMode: undefined,
      sourceKind: "queue" as const,
      expectedAccepted: false,
    },
    {
      name: "local -> cloud refuses queued message without named target",
      initialThread: LOCAL_CODEX,
      movedThread: CHAT_CLOUD_RUN_TARGET,
      sendRunTarget: undefined,
      sendRunMode: undefined,
      sourceKind: "queue" as const,
      expectedAccepted: false,
    },
    {
      name: "lowering cloud approval level refuses queued message without named target",
      initialThread: chatCloudRunTarget("full_auto"),
      movedThread: chatCloudRunTarget("ask"),
      sendRunTarget: undefined,
      sendRunMode: undefined,
      sourceKind: "queue" as const,
      expectedAccepted: false,
    },
    {
      name: "changed thread place that ends up the same (local full_auto -> cloud ask with runMode agent) still accepts",
      initialThread: LOCAL_CODEX_FULL_AUTO,
      movedThread: chatCloudRunTarget("ask"),
      sendRunTarget: undefined,
      sendRunMode: CHAT_RUN_MODE.agent,
      sourceKind: "queue" as const,
      expectedAccepted: true,
    },
    {
      name: "raising cloud approval level (not wider than chat now) still accepts",
      initialThread: chatCloudRunTarget("ask"),
      movedThread: chatCloudRunTarget("full_auto"),
      sendRunTarget: undefined,
      sendRunMode: undefined,
      sourceKind: "queue" as const,
      expectedAccepted: true,
    },
    {
      name: "queued message naming its own place is unaffected when thread moves",
      initialThread: LOCAL_CODEX,
      movedThread: CHAT_CLOUD_RUN_TARGET,
      sendRunTarget: LOCAL_CODEX,
      sendRunMode: undefined,
      sourceKind: "queue" as const,
      expectedAccepted: true,
    },
    {
      name: "member's own send from composer is unchanged when thread moves",
      initialThread: CHAT_CLOUD_RUN_TARGET,
      movedThread: LOCAL_CODEX,
      sendRunTarget: undefined,
      sendRunMode: undefined,
      sourceKind: "member" as const,
      expectedAccepted: true,
    },
    {
      name: "a member's send at its chat's level is refused as changed once the chat is lowered",
      initialThread: chatCloudRunTarget("full_auto"),
      movedThread: chatCloudRunTarget("ask"),
      sendRunTarget: undefined,
      sendRunMode: undefined,
      sourceKind: "member" as const,
      expectedAccepted: false,
    },
    {
      name: "a member's send within its chat's level is refused as changed once the chat is lowered",
      initialThread: chatCloudRunTarget("full_auto"),
      movedThread: chatCloudRunTarget("ask"),
      sendRunTarget: undefined,
      sendRunMode: CHAT_RUN_MODE.agent,
      sourceKind: "member" as const,
      expectedAccepted: false,
    },
    {
      name: "a member's send at its chat's level is accepted once the chat is raised",
      initialThread: chatCloudRunTarget("ask"),
      movedThread: chatCloudRunTarget("full_auto"),
      sendRunTarget: undefined,
      sendRunMode: undefined,
      sourceKind: "member" as const,
      expectedAccepted: true,
    },
    {
      name: "a member's send that names its level keeps it once the chat is lowered",
      initialThread: chatCloudRunTarget("full_auto"),
      movedThread: chatCloudRunTarget("ask"),
      sendRunTarget: chatCloudRunTarget("full_auto"),
      sendRunMode: undefined,
      sourceKind: "member" as const,
      expectedAccepted: true,
    },
    {
      name: "a limit lowered since the queue placed the message sends it back to be placed again",
      initialThread: LOCAL_CODEX_FULL_AUTO,
      movedThread: LOCAL_CODEX_FULL_AUTO,
      sendRunTarget: undefined,
      sendRunMode: undefined,
      sourceKind: "queue" as const,
      limitNow: "ask" as const,
      expectedAccepted: false,
    },
    {
      name: "a limit lowered since a member's send was prepared refuses it as changed",
      initialThread: LOCAL_CODEX_FULL_AUTO,
      movedThread: LOCAL_CODEX_FULL_AUTO,
      sendRunTarget: LOCAL_CODEX_FULL_AUTO,
      sendRunMode: undefined,
      sourceKind: "member" as const,
      limitNow: "auto" as const,
      expectedAccepted: false,
    },
    {
      name: "a limit lowered to no less than the turn's level accepts it",
      initialThread: LOCAL_CODEX,
      movedThread: LOCAL_CODEX,
      sendRunTarget: undefined,
      sendRunMode: undefined,
      sourceKind: "queue" as const,
      limitNow: "ask" as const,
      expectedAccepted: true,
    },
  ] satisfies {
    name: string;
    initialThread: ChatRunTarget;
    movedThread: ChatRunTarget;
    sendRunTarget: ChatRunTarget | undefined;
    sendRunMode: ChatRunMode | undefined;
    sourceKind: "queue" | "member";
    /** The organization's limit once the send is prepared; else the highest. */
    limitNow?: ChatLocalRunApprovalCeiling;
    expectedAccepted: boolean;
  }[])(
    "$name",
    async ({
      initialThread,
      movedThread,
      sendRunTarget,
      sendRunMode,
      sourceKind,
      limitNow,
      expectedAccepted,
    }) => {
      const threadId = newThreadId();
      await testDb.insert(chatThreads).values({
        id: threadId,
        organizationId: ids.orgA,
        title: "queued place acceptance",
        userId: ids.userA1,
        workspaceId: null,
        ...storedChatRunTarget(initialThread),
      });
      const messageId = toSafeId<"chatMessage">(Bun.randomUUIDv7());
      if (sourceKind === "queue") {
        const queued = await safeDb(
          async (tx) =>
            await enqueueChatMessageOnTx({
              id: messageId,
              send: {
                sendMode: CHAT_SEND_MODE.rawOverride,
                message: {
                  id: messageId,
                  role: "user",
                  parts: [{ type: "text", content: "queued text" }],
                },
                ...(sendRunTarget === undefined
                  ? {}
                  : { runTarget: sendRunTarget }),
                ...(sendRunMode === undefined ? {} : { runMode: sendRunMode }),
              },
              senderUserId: ids.userA1,
              threadId,
              tx,
              uploadedFileIds: [],
            }),
        );
        expect(queued.isOk() && queued.value.type === "queued").toBe(true);
      }

      const placed = await turnRunTarget({
        readApprovalCeiling: async () =>
          await Promise.resolve(Result.ok("full_auto" as const)),
        send: {
          ...(sendRunTarget === undefined ? {} : { runTarget: sendRunTarget }),
          ...(sendRunMode === undefined ? {} : { runMode: sendRunMode }),
        },
        thread: initialThread,
      });
      expect(placed.isOk()).toBe(true);
      if (placed.isErr()) {
        panic("turnRunTarget failed in test");
      }

      // Member moves the chat before acceptance acquires the thread lock.
      await testDb
        .update(chatThreads)
        .set(storedChatRunTarget(movedThread))
        .where(eq(chatThreads.id, threadId));
      await setLimit(limitNow ?? "full_auto");

      const accepted = await persistAcceptedMessageWithClaim({
        flushSearchRepairs: async () => await Promise.resolve(undefined),
        persistencePlan: {
          message: toPersistableChatMessage({
            id: messageId,
            parts: [{ content: "queued text", type: "text" }],
            role: "user",
          }),
          type: "insert",
        },
        placement: { type: CHAT_MEMBER_MESSAGE_PLACEMENT.append },
        plannedContextMode: CHAT_THREAD_CONTEXT_MODE.private,
        plannedOnHistory: EMPTY_CHAT_HISTORY_SNAPSHOT,
        recordAuditEvent: async () => await Promise.resolve(),
        safeDb,
        threadId,
        threadSettings: {
          adoption: null,
          matters: { type: "created" },
          runTarget: { requested: sendRunTarget, resumed: false },
        },
        turnAcceptance: createChatTurnAcceptance({
          source:
            sourceKind === "queue"
              ? {
                  type: "queue",
                  queuedMessageId: messageId,
                  revision: 0,
                  placement: placed.value,
                }
              : { type: "member" },
          organizationId: ids.orgA,
          placement: placed.value,
          threadId,
          userId: ids.userA1,
          userMessageId: messageId,
          workspaceId: null,
        }),
        userId: ids.userA1,
        workspaceId: null,
      });
      await setLimit("full_auto");

      const remainingQueued = await testDb
        .select({ id: chatQueuedMessages.id })
        .from(chatQueuedMessages)
        .where(eq(chatQueuedMessages.threadId, threadId));

      if (expectedAccepted) {
        expect(accepted.isOk()).toBe(true);
        expect(remainingQueued).toHaveLength(0);
        expect((await storedThread(threadId)).map(({ id }) => id)).toEqual([
          messageId,
        ]);
        expect(await turnsOf(threadId)).toEqual([
          { status: "running", userMessageId: messageId },
        ]);
      } else {
        expect(accepted.isErr()).toBe(true);
        if (accepted.isErr()) {
          expect(
            sourceKind === "queue"
              ? ServerStartedTurnPlaceChangedError.is(accepted.error)
              : "code" in accepted.error &&
                  accepted.error.code === CHAT_HISTORY_CHANGED_ERROR_CODE,
          ).toBe(true);
        }
        expect(remainingQueued.map(({ id }) => id)).toEqual(
          sourceKind === "queue" ? [messageId] : [],
        );
        expect(await storedThread(threadId)).toEqual([]);
        expect(await turnsOf(threadId)).toEqual([]);
      }
    },
  );

  test("a message that ended in the queue is refused when it is sent again, as when it is queued again", async () => {
    const threadId = newThreadId();
    await testDb.insert(chatThreads).values({
      id: threadId,
      organizationId: ids.orgA,
      title: "ended id sent directly",
      userId: ids.userA1,
      workspaceId: null,
      ...storedChatRunTarget(CHAT_CLOUD_RUN_TARGET),
    });
    const id = toSafeId<"chatMessage">(Bun.randomUUIDv7());
    const send = {
      sendMode: CHAT_SEND_MODE.rawOverride,
      message: {
        id,
        role: "user" as const,
        parts: [{ type: "text" as const, content: "queued text" }],
      },
    };
    await testDb.insert(chatKeptQueuedMessages).values({
      filesOnRemove: "delete",
      messageId: id,
      organizationId: ids.orgA,
      userId: ids.userA1,
      workspaceId: null,
      threadId,
      position: 1,
      request: send,
      revision: 0,
      uploadedFileIds: [],
      createdAt: sql`now()`,
      updatedAt: sql`now()`,
      endedAt: sql`now()`,
    });

    const queuedAgain = await safeDb(
      async (tx) =>
        await enqueueChatMessageOnTx({
          id,
          send,
          senderUserId: ids.userA1,
          threadId,
          tx,
          uploadedFileIds: [],
        }),
    );
    expect(queuedAgain.isOk() && queuedAgain.value).toEqual({ type: "ended" });

    const sentAgain = await persistAcceptedMessageWithClaim({
      flushSearchRepairs: async () => await Promise.resolve(undefined),
      persistencePlan: {
        message: toPersistableChatMessage({
          id,
          parts: [{ content: "queued text", type: "text" }],
          role: "user",
        }),
        type: "insert",
      },
      placement: { type: CHAT_MEMBER_MESSAGE_PLACEMENT.append },
      plannedContextMode: CHAT_THREAD_CONTEXT_MODE.private,
      plannedOnHistory: EMPTY_CHAT_HISTORY_SNAPSHOT,
      recordAuditEvent: async () => await Promise.resolve(),
      safeDb,
      threadId,
      threadSettings: {
        adoption: null,
        matters: { type: "created" },
        runTarget: { requested: undefined, resumed: false },
      },
      turnAcceptance: createChatTurnAcceptance({
        source: { type: "member" },
        organizationId: ids.orgA,
        threadId,
        userId: ids.userA1,
        userMessageId: id,
        workspaceId: null,
      }),
      userId: ids.userA1,
      workspaceId: null,
    });
    expect(sentAgain.isErr() && sentAgain.error).toMatchObject({
      status: 404,
      code: CHAT_QUEUE_ERROR_CODE.notFound,
    });
    expect(await storedThread(threadId)).toEqual([]);
    expect(await turnsOf(threadId)).toEqual([]);
  });

  test("held queue with same id refuses direct send as queued-ahead, preserves row and hold, returns existing item on enqueue, and lets another id release the hold", async () => {
    const threadId = newThreadId();
    await testDb.insert(chatThreads).values({
      id: threadId,
      organizationId: ids.orgA,
      title: "same id direct send while held",
      userId: ids.userA1,
      workspaceId: null,
      ...storedChatRunTarget(CHAT_CLOUD_RUN_TARGET),
    });
    const firstId = toSafeId<"chatMessage">(Bun.randomUUIDv7());
    const secondId = toSafeId<"chatMessage">(Bun.randomUUIDv7());
    const otherId = toSafeId<"chatMessage">(Bun.randomUUIDv7());
    const fileId = toSafeId<"userFile">(Bun.randomUUIDv7());
    const firstSend = {
      sendMode: CHAT_SEND_MODE.rawOverride,
      message: {
        id: firstId,
        role: "user" as const,
        parts: [{ type: "text" as const, content: "original queued text" }],
      },
    };
    const queuedFirst = await safeDb(
      async (tx) =>
        await enqueueChatMessageOnTx({
          id: firstId,
          send: firstSend,
          senderUserId: ids.userA1,
          threadId,
          tx,
          uploadedFileIds: [fileId],
        }),
    );
    expect(queuedFirst.isOk() && queuedFirst.value.type === "queued").toBe(
      true,
    );
    const queuedSecond = await safeDb(
      async (tx) =>
        await enqueueChatMessageOnTx({
          id: secondId,
          send: {
            sendMode: CHAT_SEND_MODE.rawOverride,
            message: {
              id: secondId,
              role: "user",
              parts: [{ type: "text", content: "second queued text" }],
            },
          },
          senderUserId: ids.userA1,
          threadId,
          tx,
          uploadedFileIds: [],
        }),
    );
    expect(queuedSecond.isOk() && queuedSecond.value.type === "queued").toBe(
      true,
    );
    const held = await safeDb(async (tx) => {
      await holdChatQueueOnTx({
        hold: { reason: CHAT_QUEUE_HOLD_REASON.member },
        threadId,
        tx,
      });
    });
    expect(held.isOk()).toBe(true);

    const refused = await persistAcceptedMessageWithClaim({
      flushSearchRepairs: async () => await Promise.resolve(undefined),
      persistencePlan: {
        message: toPersistableChatMessage({
          id: firstId,
          parts: [{ content: "different direct text", type: "text" }],
          role: "user",
        }),
        type: "insert",
      },
      placement: { type: CHAT_MEMBER_MESSAGE_PLACEMENT.append },
      plannedContextMode: CHAT_THREAD_CONTEXT_MODE.private,
      plannedOnHistory: EMPTY_CHAT_HISTORY_SNAPSHOT,
      recordAuditEvent: async () => await Promise.resolve(),
      safeDb,
      threadId,
      threadSettings: {
        adoption: null,
        matters: { type: "created" },
        runTarget: { requested: undefined, resumed: false },
      },
      turnAcceptance: createChatTurnAcceptance({
        source: { type: "member" },
        organizationId: ids.orgA,
        threadId,
        userId: ids.userA1,
        userMessageId: firstId,
        workspaceId: null,
      }),
      userId: ids.userA1,
      workspaceId: null,
    });
    expect(refused.isErr()).toBe(true);
    if (refused.isErr()) {
      expect("code" in refused.error ? refused.error.code : undefined).toBe(
        CHAT_SEND_QUEUES_INSTEAD_CODE.queuedAhead,
      );
    }
    expect(await storedThread(threadId)).toEqual([]);
    expect(await turnsOf(threadId)).toEqual([]);
    const queuedRows = await testDb
      .select({
        id: chatQueuedMessages.id,
        position: chatQueuedMessages.position,
        revision: chatQueuedMessages.revision,
        request: chatQueuedMessages.request,
        uploadedFileIds: chatQueuedMessages.uploadedFileIds,
      })
      .from(chatQueuedMessages)
      .where(eq(chatQueuedMessages.threadId, threadId))
      .orderBy(asc(chatQueuedMessages.position));
    expect(queuedRows).toEqual([
      {
        id: firstId,
        position: 1,
        revision: 0,
        request: firstSend,
        uploadedFileIds: [fileId],
      },
      {
        id: secondId,
        position: 2,
        revision: 0,
        request: {
          sendMode: CHAT_SEND_MODE.rawOverride,
          message: {
            id: secondId,
            role: "user",
            parts: [{ type: "text", content: "second queued text" }],
          },
        },
        uploadedFileIds: [],
      },
    ]);
    const holdRows = await testDb
      .select({ reason: chatQueueHolds.reason })
      .from(chatQueueHolds)
      .where(eq(chatQueueHolds.threadId, threadId));
    expect(holdRows).toEqual([{ reason: CHAT_QUEUE_HOLD_REASON.member }]);

    // Queueing the same message id returns the waiting item unchanged.
    const requeued = await safeDb(
      async (tx) =>
        await enqueueChatMessageOnTx({
          id: firstId,
          send: {
            sendMode: CHAT_SEND_MODE.rawOverride,
            message: {
              id: firstId,
              role: "user",
              parts: [{ type: "text", content: "different direct text" }],
            },
          },
          senderUserId: ids.userA1,
          threadId,
          tx,
          uploadedFileIds: [],
        }),
    );
    expect(requeued.isOk()).toBe(true);
    if (requeued.isOk()) {
      expect(requeued.value.type).toBe("already-queued");
      if (requeued.value.type === "already-queued") {
        expect(requeued.value.item.id).toBe(firstId);
        expect(requeued.value.item.preview).toBe("original queued text");
        expect(requeued.value.item.position).toBe(1);
        expect(requeued.value.item.revision).toBe(0);
      }
    }

    // A direct send with a different id still releases the hold and is admitted.
    const admitted = await persistAcceptedMessageWithClaim({
      flushSearchRepairs: async () => await Promise.resolve(undefined),
      persistencePlan: {
        message: toPersistableChatMessage({
          id: otherId,
          parts: [{ content: "fresh direct send", type: "text" }],
          role: "user",
        }),
        type: "insert",
      },
      placement: { type: CHAT_MEMBER_MESSAGE_PLACEMENT.append },
      plannedContextMode: CHAT_THREAD_CONTEXT_MODE.private,
      plannedOnHistory: EMPTY_CHAT_HISTORY_SNAPSHOT,
      recordAuditEvent: async () => await Promise.resolve(),
      safeDb,
      threadId,
      threadSettings: {
        adoption: null,
        matters: { type: "created" },
        runTarget: { requested: undefined, resumed: false },
      },
      turnAcceptance: createChatTurnAcceptance({
        source: { type: "member" },
        organizationId: ids.orgA,
        threadId,
        userId: ids.userA1,
        userMessageId: otherId,
        workspaceId: null,
      }),
      userId: ids.userA1,
      workspaceId: null,
    });
    expect(admitted.isOk()).toBe(true);
    expect((await storedThread(threadId)).map(({ id }) => id)).toEqual([
      otherId,
    ]);
    expect(
      await testDb
        .select({ reason: chatQueueHolds.reason })
        .from(chatQueueHolds)
        .where(eq(chatQueueHolds.threadId, threadId)),
    ).toEqual([]);
  });

  test("real send path calls onPlaceChanged once and answers queued_message_not_due when chat moves before acceptance; member send never calls it", async () => {
    const harness = createApprovalHarness({
      model: installScriptedProvider({ testState }),
      ids,
      safeDb,
      scopedDb,
      testDb,
    });
    const threadId = newThreadId();
    try {
      harness.script(threadId, [
        { finishReason: "stop", text: "Seeded answer.", type: "text" },
      ]);
      expect(
        await harness.send(
          sendText({
            harness,
            messageId: toSafeId<"chatMessage">(Bun.randomUUIDv7()),
            text: "Seed question",
            threadId,
          }),
        ),
      ).toEqual({ status: "streamed" });

      const queuedId = toSafeId<"chatMessage">(Bun.randomUUIDv7());
      const queued = await safeDb(
        async (tx) =>
          await enqueueChatMessageOnTx({
            id: queuedId,
            send: {
              sendMode: CHAT_SEND_MODE.rawOverride,
              message: {
                id: queuedId,
                role: "user",
                parts: [{ type: "text", content: "Queued question" }],
              },
            },
            senderUserId: ids.userA1,
            threadId,
            tx,
            uploadedFileIds: [],
          }),
      );
      expect(queued.isOk() && queued.value.type === "queued").toBe(true);

      const placed = await turnRunTarget({
        readApprovalCeiling: async () =>
          await Promise.resolve(Result.ok("full_auto" as const)),
        send: {},
        thread: CHAT_CLOUD_RUN_TARGET,
      });
      expect(placed.isOk()).toBe(true);
      if (placed.isErr()) {
        panic("turnRunTarget failed in test");
      }

      let placeChangedCalls = 0;
      harness.raceNextAcceptance(async () => {
        await testDb
          .update(chatThreads)
          .set(storedChatRunTarget(LOCAL_CODEX))
          .where(eq(chatThreads.id, threadId));
      });
      const baseCtx = sendText({
        harness,
        messageId: queuedId,
        text: "Queued question",
        threadId,
      });
      Object.assign(baseCtx.session, {
        serverStartedTurn: {
          type: "queue" as const,
          queuedMessageId: queuedId,
          revision: 0,
          placement: placed.value,
          onPlaceChanged: () => {
            placeChangedCalls += 1;
          },
        },
      });
      const refused = await harness.send(baseCtx);
      expect(placeChangedCalls).toBe(1);
      expect(refused).toMatchObject({
        status: "rejected",
        rejection: {
          code: 409,
          response: { code: CHAT_QUEUE_ERROR_CODE.notDue },
        },
      });
      expect(
        await testDb
          .select({ id: chatQueuedMessages.id })
          .from(chatQueuedMessages)
          .where(eq(chatQueuedMessages.threadId, threadId)),
      ).toEqual([{ id: queuedId }]);

      // Reset thread to cloud and remove queued row, then run a member send
      // while the thread moves to local: it streams and never calls onPlaceChanged.
      await testDb
        .update(chatThreads)
        .set(storedChatRunTarget(CHAT_CLOUD_RUN_TARGET))
        .where(eq(chatThreads.id, threadId));
      await testDb
        .delete(chatQueuedMessages)
        .where(eq(chatQueuedMessages.threadId, threadId));
      harness.script(threadId, [
        { finishReason: "stop", text: "Member answer.", type: "text" },
      ]);
      harness.raceNextAcceptance(async () => {
        await testDb
          .update(chatThreads)
          .set(storedChatRunTarget(LOCAL_CODEX))
          .where(eq(chatThreads.id, threadId));
      });
      const memberSent = await harness.send(
        sendText({
          harness,
          messageId: toSafeId<"chatMessage">(Bun.randomUUIDv7()),
          text: "Direct member question",
          threadId,
        }),
      );
      expect(memberSent).toEqual({ status: "streamed" });
      expect(placeChangedCalls).toBe(1);

      // A send that names no level is not taken above the one its chat was
      // lowered to meanwhile, and goes through when it is sent again.
      const storeLevel = async (level: "ask" | "full_auto") => {
        await testDb
          .update(chatThreads)
          .set(storedChatRunTarget(chatCloudRunTarget(level)))
          .where(eq(chatThreads.id, threadId));
      };
      await setLimit("full_auto");
      await storeLevel("full_auto");
      const loweredId = toSafeId<"chatMessage">(Bun.randomUUIDv7());
      const sendLowered = async () =>
        await harness.send(
          sendText({
            harness,
            messageId: loweredId,
            text: "Question of a lowered chat",
            threadId,
          }),
        );
      const levelsOfTurn = async () =>
        await testDb
          .select({ level: chatTurns.placedApprovals })
          .from(chatTurns)
          .where(eq(chatTurns.userMessageId, loweredId));
      harness.raceNextAcceptance(async () => {
        await storeLevel("ask");
      });
      expect(await sendLowered()).toMatchObject({
        status: "rejected",
        rejection: {
          code: 409,
          response: { code: CHAT_HISTORY_CHANGED_ERROR_CODE },
        },
      });
      expect(await levelsOfTurn()).toEqual([]);
      harness.script(threadId, [
        { finishReason: "stop", text: "Lowered answer.", type: "text" },
      ]);
      expect(await sendLowered()).toEqual({ status: "streamed" });
      expect(await levelsOfTurn()).toEqual([{ level: "ask" }]);
    } finally {
      await harness.close();
    }
  });

  test("shared chat: enqueueing under another member's waiting message id is refused with notQueuedMessageSender and leaves their row unchanged", async () => {
    const threadId = newThreadId();
    await testDb.insert(chatThreads).values({
      id: threadId,
      organizationId: ids.orgA,
      title: "shared queue id collision",
      userId: ids.userA1,
      workspaceId: null,
      ...storedChatRunTarget(CHAT_CLOUD_RUN_TARGET),
    });
    await testDb.insert(chatThreadShares).values({
      invitedByUserId: ids.userA1,
      organizationId: ids.orgA,
      role: "cowork",
      targetKind: "member",
      threadId,
      userId: ids.userA2,
    });
    const safeDbB = toSafeDbMock(
      driverScopedDb(
        createScopedDb(testDb, [ids.wsA1, ids.wsA2], ids.orgA, ids.userA2),
      ),
    );
    const sharedId = toSafeId<"chatMessage">(Bun.randomUUIDv7());
    const memberBSend = {
      sendMode: CHAT_SEND_MODE.rawOverride,
      message: {
        id: sharedId,
        role: "user" as const,
        parts: [{ type: "text" as const, content: "member B waiting text" }],
      },
    };
    const queuedByB = await safeDbB(
      async (tx) =>
        await enqueueChatMessageOnTx({
          id: sharedId,
          send: memberBSend,
          senderUserId: ids.userA2,
          threadId,
          tx,
          uploadedFileIds: [],
        }),
    );
    expect(queuedByB.isOk() && queuedByB.value.type === "queued").toBe(true);

    // Member A tries to queue under member B's waiting message id with an
    // inline file via the route handler: refused, and the uploaded file is removed.
    const fakeS3 = startFakeS3();
    try {
      const answer = await enqueueChatMessage.handler(
        createTestHandlerContext({
          audit: async () => await Promise.resolve(),
          body: {
            send: {
              sendMode: CHAT_SEND_MODE.rawOverride,
              message: {
                id: sharedId,
                role: "user",
                parts: [
                  { type: "text", content: "member A colliding text" },
                  {
                    type: "document",
                    source: {
                      type: "data",
                      value: `data:text/plain;base64,${Buffer.from("colliding attachment").toString("base64")}`,
                      mimeType: "text/plain",
                    },
                    metadata: { filename: "note.txt" },
                  },
                ],
              },
            },
          },
          params: { threadId },
          safeDb,
          scopedDb,
          session: { activeOrganizationId: ids.orgA },
          user: { id: ids.userA1, email: "a1@example.test" },
        }),
      );
      const unwrapped = unwrapStatus(answer);
      expect(unwrapped.code).toBe(403);
      expect(unwrapped.value).toMatchObject({
        code: CHAT_THREAD_SHARE_REFUSAL_CODE.notQueuedMessageSender,
      });
      expect(JSON.stringify(unwrapped.value)).not.toContain(
        "member B waiting text",
      );
      expect(unwrapped.value).not.toHaveProperty("item");
      expect(
        await testDb
          .select({ id: userFiles.id })
          .from(userFiles)
          .where(eq(userFiles.threadId, threadId)),
      ).toEqual([]);
      const uploadedKeys = fakeS3.requests
        .filter((request) => request.method === "PUT")
        .map((request) => request.key);
      expect(uploadedKeys.length).toBeGreaterThan(0);
      const cleanupRows = await testDb
        .select({ s3Keys: entityDeletionCleanupRequests.s3Keys })
        .from(entityDeletionCleanupRequests)
        .where(eq(entityDeletionCleanupRequests.organizationId, ids.orgA));
      expect(cleanupRows.flatMap((row) => row.s3Keys)).toEqual(
        expect.arrayContaining(uploadedKeys),
      );
    } finally {
      fakeS3.stop();
    }

    const rows = await testDb
      .select({
        id: chatQueuedMessages.id,
        userId: chatQueuedMessages.userId,
        position: chatQueuedMessages.position,
        revision: chatQueuedMessages.revision,
        request: chatQueuedMessages.request,
      })
      .from(chatQueuedMessages)
      .where(eq(chatQueuedMessages.threadId, threadId));
    expect(rows).toEqual([
      {
        id: sharedId,
        userId: ids.userA2,
        position: 1,
        revision: 0,
        request: memberBSend,
      },
    ]);
  });
});
