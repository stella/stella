import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq } from "drizzle-orm";

import { CHAT_QUEUE_PREVIEW_MAX_CHARS } from "@stll/api-contract/chat-queue";

import {
  CHAT_THREAD_TITLE_MAX_LENGTH,
  chatQueuedMessages,
  chatThreads,
} from "@/api/db/schema";
import { createScopedDb } from "@/api/db/scoped";
import { readChatQueueOnTx } from "@/api/handlers/chat/queue/chat-queue-store";
import { createTemplateChatThread } from "@/api/handlers/chat/template-thread-shared";
import { createSafeId } from "@/api/lib/branded-types";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

/** One character in two UTF-16 units. */
const WIDE_CHARACTER = "\u{20BB7}";

let testDb: TestDatabase;
let ids: TestIds;

beforeAll(async () => {
  ({ testDb, ids } = await getRlsFixture());
});

afterAll(releaseRlsFixture);

const memberDb = () => createScopedDb(testDb, [ids.wsA1], ids.orgA, ids.userA1);

test("a thread is titled with the whole characters that fit", async () => {
  const fitting = "t".repeat(CHAT_THREAD_TITLE_MAX_LENGTH - 1);
  const threadId = await memberDb()(
    async (tx) =>
      await createTemplateChatThread(
        testTransaction(tx),
        {
          organizationId: ids.orgA,
          templateId: ids.templateA,
          userId: ids.userA1,
        },
        `${fitting}${WIDE_CHARACTER}`,
        async () => {
          // The title is under test, not the audit row beside it.
        },
      ),
  );

  try {
    const stored = await testDb.query.chatThreads.findFirst({
      where: { id: { eq: threadId } },
      columns: { title: true },
    });
    expect(stored?.title).toBe(fitting);
  } finally {
    await testDb.delete(chatThreads).where(eq(chatThreads.id, threadId));
  }
});

test("a queued message is previewed by the whole characters that fit", async () => {
  const fitting = "q".repeat(CHAT_QUEUE_PREVIEW_MAX_CHARS - 1);
  const threadId = createSafeId<"chatThread">();
  const messageId = createSafeId<"chatMessage">();
  await testDb.insert(chatThreads).values({
    id: threadId,
    organizationId: ids.orgA,
    userId: ids.userA1,
    title: "Lease questions",
    dataWorkspaceIds: [],
  });

  try {
    await testDb.insert(chatQueuedMessages).values({
      id: messageId,
      organizationId: ids.orgA,
      userId: ids.userA1,
      workspaceId: null,
      threadId,
      position: 1,
      request: {
        sendMode: "anonymized",
        message: {
          id: messageId,
          role: "user",
          parts: [{ type: "text", content: `${fitting}${WIDE_CHARACTER}` }],
        },
      },
    });
    const { items } = await memberDb()(
      async (tx) =>
        await readChatQueueOnTx({ threadId, tx: testTransaction(tx) }),
    );
    expect(items.map(({ preview }) => preview)).toEqual([fitting]);
  } finally {
    await testDb.delete(chatThreads).where(eq(chatThreads.id, threadId));
  }
});
