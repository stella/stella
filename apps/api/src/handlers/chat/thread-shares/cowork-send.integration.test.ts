import { panic } from "better-result";
import { afterAll, describe, expect, test } from "bun:test";
import { and, asc, eq, inArray } from "drizzle-orm";

import { CHAT_TURN_INTENT } from "@stll/api-contract/chat";
import { CHAT_THREAD_SHARE_REFUSAL_CODE } from "@stll/api-contract/chat-thread-shares";
import { createTestState } from "@stll/test-state";

import type { SafeDb, ScopedDb } from "@/api/db/safe-db";
import {
  chatMessages,
  chatThreads,
  chatThreadShares,
  chatTurns,
} from "@/api/db/schema";
import { createSafeDb, createScopedDb } from "@/api/db/scoped";
import { env } from "@/api/env";
import { toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  APPROVAL_TOOL_NAME,
  approvalToolArguments,
  createApprovalHarness,
  pendingApprovalCallOf,
} from "@/api/tests/helpers/chat-approval-harness";
import type { ChatHarness } from "@/api/tests/helpers/chat-approval-harness";
import { installScriptedProvider } from "@/api/tests/helpers/chat-scripted-provider";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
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
  const scopedDb = asTestRaw<ScopedDb>(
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

  test("a second co-worker can neither answer the first's approval nor rewrite the history", async () => {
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
      expect(await second.send(regenerate)).toEqual({
        rejection: {
          code: 403,
          response: expect.objectContaining({
            code: CHAT_THREAD_SHARE_REFUSAL_CODE.ownerOnly,
          }),
        },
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
});
