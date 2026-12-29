// A chat's title and the text of its messages are searchable, and the search
// documents are written after the edit: it marks the chat in its own
// transaction and flushes that mark after the commit. What the flush leaves
// behind, the scheduled repair brings up to date.

import { panic, Result } from "better-result";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";
import type { Mock } from "bun:test";
import { and, eq, notInArray, sql } from "drizzle-orm";

import { CHAT_MESSAGE_EDIT_TYPE } from "@stll/api-contract/chat-message-revisions";
import {
  CHAT_MESSAGE_REWRITE_KIND,
  CHAT_THREAD_CONTEXT_MODE,
} from "@stll/api-contract/chat-thread-shares";
import {
  CHAT_THREAD_EXPECTATION,
  CHAT_THREAD_PLACEHOLDER_TITLE,
} from "@stll/api-contract/chat-thread-state";
import { sha256Hex } from "@stll/sha256/bun";

import type { rootDb, Transaction } from "@/api/db/root";
import { abortTransaction, safeDbFromScoped } from "@/api/db/safe-db";
import type { SafeDb } from "@/api/db/safe-db";
import {
  CHAT_TITLE_SOURCE,
  chatMessages,
  chatMessageSearchDocuments,
  chatThreads,
  chatThreadSearchDocuments,
  chatTurns,
  searchProjectionRepairQueue,
} from "@/api/db/schema";
import { createSafeDb } from "@/api/db/scoped";
import {
  toPersistableChatMessage,
  toPersistedChatMessageContentV3,
} from "@/api/handlers/chat/chat-message-parts";
import {
  CHAT_MEMBER_MESSAGE_PLACEMENT,
  persistAcceptedMessageWithClaim,
  persistMessage,
} from "@/api/handlers/chat/chat-message-persistence";
import {
  createChatTurnAcceptance,
  reapOwnerlessChatTurnOnTx,
} from "@/api/handlers/chat/chat-turn-persistence";
import { createFileChatThread } from "@/api/handlers/chat/file-thread-shared";
import { resolveTruncationTarget } from "@/api/handlers/chat/history-window";
import acceptMessageRevision from "@/api/handlers/chat/messages/revisions/accept";
import revertMessageRevision from "@/api/handlers/chat/messages/revisions/revert";
import type { MessagePersistencePlan } from "@/api/handlers/chat/persist-message";
import { loadThread } from "@/api/handlers/chat/send-message-thread";
import { applySendThreadSettingsOnTx } from "@/api/handlers/chat/send-thread-settings";
import type { SendThreadSettings } from "@/api/handlers/chat/send-thread-settings";
import renameThread from "@/api/handlers/chat/threads/rename";
import {
  authorArtefact,
  writeThreadArtefactTitle,
} from "@/api/lib/ai-generation/provenance";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { withChatRunPings } from "@/api/lib/chat/chat-run-pings";
import { DatabaseError, HandlerError } from "@/api/lib/errors/tagged-errors";
import { withDeferredCommitEffects } from "@/api/lib/idempotency/commit-effects";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import * as flushModule from "@/api/lib/search/projection-repair-flush";
import {
  createSearchProjectionRepairDeps,
  enqueueChatThreadSearchRepairs,
  flushSearchRepairs,
  SEARCH_PROJECTION_KIND,
} from "@/api/lib/search/projection-repair-queue";
import type { SearchProjectionRepairOutcome } from "@/api/lib/search/projection-repair-queue";
import {
  createTestHandlerContext,
  NO_DB,
} from "@/api/tests/helpers/handler-context";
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
let fixtureChats: SafeId<"chatThread">[];
let flush: Mock<typeof flushModule.flushChatThreadSearchRepairs>;

/** The process ends before the search documents are refreshed. */
const flushNothing = async () => ({ failed: 0, repaired: 0 });

// timeout: the fixture initializes the PGlite schema
beforeAll(async () => {
  ({ testDb, ids } = await getRlsFixture());
  db = executeRowsDatabase(testDb);
  safeDb = executeRowsSafeDb(
    createSafeDb(testDb, [ids.wsA1], ids.orgA, ids.userA1),
  );
  fixtureChats = (
    await testDb.select({ id: chatThreads.id }).from(chatThreads)
  ).map(({ id }) => id);
}, 120_000);

