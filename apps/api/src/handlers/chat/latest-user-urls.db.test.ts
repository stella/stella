import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq, inArray } from "drizzle-orm";

import { chatMessages, chatThreads } from "@/api/db/schema";
import { createScopedDb } from "@/api/db/scoped";
import { toPersistedChatMessageContentV3 } from "@/api/handlers/chat/chat-message-parts";
import {
  chatMessageAuthorReader,
  urlsOfSendersLatestMessage,
} from "@/api/handlers/chat/latest-user-urls";
import { toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { driverScopedDb } from "@/api/tests/helpers/test-transaction";
import { toSafeDbMock } from "@/api/tests/scoped-db-mock";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

// A shared matter chat of workspace A2, where members A1 and A2 both write.
// The sender is A1 throughout.

const MESSAGE_URL = "https://zadana-adresa.invalid/clanky/plne-moci";

let testDb: TestDatabase;
let ids: TestIds;
const threadId = toSafeId<"chatThread">(Bun.randomUUIDv7());
const ownMessageId = toSafeId<"chatMessage">(Bun.randomUUIDv7());
const otherMembersMessageId = toSafeId<"chatMessage">(Bun.randomUUIDv7());

beforeAll(async () => {
  const fixture = await getRlsFixture();
  testDb = fixture.testDb;
  ids = fixture.ids;
  await testDb.insert(chatThreads).values({
    id: threadId,
    organizationId: ids.orgA,
    title: "Shared matter chat",
    userId: ids.userA1,
    workspaceId: ids.wsA2,
  });
  const content = toPersistedChatMessageContentV3({
    data: [{ content: `Shrň ${MESSAGE_URL}`, type: "text" }],
  });
  await testDb.insert(chatMessages).values([
    {
      id: ownMessageId,
      threadId,
      userId: ids.userA1,
      workspaceId: ids.wsA2,
      role: "user",
      content,
    },
    {
      id: otherMembersMessageId,
      threadId,
      userId: ids.userA2,
      workspaceId: ids.wsA2,
      role: "user",
      content,
    },
  ]);
});

afterAll(async () => {
  await testDb.delete(chatThreads).where(inArray(chatThreads.id, [threadId]));
  await releaseRlsFixture();
});

/** The sender's database, scoped to the workspaces the request grants. */
const sendersDb = (workspaceIds: SafeId<"workspace">[]) =>
  toSafeDbMock(
    driverScopedDb(createScopedDb(testDb, workspaceIds, ids.orgA, ids.userA1)),
  );

/** URLs `fetch_url` may read when `messageId` is the latest user message. */
const offeredUrls = async ({
  messageId,
  readThreadId,
}: {
  messageId: SafeId<"chatMessage">;
  readThreadId: SafeId<"chatThread">;
}) =>
  (
    await urlsOfSendersLatestMessage({
      messages: [
        {
          id: messageId,
          role: "user",
          parts: [{ content: `Shrň ${MESSAGE_URL}`, type: "text" }],
        },
      ],
      persistencePlan: { type: "none" },
      senderUserId: ids.userA1,
      readAuthor: chatMessageAuthorReader({
        safeDb: sendersDb([ids.wsA2]),
        threadId: readThreadId,
      }),
    })
  ).unwrap();

describe("chat message author reader", () => {
  test("the sender's own stored message offers its URLs", async () => {
    expect(
      await offeredUrls({ messageId: ownMessageId, readThreadId: threadId }),
    ).toEqual([MESSAGE_URL]);
  });

  test("another member's message in the shared chat offers nothing", async () => {
    expect(
      await offeredUrls({
        messageId: otherMembersMessageId,
        readThreadId: threadId,
      }),
    ).toEqual([]);
  });

  test("a message id that is not stored offers nothing", async () => {
    expect(
      await offeredUrls({
        messageId: toSafeId<"chatMessage">(Bun.randomUUIDv7()),
        readThreadId: threadId,
      }),
    ).toEqual([]);
  });

  test("the sender's message in another chat is not read through this one", async () => {
    expect(
      await offeredUrls({
        messageId: ids.chatMessageWorkspaceA2,
        readThreadId: threadId,
      }),
    ).toEqual([]);
  });

  test("another tenant's message is hidden by row-level security", async () => {
    const [stored] = await testDb
      .select({ userId: chatMessages.userId })
      .from(chatMessages)
      .where(eq(chatMessages.id, ids.chatMessageWorkspaceB1));
    expect(stored?.userId).toBe(ids.userB1);

    // Named with its own thread, so only row-level security stands between
    // the sender and the row.
    const read = chatMessageAuthorReader({
      safeDb: sendersDb([ids.wsA2]),
      threadId: ids.chatThreadWorkspaceB1,
    });
    expect((await read(ids.chatMessageWorkspaceB1)).unwrap()).toBeNull();
  });
});
