import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { and, eq, inArray } from "drizzle-orm";

import { CHAT_MESSAGE_REWRITE_KIND } from "@stll/api-contract/chat-thread-shares";
import type { ChatMessageRewriteKind } from "@stll/api-contract/chat-thread-shares";

import {
  CHAT_MESSAGE_REWRITE_KEPT_FOR,
  chatMessageRewrites,
  chatMessages,
  chatThreads,
  chatThreadShares,
} from "@/api/db/schema";
import { createScopedDb } from "@/api/db/scoped";
import { toPersistedChatMessageContentV3 } from "@/api/handlers/chat/chat-message-parts";
import {
  chatMessageTextWriterReader,
  urlsOfSendersLatestMessage,
} from "@/api/handlers/chat/latest-user-urls";
import type { MessagePersistencePlan } from "@/api/handlers/chat/persist-message";
import { keepChatMessageRewriteOnTx } from "@/api/handlers/chat/thread-shares/rewrites";
import type { AuditRecorder } from "@/api/lib/audit-log";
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

// A matter chat of workspace A2 that its owner A1 shares with A2 to work on
// together, so both write in it.

const MESSAGE_URL = "https://zadana-adresa.invalid/clanky/plne-moci";
const EDITED_IN_URL = "https://vlozena-adresa.invalid/sber";
const EDITED_BACK_URL = "https://zadana-adresa.invalid/clanky/vypoved";

let testDb: TestDatabase;
let ids: TestIds;
const threadId = toSafeId<"chatThread">(Bun.randomUUIDv7());
const ownMessageId = toSafeId<"chatMessage">(Bun.randomUUIDv7());
const otherMembersMessageId = toSafeId<"chatMessage">(Bun.randomUUIDv7());
/** A1's message that A2 edits. */
const editedMessageId = toSafeId<"chatMessage">(Bun.randomUUIDv7());
/** A2's message that A1 edits and A2 then edits again. */
const reEditedMessageId = toSafeId<"chatMessage">(Bun.randomUUIDv7());

const textContent = (text: string) =>
  toPersistedChatMessageContentV3({ data: [{ content: text, type: "text" }] });