beforeEach(() => {
  flush = spyOn(flushModule, "flushChatThreadSearchRepairs").mockImplementation(
    flushNothing,
  );
});

// The repair reads every owed row, also one that another test left.
afterEach(async () => {
  mock.restore();
  await testDb
    .delete(chatThreads)
    .where(notInArray(chatThreads.id, fixtureChats));
  await testDb.delete(searchProjectionRepairQueue);
});

afterAll(releaseRlsFixture);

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

/** The messages with a search document, and those the chat holds. */
const messagesOf = async (threadId: SafeId<"chatThread">) => {
  const documents = await testDb
    .select({ id: chatMessageSearchDocuments.messageId })
    .from(chatMessageSearchDocuments)
    .where(eq(chatMessageSearchDocuments.threadId, threadId));
  const messages = await testDb
    .select({ id: chatMessages.id })
    .from(chatMessages)
    .where(eq(chatMessages.threadId, threadId));
  return {
    indexed: documents.map(({ id }) => id).toSorted(),
    stored: messages.map(({ id }) => id).toSorted(),
  };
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

type EditOptions = {
  chat: Chat;
  database: SafeDb;
};

/** An edit by the member; an error is a refusal. */
type Edit = (options: EditOptions) => Promise<Result<unknown, unknown>>;

type EditCase = {
  name: string;
  form: ChatForm;
  /** What the chat went through before the edit under test. */
  prepare?: Edit;
  edit: Edit;
  stored: { title: string; text: string };
};

const persist = async (
  { chat: { threadId }, database }: EditOptions,
  persistencePlan: MessagePersistencePlan,
) =>
  await persistMessage({
    flushSearchRepairs: flushModule.flushChatThreadSearchRepairs,
    persistencePlan,
    recordAuditEvent,
    safeDb: database,
    threadId,
    userId: ids.userA1,
    workspaceId: null,
  });

const requestOf = (database: SafeDb) => ({
  audit: recordAuditEvent,
  getWorkspaceAccess: async () => null,
  memberRole: sessionMemberRole("owner"),
  safeDb: database,
  scopedDb: NO_DB,
  session: { activeOrganizationId: ids.orgA },
  user: { id: ids.userA1 },
});

const accept: Edit = async ({ chat, database }) => {
  const answer = await acceptMessageRevision.handler(
    createTestHandlerContext<
      Parameters<typeof acceptMessageRevision.handler>[0]
    >({
      ...requestOf(database),
      body: {
        baseRevision: 0,
        content: textContent("**Rent** of the office"),
        edit: {
          type: CHAT_MESSAGE_EDIT_TYPE.format,
          format: "bold",
          start: 0,
          end: 4,
        },
        selectedTextHash: sha256Hex("Rent"),
      },
      params: { messageId: chat.answerId, threadId: chat.threadId },
    }),
  );
  return "revision" in answer ? Result.ok(answer) : Result.err(answer);
};

const revert: Edit = async ({ chat, database }) => {
  const answer = await revertMessageRevision.handler(
    createTestHandlerContext<
      Parameters<typeof revertMessageRevision.handler>[0]
    >({
      ...requestOf(database),
      body: { baseRevision: 1 },
      params: {
        messageId: chat.answerId,
        revision: 0,
        threadId: chat.threadId,
      },
    }),
  );
  return "revision" in answer ? Result.ok(answer) : Result.err(answer);
};

const rename: Edit = async ({ chat, database }) => {
  const answer = await renameThread.handler(
    createTestHandlerContext<Parameters<typeof renameThread.handler>[0]>({
      ...requestOf(database),
      body: { title: "Warehouse lease" },
      params: { threadId: chat.threadId },
      query: {},
    }),
  );
  return "title" in answer ? Result.ok(answer) : Result.err(answer);
};

const say = async (
  options: EditOptions,
  role: "assistant" | "user",
  content: string,
) =>
  await persist(options, {
    type: "insert",
    message: toPersistableChatMessage({
      id: createSafeId<"chatMessage">(),
      parts: [{ type: "text", content }],
      role,
    }),
  });

/** A send that changes nothing of its thread. */
const KEPT_SETTINGS: SendThreadSettings = {
  adoption: null,
  matters: { type: "created" },
  runTarget: { requested: undefined, resumed: false },
};

/** Rewrites the member's question, which removes the answer behind it. */
const rewriteQuestion: Edit = async ({ chat: { threadId }, database }) => {
  const question = saved(
    await database(
      async (tx) =>
        await tx
          .select({ id: chatMessages.id })
          .from(chatMessages)
          .where(
            and(
              eq(chatMessages.threadId, threadId),
              eq(chatMessages.role, "user"),
            ),
          ),
    ),
  ).at(0);
  if (question === undefined) {
    return Result.err("The member has no question in this chat");
  }
  const target = saved(
    await resolveTruncationTarget({
      safeDb: database,
      targetMessageId: question.id,
      threadId,
    }),
  );
  if (target === null) {
    return Result.err("The question is not the member's to rewrite");
  }
  return await persistAcceptedMessageWithClaim({
    deleteMessageIds: target.deleteMessageIdsBeforeLatest,
    flushSearchRepairs: flushModule.flushChatThreadSearchRepairs,
    persistencePlan: {
      type: "update",
      messageId: question.id,
      message: toPersistableChatMessage({
        id: question.id,
        parts: [{ type: "text", content: "Who insures it?" }],
        role: "user",
      }),
    },
    placement: {
      type: CHAT_MEMBER_MESSAGE_PLACEMENT.rewrite,
      kind: CHAT_MESSAGE_REWRITE_KIND.edit,
    },
    plannedContextMode: CHAT_THREAD_CONTEXT_MODE.private,
    plannedOnHistory: target.snapshot,
    recordAuditEvent,
    safeDb: database,
    threadId,
    threadSettings: KEPT_SETTINGS,
    turnAcceptance: createChatTurnAcceptance({
      organizationId: ids.orgA,
      source: { type: "member" },
      threadId,
      userId: ids.userA1,
      userMessageId: question.id,
      workspaceId: null,
    }),
    userId: ids.userA1,
    workspaceId: null,
  });
};

/** The edits that flush their own mark. */
const flushingCases: readonly EditCase[] = [
  {
    name: "a new message",
    form: "answered",
    edit: async (options) =>
      await say(options, "user", "Who pays the deposit?"),
    stored: { title: TITLE, text: `${ANSWER} Who pays the deposit?` },
  },
  {
    name: "a replaced message",
    form: "answered",
    edit: async (options) =>
      await persist(options, {
        type: "update",
        messageId: options.chat.answerId,
        message: toPersistableChatMessage({
          id: options.chat.answerId,
          parts: [{ type: "text", content: "Rent of the warehouse" }],
          role: "assistant",
        }),
      }),
    stored: { title: TITLE, text: "Rent of the warehouse" },
  },
  {
    name: "a rewritten question whose answer goes",
    form: "answered",
    prepare: async (options) => {
      saved(await say(options, "user", "Who pays the deposit?"));
      return await say(options, "assistant", "The tenant pays it.");
    },
    edit: rewriteQuestion,
    stored: { title: TITLE, text: `${ANSWER} Who insures it?` },
  },
  {
    name: "an accepted edit of an answer",
    form: "answered",
    edit: accept,
    stored: { title: TITLE, text: "**Rent** of the office" },
  },
  {
    name: "a reverted edit of an answer",
    form: "answered",
    prepare: accept,
    edit: revert,
    stored: { title: TITLE, text: ANSWER },
  },
  {
    name: "a renamed chat",
    form: "answered",
    edit: rename,
    stored: { title: "Warehouse lease", text: ANSWER },
  },
];

const cases: readonly EditCase[] = [
  ...flushingCases,
  {
    name: "a title written for the chat",
    form: "answered",
    edit: async ({ chat, database }) =>
      await database(
        async (tx) =>
          await writeThreadArtefactTitle({
            artefact: authorArtefact("Office rent"),
            expected: { title: TITLE, source: CHAT_TITLE_SOURCE.DEFAULT },
            recordAuditEvent,
            threadId: chat.threadId,
            tx,
          }),
      ),
    stored: { title: "Office rent", text: ANSWER },
  },
  {
    name: "a chat that became a file's",
    form: "file",
    edit: async ({ chat, database }) =>
      await database(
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
            requestedThreadId: chat.threadId,
            tx,
            webSearchAvailable: false,
          }),
      ),
    stored: { title: "agreement-a.docx", text: "" },
  },
  {
    name: "an empty chat its first message named",
    form: "empty",
    edit: async ({ chat: { threadId }, database }) => {
      const send = {
        recordAuditEvent,
        threadId,
        userId: ids.userA1,
        workspaceId: null,
      };
      const thread = saved(
        await loadThread({
          expectedThread: CHAT_THREAD_EXPECTATION.new,
          ...send,
          initialContextMatterIds: undefined,
          initialDataWorkspaceIds: [],
          organizationId: ids.orgA,
          safeDb: database,
          subjectDecisionId: null,
          title: "Notice period",
        }),
      );
      const { adoption } =
        thread.type === "existing" ? thread : panic("The chat is stored");
      return await database(
        async (tx) =>
          await applySendThreadSettingsOnTx({
            ...send,
            settings: { ...KEPT_SETTINGS, adoption },
            tx,
          }),
      );
    },
    stored: { title: "Notice period", text: "" },
  },
];

