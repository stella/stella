import { panic } from "better-result";
import { afterAll, describe, expect, test } from "bun:test";
import { asc, eq, inArray } from "drizzle-orm";

import { CHAT_MESSAGE_EDIT_TYPE } from "@stll/api-contract/chat-message-revisions";
import { CHAT_MESSAGE_REWRITE_REMOVED_MAX } from "@stll/api-contract/chat-thread-shares";
import { CHAT_TURN_INTENT } from "@stll/api-contract/chat-turn-request";
import { createTestClock } from "@stll/test-kit";
import { createTestState } from "@stll/test-state";

import type { SafeDb } from "@/api/db/safe-db";
import {
  chatMessageRevisions,
  chatMessageRewrites,
  chatMessages,
  chatThreads,
  chatThreadShares,
  legalHolds,
} from "@/api/db/schema";
import { createSafeDb, createScopedDb } from "@/api/db/scoped";
import { env } from "@/api/env";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { requireNoHold } from "@/api/lib/workspaces/legal-holds/holds";
import { createApprovalHarness } from "@/api/tests/helpers/chat-approval-harness";
import type { ChatHarness } from "@/api/tests/helpers/chat-approval-harness";
import { installScriptedProvider } from "@/api/tests/helpers/chat-scripted-provider";
import { storeAnswerMatter } from "@/api/tests/helpers/stored-answer-matters";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  driverScopedDb,
  testTransaction,
} from "@/api/tests/helpers/test-transaction";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import { withQueryLogger } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

import { readChatThreadAuthorshipOnTx } from "./authorship";
import { readChatMessageRewriteOnTx } from "./rewrites";

// The owner of a private chat edits their messages and regenerates answers as
// they like. While a legal hold retains the chat, each rewrite keeps what it
// replaces and removes, the send goes on as it would without the hold, and
// the copies are no part of the edit history a reader sees.

const testState = createTestState({ file: import.meta.path, config: env });

const clock = createTestClock();
let testDb: TestDatabase;
let ids: TestIds;
let statements: string[] = [];
const seededThreadIds: SafeId<"chatThread">[] = [];
const seededHoldIds: SafeId<"legalHold">[] = [];

testState.beforeAll(async () => {
  const fixture = await getRlsFixture();
  testDb = fixture.testDb;
  ids = fixture.ids;
});

afterAll(async () => {
  await testDb.delete(legalHolds).where(inArray(legalHolds.id, seededHoldIds));
  await testDb
    .delete(chatThreads)
    .where(inArray(chatThreads.id, seededThreadIds));
  await releaseRlsFixture();
});

/** The owner's harness, whose statements go to `statements`. */
const ownerHarness = (): ChatHarness => {
  const matters = [ids.wsA1, ids.wsA2];
  const logged = withQueryLogger(testDb, {
    logQuery: (query) => {
      statements.push(query);
    },
  });
  return createApprovalHarness({
    model: installScriptedProvider({ testState }),
    ids,
    safeDb: asTestRaw<SafeDb>(
      createSafeDb(logged, matters, ids.orgA, ids.userA1),
    ),
    scopedDb: driverScopedDb(
      createScopedDb(logged, matters, ids.orgA, ids.userA1),
    ),
    testDb,
    user: { id: ids.userA1 },
    workspaceId: ids.wsA2,
  });
};

type OwnerSend = {
  answer: string;
  intent?: "edit" | "regenerate";
  messageId?: SafeId<"chatMessage">;
  text: string;
  threadId: SafeId<"chatThread">;
};

