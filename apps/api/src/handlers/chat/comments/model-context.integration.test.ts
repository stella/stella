import { panic, Result } from "better-result";
import { afterAll, expect, test } from "bun:test";
import { asc, eq, inArray } from "drizzle-orm";

import {
  NOTIFICATION_ENTITY_TYPE,
  NOTIFICATION_KIND,
} from "@stll/api-contract/notifications";
import { createTestState } from "@stll/test-state";

import type { SafeDb, ScopedDb } from "@/api/db/safe-db";
import {
  chatMessages,
  chatThreads,
  commentMentions,
  comments,
  notifications,
} from "@/api/db/schema";
import { createScopedDb } from "@/api/db/scoped";
import { createMockTextAdapter } from "@/api/dev/register-mock-ai";
import { env } from "@/api/env";
import { toPersistedChatMessageContentV3 } from "@/api/handlers/chat/chat-message-parts";
import { withThreadCommentPlaces } from "@/api/handlers/chat/comments/places";
import { loadRecapMessageWindow } from "@/api/handlers/chat/thread-recap-window";
import type { OrgAIConfig } from "@/api/lib/ai-config";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { loadCompactionTranscript } from "@/api/lib/memory/compaction-transcript";
import { createApprovalHarness } from "@/api/tests/helpers/chat-approval-harness";
import { installScriptedProvider } from "@/api/tests/helpers/chat-scripted-provider";
import { driverScopedDb } from "@/api/tests/helpers/test-transaction";
import { toSafeDbMock } from "@/api/tests/scoped-db-mock";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";
import { withQueryLogger } from "@/api/tests/security/test-utils";

// What people say to each other beside a chat stays between them. Real turns
// run through the send handler here, and what each model call was given is
// captured where it leaves for the provider, summaries of earlier messages
// included. The recap and the memory of a chat read it through loaders of their
// own, which run here too.

const testState = createTestState({ file: import.meta.path, config: env });

const organizationAIConfig = {
  providers: [{ provider: "openai", apiKey: "mock-comment-context-key" }],
  overrideModels: {
    chat: { provider: "openai", modelId: "gpt-4o-mini" },
    fast: { provider: "openai", modelId: "gpt-4o-mini" },
    pdf: { provider: "openai", modelId: "gpt-4o-mini" },
    reasoning: { provider: "openai", modelId: "gpt-4o-mini" },
  },
  decision: null,
} satisfies OrgAIConfig;

const SAID_BETWEEN_PEOPLE = "KOMENTAR-MEZI-LIDMI";
const STORED_ANSWER = "ULOZENA-ODPOVED";

let testDb: TestDatabase;
let ids: TestIds;
let safeDb: SafeDb;
let scopedDb: ScopedDb;
const queries: string[] = [];
const threadIds: SafeId<"chatThread">[] = [];

testState.beforeAll(async () => {
  const fixture = await getRlsFixture();
  testDb = fixture.testDb;
  ids = fixture.ids;
  const logged = withQueryLogger(testDb, {
    logQuery: (query) => {
      queries.push(query);
    },
  });
  scopedDb = driverScopedDb(
    createScopedDb(logged, [ids.wsA1, ids.wsA2], ids.orgA, ids.userA1),
  );
  safeDb = toSafeDbMock(scopedDb);
});

afterAll(async () => {
  if (threadIds.length > 0) {
    await testDb.delete(chatThreads).where(inArray(chatThreads.id, threadIds));
  }
  await releaseRlsFixture();
});