const markChats = async (threadIds: readonly SafeId<"chatThread">[]) => {
  await db.transaction(async (tx) => {
    await enqueueChatThreadSearchRepairs(tx, threadIds);
  });
};

/** The case's chat, ready for its edit, with current search documents. */
const prepareChat = async ({
  form,
  prepare,
}: Pick<EditCase, "form" | "prepare">): Promise<Chat> => {
  const chat = await seedChat(form);
  if (prepare !== undefined) {
    saved(await prepare({ chat, database: safeDb }));
  }
  await markChats([chat.threadId]);
  await runScheduledSearchRepair(db);
  expect(await owed()).toEqual([]);
  flush.mockClear();
  return chat;
};

const markOf = ({ threadId }: Chat) => ({
  kind: "chat-thread" as const,
  sourceId: threadId,
});

test.each([...cases])(
  "the scheduled repair alone indexes $name",
  async (editCase) => {
    const chat = await prepareChat(editCase);
    const before = await indexed(chat.threadId);
    expect(before).not.toEqual(editCase.stored);

    saved(await editCase.edit({ chat, database: safeDb }));

    expect(await indexed(chat.threadId)).toEqual(before);
    expect(await owed()).toEqual([markOf(chat)]);

    await runScheduledSearchRepair(db);

    expect(await indexed(chat.threadId)).toEqual(editCase.stored);
    const messages = await messagesOf(chat.threadId);
    expect(messages.indexed).toEqual(messages.stored);
    expect(await owed()).toEqual([]);
  },
);

