// A chat's title and the text of its messages are searchable, and the search
// documents are written after the edit. Each edit here commits and starts
// nothing afterwards; the scheduled repair alone must bring them up to date.

import { panic, Result } from "better-result";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";

import { CHAT_MESSAGE_EDIT_TYPE } from "@stll/api-contract/chat-message-revisions";
import { CHAT_THREAD_PLACEHOLDER_TITLE } from "@stll/api-contract/chat-thread-state";
import { sha256Hex } from "@stll/sha256/bun";

import type { rootDb } from "@/api/db/root";
import type { SafeDb } from "@/api/db/safe-db";
import {
  CHAT_TITLE_SOURCE,
  chatMessages,
  chatThreads,
  chatThreadSearchDocuments,
  searchProjectionRepairQueue,
} from "@/api/db/schema";
import { createSafeDb } from "@/api/db/scoped";
import {
  toPersistableChatMessage,
  toPersistedChatMessageContentV3,
} from "@/api/handlers/chat/chat-message-parts";
import { persistMessage } from "@/api/handlers/chat/chat-message-persistence";
import { createFileChatThread } from "@/api/handlers/chat/file-thread-shared";
import { writeChatMessageRevisionOnTx } from "@/api/handlers/chat/messages/revisions/revision-on-tx";
import type { ChatMessageRevisionChange } from "@/api/handlers/chat/messages/revisions/revision-on-tx";
import type { MessagePersistencePlan } from "@/api/handlers/chat/persist-message";
import {
  adoptEmptyThread,
  loadThread,
} from "@/api/handlers/chat/send-message-thread";
import { writeThreadSettings } from "@/api/handlers/chat/threads/write-settings";
import {
  authorArtefact,
  writeThreadArtefactTitle,
} from "@/api/lib/ai-generation/provenance";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { enqueueChatThreadSearchRepairs } from "@/api/lib/search/projection-repair-queue";
import {
  executeRowsDatabase,
  executeRowsSafeDb,
} from "@/api/tests/helpers/pglite-rows-scoped-db";
import { runScheduledSearchRepair } from "@/api/tests/helpers/run-scheduled-search-repair";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

const TITLE = "Lease questions";
const ANSWER = "Rent of the office";

let testDb: TestDatabase;
let ids: TestIds;
let db: typeof rootDb;
let safeDb: SafeDb;

// A database per test: the repair reads every owed row, also another test's.
// timeout: the first test initializes the PGlite schema
beforeEach(async () => {
  ({ testDb, ids } = await getRlsFixture());
  db = executeRowsDatabase(testDb);
  safeDb = executeRowsSafeDb(
    createSafeDb(testDb, [ids.wsA1], ids.orgA, ids.userA1),
  );
}, 120_000);

afterEach(releaseRlsFixture);

const recordAuditEvent: AuditRecorder = async () => undefined;

const saved = <T, E>(result: Result<T, E>): T =>
  Result.isError(result)
    ? panic("The write was refused", result.error)
    : result.value;

const textContent = (content: string) =>
  toPersistedChatMessageContentV3({ data: [{ type: "text", content }] });

type Chat = {
  threadId: SafeId<"chatThread">;
  answerId: SafeId<"chatMessage">;
};

const indexed = async (threadId: SafeId<"chatThread">) => {
  const rows = await testDb
    .select({
      text: chatThreadSearchDocuments.searchableText,
      title: chatThreadSearchDocuments.title,
    })
    .from(chatThreadSearchDocuments)
    .where(eq(chatThreadSearchDocuments.threadId, threadId));
  const row = rows.at(0) ?? panic("The chat is not indexed");
  return { text: row.text.trim(), title: row.title };
};

const owed = async () =>
  await testDb
    .select({
      kind: searchProjectionRepairQueue.kind,
      sourceId: searchProjectionRepairQueue.sourceId,
    })
    .from(searchProjectionRepairQueue);

/** A chat of the member: about nothing in particular and answered, a file's
 *  own, or one a setting stored before its first message. */
type ChatForm = "answered" | "file" | "empty";

const seedChat = async (form: ChatForm): Promise<Chat> => {
  const threadId = createSafeId<"chatThread">();
  const answerId = createSafeId<"chatMessage">();
  await testDb.insert(chatThreads).values({
    id: threadId,
    organizationId: ids.orgA,
    title: form === "answered" ? TITLE : CHAT_THREAD_PLACEHOLDER_TITLE,
    userId: ids.userA1,
    workspaceId: form === "file" ? ids.wsA1 : null,
  });
  if (form === "answered") {
    await testDb.insert(chatMessages).values({
      id: answerId,
      content: textContent(ANSWER),
      role: "assistant",
      threadId,
      userId: ids.userA1,
      workspaceId: null,
    });
  }
  return { answerId, threadId };
};

type EditCase = {
  name: string;
  form: ChatForm;
  /** What the chat went through before the edit under test. */
  prepare?: (chat: Chat) => Promise<void>;
  edit: (chat: Chat) => Promise<void>;
  stored: { title: string; text: string };
};

const persist = async (
  { threadId }: Chat,
  persistencePlan: MessagePersistencePlan,
): Promise<void> => {
  saved(
    await persistMessage({
      // The process ends before the search documents are refreshed.
      indexThread: async () => undefined,
      persistencePlan,
      recordAuditEvent,
      safeDb,
      threadId,
      userId: ids.userA1,
      workspaceId: null,
    }),
  );
};