const NO_AUDIT: AuditRecorder = async () => {
  await Promise.resolve();
};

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
  await testDb.insert(chatThreadShares).values({
    threadId,
    organizationId: ids.orgA,
    targetKind: "member",
    userId: ids.userA2,
    role: "cowork",
    invitedByUserId: ids.userA1,
  });
  const content = textContent(`Shrň ${MESSAGE_URL}`);
  await testDb.insert(chatMessages).values([
    {
      id: editedMessageId,
      threadId,
      userId: ids.userA1,
      workspaceId: ids.wsA2,
      role: "user",
      content,
    },
    {
      id: reEditedMessageId,
      threadId,
      userId: ids.userA2,
      workspaceId: ids.wsA2,
      role: "user",
      content,
    },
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

/** A member's database, scoped to the workspaces the request grants. */
const dbOf = (
  userId: SafeId<"user">,
  workspaceIds: SafeId<"workspace">[] = [ids.wsA2],
) =>
  toSafeDbMock(
    driverScopedDb(createScopedDb(testDb, workspaceIds, ids.orgA, userId)),
  );

/**
 * A rewrite of a message sent by `editor`, kept and applied as a send to a
 * shared thread keeps and applies it.
 */
const rewrite = async ({
  editor,
  kind,
  messageId,
  text,
}: {
  editor: SafeId<"user">;
  kind: ChatMessageRewriteKind;
  messageId: SafeId<"chatMessage">;
  text: string;
}) => {
  const written = await dbOf(editor)(async (tx) => {
    await keepChatMessageRewriteOnTx({
      keptFor: CHAT_MESSAGE_REWRITE_KEPT_FOR.thread,
      editorUserId: editor,
      kind,
      recordAuditEvent: NO_AUDIT,
      removedMessageIds: [],
      replacedMessageId: messageId,
      threadId,
      tx,
      workspaceId: ids.wsA2,
    });
    return await tx
      .update(chatMessages)
      .set({ content: textContent(text) })
      .where(
        and(
          eq(chatMessages.id, messageId),
          eq(chatMessages.threadId, threadId),
        ),
      )
      .returning({ id: chatMessages.id });
  });
  expect(written.unwrap()).toEqual([{ id: messageId }]);
  const kept = await testDb
    .select({ id: chatMessageRewrites.id })
    .from(chatMessageRewrites)
    .where(
      and(
        eq(chatMessageRewrites.messageId, messageId),
        eq(chatMessageRewrites.editorUserId, editor),
        eq(chatMessageRewrites.kind, kind),
      ),
    );
  expect(kept.length).toBeGreaterThan(0);
};

/** URLs `fetch_url` may read when `messageId` is the latest user message. */
const offeredUrls = async ({
  messageId,
  readThreadId = threadId,
  sender = ids.userA1,
  text = `Shrň ${MESSAGE_URL}`,
  persistencePlan = { type: "none" },
}: {
  messageId: SafeId<"chatMessage">;
  readThreadId?: SafeId<"chatThread">;
  sender?: SafeId<"user">;
  /** The message's text as the turn's history holds it. */
  text?: string;
  persistencePlan?: { type: Exclude<MessagePersistencePlan["type"], "insert"> };
}) =>
  (
    await urlsOfSendersLatestMessage({
      messages: [
        {
          id: messageId,
          role: "user",
          parts: [{ content: text, type: "text" }],
        },
      ],
      persistencePlan,
      senderUserId: sender,
      readWriter: chatMessageTextWriterReader({
        safeDb: dbOf(sender),
        threadId: readThreadId,
      }),
    })
  ).unwrap();

describe("chat message text writer reader", () => {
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
    const read = chatMessageTextWriterReader({
      safeDb: dbOf(ids.userA1),
      threadId: ids.chatThreadWorkspaceB1,
    });
    expect((await read(ids.chatMessageWorkspaceB1)).unwrap()).toBeNull();
  });

  test("an edit makes its sender the writer of the message's links", async () => {
    const edited = `Shrň ${EDITED_IN_URL}`;
    await rewrite({
      editor: ids.userA2,
      kind: CHAT_MESSAGE_REWRITE_KIND.edit,
      messageId: editedMessageId,
      text: edited,
    });
    // The editor's own edit turn reads what they wrote.
    expect(
      await offeredUrls({
        messageId: editedMessageId,
        sender: ids.userA2,
        text: edited,
        persistencePlan: { type: "update" },
      }),
    ).toEqual([EDITED_IN_URL]);
    // The author's later continuation does not, nor does their regeneration,
    // which rewrites the answer, not the text.
    expect(
      await offeredUrls({ messageId: editedMessageId, text: edited }),
    ).toEqual([]);
    await rewrite({
      editor: ids.userA1,
      kind: CHAT_MESSAGE_REWRITE_KIND.regenerate,
      messageId: editedMessageId,
      text: edited,
    });
    expect(
      await offeredUrls({
        messageId: editedMessageId,
        text: edited,
        persistencePlan: { type: "update" },
      }),
    ).toEqual([]);
  });

  test("the latest edit decides, whoever wrote the message first", async () => {
    const editedByA1 = `Shrň ${EDITED_BACK_URL}`;
    await rewrite({
      editor: ids.userA1,
      kind: CHAT_MESSAGE_REWRITE_KIND.edit,
      messageId: reEditedMessageId,
      text: editedByA1,
    });
    expect(
      await offeredUrls({ messageId: reEditedMessageId, text: editedByA1 }),
    ).toEqual([EDITED_BACK_URL]);
    expect(
      await offeredUrls({
        messageId: reEditedMessageId,
        sender: ids.userA2,
        text: editedByA1,
      }),
    ).toEqual([]);

    const editedBackByA2 = `Shrň ${EDITED_IN_URL}`;
    await rewrite({
      editor: ids.userA2,
      kind: CHAT_MESSAGE_REWRITE_KIND.edit,
      messageId: reEditedMessageId,
      text: editedBackByA2,
    });
    expect(
      await offeredUrls({
        messageId: reEditedMessageId,
        sender: ids.userA2,
        text: editedBackByA2,
      }),
    ).toEqual([EDITED_IN_URL]);
    expect(
      await offeredUrls({ messageId: reEditedMessageId, text: editedBackByA2 }),
    ).toEqual([]);
  });
});