test("matters a send changes leave no mark: no search document holds them", async () => {
  const chat = await prepareChat({ form: "answered" });
  saved(
    await safeDb(
      async (tx) =>
        await applySendThreadSettingsOnTx({
          recordAuditEvent,
          settings: {
            ...KEPT_SETTINGS,
            matters: { type: "named", matterIds: [ids.wsA1] },
          },
          threadId: chat.threadId,
          tx,
          userId: ids.userA1,
          workspaceId: null,
        }),
    ),
  );

  expect(
    await testDb
      .select({ contextMatterIds: chatThreads.contextMatterIds })
      .from(chatThreads)
      .where(eq(chatThreads.id, chat.threadId)),
  ).toEqual([{ contextMatterIds: [ids.wsA1] }]);
  expect(await owed()).toEqual([]);
});

test("an answer whose turn the server ends is marked in the same transaction", async () => {
  const chat = await prepareChat({
    form: "answered",
    // The turn its owner released, which no other task took over in time.
    prepare: async ({ chat: { answerId, threadId }, database }) => {
      const userMessageId = createSafeId<"chatMessage">();
      saved(
        await persist(
          { chat: { answerId, threadId }, database },
          {
            type: "insert",
            message: toPersistableChatMessage({
              id: userMessageId,
              parts: [{ type: "text", content: "Go on" }],
              role: "user",
            }),
          },
        ),
      );
      await testDb.insert(chatTurns).values({
        id: createSafeId<"chatTurn">(),
        assistantMessageId: answerId,
        createdAt: sql`now() - interval '1 hour'`,
        leaseExpiresAt: sql`now() - interval '1 second'`,
        organizationId: ids.orgA,
        status: "handed-over",
        threadId,
        userId: ids.userA1,
        userMessageId,
      });
      return Result.ok();
    },
  });
  const answer = async () =>
    await testDb
      .select({ content: chatMessages.content })
      .from(chatMessages)
      .where(eq(chatMessages.id, chat.answerId));
  const before = await answer();

  await withChatRunPings(
    async (pings) =>
      await db.transaction(async (tx) => {
        await reapOwnerlessChatTurnOnTx({
          pings,
          threadId: chat.threadId,
          tx,
        });
      }),
  );

  expect(await answer()).not.toEqual(before);
  expect(await owed()).toEqual([markOf(chat)]);
});

