import { Result } from "better-result";
import { afterAll, describe, expect, test } from "bun:test";
import { asc, eq, inArray } from "drizzle-orm";

import { CHAT_SEND_MODE } from "@stll/anonymize-chat";
import { CHAT_HISTORY_CHANGED_ERROR_CODE } from "@stll/api-contract";
import { CHAT_QUEUE_HOLD_REASON } from "@stll/api-contract/chat-queue";
import {
  CHAT_CLOUD_RUN_TARGET,
  chatCloudRunTarget,
  type ChatLocalRunTarget,
  type ChatRunTarget,
} from "@stll/api-contract/chat-run-target";
import {
  CHAT_MESSAGE_REWRITE_KIND,
  CHAT_THREAD_CONTEXT_MODE,
} from "@stll/api-contract/chat-thread-shares";
import {
  CHAT_RUN_MODE,
  type ChatRunMode,
} from "@stll/api-contract/chat-turn-request";
import { createTestState } from "@stll/test-state";

import type { SafeDb, ScopedDb } from "@/api/db/safe-db";
import {
  chatMessages,
  chatQueuedMessages,
  chatThreads,
  chatThreadShares,
  chatTurns,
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
  SERVER_STARTED_TURN_PLACE_CHANGED_CODE,
} from "@/api/handlers/chat/chat-message-persistence";
import { createChatTurnAcceptance } from "@/api/handlers/chat/chat-turn-persistence";
import {
  EMPTY_CHAT_HISTORY_SNAPSHOT,
  resolveTruncationTarget,
} from "@/api/handlers/chat/history-window";
import { enqueueChatMessageOnTx } from "@/api/handlers/chat/queue/chat-queue-store";
import { toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { storedChatRunTarget, turnRunTarget } from "@/api/lib/chat/run-target";
import { holdChatQueueOnTx } from "@/api/lib/db/chat-queue-gate";
import { createApprovalHarness } from "@/api/tests/helpers/chat-approval-harness";
import type { ChatHarness } from "@/api/tests/helpers/chat-approval-harness";
import { installScriptedProvider } from "@/api/tests/helpers/chat-scripted-provider";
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
  ] satisfies {
    name: string;
    initialThread: ChatRunTarget;
    movedThread: ChatRunTarget;
    sendRunTarget: ChatRunTarget | undefined;
    sendRunMode: ChatRunMode | undefined;
    sourceKind: "queue" | "member";
    expectedAccepted: boolean;
  }[])(
    "$name",
    async ({
      initialThread,
      movedThread,
      sendRunTarget,
      sendRunMode,
      sourceKind,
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
        return;
      }

      // Member moves the chat before acceptance acquires the thread lock.
      await testDb
        .update(chatThreads)
        .set(storedChatRunTarget(movedThread))
        .where(eq(chatThreads.id, threadId));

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
          threadId,
          userId: ids.userA1,
          userMessageId: messageId,
          workspaceId: null,
        }),
        userId: ids.userA1,
        workspaceId: null,
      });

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
            "code" in accepted.error ? accepted.error.code : undefined,
          ).toBe(SERVER_STARTED_TURN_PLACE_CHANGED_CODE);
        }
        expect(remainingQueued.map(({ id }) => id)).toEqual([messageId]);
        expect(await storedThread(threadId)).toEqual([]);
        expect(await turnsOf(threadId)).toEqual([]);
      }
    },
  );

  test("direct member send with a queued message's id while held removes the queued row in the same transaction", async () => {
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
    const enqueueId = async (id: SafeId<"chatMessage">) => {
      const queued = await safeDb(
        async (tx) =>
          await enqueueChatMessageOnTx({
            id,
            send: {
              sendMode: CHAT_SEND_MODE.rawOverride,
              message: {
                id,
                role: "user",
                parts: [{ type: "text", content: "queued" }],
              },
            },
            senderUserId: ids.userA1,
            threadId,
            tx,
            uploadedFileIds: [],
          }),
      );
      expect(queued.isOk() && queued.value.type === "queued").toBe(true);
    };
    await enqueueId(firstId);
    await enqueueId(secondId);
    const held = await safeDb(async (tx) => {
      await holdChatQueueOnTx({
        hold: { reason: CHAT_QUEUE_HOLD_REASON.member },
        threadId,
        tx,
      });
    });
    expect(held.isOk()).toBe(true);

    const accepted = await persistAcceptedMessageWithClaim({
      flushSearchRepairs: async () => await Promise.resolve(undefined),
      persistencePlan: {
        message: toPersistableChatMessage({
          id: firstId,
          parts: [{ content: "direct send same id", type: "text" }],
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
    expect(accepted.isOk()).toBe(true);
    expect((await storedThread(threadId)).map(({ id }) => id)).toEqual([
      firstId,
    ]);
    const remainingQueued = await testDb
      .select({
        id: chatQueuedMessages.id,
        position: chatQueuedMessages.position,
      })
      .from(chatQueuedMessages)
      .where(eq(chatQueuedMessages.threadId, threadId))
      .orderBy(asc(chatQueuedMessages.position));
    expect(remainingQueued).toEqual([{ id: secondId, position: 1 }]);
  });
});