const seedCommentedThread = async () => {
  const threadId = createSafeId<"chatThread">();
  const messageIds: SafeId<"chatMessage">[] = [];
  threadIds.push(threadId);
  await testDb.insert(chatThreads).values({
    id: threadId,
    organizationId: ids.orgA,
    userId: ids.userA1,
    title: "Promlčecí lhůta",
    workspaceId: ids.wsA1,
    dataWorkspaceIds: [ids.wsA1],
  });
  const stored = [
    { role: "user", text: "Jaká je promlčecí lhůta?" },
    { role: "assistant", text: STORED_ANSWER },
  ] as const;
  for (const [index, { role, text }] of stored.entries()) {
    const messageId = createSafeId<"chatMessage">();
    messageIds.push(messageId);
    await testDb.insert(chatMessages).values({
      id: messageId,
      threadId,
      userId: ids.userA1,
      workspaceId: ids.wsA1,
      role,
      content: toPersistedChatMessageContentV3({
        data: [{ type: "text", content: text }],
      }),
      createdAt: new Date(Date.UTC(2026, 10, 2, 8, 30, index)),
    });
    const commentId = createSafeId<"comment">();
    await testDb.insert(comments).values({
      id: commentId,
      authorId: ids.userA1,
      body: `@Alice ${SAID_BETWEEN_PEOPLE}`,
      messageId,
      threadId,
      createdAt: new Date(Date.UTC(2026, 10, 2, 8, 31, index)),
    });
    await testDb.insert(commentMentions).values({
      id: createSafeId<"commentMention">(),
      commentId,
      userId: ids.userA1,
      start: 0,
      end: 6,
    });
  }
  return { threadId, messageIds };
};

/** A harness whose `given` holds what each model call was given. */
const createListeningHarness = () => {
  const given: string[] = [];
  const harness = createApprovalHarness({
    ids,
    organizationAIConfig,
    safeDb,
    scopedDb,
    testDb,
    workspaceId: ids.wsA1,
    model: installScriptedProvider({
      testState,
      textAdapterFactory: (modelId) => {
        const adapter = createMockTextAdapter(modelId);
        return {
          ...adapter,
          async *chatStream(options) {
            given.push(
              JSON.stringify({
                messages: options.messages,
                systemPrompts: options.systemPrompts,
                tools: options.tools?.map(({ description, name }) => ({
                  description,
                  name,
                })),
              }),
            );
            yield* adapter.chatStream(options);
          },
        };
      },
    }),
  });
  return { given, harness };
};

test("no model is given a comment, not for an answer, a summary, a recap or a memory", async () => {
  const {
    messageIds: [first, last],
    threadId,
  } = await seedCommentedThread();
  const { given, harness } = createListeningHarness();
  queries.length = 0;
  try {
    for (const turn of [1, 2]) {
      const response = await harness.sendUnchecked(
        harness.sendContext({
          message: {
            id: createSafeId<"chatMessage">(),
            role: "user",
            parts: [
              {
                type: "text",
                // Long enough that the second turn has to compact the first.
                content: `Otázka ${String(turn)}. ${"Clause ".repeat(25_000)}`,
              },
            ],
          },
          runId: `run-${Bun.randomUUIDv7()}`,
          threadId,
        }),
      );
      expect(response).toBeInstanceOf(Response);
      if (!(response instanceof Response)) {
        return;
      }
      expect(await response.text()).toContain("RUN_FINISHED");
      expect(await harness.awaitSettledTurns(threadId)).toEqual([]);
    }
  } finally {
    await harness.close();
  }
  if (first === undefined || last === undefined) {
    panic("The chat was seeded with two messages");
  }
  const recap = await loadRecapMessageWindow({
    safeDb,
    threadId,
    userId: ids.userA1,
  });
  given.push(
    JSON.stringify(
      Result.isOk(recap) ? recap.value : panic(recap.error.message),
    ),
  );
  const remembered = await scopedDb(
    async (tx) =>
      await loadCompactionTranscript({
        db: tx,
        threadId,
        firstSummarizedMessageId: first,
        lastSummarizedMessageId: last,
      }),
  );
  expect(remembered).toContain(STORED_ANSWER);
  given.push(remembered);

  const everything = given.join("\n");
  // The captures are the real context: they hold the stored conversation and
  // a summary of it.
  expect(everything).toContain(STORED_ANSWER);
  expect(everything).toContain("Compact the earlier");
  expect(everything).not.toContain(SAID_BETWEEN_PEOPLE);
  // Not left out late: a turn never reads the tables at all.
  expect(queries.some((query) => query.includes('from "chat_messages"'))).toBe(
    true,
  );
  expect(
    queries.filter((query) =>
      /"(?:public"\.")?(?:comments|comment_mentions)"/u.test(query),
    ),
  ).toEqual([]);

  // They were there to be read.
  const kept = await testDb
    .select({ body: comments.body })
    .from(comments)
    .where(eq(comments.threadId, threadId));
  expect(kept).toHaveLength(2);
  expect(JSON.stringify(kept)).toContain(SAID_BETWEEN_PEOPLE);
});