const ownerSends = async ({
  answer,
  intent,
  messageId = createSafeId<"chatMessage">(),
  text,
  threadId,
}: OwnerSend) => {
  const harness = ownerHarness();
  statements = [];
  try {
    harness.script(threadId, [
      { finishReason: "stop", text: answer, type: "text" },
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
      if (props !== undefined && intent !== undefined) {
        Object.assign(props, {
          turnIntent: CHAT_TURN_INTENT[intent],
          ...(intent === "edit" ? { truncateAfterMessageId: messageId } : {}),
        });
      }
    }
    return await harness.send(context);
  } finally {
    await harness.close();
  }
};

const storedOf = async (threadId: SafeId<"chatThread">) =>
  await testDb
    .select()
    .from(chatMessages)
    .where(eq(chatMessages.threadId, threadId))
    .orderBy(asc(chatMessages.createdAt), asc(chatMessages.id));

const copiesOf = async (threadId: SafeId<"chatThread">) =>
  await testDb
    .select()
    .from(chatMessageRewrites)
    .where(eq(chatMessageRewrites.threadId, threadId))
    .orderBy(asc(chatMessageRewrites.messageCreatedAt));

/** A private chat with two answered questions that drew on matter A1. */
const privateChat = async () => {
  const threadId = createSafeId<"chatThread">();
  seededThreadIds.push(threadId);
  for (const [text, answer] of [
    ["Jak dlouho běží lhůta?", "Lhůta běží dva roky."],
    ["A pro smluvní pokutu?", "Pro pokutu běží tři roky."],
  ] as const) {
    expect(await ownerSends({ answer, text, threadId })).toEqual({
      status: "streamed",
    });
  }
  await testDb
    .update(chatThreads)
    .set({ dataWorkspaceIds: [ids.wsA1, ids.wsA2] })
    .where(eq(chatThreads.id, threadId));
  const stored = await storedOf(threadId);
  await storeAnswerMatter({
    messageId: stored.at(-1)?.id ?? panic("No answer stored"),
    testDb,
    workspaceId: ids.wsA1,
  });
  return { question: stored.at(0) ?? panic("No question stored"), threadId };
};

const holdMatter = async (workspaceId: SafeId<"workspace">) => {
  const id = createSafeId<"legalHold">();
  seededHoldIds.push(id);
  await testDb.insert(legalHolds).values({
    id,
    organizationId: ids.orgA,
    scopeType: "matter",
    workspaceId,
    placedBy: ids.userA2,
    reason: "Preserve the limitation period advice",
  });
  return id;
};

const release = async (id: SafeId<"legalHold">) => {
  await testDb
    .update(legalHolds)
    .set({
      releasedAt: new Date(clock.now()),
      releasedBy: ids.userA2,
      releaseReason: "The dispute settled",
    })
    .where(eq(legalHolds.id, id));
};

const isHeld = async (threadId: SafeId<"chatThread">) =>
  await testDb.transaction(async (tx) =>
    (
      await requireNoHold({
        tx: testTransaction(tx),
        organizationId: ids.orgA,
        target: { type: "thread", threadId },
      })
    ).isErr(),
  );

const contentOf = (rows: readonly { content: unknown }[]) =>
  rows.map(({ content }) => JSON.stringify(content)).toSorted();

describe("rewriting a private chat a legal hold retains", () => {
  test.each(["edit", "regenerate"] as const)(
    "the copies of an owner %s are kept, and the chat stays held",
    async (intent) => {
      const { threadId } = await privateChat();
      const before = await storedOf(threadId);
      const target =
        before.findLast(({ role }) => role === "user") ??
        panic("No question stored");
      const answer = before.at(-1) ?? panic("No answer stored");
      // An earlier version of the answer, which the owner edited since.
      await testDb.insert(chatMessageRevisions).values({
        content: before[1]?.content ?? panic("No first answer stored"),
        createdBy: ids.userA1,
        edit: { type: CHAT_MESSAGE_EDIT_TYPE.revert, toRevision: 0 },
        messageId: answer.id,
        revision: 0,
        threadId,
        workspaceId: ids.wsA2,
      });
      const hold = await holdMatter(ids.wsA1);
      try {
        expect(
          await ownerSends({
            answer: "Pro pokutu běží také tři roky.",
            intent,
            messageId: target.id,
            // A regeneration answers the stored text, whatever this says.
            text: "A pro úrok z prodlení?",
            threadId,
          }),
        ).toEqual({ status: "streamed" });

        const copies = await copiesOf(threadId);
        expect(contentOf(copies)).toEqual(
          contentOf([target, answer, before[1] ?? panic("No first answer")]),
        );
        expect(
          copies.map(({ editorUserId, keptFor, kind }) => ({
            editorUserId,
            keptFor,
            kind,
          })),
        ).toEqual(
          copies.map(() => ({
            editorUserId: ids.userA1,
            keptFor: "legal_hold",
            kind: intent,
          })),
        );
        expect((await storedOf(threadId)).map(({ id }) => id)).not.toContain(
          answer.id,
        );
        expect(await isHeld(threadId)).toBe(true);
      } finally {
        await release(hold);
      }
    },
  );

  test("a chat no hold retains keeps nothing, at no statement of its own", async () => {
    const { question, threadId } = await privateChat();
    expect(
      await ownerSends({
        answer: "Obecná lhůta běží tři roky.",
        intent: "edit",
        messageId: question.id,
        text: "Jaká je obecná lhůta?",
        threadId,
      }),
    ).toEqual({ status: "streamed" });
    expect(await copiesOf(threadId)).toEqual([]);

    const fence = statements.filter((statement) =>
      statement.includes("pg_advisory_xact_lock_shared"),
    );
    expect(fence).toHaveLength(1);
    // The thread lock takes the fence, and the read of the copies the hold.
    expect(fence[0]).toMatch(/FOR UPDATE OF "chat_threads"$/u);
    const holdReads = statements.filter((statement) =>
      statement.includes("legal_holds"),
    );
    expect(holdReads).toHaveLength(1);
    expect(holdReads[0]).toContain("chat_message_rewrites");
    expect(statements.indexOf(fence[0] ?? panic("No fence"))).toBeLessThan(
      statements.indexOf(holdReads[0] ?? panic("No hold read")),
    );
  });

  test("the hold's copies never refuse a long rewrite, and outlive its release", async () => {
    const { question, threadId } = await privateChat();
    const answer =
      (await storedOf(threadId)).at(-1) ?? panic("No answer stored");
    const later = Array.from(
      { length: CHAT_MESSAGE_REWRITE_REMOVED_MAX + 1 },
      (_, index) => ({
        content: answer.content,
        createdAt: new Date(answer.createdAt.getTime() + index + 1),
        id: createSafeId<"chatMessage">(),
        role: "assistant" as const,
        threadId,
        userId: ids.userA1,
        workspaceId: ids.wsA2,
      }),
    );
    await testDb.insert(chatMessages).values(later);
    const edit = async (text: string) =>
      await ownerSends({
        answer: "Lhůta běží od splatnosti.",
        intent: "edit",
        messageId: question.id,
        text,
        threadId,
      });
    const hold = await holdMatter(ids.wsA1);
    try {
      expect(await edit("Odkdy lhůta běží?")).toEqual({ status: "streamed" });
    } finally {
      await release(hold);
    }
    const kept = await copiesOf(threadId);
    expect(kept).toHaveLength(4 + later.length);

    // Released: the next edit keeps nothing more, and the chat still names
    // the matter its copies draw on, though that edit removes an answer
    // which names it.
    await storeAnswerMatter({
      messageId:
        (await storedOf(threadId)).at(-1)?.id ?? panic("No answer stored"),
      testDb,
      workspaceId: ids.wsA1,
    });
    expect(await edit("Kdy lhůta začíná?")).toEqual({ status: "streamed" });
    expect(await copiesOf(threadId)).toEqual(kept);
    const [thread] = await testDb
      .select({ matters: chatThreads.dataWorkspaceIds })
      .from(chatThreads)
      .where(eq(chatThreads.id, threadId));
    expect(thread?.matters).toContain(ids.wsA1);
  });

  test("a chat shared later does not show the copies as its edit history", async () => {
    const { question, threadId } = await privateChat();
    const hold = await holdMatter(ids.wsA1);
    try {
      await ownerSends({
        answer: "Lhůta běží od splatnosti.",
        intent: "edit",
        messageId: question.id,
        text: "Odkdy lhůta běží?",
        threadId,
      });
    } finally {
      await release(hold);
    }
    await testDb.insert(chatThreadShares).values({
      threadId,
      organizationId: ids.orgA,
      targetKind: "member",
      userId: ids.userA2,
      role: "cowork",
      invitedByUserId: ids.userA1,
    });
    const [copy] = await copiesOf(threadId);
    const seen = await createScopedDb(
      testDb,
      [ids.wsA1, ids.wsA2],
      ids.orgA,
      ids.userA2,
    )(async (tx) => ({
      authorship: await readChatThreadAuthorshipOnTx({
        tx: testTransaction(tx),
        organizationId: ids.orgA,
        threadId,
        ownerUserId: ids.userA1,
        messageIds: [question.id],
      }),
      rewrite: await readChatMessageRewriteOnTx({
        tx: testTransaction(tx),
        messageId: question.id,
        rewriteId: copy?.rewriteId ?? panic("Nothing was kept"),
        threadId,
      }),
    }));
    expect(seen.rewrite).toBeUndefined();
    expect(seen.authorship).toMatchObject({
      authors: [{ edit: null, rewrite: null }],
    });
  });
});