/** Runs each flush over the test database; answers their outcomes once done. */
const settleFlushes = () => {
  const started: Promise<SearchProjectionRepairOutcome>[] = [];
  flush.mockImplementation(async (sourceIds) => {
    const outcome = flushSearchRepairs({
      deps: createSearchProjectionRepairDeps(db),
      kind: SEARCH_PROJECTION_KIND["chat-thread"],
      sourceIds,
    });
    started.push(outcome);
    return await outcome;
  });
  return async () => await Promise.all(started);
};

/** The edit as one step of a transaction its caller still holds open. */
const editInside = async (tx: Transaction, edit: Edit, chat: Chat) =>
  saved(
    await edit({
      chat,
      database: safeDbFromScoped(async (run) => await run(tx)),
    }),
  );

test.each([...flushingCases])(
  "$name is flushed only once the edit has committed",
  async (editCase) => {
    const chat = await prepareChat(editCase);

    saved(
      await withDeferredCommitEffects(
        async () =>
          await safeDb(async (tx) => {
            await editInside(tx, editCase.edit, chat);
            expect(flush).not.toHaveBeenCalled();
          }),
        Result.isOk,
      ),
    );

    expect(flush.mock.calls).toEqual([[[chat.threadId]]]);
  },
);

test.each([...flushingCases])(
  "$name is neither marked nor flushed when the edit rolls back",
  async (editCase) => {
    const chat = await prepareChat(editCase);

    const outcome = await withDeferredCommitEffects(
      async () =>
        await safeDb(async (tx) => {
          await editInside(tx, editCase.edit, chat);
          return abortTransaction(
            new HandlerError({ status: 409, message: "A later step refused" }),
          );
        }),
      Result.isOk,
    );

    expect(Result.isError(outcome)).toBe(true);
    expect(flush).not.toHaveBeenCalled();
    expect(await owed()).toEqual([]);
  },
);

test.each([...flushingCases])(
  "the flush after $name settles that chat's mark and no other",
  async (editCase) => {
    const chat = await prepareChat(editCase);
    const other = await seedChat("answered");
    await markChats([other.threadId]);
    const flushed = settleFlushes();

    saved(await editCase.edit({ chat, database: safeDb }));

    expect(await flushed()).toEqual([{ failed: 0, repaired: 1 }]);
    expect(await indexed(chat.threadId)).toEqual(editCase.stored);
    expect(await owed()).toEqual([markOf(other)]);
  },
);

test.each([...flushingCases])(
  "$name changes, marks and indexes nothing in another member's chat",
  async ({ edit }) => {
    const threadId = ids.chatThreadWorkspaceA1UserA2;
    const stored = async () => ({
      messages: await testDb
        .select()
        .from(chatMessages)
        .where(eq(chatMessages.threadId, threadId)),
      threads: await testDb
        .select()
        .from(chatThreads)
        .where(eq(chatThreads.id, threadId)),
    });
    const before = await stored();
    const flushed = settleFlushes();

    await edit({
      chat: { answerId: ids.chatMessageWorkspaceA1UserA2, threadId },
      database: safeDb,
    });
    await flushed();

    expect(await stored()).toEqual(before);
    expect(await owed()).toEqual([]);
    expect(
      await testDb
        .select()
        .from(chatThreadSearchDocuments)
        .where(eq(chatThreadSearchDocuments.threadId, threadId)),
    ).toEqual([]);
  },
);

test.each([...flushingCases])(
  "a failing flush after $name keeps the edit and leaves the mark to the schedule",
  async (editCase) => {
    const chat = await prepareChat(editCase);
    flush.mockImplementation(async () => {
      throw new DatabaseError({ message: "The flush lost its connection" });
    });

    saved(await editCase.edit({ chat, database: safeDb }));

    expect(flush).toHaveBeenCalledTimes(1);
    expect(await owed()).toEqual([markOf(chat)]);

    await runScheduledSearchRepair(db);

    expect(await indexed(chat.threadId)).toEqual(editCase.stored);
    expect(await owed()).toEqual([]);
  },
);
