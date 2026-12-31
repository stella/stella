import { panic } from "better-result";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";

import { CHAT_TOOL_EXECUTOR_METADATA_KEY } from "@stll/api-contract/chat";

import type { rootDb } from "@/api/db/root";
import { chatMessages, chatThreads } from "@/api/db/schema";
import { toPersistedChatMessageContentV3 } from "@/api/handlers/chat/chat-message-parts";
import type { PersistedChatMessageContentV3 } from "@/api/handlers/chat/persisted-chat-types";
import type { ChatPart } from "@/api/handlers/chat/types";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { changeStoredMessageContentOnTx } from "@/api/lib/chat/stored-message-content";
import { executeRowsDatabase } from "@/api/tests/helpers/pglite-rows-scoped-db";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";

type CreatedOutput = NonNullable<
  Extract<ChatPart, { name: "create-document"; type: "tool-call" }>["output"]
>;

const INPUT = { name: "Lease", source: "Lease" };
const DRAFT = {
  success: true,
  destination: "draft",
  fileName: "Lease.docx",
} as const;
const SAVED = {
  success: true,
  entityId: "entity-1",
  entityRef: "entity-1",
  fieldId: "field-1",
  fileName: "Lease.docx",
  href: "/workspaces/matter-1",
  matterRef: "matter-1",
  mention: "[Lease.docx](/workspaces/matter-1)",
  workspaceId: "matter-1",
} as const;
const UNDONE = { at: "2026-12-30T10:00:00.000Z" };

const created = (output: CreatedOutput, id = "call-1") =>
  ({
    type: "tool-call",
    metadata: { [CHAT_TOOL_EXECUTOR_METADATA_KEY]: "client" },
    id,
    name: "create-document",
    arguments: JSON.stringify(INPUT),
    input: INPUT,
    state: "complete",
    output,
  }) satisfies ChatPart;
const text = (content: string) =>
  ({ type: "text", content }) satisfies ChatPart;

const content = (data: readonly ChatPart[]) =>
  toPersistedChatMessageContentV3({ data: [...data] });

let db: typeof rootDb;
let ids: TestIds;
const threadId = createSafeId<"chatThread">();

// timeout: the fixture initializes the PGlite schema
beforeAll(async () => {
  const fixture = await getRlsFixture();
  ids = fixture.ids;
  db = executeRowsDatabase(fixture.testDb);
  await db.insert(chatThreads).values({
    id: threadId,
    organizationId: ids.orgA,
    title: "Stored content",
    userId: ids.userA1,
  });
}, 120_000);

afterAll(async () => {
  await db.delete(chatThreads).where(eq(chatThreads.id, threadId));
  await releaseRlsFixture();
});

const store = async (stored: PersistedChatMessageContentV3) => {
  const id = createSafeId<"chatMessage">();
  await db.insert(chatMessages).values({
    id,
    threadId,
    userId: ids.userA1,
    role: "assistant",
    content: stored,
  });
  return id;
};

const replaceAll = async (
  replacements: {
    messageId: SafeId<"chatMessage">;
    next: PersistedChatMessageContentV3;
  }[],
) => {
  await db.transaction(async (tx) => {
    for (const { messageId, next } of replacements) {
      await changeStoredMessageContentOnTx({
        change: { type: "replace", content: next, messageId, threadId },
        tx,
      });
    }
  });
};

const contentOf = async (messageId: SafeId<"chatMessage">) => {
  const [message] = await db
    .select({ content: chatMessages.content })
    .from(chatMessages)
    .where(eq(chatMessages.id, messageId));
  return message?.content ?? panic("The message is stored");
};

const replaced = async (
  stored: PersistedChatMessageContentV3,
  next: PersistedChatMessageContentV3,
) => {
  const messageId = await store(stored);
  await replaceAll([{ messageId, next }]);
  return await contentOf(messageId);
};

describe("the marks a stored message keeps", () => {
  test("each draft saved meanwhile stays saved beside the new text", async () => {
    const other = { ...SAVED, entityId: "entity-2" };
    expect(
      await replaced(
        content([created(SAVED), text("Earlier"), created(other, "call-2")]),
        content([
          text("Now"),
          created(DRAFT, "call-2"),
          created(DRAFT),
          created(DRAFT, "call-3"),
        ]),
      ),
    ).toEqual(
      content([
        text("Now"),
        created(other, "call-2"),
        created(SAVED),
        created(DRAFT, "call-3"),
      ]),
    );
  });

  test.each([
    { kept: "a message without the call", next: [text("Now")] },
    { kept: "another call's draft", next: [created(DRAFT, "call-2")] },
    {
      kept: "a call that failed",
      next: [created({ success: false, message: "No room" })],
    },
    {
      kept: "a document saved as another one",
      next: [created({ ...SAVED, entityId: "entity-2" })],
    },
  ])("$kept is stored as written", async ({ next }) => {
    expect(await replaced(content([created(SAVED)]), content(next))).toEqual(
      content(next),
    );
  });

  test("files put back stay so, beside the new metadata", async () => {
    const stored = { ...content([]), metadata: { localFilesUndone: UNDONE } };
    const next = {
      ...content([text("Now")]),
      metadata: { turnOutcome: { type: "completed" } } as const,
    };

    expect(await replaced(stored, next)).toEqual({
      ...next,
      metadata: { ...next.metadata, localFilesUndone: UNDONE },
    });
    expect(await replaced(stored, content([text("Now")]))).toEqual({
      ...content([text("Now")]),
      metadata: { localFilesUndone: UNDONE },
    });
    expect(await replaced(content([]), next)).toEqual(next);
  });

  test("a content whose parts are no list gives way to the new one", async () => {
    const messageId = await store(content([]));
    await db.execute(
      sql`UPDATE chat_messages SET content = '{"version":3,"data":"none"}'::jsonb WHERE id = ${messageId}`,
    );
    const next = content([created(DRAFT)]);
    await replaceAll([{ messageId, next }]);
    expect(await contentOf(messageId)).toEqual(next);
  });
});

test("one transaction changes two messages in either order", async () => {
  const older = await store(content([text("Older")]));
  const newer = await store(content([text("Newer")]));
  const next = content([text("Now")]);

  await replaceAll([
    { messageId: newer, next },
    { messageId: older, next },
  ]);
  await replaceAll([
    { messageId: older, next },
    { messageId: newer, next },
  ]);
  expect(await contentOf(older)).toEqual(next);
  expect(await contentOf(newer)).toEqual(next);
});
