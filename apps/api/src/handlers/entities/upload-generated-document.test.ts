/**
 * Saving a document that a chat drafted: the document, the message that
 * drafted it and the chat about it change together. Two sessions meeting are in
 * `save-drafted-document-lock-order.postgres.test.ts`; a stored file whose save
 * failed is in `upload-cleanup.test.ts`.
 */

import { Result } from "better-result";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  spyOn,
  test,
} from "bun:test";
import { and, eq, sql } from "drizzle-orm";

import { CHAT_TOOL_EXECUTOR_METADATA_KEY } from "@stll/api-contract/chat";
import { sha256Hex } from "@stll/sha256/node";
import { createTestState } from "@stll/test-state";

import {
  auditLogs,
  chatMessages,
  chatThreads,
  entities,
  fileChatThreads,
} from "@/api/db/schema";
import { createSafeDb } from "@/api/db/scoped";
import { envBase } from "@/api/env-base";
import {
  chatMessageContentFromMessage,
  toPersistableChatMessage,
  toPersistedChatMessageContentV3,
} from "@/api/handlers/chat/chat-message-parts";
import {
  uploadEntityHandler,
  uploadGeneratedDocument,
} from "@/api/handlers/entities/upload";
import { createAuditRecorder } from "@/api/lib/audit-log";
import { createSafeId, toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { createGeneratedDocumentActiveDraftContext } from "@/api/lib/chat/active-draft-context";
import { LIMITS } from "@/api/lib/limits";
import { actBeforeStatement } from "@/api/tests/helpers/act-before-statement";
import { changedRows } from "@/api/tests/helpers/changed-rows";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import type { FakeS3 } from "@/api/tests/helpers/fake-s3";
import {
  createTestHandlerContext,
  NO_AUDIT,
  NO_DB,
} from "@/api/tests/helpers/handler-context";
import { applicationRoleDatabase } from "@/api/tests/helpers/test-transaction";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

const workerState = createTestState({
  file: import.meta.path,
  config: envBase,
});

const FILE_NAME = "Engagement letter.txt";
const DOCUMENT_TEXT = "Engagement letter for the example matter";
const TOOL_CALL_ID = "draft-call";

type Matter = SafeId<"workspace"> | null;

let database: TestDatabase;
let ids: TestIds;
let store: FakeS3;
/** The chat that drafted the document, and its message with the draft. */
let threadId: SafeId<"chatThread">;
let messageId: SafeId<"chatMessage">;

// timeout: migrates and seeds the shared test database on a first run.
workerState.beforeAll(async () => {
  database = await getTestDb();
}, 120_000);

afterAll(async () => {
  await releaseTestDb();
});

const storeThread = async (workspaceId: Matter) => {
  const id = createSafeId<"chatThread">();
  await database.insert(chatThreads).values({
    id,
    organizationId: ids.orgA,
    title: "Engagement letter",
    userId: ids.userA1,
    workspaceId,
  });
  return id;
};

const draftedContent = () =>
  toPersistedChatMessageContentV3({
    data: [
      { type: "text", content: "Here is the letter." },
      {
        type: "tool-call",
        metadata: { [CHAT_TOOL_EXECUTOR_METADATA_KEY]: "client" },
        id: TOOL_CALL_ID,
        name: "create-document",
        arguments: "{}",
        input: {},
        state: "complete",
        output: { success: true, destination: "draft", fileName: FILE_NAME },
      },
    ],
  });

const storeDraft = async (workspaceId: Matter) => {
  threadId = await storeThread(workspaceId);
  messageId = createSafeId<"chatMessage">();
  await database.insert(chatMessages).values({
    content: draftedContent(),
    id: messageId,
    role: "assistant",
    threadId,
    userId: ids.userA1,
    workspaceId,
  });
};

/** A chat about the draft; its first message names what it is about. */
const storeChatAboutDraft = async (
  workspaceId: Matter,
  toolCallId = TOOL_CALL_ID,
) => {
  const chatId = await storeThread(workspaceId);
  const id = createSafeId<"chatMessage">();
  await database.insert(chatMessages).values({
    content: chatMessageContentFromMessage(
      toPersistableChatMessage({
        id,
        metadata: {
          activeDraftContext: createGeneratedDocumentActiveDraftContext({
            originChatMessageId: messageId,
            originChatThreadId: threadId,
            toolCallId,
          }),
        },
        parts: [{ content: "Make it shorter", type: "text" }],
        role: "user",
      }),
    ),
    id,
    role: "user",
    threadId: chatId,
    userId: ids.userA1,
    workspaceId,
  });
  return chatId;
};

beforeEach(async () => {
  ids = createTestIds();
  await setupRlsTestData(database, ids);
  workerState.setConfig("FEATURE_FILE_USAGE_LIMITS", false);
  store = startFakeS3();
  await storeDraft(null);
});

afterEach(() => {
  store.stop();
});

type SaveOptions = {
  chatAboutDraft?: SafeId<"chatThread">;
  contentSha256Hex?: string;
  name?: string;
  propertyId?: SafeId<"property">;
  /** The matter of the chat that drafted the document. */
  threadMatter?: SafeId<"workspace">;
  /** The connection the save uses, if one is watched. */
  through?: TestDatabase;
  toolCallId?: string;
  userId?: SafeId<"user">;
  workspaceId?: SafeId<"workspace">;
};

/** The database as a person on `matters` sees it. */
const databaseOf = (
  userId: SafeId<"user">,
  matters: SafeId<"workspace">[],
  through = database,
) => createSafeDb(applicationRoleDatabase(through), matters, ids.orgA, userId);

/** Saves the draft and says whether its bytes were read on the way. */
const saveDraft = async ({
  chatAboutDraft,
  contentSha256Hex = sha256Hex(DOCUMENT_TEXT),
  name = FILE_NAME,
  propertyId = ids.filePropertyA1,
  threadMatter,
  through,
  toolCallId = TOOL_CALL_ID,
  userId = ids.userA1,
  workspaceId = ids.wsA1,
}: SaveOptions = {}) => {
  const file = new File([DOCUMENT_TEXT], FILE_NAME, { type: "text/plain" });
  const reading = spyOn(file, "arrayBuffer");
  const result = await Result.gen(() =>
    uploadEntityHandler({
      body: { file, name, propertyId },
      generatedDraft: {
        contentSha256Hex,
        draftChatThreadId: chatAboutDraft,
        messageId,
        threadId,
        threadWorkspaceId: threadMatter,
        toolCallId,
      },
      organizationId: ids.orgA,
      processEntity: async () => await Promise.resolve(),
      recordAuditEvent: createAuditRecorder({
        organizationId: ids.orgA,
        request: new Request("https://example.test/documents"),
        server: null,
        userId,
        workspaceId,
      }),
      safeDb: databaseOf(
        userId,
        userId === ids.userA1 ? [ids.wsA1, ids.wsA2] : [ids.wsA2],
        through,
      ),
      userId,
      workspaceId,
    }),
  );
  return { bytesRead: reading.mock.calls.length > 0, result };
};

const storedMessage = async () =>
  (
    await database.query.chatMessages.findFirst({
      columns: { content: true },
      where: { id: { eq: messageId } },
    })
  )?.content;

const storedThread = async (id: SafeId<"chatThread">) =>
  await database.query.chatThreads.findFirst({
    columns: { dataWorkspaceIds: true, workspaceId: true },
    where: { id: { eq: id } },
  });

const auditOf = async (resourceId: string) =>
  await database
    .select({
      action: auditLogs.action,
      changes: auditLogs.changes,
      metadata: auditLogs.metadata,
      userId: auditLogs.userId,
      workspaceId: auditLogs.workspaceId,
    })
    .from(auditLogs)
    .where(
      and(
        eq(auditLogs.organizationId, ids.orgA),
        eq(auditLogs.resourceId, resourceId),
      ),
    );

const DOCUMENTS_REFUSED = [
  {
    title: "a draft the message does not hold",
    options: () => ({ toolCallId: "another-call" }),
    message: "Generated document draft not found",
    status: 409,
  },
  {
    title: "a draft of another name",
    options: () => ({ name: "Another letter.txt" }),
    message: "Generated document draft not found",
    status: 409,
  },
  {
    title: "a colleague's draft",
    options: () => ({ userId: ids.userA2, workspaceId: ids.wsA2 }),
    message: "Generated document draft not found",
    status: 409,
  },
  {
    title: "a draft looked for in another place",
    options: () => ({ threadMatter: ids.wsA1 }),
    message: "Generated document draft not found",
    status: 409,
  },
  {
    title: "a chat about another draft",
    options: async () => ({
      chatAboutDraft: await storeChatAboutDraft(null, "another-call"),
    }),
    message: "Generated document draft is not bound to this chat",
    status: 409,
  },
  {
    title: "a column of another matter",
    options: () => ({ workspaceId: ids.wsA2 }),
    message: "Property not found in workspace",
    status: 400,
  },
  {
    title: "a column that holds no files",
    options: () => ({ propertyId: ids.propertyA1 }),
    message: "Property isn't of type file",
    status: 400,
  },
  {
    title: "a full matter",
    options: async () => {
      // Exactly full: one document fewer would still be let in.
      const held = await database.$count(
        entities,
        eq(entities.workspaceId, ids.wsA1),
      );
      await database.execute(
        sql`INSERT INTO entities (id, workspace_id, name) SELECT gen_random_uuid(), ${ids.wsA1}, 'Filler' FROM generate_series(1, ${LIMITS.entitiesCount - held})`,
      );
      return {};
    },
    message: "Entities limit reached",
    status: 400,
  },
] satisfies {
  title: string;
  options: () => SaveOptions | Promise<SaveOptions>;
  message: string;
  status: number;
}[];

describe("refused before the file is read, and nothing is left behind", () => {
  test.each(DOCUMENTS_REFUSED)("$title", async (refused) => {
    const options = await refused.options();
    const { changes, result } = await changedRows(database, {
      act: async () => await saveDraft(options),
    });

    expect(result).toMatchObject({
      bytesRead: false,
      result: {
        error: { message: refused.message, status: refused.status },
        status: "error",
      },
    });
    expect(changes).toEqual({});
    expect(store.requests).toEqual([]);
  });
});

test("a file that is not the draft is refused before it is stored", async () => {
  const { changes, result } = await changedRows(database, {
    act: async () => await saveDraft({ contentSha256Hex: "0".repeat(64) }),
  });

  expect(result.result).toMatchObject({
    error: {
      message: "Generated document content does not match the requested draft",
      status: 409,
    },
    status: "error",
  });
  expect(changes).toEqual({});
  expect(store.requests).toEqual([]);
});

describe("a saved draft", () => {
  test("is a document of the matter, and its message names it", async () => {
    const before = draftedContent();

    const saved = (await saveDraft()).result.unwrap();

    expect(saved).toMatchObject({ fileName: FILE_NAME, renamed: false });
    const field = await database.query.fields.findFirst({
      columns: { content: true, propertyId: true, workspaceId: true },
      where: { id: { eq: toSafeId<"field">(saved.fieldId) } },
    });
    expect(field).toMatchObject({
      content: {
        fileName: FILE_NAME,
        id: saved.fileId,
        sha256Hex: sha256Hex(DOCUMENT_TEXT),
        type: "file",
      },
      propertyId: ids.filePropertyA1,
      workspaceId: ids.wsA1,
    });
    expect(
      [...store.objects.values()].map(({ bytes }) =>
        new TextDecoder().decode(bytes),
      ),
    ).toEqual([DOCUMENT_TEXT]);

    const href = `#stella-entity=${ids.wsA1}:${saved.entityId}`;
    // Nothing else in the message changes.
    const after: unknown = await storedMessage();
    expect(after).toEqual({
      ...before,
      data: before.data.map((part) =>
        part.type === "tool-call"
          ? {
              ...part,
              output: {
                value: {
                  entityId: saved.entityId,
                  entityRef: saved.entityId,
                  fieldId: saved.fieldId,
                  fileName: FILE_NAME,
                  href,
                  matterRef: ids.wsA1,
                  mention: `[${FILE_NAME}](${href})`,
                  success: true,
                  workspaceId: ids.wsA1,
                },
              },
            }
          : part,
      ),
    });
  });

  test("opens the chat that drafted it only to people of the matter", async () => {
    await storeDraft(ids.wsA2);
    const seenBy = async (matters: SafeId<"workspace">[]) =>
      (
        await databaseOf(
          ids.userA1,
          matters,
        )(async (tx) => tx.$count(chatThreads, eq(chatThreads.id, threadId)))
      ).unwrap();
    expect(await seenBy([ids.wsA2])).toBe(1);

    (await saveDraft({ threadMatter: ids.wsA2 })).result.unwrap();

    expect(await seenBy([ids.wsA1, ids.wsA2])).toBe(1);
    // Its writer no longer on the document's matter.
    expect(await seenBy([ids.wsA2])).toBe(0);

    const thread = await storedThread(threadId);
    expect(thread?.workspaceId).toBe(ids.wsA2);
    expect(thread?.dataWorkspaceIds).toContain(ids.wsA1);
    expect(await auditOf(threadId)).toMatchObject([
      {
        action: "update",
        changes: { dataWorkspaceIds: { new: thread?.dataWorkspaceIds } },
        userId: ids.userA1,
        workspaceId: ids.wsA2,
      },
    ]);
    expect(await auditOf(messageId)).toMatchObject([
      {
        action: "update",
        changes: { createDocumentDestination: { new: "matter", old: "draft" } },
        workspaceId: ids.wsA2,
      },
    ]);
  });

  test("saved again gives the same answer, reads no file and adds nothing", async () => {
    const first = (await saveDraft()).result.unwrap();

    const { changes, result } = await changedRows(database, {
      act: async () => await saveDraft(),
    });

    expect(result.bytesRead).toBe(false);
    expect(result.result.unwrap()).toEqual(first);
    expect(changes).toEqual({});
  });

  test("is what the endpoint answers for the same draft, and for no other contents", async () => {
    const saved = (await saveDraft()).result.unwrap();
    const ask = async (contentSha256Hex: string) =>
      await uploadGeneratedDocument.handler(
        createTestHandlerContext<
          Parameters<typeof uploadGeneratedDocument.handler>[0]
        >({
          audit: NO_AUDIT,
          body: {
            contentSha256Hex,
            file: new File([DOCUMENT_TEXT], FILE_NAME, { type: "text/plain" }),
            messageId,
            name: FILE_NAME,
            propertyId: ids.filePropertyA1,
            threadId,
            toolCallId: TOOL_CALL_ID,
          },
          safeDb: databaseOf(ids.userA1, [ids.wsA1, ids.wsA2]),
          scopedDb: NO_DB,
          session: { activeOrganizationId: ids.orgA },
          user: { id: ids.userA1 },
          workspaceId: ids.wsA1,
        }),
      );

    const same: unknown = await ask(sha256Hex(DOCUMENT_TEXT));
    expect(same).toEqual(saved);
    expect(await ask("0".repeat(64))).toMatchObject({
      code: 409,
      response: {
        message:
          "Generated document content does not match the requested draft",
      },
    });
  });

  test("is not replaced by other contents, and not named to another matter", async () => {
    (await saveDraft()).result.unwrap();

    const { changes, result } = await changedRows(database, {
      act: async () => ({
        elsewhere: await saveDraft({ workspaceId: ids.wsA2 }),
        otherContents: await saveDraft({ contentSha256Hex: "0".repeat(64) }),
      }),
    });

    expect(result).toMatchObject({
      elsewhere: {
        bytesRead: false,
        result: {
          error: { message: "Generated document draft not found", status: 409 },
        },
      },
      otherContents: {
        bytesRead: false,
        result: {
          error: {
            message:
              "Generated document content does not match the requested draft",
            status: 409,
          },
        },
      },
    });
    expect(changes).toEqual({});
  });
});

describe("the chat about a draft", () => {
  test.each(["no matter", "another matter", "the same matter"] as const)(
    "from %s, becomes the chat of the saved document",
    async (place) => {
      const from = {
        "another matter": ids.wsA2,
        "no matter": null,
        "the same matter": ids.wsA1,
      }[place];
      const chatAboutDraft = await storeChatAboutDraft(from);
      const before = await storedThread(chatAboutDraft);

      const saved = (await saveDraft({ chatAboutDraft })).result.unwrap();

      const after = await storedThread(chatAboutDraft);
      expect(after?.workspaceId).toBe(ids.wsA1);
      expect(after?.dataWorkspaceIds).toEqual([
        ...new Set([...(before?.dataWorkspaceIds ?? []), ids.wsA1]),
      ]);
      const links = await database
        .select()
        .from(fileChatThreads)
        .where(eq(fileChatThreads.chatThreadId, chatAboutDraft));
      expect(links).toMatchObject([
        {
          entityId: saved.entityId,
          fieldId: saved.fieldId,
          organizationId: ids.orgA,
          userId: ids.userA1,
          workspaceId: ids.wsA1,
        },
      ]);

      const audited = await auditOf(chatAboutDraft);
      const moves = audited.flatMap(({ changes }) =>
        changes !== null && "workspaceId" in changes
          ? [changes["workspaceId"]]
          : [],
      );
      expect(moves).toEqual(
        from === ids.wsA1 ? [] : [{ new: ids.wsA1, old: from }],
      );
      expect(
        // The link changes no field of the chat, so it is told by its details.
        audited.filter(({ changes }) => changes === null),
      ).toMatchObject([
        {
          metadata: {
            entityId: saved.entityId,
            fieldId: saved.fieldId,
            fileChatThreadId: links.at(0)?.id,
          },
          workspaceId: ids.wsA1,
        },
      ]);
    },
  );

  test("that belongs to another document already stops the save", async () => {
    const chatAboutDraft = await storeChatAboutDraft(ids.wsA1);
    await database.insert(fileChatThreads).values({
      chatThreadId: chatAboutDraft,
      entityId: ids.entityA1,
      fieldId: ids.fileFieldA1,
      id: createSafeId<"fileChatThread">(),
      organizationId: ids.orgA,
      userId: ids.userA1,
      workspaceId: ids.wsA1,
    });

    const { changes, result } = await changedRows(database, {
      act: async () => await saveDraft({ chatAboutDraft }),
    });

    expect(result.result).toMatchObject({
      error: {
        message: "Generated document draft chat is already linked elsewhere",
        status: 409,
      },
      status: "error",
    });
    expect(changes).toEqual({});
    expect(store.objects.size).toBe(0);
  });

  test("stays where it was when the save fails at its last step", async () => {
    const chatAboutDraft = await storeChatAboutDraft(ids.wsA2);
    const refusal = new TypeError("The document was not recorded");
    let beforeRefusal: unknown;
    // The matter's last activity is written once the chat has moved.
    const interrupted = actBeforeStatement(database, {
      matches: (statement) =>
        statement.startsWith('update "workspaces"') &&
        statement.includes('"last_activity_at"'),
      act: async (connection) => {
        beforeRefusal = {
          links: await connection.$count(
            fileChatThreads,
            eq(fileChatThreads.chatThreadId, chatAboutDraft),
          ),
          moved: await connection.$count(
            chatThreads,
            and(
              eq(chatThreads.id, chatAboutDraft),
              eq(chatThreads.workspaceId, ids.wsA1),
            ),
          ),
        };
        throw refusal;
      },
    });

    const { changes, result } = await changedRows(database, {
      act: async () =>
        await saveDraft({ chatAboutDraft, through: interrupted.database }),
    });

    expect(beforeRefusal).toEqual({ links: 1, moved: 1 });
    expect(result.result).toEqual(
      expect.objectContaining({
        // The failed statement stands between the save's error and its reason.
        error: expect.objectContaining({
          cause: expect.objectContaining({ cause: refusal }),
        }),
        status: "error",
      }),
    );
    expect(changes).toEqual({});
    expect(store.objects.size).toBe(0);
  });
});