const revise = async (
  { answerId, threadId }: Chat,
  change: ChatMessageRevisionChange,
): Promise<void> => {
  const written = saved(
    await safeDb(
      async (tx) =>
        await writeChatMessageRevisionOnTx({
          change,
          getWorkspaceAccess: async (id) => ({ id, status: "active" }),
          messageId: answerId,
          organizationId: ids.orgA,
          recordAuditEvent,
          threadId,
          tx,
          userId: ids.userA1,
        }),
    ),
  );
  if (written.type !== "ok") {
    panic("The revision was refused", written);
  }
};

const ACCEPTED = {
  type: "accept",
  baseRevision: 0,
  content: textContent("**Rent** of the office"),
  edit: {
    type: CHAT_MESSAGE_EDIT_TYPE.format,
    format: "bold",
    start: 0,
    end: 4,
  },
  selectedTextHash: sha256Hex("Rent"),
} as const satisfies ChatMessageRevisionChange;

const cases: readonly EditCase[] = [
  {
    name: "a new message",
    form: "answered",
    edit: async (chat) => {
      await persist(chat, {
        type: "insert",
        message: toPersistableChatMessage({
          id: createSafeId<"chatMessage">(),
          parts: [{ type: "text", content: "Who pays the deposit?" }],
          role: "user",
        }),
      });
    },
    stored: { title: TITLE, text: `${ANSWER} Who pays the deposit?` },
  },
  {
    name: "a replaced message",
    form: "answered",
    edit: async (chat) => {
      await persist(chat, {
        type: "update",
        messageId: chat.answerId,
        message: toPersistableChatMessage({
          id: chat.answerId,
          parts: [{ type: "text", content: "Rent of the warehouse" }],
          role: "assistant",
        }),
      });
    },
    stored: { title: TITLE, text: "Rent of the warehouse" },
  },
  {
    name: "an accepted edit of an answer",
    form: "answered",
    edit: async (chat) => {
      await revise(chat, ACCEPTED);
    },
    stored: { title: TITLE, text: "**Rent** of the office" },
  },
  {
    name: "a reverted edit of an answer",
    form: "answered",
    prepare: async (chat) => {
      await revise(chat, ACCEPTED);
    },
    edit: async (chat) => {
      await revise(chat, { type: "revert", baseRevision: 1, toRevision: 0 });
    },
    stored: { title: TITLE, text: ANSWER },
  },
  {
    name: "a renamed chat",
    form: "answered",
    edit: async ({ threadId }) => {
      saved(
        await safeDb(
          async (tx) =>
            await writeThreadSettings(
              tx,
              {
                organizationId: ids.orgA,
                recordAuditEvent,
                scope: { scope: "global" },
                threadId,
                userId: ids.userA1,
              },
              { type: "rename", title: "Warehouse lease" },
            ),
        ),
      );
    },
    stored: { title: "Warehouse lease", text: ANSWER },
  },
  {
    name: "a title written for the chat",
    form: "answered",
    edit: async ({ threadId }) => {
      const written = saved(
        await safeDb(
          async (tx) =>
            await writeThreadArtefactTitle({
              artefact: authorArtefact("Office rent"),
              expected: { title: TITLE, source: CHAT_TITLE_SOURCE.DEFAULT },
              recordAuditEvent,
              threadId,
              tx,
            }),
        ),
      );
      expect(written).toBe(true);
    },
    stored: { title: "Office rent", text: ANSWER },
  },
  {
    name: "a chat that became a file's",
    form: "file",
    edit: async ({ threadId }) => {
      const created = saved(
        await safeDb(
          async (tx) =>
            await createFileChatThread({
              input: {
                entityId: ids.entityA1,
                fieldId: ids.fileFieldA1,
                organizationId: ids.orgA,
                userId: ids.userA1,
                workspaceId: ids.wsA1,
              },
              orgAIConfig: null,
              recordAuditEvent,
              requestedThreadId: threadId,
              tx,
              webSearchAvailable: false,
            }),
        ),
      );
      expect(created).toMatchObject({ ok: true, chatThreadId: threadId });
    },
    stored: { title: "agreement-a.docx", text: "" },
  },
  {
    name: "an empty chat its first message named",
    form: "empty",
    edit: async ({ threadId }) => {
      const send = {
        organizationId: ids.orgA,
        recordAuditEvent,
        safeDb,
        userId: ids.userA1,
        workspaceId: null,
      };
      const thread = saved(
        await loadThread({
          ...send,
          initialContextMatterIds: undefined,
          initialDataWorkspaceIds: [],
          subjectDecisionId: null,
          threadId,
          title: "Notice period",
        }),
      );
      saved(await adoptEmptyThread({ ...send, thread }));
    },
    stored: { title: "Notice period", text: "" },
  },
];

test.each([...cases])(
  "the scheduled repair alone indexes $name",
  async ({ form, prepare, edit, stored }) => {
    const chat = await seedChat(form);
    await prepare?.(chat);
    await db.transaction(
      async (tx) => await enqueueChatThreadSearchRepairs(tx, [chat.threadId]),
    );
    await runScheduledSearchRepair(db);
    const before = await indexed(chat.threadId);
    expect(before).not.toEqual(stored);
    expect(await owed()).toEqual([]);

    await edit(chat);

    expect(await indexed(chat.threadId)).toEqual(before);
    expect(await owed()).toEqual([
      { kind: "chat-thread", sourceId: chat.threadId },
    ]);

    await runScheduledSearchRepair(db);

    expect(await indexed(chat.threadId)).toEqual(stored);
    expect(await owed()).toEqual([]);
  },
);