test("a retry and an edit keep what people said about the answer they replace, and give it to no model", async () => {
  const {
    messageIds: [question],
    threadId,
  } = await seedCommentedThread();
  if (question === undefined) {
    panic("The chat was seeded with a question");
  }
  const { given, harness } = createListeningHarness();
  const placed = async () =>
    await scopedDb(
      async (tx) =>
        await withThreadCommentPlaces(
          tx,
          await tx
            .select({ id: comments.id, messageId: comments.messageId })
            .from(comments)
            .where(eq(comments.threadId, threadId))
            .orderBy(asc(comments.createdAt))
            .limit(10),
        ),
    );
  const told = await placed();
  const onAnswer = told.at(1)?.id ?? panic("The answer has a comment");
  await testDb.insert(notifications).values({
    commentId: onAnswer,
    entityId: threadId,
    entityType: NOTIFICATION_ENTITY_TYPE.CHAT_THREAD,
    idempotencyKey: `comment:${onAnswer}`,
    kind: NOTIFICATION_KIND.CHAT_COMMENT,
    metadata: { actorName: "Alice" },
    organizationId: ids.orgA,
    userId: ids.userA1,
  });
  const kept = async () => ({
    places: await placed(),
    mentions: (
      await testDb
        .select({ id: commentMentions.id })
        .from(commentMentions)
        .innerJoin(comments, eq(comments.id, commentMentions.commentId))
        .where(eq(comments.threadId, threadId))
    ).length,
    notifications: (
      await testDb
        .select({ id: notifications.id })
        .from(notifications)
        .where(eq(notifications.commentId, onAnswer))
    ).length,
  });
  const onQuestion = told.at(0)?.id ?? panic("The question has a comment");
  const cut = {
    places: [
      { id: onQuestion, messageId: question, afterMessageId: null },
      { id: onAnswer, messageId: null, afterMessageId: question },
    ],
    mentions: 2,
    notifications: 1,
  };
  try {
    for (const rewrite of [{ regenerates: true }, { edits: true }]) {
      const response = await harness.sendUnchecked(
        harness.sendContext({
          ...rewrite,
          message: {
            id: question,
            role: "user",
            parts: [{ type: "text", content: "Jaká je promlčecí lhůta?" }],
          },
          runId: `run-${Bun.randomUUIDv7()}`,
          threadId,
        }),
      );
      expect(response).toBeInstanceOf(Response);
      if (!(response instanceof Response)) {
        return;
      }
      expect(await response.text()).toContain("RUN_FINISHED");
      expect(await harness.awaitSettledTurns(threadId)).toEqual([]);
      expect(await kept()).toEqual(cut);
    }
  } finally {
    await harness.close();
  }
  expect(given.length).toBeGreaterThan(0);
  expect(given.join("\n")).not.toContain(SAID_BETWEEN_PEOPLE);

  await testDb.delete(chatThreads).where(eq(chatThreads.id, threadId));
  expect(await kept()).toEqual({ places: [], mentions: 0, notifications: 0 });
});
